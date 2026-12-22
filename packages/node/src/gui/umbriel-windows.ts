/**
 * Umbriel compositor window & display listing over its per-user UNIX IPC socket.
 *
 * Umbriel exposes newline-delimited JSON queries on `$UMBRIEL_SOCKET` (or
 * `$XDG_RUNTIME_DIR/umbriel-$WAYLAND_DISPLAY.sock`): `{"cmd":"windows"}` and
 * `{"cmd":"outputs"}`, answering with `{"ok": [...]}` or `{"err": "..."}`.
 *
 * Security invariants (SEC-40, fail-closed):
 * - The socket must be a real UNIX socket owned by the current uid (never a symlink).
 * - Replies are capped at `MAX_WINDOW_LIST_BYTES`, strictly validated field by field,
 *   and translated through `parseWindowList` so all wire caps, clipping, and text
 *   sanitization match GNOME and KDE identically.
 * - Any failure — missing socket, wrong owner, timeout, `{"err": ...}`, malformed JSON,
 *   more than `MAX_WINDOWS` windows, or more than `MAX_DISPLAYS` enabled outputs —
 *   fails closed with `no_window_list` rather than truncating or returning an empty list.
 */
import { lstat as fsLstat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { GuiDisplay, GuiWindow } from "./helper.ts";
import { GuiBackendError } from "./helper-backend.ts";
import {
  MAX_DISPLAYS,
  MAX_WINDOW_LIST_BYTES,
  MAX_WINDOWS,
  parseWindowList,
} from "./window-list.ts";

const MAX_GEOMETRY = 100_000;
const MAX_PID = 2_147_483_647;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Narrowed `lstat` info checked before connecting to Umbriel's IPC socket. */
export interface UmbrielSocketInfo {
  isSocket(): boolean;
  isSymbolicLink(): boolean;
  readonly uid: number;
}

/** Positioned logical display reported by Umbriel (`outputs`). */
export interface UmbrielDisplay extends GuiDisplay {
  readonly x: number;
  readonly y: number;
}

/** Injectable single-command Umbriel IPC query (returns the `ok` payload). */
export type UmbrielQuery = (
  cmd: "windows" | "outputs",
  timeoutMs: number,
) => Promise<unknown>;

/** Injectable typed Umbriel window-focus IPC action (never widens `UmbrielQuery`). */
export type UmbrielFocusWindow = (
  windowId: string,
  timeoutMs: number,
) => Promise<void>;

/**
 * The geometry toggles Umbriel's IPC exposes (`{"cmd":"action","action":...}`), acting on
 * the focused window. Toggles, so callers must check the current state first.
 */
export const UMBRIEL_WINDOW_ACTIONS = [
  "window-toggle-maximize",
  "window-toggle-fullscreen",
] as const;
export type UmbrielWindowAction = (typeof UMBRIEL_WINDOW_ACTIONS)[number];

/** Injectable typed Umbriel geometry toggle (never widens `UmbrielQuery`). */
export type UmbrielToggleWindow = (
  action: UmbrielWindowAction,
  timeoutMs: number,
) => Promise<void>;

const geometrySchema = z.number().int().min(-MAX_GEOMETRY).max(MAX_GEOMETRY);

const umbrielWindowSchema = z.object({
  id: z.string().regex(HANDLE_RE),
  app_id: z.string(),
  title: z.string(),
  x: geometrySchema,
  y: geometrySchema,
  w: geometrySchema,
  h: geometrySchema,
  active: z.boolean().optional(),
  focused: z.boolean().optional(),
  minimized: z.boolean().optional(),
  visible: z.boolean().optional(),
  tab_hidden: z.boolean().optional(),
  floating: z.boolean().optional(),
  pinned: z.boolean().optional(),
  fullscreen: z.boolean().optional(),
  // X11 windows publish `_NET_WM_PID`, or `-1` when they publish none (umbriel ipc.md).
  pid: z.number().int().min(-1).max(MAX_PID).optional(),
  output: z.string().optional(),
});

const umbrielOutputSchema = z.object({
  name: z.string().regex(HANDLE_RE),
  description: z.string().optional(),
  enabled: z.boolean(),
  focused: z.boolean().optional(),
  position: z.object({
    x: geometrySchema,
    y: geometrySchema,
  }),
  logical_size: z.object({
    width: geometrySchema,
    height: geometrySchema,
  }),
});

export type RawUmbrielWindow = z.infer<typeof umbrielWindowSchema>;
type RawUmbrielOutput = z.infer<typeof umbrielOutputSchema>;

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Resolves Umbriel's IPC socket path from `$UMBRIEL_SOCKET`, falling back to
 * `$XDG_RUNTIME_DIR/umbriel-$WAYLAND_DISPLAY.sock`. Returns `null` when unavailable
 * or when an environment value contains control characters.
 */
export function umbrielSocketPath(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const direct = env.UMBRIEL_SOCKET;
  if (direct !== undefined && direct !== "") {
    return hasControlChar(direct) ? null : direct;
  }
  const runtime = env.XDG_RUNTIME_DIR;
  const display = env.WAYLAND_DISPLAY;
  if (
    runtime === undefined ||
    runtime === "" ||
    display === undefined ||
    display === ""
  ) {
    return null;
  }
  if (
    hasControlChar(runtime) ||
    hasControlChar(display) ||
    display.includes("/") ||
    display.includes("\\") ||
    display.includes("..")
  ) {
    return null;
  }
  return join(runtime, `umbriel-${display}.sock`);
}

/** Verifies the Umbriel IPC path is a real UNIX socket owned by this user. */
export async function checkUmbrielSocket(
  path: string,
  uid: number | undefined,
  lstatImpl: (p: string) => Promise<UmbrielSocketInfo> = (p) => fsLstat(p),
): Promise<boolean> {
  if (uid === undefined) return false;
  let info: UmbrielSocketInfo;
  try {
    info = await lstatImpl(path);
  } catch {
    return false;
  }
  if (info.isSymbolicLink()) return false;
  if (!info.isSocket()) return false;
  return info.uid === uid;
}

/**
 * Sends one newline-delimited JSON query to Umbriel's UNIX socket and returns the
 * parsed `ok` value. Fails closed with `GuiBackendError("no_window_list", ...)` on
 * connect error, timeout, oversized reply, protocol error, or `{"err": ...}`.
 */
export function queryUmbrielSocket(
  socketPath: string,
  cmd: "windows" | "outputs",
  timeoutMs: number,
): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    let received = 0;
    let buffer = "";
    let socket: import("bun").Socket<undefined> | undefined;

    const fail = (detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.end();
      reject(new GuiBackendError("no_window_list", detail));
    };

    const succeed = (line: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.end();
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        reject(
          new GuiBackendError(
            "no_window_list",
            "Umbriel IPC reply was invalid JSON",
          ),
        );
        return;
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed) ||
        !("ok" in parsed)
      ) {
        reject(
          new GuiBackendError(
            "no_window_list",
            "Umbriel IPC query returned an error",
          ),
        );
        return;
      }
      resolve((parsed as { ok: unknown }).ok);
    };

    const timer = setTimeout(() => {
      fail("Umbriel IPC query timed out");
    }, timeoutMs);

    const payload = encoder.encode(`${JSON.stringify({ cmd })}\n`);
    let pending: Uint8Array = payload;
    const flush = (s: import("bun").Socket<undefined>) => {
      if (pending.byteLength === 0) return;
      const wrote = s.write(pending);
      if (wrote < 0) {
        fail("Umbriel IPC write failed");
        return;
      }
      pending = pending.subarray(wrote);
    };

    Bun.connect({
      unix: socketPath,
      socket: {
        open(s) {
          if (settled) {
            s.end();
            return;
          }
          socket = s;
          flush(s);
        },
        drain(s) {
          flush(s);
        },
        data(_s, chunk) {
          received += chunk.byteLength;
          if (received > MAX_WINDOW_LIST_BYTES) {
            fail("Umbriel IPC reply exceeded size cap");
            return;
          }
          buffer += decoder.decode(chunk, { stream: true });
          const nl = buffer.indexOf("\n");
          if (nl < 0) return;
          const line = buffer.slice(0, nl);
          if (buffer.slice(nl + 1).trim() !== "") {
            fail("Umbriel IPC sent trailing data");
            return;
          }
          succeed(line);
        },
        error() {
          fail("Umbriel IPC socket error");
        },
        close() {
          if (!settled) {
            const trimmed = buffer.trim();
            if (trimmed !== "") {
              succeed(trimmed);
            } else {
              fail("Umbriel IPC closed without replying");
            }
          }
        },
      },
    }).catch(() => {
      fail("could not connect to Umbriel IPC socket");
    });
  });
}

/**
 * Sends a dedicated typed `window-focus` action (`{"cmd":"action","action":"window-focus","window":id}\n`)
 * over Umbriel's verified user-owned UNIX IPC socket. Never widens `UmbrielQuery` to arbitrary commands.
 */
export function focusUmbrielWindow(
  socketPath: string,
  windowId: string,
  timeoutMs: number,
): Promise<void> {
  if (!HANDLE_RE.test(windowId)) {
    return Promise.reject(
      new GuiBackendError("unsupported", "invalid Umbriel window id"),
    );
  }
  return sendUmbrielAction(
    socketPath,
    { cmd: "action", action: "window-focus", window: windowId },
    "focus",
    timeoutMs,
  );
}

/**
 * Sends one typed geometry toggle (`window-toggle-maximize` / `window-toggle-fullscreen`)
 * for the focused window over Umbriel's verified user-owned UNIX IPC socket.
 */
export function toggleUmbrielWindow(
  socketPath: string,
  action: UmbrielWindowAction,
  timeoutMs: number,
): Promise<void> {
  if (!(UMBRIEL_WINDOW_ACTIONS as readonly string[]).includes(action)) {
    return Promise.reject(
      new GuiBackendError("unsupported", "invalid Umbriel window action"),
    );
  }
  return sendUmbrielAction(
    socketPath,
    { cmd: "action", action },
    "toggle",
    timeoutMs,
  );
}

/** One fixed action line; Umbriel answers `{"ok": ...}` or `{"err": ...}`. */
function sendUmbrielAction(
  socketPath: string,
  command: Readonly<Record<string, string>>,
  what: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let received = 0;
    let buffer = "";
    let socket: import("bun").Socket<undefined> | undefined;

    const fail = (detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.end();
      reject(new GuiBackendError("unsupported", detail));
    };

    const succeed = (line: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.end();
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        reject(
          new GuiBackendError(
            "unsupported",
            `Umbriel IPC ${what} reply was invalid JSON`,
          ),
        );
        return;
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed) ||
        !("ok" in parsed)
      ) {
        reject(
          new GuiBackendError(
            "unsupported",
            `Umbriel IPC ${what} action returned an error`,
          ),
        );
        return;
      }
      resolve();
    };

    const timer = setTimeout(() => {
      fail(`Umbriel IPC ${what} timed out`);
    }, timeoutMs);

    const payload = encoder.encode(`${JSON.stringify(command)}\n`);
    let pending: Uint8Array = payload;
    const flush = (s: import("bun").Socket<undefined>) => {
      if (pending.byteLength === 0) return;
      const wrote = s.write(pending);
      if (wrote < 0) {
        fail(`Umbriel IPC ${what} write failed`);
        return;
      }
      pending = pending.subarray(wrote);
    };

    Bun.connect({
      unix: socketPath,
      socket: {
        open(s) {
          if (settled) {
            s.end();
            return;
          }
          socket = s;
          flush(s);
        },
        drain(s) {
          flush(s);
        },
        data(_s, chunk) {
          received += chunk.byteLength;
          if (received > MAX_WINDOW_LIST_BYTES) {
            fail(`Umbriel IPC ${what} reply exceeded size cap`);
            return;
          }
          buffer += decoder.decode(chunk, { stream: true });
          const nl = buffer.indexOf("\n");
          if (nl < 0) return;
          const line = buffer.slice(0, nl);
          if (buffer.slice(nl + 1).trim() !== "") {
            fail(`Umbriel IPC ${what} sent trailing data`);
            return;
          }
          succeed(line);
        },
        error() {
          fail(`Umbriel IPC ${what} socket error`);
        },
        close() {
          if (!settled) {
            const trimmed = buffer.trim();
            if (trimmed !== "") {
              succeed(trimmed);
            } else {
              fail(`Umbriel IPC ${what} closed without replying`);
            }
          }
        },
      },
    }).catch(() => {
      fail("could not connect to Umbriel IPC socket");
    });
  });
}

/**
 * Validates the raw Umbriel `windows` payload before any off-screen clipping or
 * filtering, failing closed (`null`) on malformed entries or `> MAX_WINDOWS`.
 */
export function parseUmbrielRawWindows(
  windowsRaw: unknown,
): RawUmbrielWindow[] | null {
  if (!Array.isArray(windowsRaw)) return null;
  // Never truncate: a dropped window could be a password manager.
  if (windowsRaw.length > MAX_WINDOWS) return null;

  const rawWindows: RawUmbrielWindow[] = [];
  for (const item of windowsRaw) {
    const parsed = umbrielWindowSchema.safeParse(item);
    if (!parsed.success) return null;
    rawWindows.push(parsed.data);
  }
  return rawWindows;
}

/**
 * Validates and converts Umbriel's `outputs` payload into enabled positioned displays.
 * Disabled outputs (e.g. a toggled-off second panel with 0×0 logical size) are skipped.
 * Returns `null` on any invalid shape, non-positive enabled output size, or overflow.
 */
export function parseUmbrielOutputs(raw: unknown): UmbrielDisplay[] | null {
  if (!Array.isArray(raw)) return null;
  const enabled: RawUmbrielOutput[] = [];
  for (const item of raw) {
    const parsed = umbrielOutputSchema.safeParse(item);
    if (!parsed.success) return null;
    if (!parsed.data.enabled) continue;
    if (
      parsed.data.logical_size.width <= 0 ||
      parsed.data.logical_size.height <= 0
    ) {
      return null;
    }
    enabled.push(parsed.data);
    if (enabled.length > MAX_DISPLAYS) return null;
  }
  const hasFocused = enabled.some((o) => o.focused === true);
  return enabled.map((o, index) => ({
    id: o.name,
    name: o.description && o.description.trim() !== "" ? o.description : o.name,
    x: o.position.x,
    y: o.position.y,
    width: o.logical_size.width,
    height: o.logical_size.height,
    primary: hasFocused ? o.focused === true : index === 0,
  }));
}

/**
 * Layer priority for topmost-first z-order in Umbriel:
 * fullscreen > pinned > floating > tiled, with seat-active window ahead of peers.
 */
function umbrielLayerRank(w: RawUmbrielWindow): number {
  return (
    (w.fullscreen === true ? 8 : 0) +
    (w.pinned === true ? 4 : 0) +
    (w.floating === true ? 2 : 0) +
    (w.active === true ? 1 : 0)
  );
}

/**
 * Translates Umbriel's `windows` and `outputs` IPC payloads into BokyBot's canonical
 * `{ windows, displays, positionedDisplays }` types, validating through `parseWindowList`
 * so all SEC-40 fail-closed invariants hold identically to GNOME and KDE.
 */
export function parseUmbrielWindowList(
  windowsRaw: unknown,
  outputsRaw: unknown,
): {
  windows: GuiWindow[];
  displays: GuiDisplay[];
  positionedDisplays: UmbrielDisplay[];
} | null {
  const rawWindows = parseUmbrielRawWindows(windowsRaw);
  if (rawWindows === null) return null;

  const positionedDisplays = parseUmbrielOutputs(outputsRaw);
  if (positionedDisplays === null) return null;

  // Umbriel reports `active` for seat-level keyboard focus and `focused` for
  // workspace-local remembered focus. Prefer `active` whenever Umbriel includes it;
  // when every window reports `active: false` (e.g. a layer-shell launcher owns focus),
  // no window is marked focused so `keyboardGuard` fails closed if any protected app
  // is visible on screen.
  const hasActiveField = rawWindows.some((w) => w.active !== undefined);

  // Order topmost-first stably by layer rank, then assign descending `stack` values
  // (since `parseWindowList` sorts descending by `stack`).
  const ordered = rawWindows
    .map((w, index) => ({ w, index, rank: umbrielLayerRank(w) }))
    .sort((a, b) => b.rank - a.rank || a.index - b.index);

  const wireWindows = ordered.map(({ w }, position) => {
    // Umbriel is a scrolling WM: windows scrolled completely off-screen to the left
    // (`x + w <= 0`) or above (`y + h <= 0`) must stay listed as `minimized: true`
    // with valid non-zero dimensions so they remain visible in `gui_windows` and
    // caught by protected-window checks rather than being dropped to null by clip().
    const scrolledOffLeft = w.w > 0 && w.x + w.w <= 0;
    const scrolledOffTop = w.h > 0 && w.y + w.h <= 0;
    const offScreen = scrolledOffLeft || scrolledOffTop;
    return {
      id: w.id,
      app: w.app_id,
      title: w.title,
      ...(w.pid !== undefined && w.pid >= 0 ? { pid: w.pid } : {}),
      x: scrolledOffLeft ? 0 : w.x,
      y: scrolledOffTop ? 0 : w.y,
      width: w.w,
      height: w.h,
      focused:
        !offScreen && (hasActiveField ? w.active === true : w.focused === true),
      minimized:
        w.minimized === true ||
        w.tab_hidden === true ||
        w.visible === false ||
        offScreen,
      ...(w.fullscreen !== undefined ? { fullscreen: w.fullscreen } : {}),
      ...(w.floating !== undefined ? { floating: w.floating } : {}),
      stack: ordered.length - 1 - position,
    };
  });

  const wireDisplays = positionedDisplays.map((d) => ({
    id: d.id,
    name: d.name,
    x: d.x,
    y: d.y,
    width: d.width,
    height: d.height,
    primary: d.primary,
  }));

  const parsed = parseWindowList(
    JSON.stringify({ windows: wireWindows, displays: wireDisplays }),
  );
  if (parsed === null) return null;

  // Propagate sanitized display names back to positionedDisplays for consistency.
  const cleanNames = new Map(parsed.displays.map((d) => [d.id, d.name]));
  const cleanPositioned: UmbrielDisplay[] = positionedDisplays.map((d) => ({
    ...d,
    name: cleanNames.get(d.id) ?? d.name,
  }));

  return {
    windows: parsed.windows,
    displays: parsed.displays,
    positionedDisplays: cleanPositioned,
  };
}

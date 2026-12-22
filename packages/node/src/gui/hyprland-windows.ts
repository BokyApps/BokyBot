/**
 * Hyprland (and Omarchy) window & monitor listing over Hyprland's per-user UNIX IPC socket.
 *
 * Hyprland exposes JSON queries (`j/clients`, `j/monitors`, `j/activewindow`) on
 * `$XDG_RUNTIME_DIR/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket.sock` (or the legacy
 * `/tmp/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket.sock` on older Hyprland releases).
 * Connecting directly over the UNIX socket matches `hyprctl -j` without spawning a
 * subprocess.
 *
 * Security invariants (SEC-40, fail-closed):
 * - The socket must be a real UNIX socket owned by the current uid (never a symlink),
 *   and for any legacy `/tmp/hypr/...` path the parent directory must also belong to
 *   the current uid and not be group- or world-writable.
 * - When `HYPRLAND_INSTANCE_SIGNATURE` is absent (for example a minimal systemd unit
 *   before UWSM exports it), `$XDG_RUNTIME_DIR/hypr` is scanned and accepted only when
 *   there is exactly one live user-owned socket; 0 or >1 instances fail closed.
 * - Replies are capped at `MAX_WINDOW_LIST_BYTES`, validated strictly with Zod, and
 *   passed through `parseWindowList` so all wire caps, clipping, and text sanitization
 *   match GNOME, KDE, and Umbriel identically. Any error, timeout, overflow, or invalid
 *   field fails closed with `no_window_list` instead of acting blind.
 */
import { lstat as fsLstat, readdir as fsReaddir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { GuiDisplay, GuiWindow } from "./helper.ts";
import { GuiBackendError } from "./helper-backend.ts";
import type { UmbrielDisplay } from "./umbriel-windows.ts";
import {
  MAX_DISPLAYS,
  MAX_WINDOW_LIST_BYTES,
  MAX_WINDOWS,
  parseWindowList,
} from "./window-list.ts";

const MAX_GEOMETRY = 100_000;
const MAX_PID = 2_147_483_647;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const HYPRLAND_ADDRESS_RE = /^0x[0-9a-fA-F]{1,32}$/;
const MAX_FOCUS_REPLY_BYTES = 65_536;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type HyprlandCommand = "j/clients" | "j/monitors" | "j/activewindow";

/** Injectable single-command Hyprland IPC query (returns parsed JSON). */
export type HyprlandQuery = (
  cmd: HyprlandCommand,
  timeoutMs: number,
) => Promise<unknown>;

/** Injectable typed Hyprland `dispatch focuswindow` IPC action. */
export type HyprlandFocusWindow = (
  address: string,
  timeoutMs: number,
) => Promise<void>;

/**
 * Injectable typed Hyprland `dispatch fullscreen <mode>` IPC action, acting on the active
 * window: `0` toggles real fullscreen, `1` toggles maximize (Hyprland's own numbering).
 */
export type HyprlandFullscreen = (
  mode: 0 | 1,
  timeoutMs: number,
) => Promise<void>;

/**
 * A client's fullscreen state, normalized: 0 none, 1 maximized, 2 fullscreen. Hyprland
 * >= 0.42 reports the internal mode bitmask (1 maximize, 2 fullscreen, 3 both); older
 * releases a boolean, read as fullscreen.
 */
export function hyprlandFullscreenMode(
  value: number | boolean | undefined,
): 0 | 1 | 2 {
  if (value === undefined || value === false) return 0;
  if (value === true) return 2;
  if ((value & 2) !== 0) return 2;
  if ((value & 1) !== 0) return 1;
  return 0;
}

/** Narrowed `lstat` info checked before connecting to Hyprland's IPC socket. */
export interface HyprlandSocketInfo {
  isSocket(): boolean;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  readonly uid: number;
  readonly mode: number;
}

const geometrySchema = z.number().int().min(-MAX_GEOMETRY).max(MAX_GEOMETRY);

const workspaceRefSchema = z.object({
  id: z.number().int(),
  name: z.string().optional(),
});

const hyprlandClientSchema = z.object({
  address: z.string().regex(HANDLE_RE),
  class: z.string(),
  initialClass: z.string().optional(),
  title: z.string(),
  initialTitle: z.string().optional(),
  at: z.tuple([geometrySchema, geometrySchema]),
  size: z.tuple([geometrySchema, geometrySchema]),
  workspace: workspaceRefSchema,
  mapped: z.boolean().optional(),
  hidden: z.boolean().optional(),
  visible: z.boolean().optional(),
  floating: z.boolean().optional(),
  pinned: z.boolean().optional(),
  // Hyprland >= 0.42 reports an integer fullscreen mode (0/1/2); older versions used boolean.
  fullscreen: z.union([z.number().int(), z.boolean()]).optional(),
  overFullscreen: z.boolean().optional(),
  focusHistoryID: z.number().int().optional(),
  pid: z.number().int().min(-1).max(MAX_PID).optional(),
});

const hyprlandMonitorSchema = z.object({
  name: z.string().regex(HANDLE_RE),
  description: z.string().optional(),
  width: z.number().int().min(0).max(MAX_GEOMETRY),
  height: z.number().int().min(0).max(MAX_GEOMETRY),
  x: geometrySchema,
  y: geometrySchema,
  scale: z.number().finite().positive().max(16).optional(),
  transform: z.number().int().min(0).max(7).optional(),
  focused: z.boolean().optional(),
  disabled: z.boolean().optional(),
  activeWorkspace: workspaceRefSchema.optional(),
  specialWorkspace: workspaceRefSchema.optional(),
});

export type RawHyprlandClient = z.infer<typeof hyprlandClientSchema>;
type RawHyprlandMonitor = z.infer<typeof hyprlandMonitorSchema>;

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isSafeSegment(value: string): boolean {
  return (
    value !== "" &&
    !hasControlChar(value) &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("..")
  );
}

/**
 * Candidate socket paths for Hyprland's IPC `.socket.sock`, preferred first:
 * `$XDG_RUNTIME_DIR/hypr/<sig>/.socket.sock`, then legacy `/tmp/hypr/<sig>/.socket.sock`.
 */
export function hyprlandSocketCandidates(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const sig = env.HYPRLAND_INSTANCE_SIGNATURE;
  if (sig === undefined || !isSafeSegment(sig)) return [];
  const out: string[] = [];
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime !== undefined && runtime !== "" && !hasControlChar(runtime)) {
    out.push(join(runtime, "hypr", sig, ".socket.sock"));
  }
  out.push(join("/tmp", "hypr", sig, ".socket.sock"));
  return out;
}

/**
 * Verifies a Hyprland IPC socket path is a real UNIX socket owned by `uid`, never a
 * symlink, and inside a user-owned non-group/world-writable directory when under `/tmp`.
 */
export async function checkHyprlandSocket(
  path: string,
  uid: number | undefined,
  lstatImpl: (p: string) => Promise<HyprlandSocketInfo> = (p) => fsLstat(p),
): Promise<boolean> {
  if (uid === undefined) return false;
  let info: HyprlandSocketInfo;
  try {
    info = await lstatImpl(path);
  } catch {
    return false;
  }
  if (info.isSymbolicLink() || !info.isSocket() || info.uid !== uid) {
    return false;
  }
  if (path.startsWith("/tmp/")) {
    let parent: HyprlandSocketInfo;
    try {
      parent = await lstatImpl(dirname(path));
    } catch {
      return false;
    }
    if (
      parent.isSymbolicLink() ||
      !parent.isDirectory() ||
      parent.uid !== uid ||
      (parent.mode & 0o022) !== 0
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Resolves the live Hyprland IPC socket path. Checks `HYPRLAND_INSTANCE_SIGNATURE`
 * candidates first; when the signature is missing from the environment (e.g. a systemd
 * service started before UWSM imported it), scans `$XDG_RUNTIME_DIR/hypr` and accepts
 * only an unambiguous single live user-owned socket.
 */
export async function resolveHyprlandSocket(
  env: Readonly<Record<string, string | undefined>>,
  uid: number | undefined,
  options: {
    lstat?: (p: string) => Promise<HyprlandSocketInfo>;
    readdir?: (p: string) => Promise<string[]>;
  } = {},
): Promise<string | null> {
  const lstatImpl = options.lstat ?? ((p) => fsLstat(p));
  const candidates = hyprlandSocketCandidates(env);
  for (const candidate of candidates) {
    if (await checkHyprlandSocket(candidate, uid, lstatImpl)) {
      return candidate;
    }
  }
  // If HYPRLAND_INSTANCE_SIGNATURE was explicitly set, do not silently pick a different instance.
  if (
    env.HYPRLAND_INSTANCE_SIGNATURE !== undefined &&
    env.HYPRLAND_INSTANCE_SIGNATURE !== ""
  ) {
    return null;
  }
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime === undefined || runtime === "" || hasControlChar(runtime)) {
    return null;
  }
  const hyprDir = join(runtime, "hypr");
  const readdirImpl = options.readdir ?? ((p) => fsReaddir(p));
  let entries: string[];
  try {
    entries = await readdirImpl(hyprDir);
  } catch {
    return null;
  }
  const valid: string[] = [];
  for (const entry of entries) {
    if (!isSafeSegment(entry)) continue;
    const sock = join(hyprDir, entry, ".socket.sock");
    if (await checkHyprlandSocket(sock, uid, lstatImpl)) {
      valid.push(sock);
      if (valid.length > 1) return null; // Ambiguous: fail closed.
    }
  }
  return valid.length === 1 ? (valid[0] ?? null) : null;
}

/**
 * Sends one JSON query (`j/clients`, `j/monitors`, `j/activewindow`) to Hyprland's
 * `.socket.sock`, reads the full response until EOF (capped at `MAX_WINDOW_LIST_BYTES`),
 * and parses it as JSON. Fails closed with `GuiBackendError("no_window_list", ...)` on
 * any error, timeout, size overflow, or malformed JSON.
 */
export function queryHyprlandSocket(
  socketPath: string,
  cmd: HyprlandCommand,
  timeoutMs: number,
): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    let received = 0;
    const chunks: Uint8Array[] = [];
    let socket: import("bun").Socket<undefined> | undefined;

    const fail = (detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.end();
      reject(new GuiBackendError("no_window_list", detail));
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.end();
      const combined = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const text = decoder.decode(combined).trim();
      if (text === "") {
        reject(
          new GuiBackendError(
            "no_window_list",
            "Hyprland IPC closed without replying",
          ),
        );
        return;
      }
      try {
        resolve(JSON.parse(text) as unknown);
      } catch {
        reject(
          new GuiBackendError(
            "no_window_list",
            "Hyprland IPC reply was invalid JSON",
          ),
        );
      }
    };

    const timer = setTimeout(() => {
      fail("Hyprland IPC query timed out");
    }, timeoutMs);

    let pending: Uint8Array = encoder.encode(cmd);
    const flush = (s: import("bun").Socket<undefined>) => {
      if (pending.byteLength === 0) return;
      const wrote = s.write(pending);
      if (wrote < 0) {
        fail("Hyprland IPC write failed");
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
            fail("Hyprland IPC reply exceeded size cap");
            return;
          }
          chunks.push(new Uint8Array(chunk));
        },
        error() {
          fail("Hyprland IPC socket error");
        },
        close() {
          finish();
        },
      },
    }).catch(() => {
      fail("could not connect to Hyprland IPC socket");
    });
  });
}

/**
 * Dispatches `dispatch focuswindow address:<addr>` over Hyprland's verified UNIX socket.
 * Strictly validates `address` against `HYPRLAND_ADDRESS_RE` before touching the socket.
 */
export function focusHyprlandWindow(
  socketPath: string,
  address: string,
  timeoutMs: number,
): Promise<void> {
  if (!HYPRLAND_ADDRESS_RE.test(address)) {
    return Promise.reject(
      new GuiBackendError("unsupported", "invalid Hyprland window address"),
    );
  }
  return dispatchHyprland(
    socketPath,
    `dispatch focuswindow address:${address}`,
    "focuswindow",
    timeoutMs,
  );
}

/**
 * Dispatches `dispatch fullscreen <0|1>` on the active window over Hyprland's verified
 * UNIX socket. The mode is a typed literal, so nothing but these two commands is sent.
 */
export function hyprlandFullscreen(
  socketPath: string,
  mode: 0 | 1,
  timeoutMs: number,
): Promise<void> {
  if (mode !== 0 && mode !== 1) {
    return Promise.reject(
      new GuiBackendError("unsupported", "invalid Hyprland fullscreen mode"),
    );
  }
  return dispatchHyprland(
    socketPath,
    `dispatch fullscreen ${mode}`,
    "fullscreen",
    timeoutMs,
  );
}

/** One fixed dispatch command; Hyprland answers `ok` or an error string. */
function dispatchHyprland(
  socketPath: string,
  command: string,
  what: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let received = 0;
    const chunks: Uint8Array[] = [];
    let socket: import("bun").Socket<undefined> | undefined;

    const fail = (detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.end();
      reject(new GuiBackendError("unsupported", detail));
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.end();
      const combined = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const reply = decoder.decode(combined).trim();
      if (reply !== "ok") {
        reject(
          new GuiBackendError(
            "unsupported",
            `Hyprland ${what} dispatch failed`,
          ),
        );
        return;
      }
      resolve();
    };

    const timer = setTimeout(() => {
      fail(`Hyprland ${what} timed out`);
    }, timeoutMs);

    let pending: Uint8Array = encoder.encode(command);
    const flush = (s: import("bun").Socket<undefined>) => {
      if (pending.byteLength === 0) return;
      const wrote = s.write(pending);
      if (wrote < 0) {
        fail(`Hyprland ${what} write failed`);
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
          if (received > MAX_FOCUS_REPLY_BYTES) {
            fail(`Hyprland ${what} reply exceeded size cap`);
            return;
          }
          chunks.push(new Uint8Array(chunk));
        },
        error() {
          fail(`Hyprland ${what} socket error`);
        },
        close() {
          finish();
        },
      },
    }).catch(() => {
      fail("could not connect to Hyprland IPC socket");
    });
  });
}

/**
 * Validates raw Hyprland `j/clients` before any off-screen clipping or filtering,
 * failing closed (`null`) on malformed clients or `> MAX_WINDOWS`.
 */
export function parseHyprlandRawClients(
  clientsRaw: unknown,
): RawHyprlandClient[] | null {
  if (!Array.isArray(clientsRaw)) return null;
  // Never truncate: a dropped window could be a password manager.
  if (clientsRaw.length > MAX_WINDOWS) return null;

  const rawClients: RawHyprlandClient[] = [];
  for (const item of clientsRaw) {
    const parsed = hyprlandClientSchema.safeParse(item);
    if (!parsed.success) return null;
    rawClients.push(parsed.data);
  }
  return rawClients;
}

export interface ParsedHyprlandMonitors {
  readonly displays: UmbrielDisplay[];
  readonly activeWorkspaceIds: ReadonlySet<number>;
  readonly specialWorkspaceIds: ReadonlySet<number>;
}

/**
 * Validates and converts Hyprland's `j/monitors` payload into logical positioned
 * displays plus the set of currently visible regular & special workspace IDs.
 *
 * Hyprland reports monitor `width`/`height` in physical pixels while `x`/`y` and window
 * `at`/`size` are in logical coordinates, so physical dimensions are rotated (for odd
 * `transform`) and divided by `scale`.
 */
export function parseHyprlandMonitors(
  raw: unknown,
): ParsedHyprlandMonitors | null {
  if (!Array.isArray(raw)) return null;
  const enabled: RawHyprlandMonitor[] = [];
  for (const item of raw) {
    const parsed = hyprlandMonitorSchema.safeParse(item);
    if (!parsed.success) return null;
    if (parsed.data.disabled === true) continue;
    enabled.push(parsed.data);
    if (enabled.length > MAX_DISPLAYS) return null;
  }

  const activeWorkspaceIds = new Set<number>();
  const specialWorkspaceIds = new Set<number>();
  const hasFocused = enabled.some((m) => m.focused === true);
  const displays: UmbrielDisplay[] = [];

  for (let index = 0; index < enabled.length; index += 1) {
    const m = enabled[index];
    if (m === undefined) continue;
    const scale = m.scale ?? 1;
    const rotated = ((m.transform ?? 0) & 1) === 1;
    const physW = rotated ? m.height : m.width;
    const physH = rotated ? m.width : m.height;
    const logicalW = Math.round(physW / scale);
    const logicalH = Math.round(physH / scale);
    if (
      logicalW <= 0 ||
      logicalH <= 0 ||
      logicalW > MAX_GEOMETRY ||
      logicalH > MAX_GEOMETRY
    ) {
      return null;
    }
    if (m.activeWorkspace !== undefined) {
      activeWorkspaceIds.add(m.activeWorkspace.id);
    }
    if (m.specialWorkspace !== undefined && m.specialWorkspace.id !== 0) {
      activeWorkspaceIds.add(m.specialWorkspace.id);
      specialWorkspaceIds.add(m.specialWorkspace.id);
    }
    displays.push({
      id: m.name,
      name:
        m.description !== undefined && m.description.trim() !== ""
          ? m.description
          : m.name,
      x: m.x,
      y: m.y,
      width: logicalW,
      height: logicalH,
      primary: hasFocused ? m.focused === true : index === 0,
    });
  }

  return { displays, activeWorkspaceIds, specialWorkspaceIds };
}

function parseActiveWindowAddress(raw: unknown): string | undefined | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (
    !("address" in record) ||
    record.address === "" ||
    record.address === undefined
  ) {
    return undefined;
  }
  if (typeof record.address !== "string" || !HANDLE_RE.test(record.address)) {
    return null;
  }
  return record.address;
}

function hyprlandLayerRank(
  c: RawHyprlandClient,
  specialWorkspaceIds: ReadonlySet<number>,
): number {
  const isSpecialActive =
    c.workspace.id < 0 && specialWorkspaceIds.has(c.workspace.id);
  const isFullscreen =
    c.fullscreen === true ||
    (typeof c.fullscreen === "number" && c.fullscreen > 0);
  return (
    (isSpecialActive ? 16 : 0) +
    (c.overFullscreen === true ? 8 : 0) +
    (isFullscreen ? 4 : 0) +
    (c.pinned === true ? 2 : 0) +
    (c.floating === true ? 1 : 0)
  );
}

function focusRecency(c: RawHyprlandClient): number {
  return c.focusHistoryID !== undefined && c.focusHistoryID >= 0
    ? c.focusHistoryID
    : Number.MAX_SAFE_INTEGER;
}

/**
 * Translates Hyprland's `j/clients`, `j/monitors`, and `j/activewindow` JSON payloads
 * into BokyBot's canonical `{ windows, displays, positionedDisplays }`, validated
 * through `parseWindowList` so all SEC-40 fail-closed invariants hold identically.
 */
export function parseHyprlandWindowList(
  clientsRaw: unknown,
  monitorsRaw: unknown,
  activeRaw: unknown,
): {
  windows: GuiWindow[];
  displays: GuiDisplay[];
  positionedDisplays: UmbrielDisplay[];
} | null {
  const rawClients = parseHyprlandRawClients(clientsRaw);
  if (rawClients === null) return null;

  const monitors = parseHyprlandMonitors(monitorsRaw);
  if (monitors === null) return null;

  const activeAddress = parseActiveWindowAddress(activeRaw);
  if (activeAddress === null) return null;

  const ordered = rawClients
    .map((c, index) => ({
      c,
      index,
      rank: hyprlandLayerRank(c, monitors.specialWorkspaceIds),
      recency: focusRecency(c),
    }))
    .sort(
      (a, b) => b.rank - a.rank || a.recency - b.recency || a.index - b.index,
    );

  const wireWindows = ordered.map(({ c }, position) => {
    const onActiveWorkspace =
      c.pinned === true || monitors.activeWorkspaceIds.has(c.workspace.id);
    const isVisible =
      c.mapped !== false &&
      c.hidden !== true &&
      c.visible !== false &&
      onActiveWorkspace;
    return {
      id: c.address,
      app: c.class !== "" ? c.class : (c.initialClass ?? ""),
      title: c.title !== "" ? c.title : (c.initialTitle ?? ""),
      ...(c.pid !== undefined && c.pid >= 0 ? { pid: c.pid } : {}),
      x: c.at[0],
      y: c.at[1],
      width: c.size[0],
      height: c.size[1],
      focused: activeAddress !== undefined && c.address === activeAddress,
      minimized: !isVisible,
      ...(c.fullscreen !== undefined
        ? { fullscreen: hyprlandFullscreenMode(c.fullscreen) === 2 }
        : {}),
      ...(c.floating !== undefined ? { floating: c.floating } : {}),
      stack: ordered.length - 1 - position,
    };
  });

  const wireDisplays = monitors.displays.map((d) => ({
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

  const cleanNames = new Map(parsed.displays.map((d) => [d.id, d.name]));
  const cleanPositioned: UmbrielDisplay[] = monitors.displays.map((d) => ({
    ...d,
    name: cleanNames.get(d.id) ?? d.name,
  }));

  return {
    windows: parsed.windows,
    displays: parsed.displays,
    positionedDisplays: cleanPositioned,
  };
}

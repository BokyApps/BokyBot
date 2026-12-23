/**
 * Pure state, tooltip, context-menu, URL validation, and self-update respawn-argument model
 * for the Windows System Tray node.
 *
 * Kept 100% free of Win32 FFI so every state transition, tooltip truncation, menu structure,
 * and respawn rule is deterministically unit-testable on Linux, macOS, and Windows.
 */

import type { NodeState } from "../node.ts";
import { isLoopbackHost, resolveHubUrl } from "../url.ts";

export type TrayConnectionState =
  | "connected"
  | "connecting"
  | "disconnected"
  | "needs_setup";

export const TRAY_CMD_STATUS = 1001;
export const TRAY_CMD_PAIR = 1002;
export const TRAY_CMD_OPEN_HUB = 1003;
export const TRAY_CMD_RESTART = 1004;
export const TRAY_CMD_AUTOSTART = 1005;
export const TRAY_CMD_VIEW_LOGS = 1006;
export const TRAY_CMD_QUIT = 1007;

export type TrayMenuItem =
  | { readonly kind: "separator" }
  | {
      readonly kind: "item";
      readonly id: number;
      readonly label: string;
      readonly disabled?: boolean;
      readonly checked?: boolean;
    };

export interface TraySnapshot {
  readonly state: TrayConnectionState;
  readonly deviceName?: string | undefined;
  readonly hubUrl?: string | undefined;
  readonly autoStartEnabled: boolean;
  readonly pairingInProgress?: boolean;
}

/** Max characters in `NOTIFYICONDATAW.szTip` excluding the trailing NUL terminator. */
export const MAX_TRAY_TOOLTIP_CHARS = 127;

/** Strips control characters so untrusted Hub/device names can never corrupt Win32 UI text. */
export function sanitizeTrayText(text: string, maxChars: number): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      continue;
    }
    if (out.length + ch.length > maxChars) break;
    out += ch;
  }
  return out.trim();
}

/** Maps a live `NodeState` to the four user-facing tray states. */
export function trayStateFromNode(state: NodeState): TrayConnectionState {
  switch (state) {
    case "ready":
      return "connected";
    case "connecting":
    case "handshaking":
      return "connecting";
    case "backoff":
    case "idle":
    case "stopping":
    case "stopped":
    case "failed":
      return "disconnected";
  }
}

const STATE_LABELS: Record<TrayConnectionState, string> = {
  connected: "Connected",
  connecting: "Connecting…",
  disconnected: "Disconnected",
  needs_setup: "Needs Setup",
};

/** Dynamic tooltip text shown when hovering over the Windows System Tray icon. */
export function formatTrayTooltip(
  state: TrayConnectionState,
  deviceName?: string,
): string {
  const base = `BokyBot Node · ${STATE_LABELS[state]}`;
  const cleanName = deviceName ? sanitizeTrayText(deviceName, 64) : "";
  if (!cleanName || state === "needs_setup") {
    return base.slice(0, MAX_TRAY_TOOLTIP_CHARS);
  }
  const combined = `${base} (${cleanName})`;
  return combined.length <= MAX_TRAY_TOOLTIP_CHARS
    ? combined
    : base.slice(0, MAX_TRAY_TOOLTIP_CHARS);
}

/** Disabled status header at the top of the right-click context menu. */
export function formatStatusHeader(
  state: TrayConnectionState,
  deviceName?: string,
): string {
  const label = STATE_LABELS[state];
  const cleanName = deviceName ? sanitizeTrayText(deviceName, 48) : "";
  if (!cleanName || state === "needs_setup") {
    return `BokyBot Node · ${label}`;
  }
  // Win32 AppendMenuW(MF_STRING) treats single '&' as an underline mnemonic.
  return `${label} · ${cleanName.replaceAll("&", "&&")}`;
}

/**
 * Normalizes a Hub address typed or pasted into the first-run Windows setup dialog:
 * strips duplicate `https://https://` prefixes, defaults bare hostnames to `https://`,
 * strips browser page paths/queries/fragments, and enforces INV-18 (`https:` or loopback `http:`).
 */
export function normalizeEnteredHubUrl(raw: string): string | undefined {
  let trimmed = raw.trim();
  if (!trimmed) return undefined;
  trimmed = trimmed.replace(/^https?:\/\/(https?:\/\/)/i, "$1");
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "wss:") {
      return hubWebUrl(`https://${parsed.host}`);
    }
    if (
      (parsed.protocol === "http:" || parsed.protocol === "ws:") &&
      isLoopbackHost(parsed.hostname)
    ) {
      return hubWebUrl(`http://${parsed.host}`);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Converts a Hub URL (`https://...` or `wss://.../ws/node`) to a browser-safe web UI origin.
 * Enforces INV-18: only `https:` or loopback `http:` are ever returned.
 */
export function hubWebUrl(hub: string | undefined): string | undefined {
  if (!hub) return undefined;
  try {
    const ws = resolveHubUrl(hub);
    const protocol = ws.protocol === "wss:" ? "https:" : "http:";
    if (protocol === "http:" && !isLoopbackHost(ws.hostname)) {
      return undefined;
    }
    return `${protocol}//${ws.host}`;
  } catch {
    return undefined;
  }
}

/** Builds the right-click popup menu layout for the current tray state. */
export function buildTrayMenuItems(snapshot: TraySnapshot): TrayMenuItem[] {
  const items: TrayMenuItem[] = [
    {
      kind: "item",
      id: TRAY_CMD_STATUS,
      label: formatStatusHeader(snapshot.state, snapshot.deviceName),
      disabled: true,
    },
    { kind: "separator" },
  ];

  if (snapshot.state === "needs_setup") {
    items.push({
      kind: "item",
      id: TRAY_CMD_PAIR,
      label: snapshot.pairingInProgress
        ? "Pairing in progress…"
        : "Pair with Hub…",
      disabled: snapshot.pairingInProgress === true,
    });
  }

  const webUrl = hubWebUrl(snapshot.hubUrl);
  items.push(
    {
      kind: "item",
      id: TRAY_CMD_OPEN_HUB,
      label: "Open BokyBot",
      disabled: webUrl === undefined,
    },
    {
      kind: "item",
      id: TRAY_CMD_RESTART,
      label: "Restart Node",
      disabled: snapshot.state === "needs_setup",
    },
    {
      kind: "item",
      id: TRAY_CMD_AUTOSTART,
      label: "Launch at login",
      checked: snapshot.autoStartEnabled,
    },
    {
      kind: "item",
      id: TRAY_CMD_VIEW_LOGS,
      label: "View Logs",
    },
    { kind: "separator" },
    {
      kind: "item",
      id: TRAY_CMD_QUIT,
      label: "Quit",
    },
  );

  return items;
}

/**
 * Computes the command-line arguments to pass when respawning the newly updated binary
 * after a remote self-update.
 *
 * - On non-Windows or non-tray runs: preserves `argv` as-is.
 * - On Windows tray runs: strips `--foreground`, ensures `--tray` and `--respawn` are set
 *   (so the new process waits briefly for the old mutex to release and stays in System Tray
 *   mode with zero console flash), while preserving `--hub` and `--home`.
 */
export function respawnArgsFor(
  argv: readonly string[],
  options: { platform: NodeJS.Platform; trayMode: boolean },
): string[] {
  if (options.platform !== "win32" || !options.trayMode) {
    return [...argv];
  }
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (i === 0 && arg === "run") {
      continue;
    }
    if (arg === "--token") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--token=")) {
      continue;
    }
    if (arg === "--foreground" || arg === "--tray" || arg === "--respawn") {
      continue;
    }
    out.push(arg);
  }
  out.push("--tray", "--respawn");
  return out;
}

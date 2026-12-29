/**
 * The page's half of the Tauri desktop shell bridge.
 *
 * The desktop shell (apps/desktop/src-tauri) injects `window.__BOKY_DESKTOP__`
 * and dispatches `bokybot:desktop-status` CustomEvents on `PageLoadEvent::Finished`
 * (and whenever local node status changes). Triggering actions navigates to the
 * custom `bokydesktop://action/<action>` URL intercepted by the native shell.
 *
 * Everything arriving from `__BOKY_DESKTOP__` or `bokybot:desktop-status` is
 * untrusted input and validated strictly before any component sees it. In a
 * plain browser, `useDesktopBridge()` always returns `null`.
 */
import {
  createContext,
  useContext,
  useMemo,
  useSyncExternalStore,
} from "react";

export const DESKTOP_STATUS_GLOBAL = "__BOKY_DESKTOP__";
export const DESKTOP_STATUS_EVENT = "bokybot:desktop-status";
export const DESKTOP_ACTION_SCHEME = "bokydesktop://action/";

export const DESKTOP_ACTIONS = [
  "node.install",
  "node.update",
  "node.restart",
  "node.uninstall",
  "desktop.openHubManager",
  "desktop.cancelLocalSetup",
] as const;

export type DesktopAction = (typeof DESKTOP_ACTIONS)[number];

export type DesktopNodeState =
  | "not_installed"
  | "installing"
  | "running"
  | "stopped"
  | "error";

export type DesktopServiceMode = "service" | "sidecar" | "none";
export type DesktopMode = "remote" | "local";

export interface DesktopNodeStatus {
  readonly state: DesktopNodeState;
  readonly version?: string;
  readonly deviceId?: string;
  readonly serviceMode: DesktopServiceMode;
  readonly error?: string;
}

export interface DesktopStatus {
  readonly version: string;
  readonly os: "linux" | "macos" | "windows";
  readonly arch: "x64" | "arm64";
  readonly mode: DesktopMode;
  readonly hubId: string;
  readonly hubOrigin: string;
  readonly node: DesktopNodeStatus;
}

export interface DesktopNativeWindow {
  __BOKY_DESKTOP__?: unknown;
}

export interface DesktopBridge {
  subscribe(listener: () => void): () => void;
  getSnapshot(): DesktopStatus | null;
  trigger(action: DesktopAction): boolean;
  destroy(): void;
}

export interface DesktopBridgeHandle {
  bridge: DesktopBridge;
  status: DesktopStatus;
  trigger: (action: DesktopAction) => boolean;
}

const VALID_OS = new Set<DesktopStatus["os"]>(["linux", "macos", "windows"]);
const VALID_ARCH = new Set<DesktopStatus["arch"]>(["x64", "arm64"]);
const VALID_MODE = new Set<DesktopMode>(["remote", "local"]);
const VALID_NODE_STATES = new Set<DesktopNodeState>([
  "not_installed",
  "installing",
  "running",
  "stopped",
  "error",
]);
const VALID_SERVICE_MODES = new Set<DesktopServiceMode>([
  "service",
  "sidecar",
  "none",
]);

const MAX_VERSION_LEN = 64;
const MAX_HUB_ID_LEN = 128;
const MAX_ORIGIN_LEN = 512;
const MAX_DEVICE_ID_LEN = 128;
const MAX_ERROR_LEN = 512;

const IPV4_LOOPBACK =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_MAPPED_LOOPBACK = /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/;
const WHITESPACE = /\s/;

function isControlCode(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

function hasControlChars(text: string): boolean {
  for (const ch of text) {
    if (isControlCode(ch.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

function stripControlChars(text: string): string {
  let out = "";
  for (const ch of text) {
    if (!isControlCode(ch.codePointAt(0) ?? 0)) out += ch;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "[::1]") return true;
  if (IPV4_LOOPBACK.test(lower)) return true;
  return IPV6_MAPPED_LOOPBACK.test(lower);
}

function parseHubOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > MAX_ORIGIN_LEN) return null;
  if (hasControlChars(raw) || WHITESPACE.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "") return null;
  if (url.pathname !== "/") return null;
  if (url.hostname.length === 0) return null;
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) {
    return url.origin;
  }
  return null;
}

function parseRequiredIdentifier(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  if (hasControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return null;
  return trimmed;
}

function parseOptionalCleanText(
  raw: unknown,
  maxLen: number,
): { ok: true; value?: string } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "string") return { ok: false };
  const cleaned = stripControlChars(raw).trim();
  if (cleaned.length === 0) return { ok: true };
  return { ok: true, value: cleaned.slice(0, maxLen) };
}

/**
 * Strictly parses and freezes an untrusted desktop status payload injected by
 * the native shell. Returns `null` if any required field is missing or invalid.
 */
export function parseDesktopStatus(raw: unknown): DesktopStatus | null {
  if (!isRecord(raw)) return null;

  const version = parseRequiredIdentifier(raw.version, MAX_VERSION_LEN);
  if (!version) return null;

  if (
    typeof raw.os !== "string" ||
    !VALID_OS.has(raw.os as DesktopStatus["os"])
  ) {
    return null;
  }
  const os = raw.os as DesktopStatus["os"];

  if (
    typeof raw.arch !== "string" ||
    !VALID_ARCH.has(raw.arch as DesktopStatus["arch"])
  ) {
    return null;
  }
  const arch = raw.arch as DesktopStatus["arch"];

  if (
    typeof raw.mode !== "string" ||
    !VALID_MODE.has(raw.mode as DesktopMode)
  ) {
    return null;
  }
  const mode = raw.mode as DesktopMode;

  const hubId = parseRequiredIdentifier(raw.hubId, MAX_HUB_ID_LEN);
  if (!hubId) return null;

  const hubOrigin = parseHubOrigin(raw.hubOrigin);
  if (!hubOrigin) return null;

  if (!isRecord(raw.node)) return null;
  const rawNode = raw.node;

  if (
    typeof rawNode.state !== "string" ||
    !VALID_NODE_STATES.has(rawNode.state as DesktopNodeState)
  ) {
    return null;
  }
  const state = rawNode.state as DesktopNodeState;

  if (
    typeof rawNode.serviceMode !== "string" ||
    !VALID_SERVICE_MODES.has(rawNode.serviceMode as DesktopServiceMode)
  ) {
    return null;
  }
  const serviceMode = rawNode.serviceMode as DesktopServiceMode;

  const nodeVersion = parseOptionalCleanText(rawNode.version, MAX_VERSION_LEN);
  if (!nodeVersion.ok) return null;

  const deviceId = parseOptionalCleanText(rawNode.deviceId, MAX_DEVICE_ID_LEN);
  if (!deviceId.ok) return null;

  const error = parseOptionalCleanText(rawNode.error, MAX_ERROR_LEN);
  if (!error.ok) return null;

  const node: DesktopNodeStatus = Object.freeze({
    state,
    serviceMode,
    ...(nodeVersion.value !== undefined ? { version: nodeVersion.value } : {}),
    ...(deviceId.value !== undefined ? { deviceId: deviceId.value } : {}),
    ...(error.value !== undefined ? { error: error.value } : {}),
  });

  return Object.freeze({
    version,
    os,
    arch,
    mode,
    hubId,
    hubOrigin,
    node,
  });
}

function isDesktopAction(value: unknown): value is DesktopAction {
  return (
    typeof value === "string" &&
    (DESKTOP_ACTIONS as readonly string[]).includes(value)
  );
}

function defaultNavigate(url: string): void {
  if (typeof window === "undefined") {
    throw new Error("window unavailable");
  }
  const loc = window.location;
  if (!loc || typeof loc.assign !== "function") {
    throw new Error("window.location.assign unavailable");
  }
  loc.assign(url);
}

/**
 * Triggers a validated native desktop action via the `bokydesktop://action/`
 * scheme. Unknown actions are rejected and return `false`.
 */
export function triggerDesktopAction(
  action: DesktopAction,
  navigate?: ((url: string) => void) | undefined,
): boolean {
  if (!isDesktopAction(action)) return false;
  const nav = navigate ?? defaultNavigate;
  try {
    nav(`${DESKTOP_ACTION_SCHEME}${action}`);
    return true;
  } catch {
    return false;
  }
}

function statusEqual(
  a: DesktopStatus | null,
  b: DesktopStatus | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.version === b.version &&
    a.os === b.os &&
    a.arch === b.arch &&
    a.mode === b.mode &&
    a.hubId === b.hubId &&
    a.hubOrigin === b.hubOrigin &&
    a.node.state === b.node.state &&
    a.node.version === b.node.version &&
    a.node.deviceId === b.node.deviceId &&
    a.node.serviceMode === b.node.serviceMode &&
    a.node.error === b.node.error
  );
}

function defaultTarget(): (EventTarget & DesktopNativeWindow) | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as unknown as EventTarget & DesktopNativeWindow);
}

/**
 * Creates a desktop bridge attached to `target`, reading any existing
 * `__BOKY_DESKTOP__` global and subscribing to live `bokybot:desktop-status`
 * updates (which the native shell may dispatch after React mounts).
 */
export function createDesktopBridge(
  target: (EventTarget & DesktopNativeWindow) | undefined = defaultTarget(),
  navigate?: ((url: string) => void) | undefined,
): DesktopBridge {
  let snapshot: DesktopStatus | null = null;
  try {
    snapshot = parseDesktopStatus(target?.[DESKTOP_STATUS_GLOBAL]);
  } catch {
    snapshot = null;
  }

  let destroyed = false;
  const listeners = new Set<() => void>();

  const onStatus = (event: Event) => {
    if (destroyed) return;
    const next = parseDesktopStatus((event as CustomEvent<unknown>).detail);
    if (!next || statusEqual(snapshot, next)) return;
    snapshot = next;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A failing subscriber must not break remaining subscribers.
      }
    }
  };

  if (target && typeof target.addEventListener === "function") {
    try {
      target.addEventListener(DESKTOP_STATUS_EVENT, onStatus);
    } catch {
      // Ignore hostile EventTarget implementations.
    }
  }

  return {
    subscribe(listener) {
      if (destroyed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    trigger(action) {
      if (destroyed) return false;
      return triggerDesktopAction(action, navigate);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      listeners.clear();
      if (target && typeof target.removeEventListener === "function") {
        try {
          target.removeEventListener(DESKTOP_STATUS_EVENT, onStatus);
        } catch {
          // Ignore teardown errors.
        }
      }
    },
  };
}

/**
 * Returns a `DesktopBridge` only when `window.__BOKY_DESKTOP__` is already
 * present and valid; otherwise returns `null`.
 */
export function detectDesktopBridge(
  target: (EventTarget & DesktopNativeWindow) | undefined = defaultTarget(),
  navigate?: ((url: string) => void) | undefined,
): DesktopBridge | null {
  let initial: DesktopStatus | null = null;
  try {
    initial = parseDesktopStatus(target?.[DESKTOP_STATUS_GLOBAL]);
  } catch {
    return null;
  }
  if (!initial) return null;
  return createDesktopBridge(target, navigate);
}

// ── React glue ───────────────────────────────────────────────────────────────

const DesktopBridgeContext = createContext<DesktopBridge | null>(null);
export const DesktopBridgeProvider = DesktopBridgeContext.Provider;

const noSubscribe = (): (() => void) => () => {};
const nullSnapshot = (): DesktopStatus | null => null;

/**
 * Returns the live desktop bridge handle, or `null` in a plain browser (either
 * when no provider exists or when the bridge has no valid desktop status).
 */
export function useDesktopBridge(): DesktopBridgeHandle | null {
  const bridge = useContext(DesktopBridgeContext);
  const snapshot = useSyncExternalStore(
    bridge?.subscribe ?? noSubscribe,
    bridge?.getSnapshot ?? nullSnapshot,
    bridge?.getSnapshot ?? nullSnapshot,
  );
  return useMemo(
    () =>
      bridge === null || snapshot === null
        ? null
        : {
            bridge,
            status: snapshot,
            trigger: (action: DesktopAction) => bridge.trigger(action),
          },
    [bridge, snapshot],
  );
}

/**
 * Computer use on Wayland (RA-11): the helper's backend for a GNOME or KDE session.
 *
 * Wayland gives a process no screenshots and no input injection, by design. The one
 * sanctioned path is the XDG desktop portals: `org.freedesktop.portal.Screenshot` for a
 * capture, and a `RemoteDesktop` + `ScreenCast` session for the pointer and the keyboard.
 * Each portal request answers asynchronously: the method returns a `Request` object and
 * the user's answer arrives later as a `Response(response, results)` signal, which is
 * also where the OS's own consent dialogs live. Our D-Bus client (RA-11a) resolves the
 * portal's well-known name before subscribing, so another connection cannot answer in
 * its place.
 *
 * The portals do **not** list windows, and SEC-40's deny-list needs one before every
 * screenshot or keystroke. That list comes from the compositor instead (RA-11b): a
 * shipped GNOME Shell extension, or a KWin script loaded for one report on Plasma 6.
 * With no source, every call is refused with `no_window_list` — never run against an
 * empty list, which would switch the guard off.
 *
 * One consent, not one per action: the RemoteDesktop session is created lazily, reused
 * while it lives, and its single-use restore token is rotated and saved after every
 * Start (`remote-desktop-token`, mode 0600 in the user's state directory). When the
 * session closes, the next pointer or key action asks again.
 *
 * Everything is injectable (the bus, the clock, the token, the files, the timeouts) so
 * the tests drive a fake portal and fake compositors without a desktop or dbus-daemon.
 */
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  type FileHandle,
  open as fsOpen,
  readFile as fsReadFile,
  rename as fsRename,
  unlink as fsUnlink,
  writeFile as fsWriteFile,
  lstat,
  mkdir,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeFrameLumaDigestFromRgba,
  downscalePng,
  downscaleRgba,
  encodePngRgba,
} from "../a11y/index.ts";
import type { AtspiClient } from "./atspi.ts";
import type { DBusConnection, DBusValue } from "./dbus.ts";
import { connectSessionBus, DBusError, Variant } from "./dbus.ts";
import { type GuiArrangeState, MAX_PNG_BYTES } from "./def.ts";
import { windowIsProtected } from "./guard.ts";
import type { GuiDisplay, GuiWindow } from "./helper.ts";
import {
  type A11yActRequest,
  type A11yTreeRequest,
  type BackendScreenshot,
  type BackendScreenshotOptions,
  createAtspiA11yProvider,
  type GuiBackend,
  GuiBackendError,
  type InputOptions,
  type KeyboardRequest,
  type MouseRequest,
  type RawWindowGeometry,
  type StrokeHooks,
  type StrokeRequest,
  type WindowListing,
} from "./helper-backend.ts";
import {
  focusHyprlandWindow,
  HYPRLAND_ADDRESS_RE,
  type HyprlandCommand,
  type HyprlandFocusWindow,
  type HyprlandFullscreen,
  type HyprlandQuery,
  type HyprlandSocketInfo,
  hyprlandFullscreen,
  hyprlandFullscreenMode,
  parseHyprlandRawClients,
  parseHyprlandWindowList,
  queryHyprlandSocket,
  resolveHyprlandSocket,
} from "./hyprland-windows.ts";
import { renderKwinScript } from "./kwin-script.ts";
import type { OverrideMonitor } from "./override.ts";
import {
  type PipeWireCaptureClient,
  PipeWireScreenCastCapture,
} from "./pipewire-capture.ts";
import {
  checkUmbrielSocket,
  focusUmbrielWindow,
  parseUmbrielRawWindows,
  parseUmbrielWindowList,
  queryUmbrielSocket,
  toggleUmbrielWindow,
  type UmbrielDisplay,
  type UmbrielFocusWindow,
  type UmbrielQuery,
  type UmbrielSocketInfo,
  type UmbrielToggleWindow,
  type UmbrielWindowAction,
  umbrielSocketPath,
} from "./umbriel-windows.ts";
import {
  type RawRgbaCapture,
  type WaylandCaptureClient,
  WaylandScreencopyCapture,
} from "./wayland-capture.ts";
import {
  WaylandVirtualInput,
  type WaylandVirtualInputClient,
} from "./wayland-input.ts";
import { parseWindowList } from "./window-list.ts";

const PORTAL_BUS = "org.freedesktop.portal.Desktop";
const PORTAL_PATH = "/org/freedesktop/portal/desktop";
const REQUEST_INTERFACE = "org.freedesktop.portal.Request";
const SESSION_INTERFACE = "org.freedesktop.portal.Session";
const SCREENSHOT_INTERFACE = "org.freedesktop.portal.Screenshot";
const REMOTE_DESKTOP_INTERFACE = "org.freedesktop.portal.RemoteDesktop";
const SCREEN_CAST_INTERFACE = "org.freedesktop.portal.ScreenCast";

const GNOME_BUS = "org.gnome.Shell";
const GNOME_PATH = "/rocks/myburgh/BokyBot/Windows";
const GNOME_INTERFACE = "rocks.myburgh.BokyBot.Windows";

const KWIN_BUS = "org.kde.KWin";
const KWIN_SCRIPTING_PATH = "/Scripting";
const KWIN_SCRIPTING_INTERFACE = "org.kde.kwin.Scripting";
const KWIN_SCRIPT_INTERFACE = "org.kde.kwin.Script";
const WINDOW_SINK_PATH = "/rocks/myburgh/BokyBot/WindowSink";
const WINDOW_SINK_INTERFACE = "rocks.myburgh.BokyBot.WindowSink";

const REMOTE_DESKTOP_SESSION_FILE = "remote-desktop-token";
const SCREENCAST_TOKEN_FILE = "screencast-token";
const FOCUS_SETTLE_TIMEOUT_MS = 400;
const FOCUS_POLL_INTERVAL_MS = 40;
/** Maximize/fullscreen can animate; geometry gets longer to settle than a plain focus. */
const ARRANGE_SETTLE_TIMEOUT_MS = 900;
/** A window spanning this much of its output in both axes already counts as maximized. */
const MAXIMIZED_SPAN_W = 0.9;
const MAXIMIZED_SPAN_H = 0.88;

/** The desktop whose window-list source this helper can read. */
export type DesktopKind = "gnome" | "kde" | "umbriel" | "hyprland" | "other";

/** Long enough for a person to read the OS's own consent prompt. */
const DEFAULT_SCREENSHOT_TIMEOUT_MS = 120_000;
const DEFAULT_START_TIMEOUT_MS = 120_000;
const DEFAULT_CALL_TIMEOUT_MS = 25_000;
/** KWin evaluates the script and reports within a frame; two seconds is generous. */
const DEFAULT_WINDOW_LIST_TIMEOUT_MS = 2_000;

/** The pointer buttons the RemoteDesktop portal takes, as evdev codes. */
const EVDEV_BUTTON: Record<"left" | "right" | "middle", number> = {
  left: 272,
  right: 273,
  middle: 274,
};

/** Keysyms the key names on the helper wire (def.ts's KEY_RE) map onto. */
const KEYSYMS: Record<string, number> = {
  return: 0xff0d,
  enter: 0xff0d,
  tab: 0xff09,
  escape: 0xff1b,
  esc: 0xff1b,
  backspace: 0xff08,
  delete: 0xffff,
  home: 0xff50,
  left: 0xff51,
  arrowleft: 0xff51,
  up: 0xff52,
  arrowup: 0xff52,
  right: 0xff53,
  arrowright: 0xff53,
  down: 0xff54,
  arrowdown: 0xff54,
  pageup: 0xff55,
  page_up: 0xff55,
  pagedown: 0xff56,
  page_down: 0xff56,
  end: 0xff57,
  insert: 0xff63,
  ctrl: 0xffe3,
  control: 0xffe3,
  control_l: 0xffe3,
  shift: 0xffe1,
  shift_l: 0xffe1,
  alt: 0xffe9,
  alt_l: 0xffe9,
  option: 0xffe9,
  super: 0xffeb,
  super_l: 0xffeb,
  win: 0xffeb,
  meta: 0xffeb,
  cmd: 0xffeb,
  command: 0xffeb,
  space: 0x20,
  period: 0x2e,
  comma: 0x2c,
  slash: 0x2f,
  backslash: 0x5c,
  minus: 0x2d,
  equal: 0x3d,
  semicolon: 0x3b,
  apostrophe: 0x27,
  grave: 0x60,
  bracketleft: 0x5b,
  bracketright: 0x5d,
};
for (let number = 1; number <= 12; number += 1) {
  KEYSYMS[`f${number}`] = 0xffbe + number - 1;
}
for (const char of "abcdefghijklmnopqrstuvwxyz0123456789") {
  KEYSYMS[char] = char.codePointAt(0) ?? 0;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Timeouts, all injectable. */
export interface WaylandTimeouts {
  callMs?: number;
  screenshotMs?: number;
  startMs?: number;
  windowListMs?: number;
}

/** A file's lstat answer, narrowed to what the screenshot check reads. */
export interface ScreenshotFileInfo {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  readonly dev: number;
  readonly ino: number;
  readonly uid: number;
  readonly size: number;
}

export interface WaylandBackendOptions {
  /** How the session bus is reached. Default: {@link connectSessionBus} with `env`. */
  connect?: () => Promise<DBusConnection>;
  /** Where the session variables come from. Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The desktop to read window lists from. Default: from `XDG_CURRENT_DESKTOP`. */
  desktop?: DesktopKind;
  /** Default: `node:fs/promises`. Injected so a test never touches the real ones. */
  readFile?: (path: string) => Promise<Uint8Array>;
  writeFile?: (path: string, data: Uint8Array, mode: number) => Promise<void>;
  rename?: (from: string, to: string) => Promise<void>;
  unlink?: (path: string) => Promise<void>;
  lstat?: (path: string) => Promise<ScreenshotFileInfo>;
  /**
   * Called after the screenshot's descriptor is opened and before its path is checked
   * again. A test swaps the path here to prove a replacement is never read or deleted.
   */
  afterScreenshotOpen?: (path: string) => Promise<void>;
  /** Default: `$XDG_STATE_HOME/bokybot`, else `~/.local/state/bokybot` (0700). */
  stateDir?: string;
  /** The uid a portal screenshot file must belong to. Default: this process's. */
  uid?: number | undefined;
  now?: () => number;
  /** One portal `handle_token`. Default: 32 hex characters. */
  randomToken?: () => string;
  timeouts?: WaylandTimeouts;
  /** Physical-override & kill-switch monitor latched on portal `Session.Closed`. */
  override?: OverrideMonitor;
  atspi?: AtspiClient;
  denyApps?: readonly string[];
  /** Injectable Umbriel IPC query (for tests without a real compositor socket). */
  umbrielQuery?: UmbrielQuery;
  /** Injectable Umbriel typed window-focus IPC action (for tests). */
  umbrielFocusWindow?: UmbrielFocusWindow;
  /** Injectable Umbriel typed maximize/fullscreen toggle (for tests). */
  umbrielToggleWindow?: UmbrielToggleWindow;
  /** Injectable Umbriel socket `lstat` check (for tests). */
  umbrielLstat?: (path: string) => Promise<UmbrielSocketInfo>;
  /** Injectable Hyprland IPC query (for tests without a real compositor socket). */
  hyprlandQuery?: HyprlandQuery;
  /** Injectable Hyprland typed focuswindow IPC action (for tests). */
  hyprlandFocusWindow?: HyprlandFocusWindow;
  /** Injectable Hyprland typed `dispatch fullscreen` action (for tests). */
  hyprlandFullscreen?: HyprlandFullscreen;
  /** Injectable Hyprland socket `lstat` check (for tests). */
  hyprlandLstat?: (path: string) => Promise<HyprlandSocketInfo>;
  /** Injectable Hyprland `$XDG_RUNTIME_DIR/hypr` readdir (for tests). */
  hyprlandReaddir?: (path: string) => Promise<string[]>;
  /** Injectable sleep for deterministic focus settle polling in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable Wayland virtual pointer/keyboard client (used on Umbriel/Hyprland when RemoteDesktop portal is absent). */
  virtualInput?: WaylandVirtualInputClient;
  /** Injectable Tier 1A native Wayland screencopy client (`null` disables Tier 1A). */
  screencopy?: WaylandCaptureClient | null;
  /** Injectable Tier 1B PipeWire ScreenCast client (`null` disables Tier 1B). */
  pipewire?: PipeWireCaptureClient | null;
}

interface PortalResponse {
  readonly response: number;
  readonly results: Map<DBusValue, DBusValue>;
}

interface PortalStream {
  readonly nodeId: number;
  /**
   * The stream's place in the portal's coordinate space. Plasma 6.0/6.1's portal omits
   * `position` from Start's streams, so a stream can be usable for the keyboard (which
   * needs no rectangle) and unusable for the pointer.
   */
  readonly x: number | undefined;
  readonly y: number | undefined;
  readonly width: number;
  readonly height: number;
}

/** A stream a pointer point can be mapped onto, so it has a position. */
interface PositionedPortalStream {
  readonly nodeId: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface PortalSession {
  readonly handle: string;
  readonly streams: readonly PositionedPortalStream[];
  /** Why pointer actions cannot be mapped, or `undefined` when they can. */
  readonly pointerRefusal: string | undefined;
  unsubscribe(): Promise<void>;
}

const emptyOptions = (): Map<DBusValue, DBusValue> =>
  new Map<DBusValue, DBusValue>();

/**
 * The `Request` object path for one portal call: the caller's unique name without the
 * leading `:`, every `.` turned into `_`, and the token the call carried.
 */
export function portalRequestPath(uniqueName: string, token: string): string {
  const sender = uniqueName.replace(/^:/, "").replace(/\./g, "_");
  return `/org/freedesktop/portal/desktop/request/${sender}/${token}`;
}

/** The desktop a session is on, from the environment's own name for it. */
export function detectDesktop(
  env: Readonly<Record<string, string | undefined>>,
): DesktopKind {
  const name = (
    env.XDG_CURRENT_DESKTOP ||
    env.XDG_SESSION_DESKTOP ||
    ""
  ).toLowerCase();
  if (name.includes("gnome")) return "gnome";
  if (name.includes("kde")) return "kde";
  if (name.includes("umbriel")) return "umbriel";
  if (name.includes("hyprland") || name.includes("omarchy")) return "hyprland";
  if (
    env.HYPRLAND_INSTANCE_SIGNATURE !== undefined &&
    env.HYPRLAND_INSTANCE_SIGNATURE !== ""
  ) {
    return "hyprland";
  }
  return "other";
}

/** A PNG's width and height, from a validated IHDR chunk. */
export function pngDimensions(
  png: Uint8Array,
): { width: number; height: number } | null {
  if (png.byteLength < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let index = 0; index < signature.length; index += 1) {
    if (png[index] !== signature[index]) return null;
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  // The first chunk must be IHDR: 13 bytes of header data, then the type.
  if (view.getUint32(8) !== 13) return null;
  if (view.getUint32(12) !== 0x49484452) return null;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

/** One `file://` URI's path, or `null` for any other scheme or a remote host. */
function fileUriPath(uri: string): string | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.protocol !== "file:") return null;
  if (url.host !== "" && url.host !== "localhost") return null;
  try {
    return fileURLToPath(url);
  } catch {
    return null;
  }
}

function variantValue(
  map: Map<DBusValue, DBusValue> | undefined,
  key: string,
): Variant | undefined {
  const value = map?.get(key);
  return value instanceof Variant ? value : undefined;
}

function stringResult(
  map: Map<DBusValue, DBusValue> | undefined,
  key: string,
): string | undefined {
  const value = variantValue(map, key);
  return value !== undefined && typeof value.value === "string"
    ? value.value
    : undefined;
}

/** A `session_handle` result, which the portal may type as `s` or as `o`. */
function handleResult(
  map: Map<DBusValue, DBusValue> | undefined,
  key: string,
): string | undefined {
  const value = variantValue(map, key);
  if (
    value === undefined ||
    (value.signature !== "s" && value.signature !== "o") ||
    typeof value.value !== "string" ||
    !value.value.startsWith("/")
  ) {
    return undefined;
  }
  return value.value;
}

/** The stream rectangles from a RemoteDesktop Start answer. */
function parseStreams(results: Map<DBusValue, DBusValue>): PortalStream[] {
  const value = variantValue(results, "streams");
  if (
    value === undefined ||
    value.signature !== "a(ua{sv})" ||
    !Array.isArray(value.value)
  ) {
    return [];
  }
  const streams: PortalStream[] = [];
  for (const entry of value.value) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [nodeId, properties] = entry;
    if (
      typeof nodeId !== "number" ||
      !Number.isInteger(nodeId) ||
      !(properties instanceof Map)
    ) {
      continue;
    }
    const position = properties.get("position");
    const size = properties.get("size");
    if (
      !(size instanceof Variant) ||
      size.signature !== "(ii)" ||
      !Array.isArray(size.value)
    ) {
      continue;
    }
    const [width, height] = size.value;
    if (
      typeof width !== "number" ||
      typeof height !== "number" ||
      width <= 0 ||
      height <= 0
    ) {
      continue;
    }
    // `position` is optional: xdg-desktop-portal-kde 6.0/6.1 reports size and
    // source_type only, and dropping such a stream made every action, keyboard
    // included, fail with `unsupported`.
    let x: number | undefined;
    let y: number | undefined;
    if (position instanceof Variant && position.signature === "(ii)") {
      if (Array.isArray(position.value)) {
        const [candidateX, candidateY] = position.value;
        if (typeof candidateX === "number" && typeof candidateY === "number") {
          x = candidateX;
          y = candidateY;
        }
      }
    }
    streams.push({ nodeId, x, y, width, height });
  }
  return streams;
}

/**
 * The streams the pointer can use, or why it cannot. A keyboard action needs no stream
 * at all, so a Start with none is still a working session for it. With one screen and no
 * position from the desktop there is no ambiguity: it is at (0, 0). With several, the
 * desktop did not say where each one is, and a global point cannot be attributed to a
 * monitor without guessing.
 */
function positionedStreams(streams: readonly PortalStream[]): {
  streams: PositionedPortalStream[];
  refusal: string | undefined;
} {
  if (streams.length === 0) {
    return {
      streams: [],
      refusal: "the desktop reported no screen stream",
    };
  }
  if (streams.length === 1) {
    const only = streams[0];
    if (only !== undefined) {
      return {
        streams: [
          {
            nodeId: only.nodeId,
            x: only.x ?? 0,
            y: only.y ?? 0,
            width: only.width,
            height: only.height,
          },
        ],
        refusal: undefined,
      };
    }
  }
  const positioned: PositionedPortalStream[] = [];
  for (const stream of streams) {
    if (stream.x === undefined || stream.y === undefined) {
      return {
        streams: [],
        refusal: "the desktop didn't say where each screen is",
      };
    }
    positioned.push({
      nodeId: stream.nodeId,
      x: stream.x,
      y: stream.y,
      width: stream.width,
      height: stream.height,
    });
  }
  return { streams: positioned, refusal: undefined };
}

/**
 * The stream a global point lands in, top-left first as the portal reported them.
 *
 * The portal's rectangles are in its logical coordinate space, while a screenshot from
 * the Screenshot portal is in physical pixels. On a scaled (fractional-scale) monitor the
 * two differ, so a coordinate read off a screenshot has to be verified against a live
 * desktop before this mapping is trusted; no offline test can prove it.
 */
function streamAt(
  streams: readonly PositionedPortalStream[],
  x: number,
  y: number,
): PositionedPortalStream | undefined {
  return streams.find(
    (stream) =>
      x >= stream.x &&
      x < stream.x + stream.width &&
      y >= stream.y &&
      y < stream.y + stream.height,
  );
}

/**
 * A keysym for one helper key name, or `undefined` when the name is not one this backend
 * knows. The names are the ones `X11Backend` hands to xdotool, so a call that works on
 * X11 works here.
 */
function keySym(name: string): number | undefined {
  const known = KEYSYMS[name];
  if (known !== undefined) return known;
  if (name.length === 1 && /^[a-z0-9]$/.test(name)) {
    return name.codePointAt(0);
  }
  return undefined;
}

/** Every keysym in a typed string, one per Unicode code point. */
function* textKeySyms(text: string): Generator<number> {
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (char === "\n" || char === "\r") {
      yield 0xff0d;
      continue;
    }
    if (char === "\t") {
      yield 0xff09;
      continue;
    }
    if (codePoint < 0x20) {
      throw new GuiBackendError(
        "unsupported",
        "the text contains a control character",
      );
    }
    if (
      (codePoint >= 0x20 && codePoint <= 0x7e) ||
      (codePoint >= 0xa0 && codePoint <= 0xff)
    ) {
      yield codePoint;
      continue;
    }
    yield 0x01000000 + codePoint;
  }
}

/** A promise bounded by a timer, rejected with the caller's own refusal. */
function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  makeError: () => GuiBackendError,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(makeError()), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function asBackendError(
  error: unknown,
  fallback: "no_backend" | "no_consent" | "unsupported",
): GuiBackendError {
  if (error instanceof GuiBackendError) return error;
  if (error instanceof DBusError) {
    const missing =
      error.name === "org.freedesktop.DBus.Error.ServiceUnknown" ||
      error.name === "org.freedesktop.DBus.Error.UnknownInterface" ||
      error.name === "org.freedesktop.DBus.Error.UnknownMethod" ||
      error.name === "org.freedesktop.DBus.Error.UnknownObject";
    if (missing) return new GuiBackendError("no_backend", error.name);
    return new GuiBackendError(fallback, error.name);
  }
  return new GuiBackendError(
    fallback,
    error instanceof Error ? error.name : "unknown",
  );
}

/**
 * The Wayland backend. One portal operation at a time: the pointer and keyboard are
 * shared state and two interleaved actions would be a bug, not a feature.
 */
export class WaylandBackend implements GuiBackend {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly desktopKind: DesktopKind;
  private readonly connect: () => Promise<DBusConnection>;
  private readonly readFileImpl: (path: string) => Promise<Uint8Array>;
  private readonly writeFileImpl: (
    path: string,
    data: Uint8Array,
    mode: number,
  ) => Promise<void>;
  private readonly renameImpl: (from: string, to: string) => Promise<void>;
  private readonly unlinkImpl: (path: string) => Promise<void>;
  private readonly lstatImpl: (path: string) => Promise<ScreenshotFileInfo>;
  private readonly afterScreenshotOpenImpl:
    | ((path: string) => Promise<void>)
    | undefined;
  private readonly stateDir: string;
  private readonly uid: number | undefined;
  private readonly nowImpl: () => number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly randomToken: () => string;
  private readonly timeouts: Required<WaylandTimeouts>;
  private readonly override: OverrideMonitor | undefined;
  private readonly denyApps: readonly string[];
  /** Wayland portals expose no physical pointer query; override relies on `Session.Closed` & `--panic`. */
  private readonly atspiA11y: ReturnType<typeof createAtspiA11yProvider>;
  private readonly umbrielQueryImpl: UmbrielQuery | undefined;
  private readonly umbrielFocusWindowImpl: UmbrielFocusWindow | undefined;
  private readonly umbrielToggleWindowImpl: UmbrielToggleWindow | undefined;
  private readonly umbrielLstatImpl:
    | ((path: string) => Promise<UmbrielSocketInfo>)
    | undefined;
  private readonly hyprlandQueryImpl: HyprlandQuery | undefined;
  private readonly hyprlandFocusWindowImpl: HyprlandFocusWindow | undefined;
  private readonly hyprlandFullscreenImpl: HyprlandFullscreen | undefined;
  private readonly hyprlandLstatImpl:
    | ((path: string) => Promise<HyprlandSocketInfo>)
    | undefined;
  private readonly hyprlandReaddirImpl:
    | ((path: string) => Promise<string[]>)
    | undefined;
  /** Most recent logical displays from `windows()`, used to align HiDPI portal screenshots. */
  private lastDisplays: GuiDisplay[] = [];
  private virtualInput: WaylandVirtualInputClient | undefined;
  private remoteDesktopUnavailable = false;
  private lastPositionedDisplays: readonly UmbrielDisplay[] | undefined;
  private screencopy: WaylandCaptureClient | null | undefined;
  private screencopyUnavailable = false;
  private pipewire: PipeWireCaptureClient | null | undefined;
  private readonly pipewireInjected: boolean;
  private pipewireUnavailable = false;

  private connectionPromise: Promise<DBusConnection> | undefined;
  private session: PortalSession | undefined;
  private stateDirPromise: Promise<string> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private pointerX = 0;
  private pointerY = 0;

  constructor(options: WaylandBackendOptions = {}) {
    this.env = options.env ?? process.env;
    this.desktopKind = options.desktop ?? detectDesktop(this.env);
    this.connect =
      options.connect ??
      (() => connectSessionBus({ env: this.env, unixFd: true }));
    this.readFileImpl = options.readFile ?? ((path) => fsReadFile(path));
    this.writeFileImpl =
      options.writeFile ??
      (async (path, data, mode) => {
        await fsWriteFile(path, data, { mode });
        // `mode` only applies when the file is created; a leftover must not stay open.
        await chmod(path, mode);
      });
    this.renameImpl = options.rename ?? fsRename;
    this.unlinkImpl = options.unlink ?? fsUnlink;
    this.lstatImpl = options.lstat ?? ((path) => lstat(path));
    this.afterScreenshotOpenImpl = options.afterScreenshotOpen;
    this.uid =
      options.uid !== undefined
        ? options.uid
        : typeof process.getuid === "function"
          ? process.getuid()
          : undefined;
    this.stateDir = options.stateDir ?? defaultStateDir(this.env);
    this.nowImpl = options.now ?? Date.now;
    this.sleepImpl = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.randomToken =
      options.randomToken ?? (() => randomBytes(16).toString("hex"));
    this.timeouts = {
      callMs: options.timeouts?.callMs ?? DEFAULT_CALL_TIMEOUT_MS,
      screenshotMs:
        options.timeouts?.screenshotMs ?? DEFAULT_SCREENSHOT_TIMEOUT_MS,
      startMs: options.timeouts?.startMs ?? DEFAULT_START_TIMEOUT_MS,
      windowListMs:
        options.timeouts?.windowListMs ?? DEFAULT_WINDOW_LIST_TIMEOUT_MS,
    };
    this.override = options.override;
    this.denyApps = options.denyApps ?? [];
    this.umbrielQueryImpl = options.umbrielQuery;
    this.umbrielFocusWindowImpl = options.umbrielFocusWindow;
    this.umbrielToggleWindowImpl = options.umbrielToggleWindow;
    this.umbrielLstatImpl = options.umbrielLstat;
    this.hyprlandQueryImpl = options.hyprlandQuery;
    this.hyprlandFocusWindowImpl = options.hyprlandFocusWindow;
    this.hyprlandFullscreenImpl = options.hyprlandFullscreen;
    this.hyprlandLstatImpl = options.hyprlandLstat;
    this.hyprlandReaddirImpl = options.hyprlandReaddir;
    this.virtualInput = options.virtualInput;
    this.screencopy = options.screencopy;
    this.pipewire = options.pipewire;
    this.pipewireInjected = options.pipewire !== undefined;
    this.atspiA11y = createAtspiA11yProvider({
      env: this.env,
      ...(options.atspi ? { client: options.atspi } : {}),
      ...(this.override ? { override: this.override } : {}),
      ...(options.denyApps ? { denyApps: options.denyApps } : {}),
    });
  }

  async screenshot(
    display?: string,
    options?: BackendScreenshotOptions,
  ): Promise<BackendScreenshot> {
    const nonInteractive = options?.nonInteractive === true;
    return this.serialize(async () => {
      let lastScreencopyError: unknown;
      let nativeAdvertised = this.screencopy?.hasNativeScreencopy === true;

      // Tier 1A: Native Wayland screencopy (ext-image-copy-capture-v1 / wlr-screencopy-unstable-v1).
      if (!this.screencopyUnavailable && this.screencopy !== null) {
        const sc = this.ensureScreencopy();
        try {
          const raw = await this.captureScreencopyWithPrimary(sc, display);
          if (this.lastDisplays.length === 0) {
            await this.populateDisplaysWithoutBusBestEffort();
          }
          return this.encodeNormalizedRgba(raw, display);
        } catch (error) {
          nativeAdvertised = sc.hasNativeScreencopy === true;
          if (
            error instanceof GuiBackendError &&
            (error.code === "display_not_found" ||
              error.code === "no_consent" ||
              error.code === "kill_switch" ||
              error.code === "user_intervened")
          ) {
            throw error;
          }
          if (error instanceof GuiBackendError && error.code === "no_backend") {
            const isTimeout = /timed?\s*out/i.test(error.detail);
            // Never permanently latch screencopyUnavailable on a single transient timeout
            // or when the compositor advertised native screencopy.
            if (!isTimeout && !nativeAdvertised) {
              this.screencopyUnavailable = true;
            }
          }
          lastScreencopyError = error;
          // Fall through to Tier 1B / Tier 1C only when allowed by the zero-popup policy.
        }
      }

      const hasSavedToken = await this.hasSavedScreenCastToken();
      const allowPipeWire = this.shouldUsePipeWire({
        nonInteractive,
        nativeAdvertised,
        hasSavedToken,
      });

      if (
        !allowPipeWire &&
        (nonInteractive || (nativeAdvertised && this.session === undefined))
      ) {
        if (lastScreencopyError instanceof GuiBackendError) {
          throw lastScreencopyError;
        }
        throw new GuiBackendError(
          "no_backend",
          nonInteractive
            ? "non-interactive preview capture unavailable without portal prompt"
            : "native Wayland screencopy failed",
        );
      }

      // Tier 1B (PipeWire ScreenCast) -> Tier 1C (portal Screenshot fallback).
      return this.withConnection(async (connection) => {
        if (allowPipeWire) {
          const pw = this.ensurePipeWire();
          if (pw.isAvailable()) {
            try {
              const raw = await pw.capture({
                connection,
                ...(this.session !== undefined
                  ? {
                      existingSession: {
                        handle: this.session.handle,
                        streams: this.session.streams,
                      },
                    }
                  : {}),
                ...(display !== undefined ? { display } : {}),
              });
              if (this.lastDisplays.length === 0) {
                await this.populateDisplaysBestEffort(connection);
              }
              return this.encodeNormalizedRgba(raw, display);
            } catch (error) {
              if (
                error instanceof GuiBackendError &&
                (error.code === "display_not_found" ||
                  error.code === "no_consent" ||
                  error.code === "kill_switch" ||
                  error.code === "user_intervened")
              ) {
                throw error;
              }
              if (
                error instanceof GuiBackendError &&
                error.code === "no_backend"
              ) {
                this.pipewireUnavailable = true;
              }
              // Fall through to Tier 1C portal Screenshot only when interactive.
            }
          } else {
            this.pipewireUnavailable = true;
          }
        }

        if (nonInteractive) {
          throw new GuiBackendError(
            "no_backend",
            "non-interactive preview skipped interactive portal Screenshot",
          );
        }

        try {
          return await this.takeScreenshot(connection, display);
        } catch (error) {
          throw asBackendError(error, "unsupported");
        }
      });
    });
  }

  private async captureScreencopyWithPrimary(
    sc: WaylandCaptureClient,
    display: string | undefined,
  ): Promise<RawRgbaCapture> {
    if (display !== undefined) {
      return await sc.capture(display);
    }
    if (this.lastDisplays.length > 1) {
      const primary = this.lastDisplays.find((d) => d.primary);
      if (primary !== undefined) {
        try {
          return await sc.capture(primary.id);
        } catch (error) {
          if (
            error instanceof GuiBackendError &&
            error.code === "display_not_found"
          ) {
            return await sc.capture(undefined);
          }
          throw error;
        }
      }
    }
    return await sc.capture(undefined);
  }

  private shouldUsePipeWire(ctx: {
    nonInteractive: boolean;
    nativeAdvertised: boolean;
    hasSavedToken: boolean;
  }): boolean {
    if (this.pipewireUnavailable || this.pipewire === null) return false;
    // Active RemoteDesktop session already has consent & streams (zero popup).
    if (this.session !== undefined) return true;
    // If native screencopy was advertised by the compositor, NEVER invoke interactive PipeWire.
    if (ctx.nativeAdvertised) return false;
    // Live preview ticks MUST NEVER open an interactive portal consent dialog.
    if (ctx.nonInteractive) {
      return ctx.hasSavedToken;
    }
    if (this.pipewireInjected) return true;
    // On Umbriel/Hyprland, never open interactive PipeWire ScreenCast without a saved token.
    if (this.desktopKind === "umbriel" || this.desktopKind === "hyprland") {
      return ctx.hasSavedToken;
    }
    return this.desktopKind === "gnome" || this.desktopKind === "kde";
  }

  private async hasSavedScreenCastToken(): Promise<boolean> {
    try {
      const bytes = await this.readFileImpl(
        join(this.stateDir, SCREENCAST_TOKEN_FILE),
      );
      const token = decoder.decode(bytes).trim();
      return token.length > 0 && token.length <= 256;
    } catch {
      return false;
    }
  }

  private ensureScreencopy(): WaylandCaptureClient {
    this.screencopy ??= new WaylandScreencopyCapture({
      env: this.env,
      timeoutMs: Math.min(this.timeouts.callMs, 5_000),
    });
    return this.screencopy;
  }

  private ensurePipeWire(): PipeWireCaptureClient {
    this.pipewire ??= new PipeWireScreenCastCapture({
      env: this.env,
      stateDir: this.stateDir,
      ...(this.override !== undefined ? { override: this.override } : {}),
      randomToken: this.randomToken,
      readFile: this.readFileImpl,
      writeFile: this.writeFileImpl,
      rename: this.renameImpl,
      callTimeoutMs: this.timeouts.callMs,
      startTimeoutMs: this.timeouts.startMs,
    });
    return this.pipewire;
  }

  private async populateDisplaysWithoutBusBestEffort(): Promise<void> {
    try {
      if (this.desktopKind === "umbriel") {
        this.lastDisplays = (await this.umbrielWindows()).displays;
      } else if (this.desktopKind === "hyprland") {
        this.lastDisplays = (await this.hyprlandWindows()).displays;
      } else if (this.desktopKind === "gnome" || this.desktopKind === "kde") {
        const conn = await this.connection();
        await this.populateDisplaysBestEffort(conn);
      }
    } catch {
      // Best effort: screenshot still succeeds if display listing is unavailable.
    }
  }

  /**
   * Scales raw RGBA directly to logical display coordinates (preserving cold-start HiDPI
   * scaling without an extra PNG decode round-trip) and encodes a compact RGB PNG.
   */
  private encodeNormalizedRgba(
    raw: RawRgbaCapture,
    requestedDisplay: string | undefined,
  ): BackendScreenshot {
    const effectiveDisplay = requestedDisplay ?? raw.display;
    const target = this.logicalTargetFor(
      { width: raw.width, height: raw.height },
      effectiveDisplay,
      requestedDisplay,
    );
    let rgba = raw.rgba;
    let width = raw.width;
    let height = raw.height;
    let png: Uint8Array;
    let lumaDigest: Uint8Array | undefined;
    try {
      if (target !== undefined) {
        const scaled = downscaleRgba(
          rgba,
          width,
          height,
          target.width,
          target.height,
        );
        rgba.fill(0);
        rgba = scaled;
        width = target.width;
        height = target.height;
      }
      png = encodePngRgba(width, height, rgba, { level: 2, rgb: true });
      if (png.byteLength > MAX_PNG_BYTES && width > 1280) {
        const fittedW = 1280;
        const fittedH = Math.max(1, Math.round((height * fittedW) / width));
        const scaled = downscaleRgba(rgba, width, height, fittedW, fittedH);
        rgba.fill(0);
        rgba = scaled;
        width = fittedW;
        height = fittedH;
        png = encodePngRgba(width, height, rgba, { level: 2, rgb: true });
      }
      // Digest from the pixels we already hold, so the frame buffer never inflates this
      // PNG again just to diff it.
      lumaDigest = computeFrameLumaDigestFromRgba(rgba, width, height);
    } finally {
      rgba.fill(0);
      raw.rgba.fill(0);
    }
    if (png.byteLength > MAX_PNG_BYTES) {
      lumaDigest?.fill(0);
      throw new GuiBackendError("unsupported", "the screenshot is too large");
    }
    return {
      png,
      width,
      height,
      ...(effectiveDisplay !== undefined ? { display: effectiveDisplay } : {}),
      ...(lumaDigest !== undefined ? { lumaDigest } : {}),
    };
  }

  private supportsVirtualInputFallback(): boolean {
    return this.desktopKind === "umbriel" || this.desktopKind === "hyprland";
  }

  async mouse(
    request: MouseRequest,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }> {
    return this.serialize(async () => {
      if (
        this.supportsVirtualInputFallback() &&
        this.remoteDesktopUnavailable
      ) {
        return await this.doVirtualMouse(request, options);
      }
      try {
        return await this.withConnection((connection) =>
          this.doMouse(connection, request),
        );
      } catch (error) {
        this.dropSessionOnFailure(error);
        const mapped = asBackendError(error, "no_consent");
        if (
          this.supportsVirtualInputFallback() &&
          mapped.code === "no_backend"
        ) {
          this.remoteDesktopUnavailable = true;
          return await this.doVirtualMouse(request, options);
        }
        throw mapped;
      }
    });
  }

  async keyboard(
    request: KeyboardRequest,
    _options?: InputOptions,
  ): Promise<void> {
    return this.serialize(async () => {
      if (
        this.supportsVirtualInputFallback() &&
        this.remoteDesktopUnavailable
      ) {
        await this.doVirtualKeyboard(request);
        return;
      }
      try {
        await this.withConnection((connection) =>
          this.doKeyboard(connection, request),
        );
      } catch (error) {
        this.dropSessionOnFailure(error);
        const mapped = asBackendError(error, "no_consent");
        if (
          this.supportsVirtualInputFallback() &&
          mapped.code === "no_backend"
        ) {
          this.remoteDesktopUnavailable = true;
          await this.doVirtualKeyboard(request);
          return;
        }
        throw mapped;
      }
    });
  }

  async windows(): Promise<{ displays: GuiDisplay[]; windows: GuiWindow[] }> {
    return this.serialize(() => this.listWindowsNow());
  }

  /** The window list, without taking the backend queue (callers already hold it). */
  private async listWindowsNow(): Promise<WindowListing> {
    if (this.desktopKind === "umbriel" || this.desktopKind === "hyprland") {
      try {
        const listed =
          this.desktopKind === "umbriel"
            ? await this.umbrielWindows()
            : await this.hyprlandWindows();
        this.lastDisplays = listed.displays;
        return { displays: listed.displays, windows: listed.windows };
      } catch (error) {
        throw error instanceof GuiBackendError &&
          error.code === "no_window_list"
          ? error
          : new GuiBackendError("no_window_list", "no window list");
      }
    }
    return this.withConnection(async (connection) => {
      try {
        if (this.desktopKind === "gnome") {
          const listed = await this.gnomeWindows(connection);
          this.lastDisplays = listed.displays;
          return listed;
        }
        if (this.desktopKind === "kde") {
          const listed = await this.kdeWindows(connection);
          this.lastDisplays = listed.displays;
          return listed;
        }
        throw new GuiBackendError(
          "no_window_list",
          "this desktop has no window-list source",
        );
      } catch (error) {
        throw asBackendError(error, "unsupported");
      }
    }).catch((error: unknown) => {
      // Every way out of a window list is a refusal, never an empty list: the
      // deny-list reads this list, and an empty one would switch it off.
      throw error instanceof GuiBackendError
        ? error
        : new GuiBackendError("no_window_list", "no window list");
    });
  }

  async focusWindow(
    windowId: string,
    extraDenyApps: readonly string[] = [],
  ): Promise<GuiWindow> {
    return this.serialize(() => this.focusWindowNow(windowId, extraDenyApps));
  }

  /** `focusWindow` without taking the backend queue (callers already hold it). */
  private async focusWindowNow(
    windowId: string,
    extraDenyApps: readonly string[],
  ): Promise<GuiWindow> {
    {
      const checkOv = () => {
        const ov = this.override?.check();
        if (ov !== undefined && !ov.ok) {
          throw new GuiBackendError(ov.code, "override active");
        }
      };
      checkOv();
      const deny =
        extraDenyApps.length > 0
          ? [...this.denyApps, ...extraDenyApps]
          : this.denyApps;

      if (this.desktopKind === "umbriel") {
        // Fetch fresh RAW compositor window list BEFORE any off-screen filtering.
        const windowsRaw = await this.queryUmbriel("windows");
        const rawWindows = parseUmbrielRawWindows(windowsRaw);
        if (rawWindows === null) {
          throw new GuiBackendError(
            "no_window_list",
            "Umbriel's raw window list did not parse",
          );
        }
        const matches = rawWindows.filter((w) => w.id === windowId);
        if (matches.length === 0) {
          throw new GuiBackendError("window_not_found", "window not found");
        }
        if (matches.length > 1) {
          throw new GuiBackendError("unsupported", "duplicate window id");
        }
        const targetRaw = matches[0];
        if (
          targetRaw === undefined ||
          windowIsProtected(
            { app: targetRaw.app_id, title: targetRaw.title },
            deny,
          )
        ) {
          throw new GuiBackendError(
            "gui_protected_app",
            "target window is protected",
          );
        }
        await this.doUmbrielFocusWindow(windowId);
      } else if (this.desktopKind === "hyprland") {
        if (!HYPRLAND_ADDRESS_RE.test(windowId)) {
          throw new GuiBackendError(
            "unsupported",
            "invalid Hyprland window address",
          );
        }
        const socketPath =
          this.hyprlandQueryImpl !== undefined &&
          this.hyprlandFocusWindowImpl !== undefined
            ? null
            : await resolveHyprlandSocket(this.env, this.uid, {
                ...(this.hyprlandLstatImpl !== undefined
                  ? { lstat: this.hyprlandLstatImpl }
                  : {}),
                ...(this.hyprlandReaddirImpl !== undefined
                  ? { readdir: this.hyprlandReaddirImpl }
                  : {}),
              });
        if (
          (this.hyprlandQueryImpl === undefined ||
            this.hyprlandFocusWindowImpl === undefined) &&
          socketPath === null
        ) {
          throw new GuiBackendError(
            "no_window_list",
            "Hyprland IPC socket is missing or not owned by this user",
          );
        }
        const clientsRaw = await this.queryHyprland(socketPath, "j/clients");
        const rawClients = parseHyprlandRawClients(clientsRaw);
        if (rawClients === null) {
          throw new GuiBackendError(
            "no_window_list",
            "Hyprland's raw client list did not parse",
          );
        }
        const matches = rawClients.filter((c) => c.address === windowId);
        if (matches.length === 0) {
          throw new GuiBackendError("window_not_found", "window not found");
        }
        if (matches.length > 1) {
          throw new GuiBackendError("unsupported", "duplicate window id");
        }
        const targetRaw = matches[0];
        if (
          targetRaw === undefined ||
          windowIsProtected(
            {
              app:
                targetRaw.class !== ""
                  ? targetRaw.class
                  : (targetRaw.initialClass ?? ""),
              title:
                targetRaw.title !== ""
                  ? targetRaw.title
                  : (targetRaw.initialTitle ?? ""),
            },
            deny,
          )
        ) {
          throw new GuiBackendError(
            "gui_protected_app",
            "target window is protected",
          );
        }
        if (this.hyprlandFocusWindowImpl !== undefined) {
          await this.hyprlandFocusWindowImpl(
            windowId,
            this.timeouts.windowListMs,
          );
        } else if (socketPath !== null) {
          await focusHyprlandWindow(
            socketPath,
            windowId,
            this.timeouts.windowListMs,
          );
        } else {
          throw new GuiBackendError(
            "no_window_list",
            "Hyprland IPC socket unavailable",
          );
        }
      } else {
        throw new GuiBackendError(
          "unsupported",
          "window focus is not supported on this Wayland compositor",
        );
      }

      // Poll until focused and geometry stabilizes across 2 consecutive reads (~400ms),
      // re-checking for protected windows (scrolling a tiling WM can reveal one!).
      return await this.settleCompositorWindow(
        windowId,
        deny,
        FOCUS_SETTLE_TIMEOUT_MS,
      );
    }
  }

  /**
   * Polls the compositor list until `windowId` is focused with the same geometry on two
   * reads, re-checking SEC-40 on every read; the last seen target after the deadline.
   */
  private async settleCompositorWindow(
    windowId: string,
    deny: readonly string[],
    timeoutMs: number,
  ): Promise<GuiWindow> {
    const checkOv = () => {
      const ov = this.override?.check();
      if (ov !== undefined && !ov.ok) {
        throw new GuiBackendError(ov.code, "override active");
      }
    };
    {
      const deadline = this.nowImpl() + timeoutMs;
      let prevGeom: string | undefined;
      let stableReads = 0;
      let lastTarget: GuiWindow | undefined;

      while (true) {
        checkOv();
        const listed =
          this.desktopKind === "umbriel"
            ? await this.umbrielWindows()
            : await this.hyprlandWindows();
        this.lastDisplays = listed.displays;
        const visible = listed.windows.filter((w) => !w.minimized);
        if (visible.some((w) => windowIsProtected(w, deny))) {
          throw new GuiBackendError(
            "gui_protected_app",
            "protected window revealed after focus",
          );
        }
        const target = listed.windows.find((w) => w.id === windowId);
        if (target !== undefined) {
          if (windowIsProtected(target, deny)) {
            throw new GuiBackendError(
              "gui_protected_app",
              "target window is protected",
            );
          }
          lastTarget = target;
        }
        if (
          target !== undefined &&
          target.focused === true &&
          !target.minimized
        ) {
          const geom = `${target.x},${target.y},${target.width},${target.height}`;
          if (geom === prevGeom) {
            stableReads += 1;
          } else {
            prevGeom = geom;
            stableReads = 1;
          }
          if (stableReads >= 2) {
            return target;
          }
        } else {
          prevGeom = undefined;
          stableReads = 0;
        }
        const remaining = deadline - this.nowImpl();
        if (remaining <= 0) break;
        await this.sleepImpl(Math.min(FOCUS_POLL_INTERVAL_MS, remaining));
      }

      if (lastTarget !== undefined) {
        return lastTarget;
      }
      throw new GuiBackendError("window_not_found", "window not found");
    }
  }

  // ── gui_batch: strokes, canonical geometry, raw boxes ───────────────────────

  /**
   * A polyline with the button held: the virtual pointer on Umbriel/Hyprland (no portal),
   * the RemoteDesktop portal elsewhere. The button is released in `finally` either way.
   */
  async stroke(
    request: StrokeRequest,
    hooks?: StrokeHooks,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }> {
    return this.serialize(async () => {
      const ov = this.override?.check();
      if (ov !== undefined && !ov.ok) {
        throw new GuiBackendError(ov.code, "override active");
      }
      const list = () => this.listWindowsNow();
      // A refusal thrown by the caller's hooks (a batch stop) is the caller's answer, not
      // a portal failure: it must neither drop the session nor be relabelled no_consent.
      let hookError: unknown;
      const guarded: StrokeHooks | undefined =
        hooks === undefined
          ? undefined
          : {
              beforePoint: async (x, y, index, listWindows) => {
                try {
                  await hooks.beforePoint?.(x, y, index, listWindows);
                } catch (error) {
                  hookError = error;
                  throw error;
                }
              },
              afterPoint: (x, y, index) => hooks.afterPoint?.(x, y, index),
            };
      const boundHooks =
        guarded === undefined ? undefined : { hooks: guarded, list };
      if (
        this.supportsVirtualInputFallback() &&
        this.remoteDesktopUnavailable
      ) {
        return await this.doVirtualStroke(request, boundHooks, options);
      }
      let started = false;
      try {
        return await this.withConnection((connection) =>
          this.doPortalStroke(connection, request, boundHooks, () => {
            started = true;
          }),
        );
      } catch (error) {
        if (hookError !== undefined && error === hookError) throw error;
        if (error instanceof GuiBackendError && started) throw error;
        this.dropSessionOnFailure(error);
        const mapped = asBackendError(error, "no_consent");
        if (
          !started &&
          this.supportsVirtualInputFallback() &&
          mapped.code === "no_backend"
        ) {
          this.remoteDesktopUnavailable = true;
          return await this.doVirtualStroke(request, boundHooks, options);
        }
        throw mapped;
      }
    });
  }

  private async doPortalStroke(
    connection: DBusConnection,
    request: StrokeRequest,
    bound:
      | { hooks: StrokeHooks; list: () => Promise<WindowListing> }
      | undefined,
    onStart: () => void,
  ): Promise<{ x: number; y: number }> {
    const session = await this.ensureSession(connection);
    if (session.pointerRefusal !== undefined) {
      throw new GuiBackendError("unsupported", session.pointerRefusal);
    }
    const first = request.points[0];
    if (first === undefined) {
      throw new GuiBackendError("unsupported", "empty stroke");
    }
    for (const p of request.points) {
      if (streamAt(session.streams, p.x, p.y) === undefined) {
        throw new GuiBackendError(
          "out_of_bounds",
          "a stroke point is outside every screen",
        );
      }
    }
    const button = EVDEV_BUTTON[request.button];
    await bound?.hooks.beforePoint?.(first.x, first.y, 0, bound.list);
    onStart();
    await this.notifyPointerMotion(connection, session, first.x, first.y);
    bound?.hooks.afterPoint?.(first.x, first.y, 0);
    try {
      // Pressed inside the `try`: a press that errors after landing is still released.
      await this.notifyButton(connection, session, button, 1);
      for (let i = 1; i < request.points.length; i += 1) {
        const p = request.points[i];
        if (p === undefined) continue;
        await bound?.hooks.beforePoint?.(p.x, p.y, i, bound.list);
        if (request.stepMs > 0) await this.sleepImpl(request.stepMs);
        await this.notifyPointerMotion(connection, session, p.x, p.y);
        bound?.hooks.afterPoint?.(p.x, p.y, i);
      }
    } finally {
      // A failed stroke must not leave the button held down.
      await this.notifyButton(connection, session, button, 0).catch(() => {});
    }
    return { x: this.pointerX, y: this.pointerY };
  }

  private async doVirtualStroke(
    request: StrokeRequest,
    bound:
      | { hooks: StrokeHooks; list: () => Promise<WindowListing> }
      | undefined,
    options: InputOptions | undefined,
  ): Promise<{ x: number; y: number }> {
    let displays = this.lastPositionedDisplays;
    if (displays === undefined || displays.length === 0) {
      const listed =
        this.desktopKind === "umbriel"
          ? await this.umbrielWindows()
          : await this.hyprlandWindows();
      displays = listed.positionedDisplays;
    }
    const client = this.getVirtualInput();
    if (client.stroke === undefined) {
      throw new GuiBackendError("unsupported", "virtual stroke unavailable");
    }
    const pos = await client.stroke(
      request,
      displays,
      bound === undefined
        ? undefined
        : {
            beforePoint: (x, y, index) =>
              bound.hooks.beforePoint?.(x, y, index, bound.list) ??
              Promise.resolve(),
            afterPoint: (x, y, index) => {
              this.override?.recordBotPointer(x, y);
              bound.hooks.afterPoint?.(x, y, index);
            },
          },
      options,
    );
    this.pointerX = pos.x;
    this.pointerY = pos.y;
    this.override?.recordBotPointer(pos.x, pos.y);
    return pos;
  }

  /** Raw (unclipped) compositor boxes for window-relative batch coordinates. */
  async rawWindows(): Promise<RawWindowGeometry[]> {
    return this.serialize(async () => {
      if (this.desktopKind === "umbriel") {
        const raw = parseUmbrielRawWindows(await this.queryUmbriel("windows"));
        if (raw === null) {
          throw new GuiBackendError("no_window_list", "raw list did not parse");
        }
        return raw.map((w) => ({
          id: w.id,
          x: w.x,
          y: w.y,
          width: w.w,
          height: w.h,
          minimized:
            w.minimized === true ||
            w.tab_hidden === true ||
            w.visible === false,
          ...(w.fullscreen !== undefined ? { fullscreen: w.fullscreen } : {}),
          ...(w.floating !== undefined ? { floating: w.floating } : {}),
        }));
      }
      if (this.desktopKind === "hyprland") {
        const socketPath = await this.hyprlandSocketForQuery();
        const raw = parseHyprlandRawClients(
          await this.queryHyprland(socketPath, "j/clients"),
        );
        if (raw === null) {
          throw new GuiBackendError("no_window_list", "raw list did not parse");
        }
        return raw.map((c) => ({
          id: c.address,
          x: c.at[0],
          y: c.at[1],
          width: c.size[0],
          height: c.size[1],
          minimized: c.mapped === false || c.hidden === true,
          fullscreen: hyprlandFullscreenMode(c.fullscreen) === 2,
          ...(c.floating !== undefined ? { floating: c.floating } : {}),
        }));
      }
      throw new GuiBackendError(
        "unsupported",
        "raw window geometry is not available on this compositor",
      );
    });
  }

  private async hyprlandSocketForQuery(): Promise<string | null> {
    if (this.hyprlandQueryImpl !== undefined) return null;
    const socketPath = await resolveHyprlandSocket(this.env, this.uid, {
      ...(this.hyprlandLstatImpl !== undefined
        ? { lstat: this.hyprlandLstatImpl }
        : {}),
      ...(this.hyprlandReaddirImpl !== undefined
        ? { readdir: this.hyprlandReaddirImpl }
        : {}),
    });
    if (socketPath === null) {
      throw new GuiBackendError(
        "no_window_list",
        "Hyprland IPC socket is missing or not owned by this user",
      );
    }
    return socketPath;
  }

  /**
   * Canonical geometry, idempotent: focus the target (refusing protected windows), read its
   * current state and output, and only toggle what differs. Umbriel's and Hyprland's IPC
   * toggles act on the focused window, so the focus is re-verified right before each one.
   */
  async arrangeWindow(
    windowId: string,
    state: GuiArrangeState,
    extraDenyApps: readonly string[] = [],
  ): Promise<GuiWindow> {
    return this.serialize(async () => {
      if (this.desktopKind !== "umbriel" && this.desktopKind !== "hyprland") {
        throw new GuiBackendError(
          "unsupported",
          "window arrange is not supported on this Wayland compositor",
        );
      }
      const deny =
        extraDenyApps.length > 0
          ? [...this.denyApps, ...extraDenyApps]
          : this.denyApps;
      await this.focusWindowNow(windowId, extraDenyApps);

      if (state === "fullscreen") {
        const cur = await this.arrangeState(windowId, deny);
        if (cur.mode === 1 && this.desktopKind === "hyprland") {
          // Hyprland's maximize and fullscreen are separate toggles: leave maximize first.
          await this.toggleGeometry(windowId, deny, "maximize");
          const again = await this.arrangeState(windowId, deny);
          if (again.mode !== 2) {
            await this.toggleGeometry(windowId, deny, "fullscreen");
          }
        } else if (cur.mode !== 2) {
          await this.toggleGeometry(windowId, deny, "fullscreen");
        }
      } else {
        let cur = await this.arrangeState(windowId, deny);
        if (cur.mode === 2) {
          await this.toggleGeometry(windowId, deny, "fullscreen");
          cur = await this.settledArrangeState(windowId, deny);
        }
        const spans =
          cur.spanW >= MAXIMIZED_SPAN_W && cur.spanH >= MAXIMIZED_SPAN_H;
        if (!spans && cur.mode !== 1) {
          await this.toggleGeometry(windowId, deny, "maximize");
        }
      }
      const settled = await this.settleCompositorWindow(
        windowId,
        deny,
        ARRANGE_SETTLE_TIMEOUT_MS,
      );
      const finalState = await this.arrangeState(windowId, deny);
      return { ...settled, fullscreen: finalState.mode === 2 };
    });
  }

  /** Reads the state after a toggle once the geometry stopped moving. */
  private async settledArrangeState(
    windowId: string,
    deny: readonly string[],
  ): Promise<{ mode: 0 | 1 | 2; spanW: number; spanH: number }> {
    await this.settleCompositorWindow(
      windowId,
      deny,
      ARRANGE_SETTLE_TIMEOUT_MS,
    );
    return await this.arrangeState(windowId, deny);
  }

  /**
   * The target's raw state: fullscreen/maximize mode and how much of its output it spans.
   * Fails closed when the target is gone, protected, or not the focused window.
   */
  private async arrangeState(
    windowId: string,
    deny: readonly string[],
  ): Promise<{ mode: 0 | 1 | 2; spanW: number; spanH: number }> {
    const ov = this.override?.check();
    if (ov !== undefined && !ov.ok) {
      throw new GuiBackendError(ov.code, "override active");
    }
    let box: { x: number; y: number; w: number; h: number };
    let mode: 0 | 1 | 2;
    let app: string;
    let title: string;
    let focused: boolean;
    let displays: readonly UmbrielDisplay[];
    if (this.desktopKind === "umbriel") {
      const [windowsRaw, listed] = await Promise.all([
        this.queryUmbriel("windows"),
        this.umbrielWindows(),
      ]);
      const raw = parseUmbrielRawWindows(windowsRaw);
      if (raw === null) {
        throw new GuiBackendError("no_window_list", "raw list did not parse");
      }
      const t = raw.filter((w) => w.id === windowId);
      if (t.length !== 1 || t[0] === undefined) {
        throw new GuiBackendError("window_not_found", "window not found");
      }
      const w = t[0];
      box = { x: w.x, y: w.y, w: w.w, h: w.h };
      mode = w.fullscreen === true ? 2 : 0;
      app = w.app_id;
      title = w.title;
      focused = w.active ?? w.focused ?? false;
      displays = listed.positionedDisplays;
    } else {
      const socketPath = await this.hyprlandSocketForQuery();
      const [clientsRaw, listed] = await Promise.all([
        this.queryHyprland(socketPath, "j/clients"),
        this.hyprlandWindows(),
      ]);
      const raw = parseHyprlandRawClients(clientsRaw);
      if (raw === null) {
        throw new GuiBackendError("no_window_list", "raw list did not parse");
      }
      const t = raw.filter((c) => c.address === windowId);
      if (t.length !== 1 || t[0] === undefined) {
        throw new GuiBackendError("window_not_found", "window not found");
      }
      const c = t[0];
      box = { x: c.at[0], y: c.at[1], w: c.size[0], h: c.size[1] };
      mode = hyprlandFullscreenMode(c.fullscreen);
      app = c.class !== "" ? c.class : (c.initialClass ?? "");
      title = c.title !== "" ? c.title : (c.initialTitle ?? "");
      focused = listed.windows.find((w) => w.id === windowId)?.focused === true;
      displays = listed.positionedDisplays;
    }
    if (windowIsProtected({ app, title }, deny)) {
      throw new GuiBackendError("gui_protected_app", "target is protected");
    }
    if (!focused) {
      // The toggles act on the focused window: never toggle anything else.
      throw new GuiBackendError("unsupported", "target lost focus");
    }
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    const output =
      displays.find(
        (d) =>
          cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height,
      ) ??
      displays.find((d) => d.primary) ??
      displays[0];
    if (output === undefined || output.width <= 0 || output.height <= 0) {
      return { mode, spanW: 0, spanH: 0 };
    }
    return {
      mode,
      spanW: box.w / output.width,
      spanH: box.h / output.height,
    };
  }

  /** One typed geometry toggle on the (verified) focused window. */
  private async toggleGeometry(
    windowId: string,
    deny: readonly string[],
    what: GuiArrangeState,
  ): Promise<void> {
    // Re-verify: the target is still there, not protected, and is what the toggle hits.
    await this.arrangeState(windowId, deny);
    if (this.desktopKind === "umbriel") {
      const action: UmbrielWindowAction =
        what === "fullscreen"
          ? "window-toggle-fullscreen"
          : "window-toggle-maximize";
      if (this.umbrielToggleWindowImpl !== undefined) {
        await this.umbrielToggleWindowImpl(action, this.timeouts.windowListMs);
        return;
      }
      const socketPath = umbrielSocketPath(this.env);
      if (
        socketPath === null ||
        !(await checkUmbrielSocket(socketPath, this.uid, this.umbrielLstatImpl))
      ) {
        throw new GuiBackendError(
          "no_window_list",
          "Umbriel IPC socket is missing or not owned by this user",
        );
      }
      await toggleUmbrielWindow(socketPath, action, this.timeouts.windowListMs);
      return;
    }
    const mode: 0 | 1 = what === "fullscreen" ? 0 : 1;
    if (this.hyprlandFullscreenImpl !== undefined) {
      await this.hyprlandFullscreenImpl(mode, this.timeouts.windowListMs);
      return;
    }
    const socketPath = await this.hyprlandSocketForQuery();
    if (socketPath === null) {
      throw new GuiBackendError(
        "no_window_list",
        "Hyprland IPC socket unavailable",
      );
    }
    await hyprlandFullscreen(socketPath, mode, this.timeouts.windowListMs);
  }

  a11yTree = (req: A11yTreeRequest, denyApps?: readonly string[]) =>
    this.atspiA11y.a11yTree(req, denyApps);

  a11yAct = (req: A11yActRequest) => this.atspiA11y.a11yAct(req);

  /** Releases active native capture clients without closing the D-Bus session. */
  releaseCapture(): void {
    try {
      this.screencopy?.close();
    } catch {
      // Already closed.
    }
    try {
      this.pipewire?.close();
    } catch {
      // Already closed.
    }
    this.screencopyUnavailable = false;
    this.pipewireUnavailable = false;
  }

  /** Closes the bus connection, native capture clients, virtual input client, and AT-SPI2 client. */
  close(): void {
    this.atspiA11y.close();
    this.virtualInput?.close();
    this.releaseCapture();
    this.forgetSession();
    const connection = this.connectionPromise;
    this.connectionPromise = undefined;
    if (connection !== undefined) {
      void connection.then((open) => open.close()).catch(() => {});
    }
  }

  // ── Serialization and the bus ───────────────────────────────────────────────

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private connection(): Promise<DBusConnection> {
    this.connectionPromise ??= this.connect().catch(() => {
      this.connectionPromise = undefined;
      throw new GuiBackendError(
        "no_backend",
        "the session bus is not reachable",
      );
    });
    return this.connectionPromise;
  }

  private dropConnection(): void {
    this.connectionPromise = undefined;
  }

  private async withConnection<T>(
    work: (connection: DBusConnection) => Promise<T>,
  ): Promise<T> {
    const connection = await this.connection();
    try {
      return await work(connection);
    } catch (error) {
      if (
        error instanceof DBusError &&
        error.name === "org.freedesktop.DBus.Error.Disconnected"
      ) {
        // The helper keeps one connection for its life; the next action reconnects.
        this.dropConnection();
        this.forgetSession();
      }
      throw error;
    }
  }

  private token(): string {
    const token = this.randomToken();
    // The portal's own rule. A generator this helper got wrong is a programming error,
    // not peer input, but it must still not build a path out of arbitrary text.
    if (!/^[A-Za-z0-9_]{8,32}$/.test(token)) {
      throw new GuiBackendError(
        "unsupported",
        "the request token is not usable",
      );
    }
    return token;
  }

  private options(values: Record<string, Variant>): Map<DBusValue, DBusValue> {
    return new Map<DBusValue, DBusValue>(Object.entries(values));
  }

  /**
   * One portal request: subscribe to its Response **before** the call, because the
   * portal may answer in the same breath as it returns the Request handle.
   */
  private async request(
    connection: DBusConnection,
    interfaceName: string,
    member: string,
    build: (handleToken: string) => {
      signature: string;
      body: DBusValue[];
    },
    timeoutMs: number,
    timeoutCode: "no_consent" | "unsupported",
  ): Promise<PortalResponse> {
    const token = this.token();
    const path = portalRequestPath(connection.uniqueName, token);
    let answer: ((response: PortalResponse) => void) | undefined;
    const answered = new Promise<PortalResponse>((resolve) => {
      answer = resolve;
    });
    const unsubscribe = await connection.onSignal(
      {
        sender: PORTAL_BUS,
        path,
        interface: REQUEST_INTERFACE,
        member: "Response",
      },
      (message) => {
        const response = message.body[0];
        const results = message.body[1];
        if (typeof response !== "number" || !(results instanceof Map)) return;
        answer?.({ response, results });
        answer = undefined;
      },
    );
    try {
      const call = build(token);
      await connection.call(
        {
          destination: PORTAL_BUS,
          path: PORTAL_PATH,
          interface: interfaceName,
          member,
          signature: call.signature,
          body: call.body,
        },
        { timeoutMs },
      );
      return await withTimeout(
        answered,
        timeoutMs,
        () =>
          new GuiBackendError(
            timeoutCode,
            "the desktop did not answer the portal request",
          ),
      );
    } finally {
      await unsubscribe().catch(() => {});
    }
  }

  /** A Response's refusal, as a refusal the node has a message for. */
  private checkResponse(
    response: PortalResponse,
    code: "no_consent" | "unsupported",
    detail: string,
  ): void {
    if (response.response === 1) {
      throw new GuiBackendError("no_consent", detail);
    }
    if (response.response !== 0) {
      throw new GuiBackendError(code, detail);
    }
  }

  // ── Screenshots ─────────────────────────────────────────────────────────────

  private async takeScreenshot(
    connection: DBusConnection,
    display: string | undefined,
  ): Promise<BackendScreenshot> {
    const response = await this.request(
      connection,
      SCREENSHOT_INTERFACE,
      "Screenshot",
      (token) => ({
        signature: "sa{sv}",
        body: [
          "",
          this.options({
            handle_token: new Variant("s", token),
            interactive: new Variant("b", false),
          }),
        ],
      }),
      this.timeouts.screenshotMs,
      "no_consent",
    );
    this.checkResponse(
      response,
      "unsupported",
      "the desktop did not take the screenshot",
    );
    const uri = stringResult(response.results, "uri");
    const path = uri === undefined ? null : fileUriPath(uri);
    if (path === null) {
      throw new GuiBackendError(
        "unsupported",
        "the portal returned no local file",
      );
    }
    // The portal saved a copy in the user's Pictures directory. Open it without
    // following a symlink in the last component, then judge the descriptor rather than
    // a path that could be swapped between two calls.
    let handle: FileHandle;
    try {
      handle = await fsOpen(
        path,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
    } catch {
      throw new GuiBackendError(
        "unsupported",
        "the screenshot is not a regular file this user owns",
      );
    }
    try {
      const info = await handle.stat().catch(() => null);
      if (
        info === null ||
        !info.isFile() ||
        this.uid === undefined ||
        info.uid !== this.uid
      ) {
        throw new GuiBackendError(
          "unsupported",
          "the screenshot is not a regular file this user owns",
        );
      }
      await this.afterScreenshotOpenImpl?.(path);
      // Compare the path with the descriptor that was opened: a file renamed over it
      // in between is not ours to read or delete.
      const linked = await this.lstatImpl(path).catch(() => null);
      if (
        linked === null ||
        linked.isSymbolicLink() ||
        linked.dev !== info.dev ||
        linked.ino !== info.ino
      ) {
        throw new GuiBackendError(
          "unsupported",
          "the screenshot file changed while it was being opened",
        );
      }
      // Remove the path before reading, while the descriptor still keeps the bytes
      // readable. A later replacement therefore cannot be the file this deletes, and a
      // capture refused below (too large, not a PNG) is still the portal's copy and is
      // gone too.
      await this.unlinkImpl(path).catch(() => {});
      const rawBytes = await this.readScreenshot(handle);
      const rawSize = pngDimensions(rawBytes);
      if (rawSize === null) {
        if (rawBytes.byteLength > MAX_PNG_BYTES) {
          throw new GuiBackendError(
            "unsupported",
            "the screenshot is too large",
          );
        }
        throw new GuiBackendError("unsupported", "the capture is not a PNG");
      }
      if (this.lastDisplays.length === 0) {
        await this.populateDisplaysBestEffort(connection);
      }
      const normalized = this.normalizeScreenshot(rawBytes, rawSize, display);
      if (normalized.png.byteLength > MAX_PNG_BYTES) {
        throw new GuiBackendError("unsupported", "the screenshot is too large");
      }
      return {
        png: normalized.png,
        width: normalized.width,
        height: normalized.height,
        ...(display !== undefined ? { display } : {}),
      };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /**
   * Aligns HiDPI physical-pixel portal captures (e.g. 2880×1800 at 1.66× scale) to
   * the compositor's logical coordinate space (e.g. 1734×1084) so screenshot pixels,
   * 200px rulers, SoM boxes, and `gui_mouse` coordinates match 1:1 and transfers stay
   * fast and compact.
   */
  private normalizeScreenshot(
    bytes: Uint8Array,
    size: { width: number; height: number },
    display: string | undefined,
  ): { png: Uint8Array; width: number; height: number } {
    const target = this.logicalTargetFor(size, display);
    if (target !== undefined) {
      const scaled = downscalePng(bytes, target.width, target.height, {
        level: 3,
        rgb: true,
      });
      if (scaled.ok && scaled.png.byteLength <= MAX_PNG_BYTES) {
        return { png: scaled.png, width: scaled.width, height: scaled.height };
      }
    }
    if (bytes.byteLength > MAX_PNG_BYTES && size.width > 1280) {
      const ratio = 1280 / size.width;
      const fitted = downscalePng(
        bytes,
        1280,
        Math.max(1, Math.round(size.height * ratio)),
        { level: 3, rgb: true },
      );
      if (fitted.ok) {
        return { png: fitted.png, width: fitted.width, height: fitted.height };
      }
    }
    return { png: bytes, width: size.width, height: size.height };
  }

  /**
   * Lazily discovers logical display dimensions if `screenshot()` runs before `windows()`,
   * so cold-start HiDPI captures still normalize to logical coordinates.
   */
  private async populateDisplaysBestEffort(
    connection: DBusConnection,
  ): Promise<void> {
    try {
      if (this.desktopKind === "umbriel") {
        this.lastDisplays = (await this.umbrielWindows()).displays;
      } else if (this.desktopKind === "hyprland") {
        this.lastDisplays = (await this.hyprlandWindows()).displays;
      } else if (this.desktopKind === "gnome") {
        this.lastDisplays = (await this.gnomeWindows(connection)).displays;
      } else if (this.desktopKind === "kde") {
        this.lastDisplays = (await this.kdeWindows(connection)).displays;
      }
    } catch {
      // Best effort: screenshot still succeeds if display listing is unavailable.
    }
  }

  private logicalTargetFor(
    size: { width: number; height: number },
    display: string | undefined,
    requestedDisplay: string | undefined = display,
  ): { width: number; height: number } | undefined {
    const displays = this.lastDisplays;
    if (displays.length === 0) return undefined;
    let candidate =
      display !== undefined
        ? displays.find((d) => d.id === display || d.name === display)
        : undefined;
    if (candidate === undefined && requestedDisplay === undefined) {
      candidate =
        displays.length === 1 ? displays[0] : displays.find((d) => d.primary);
    }
    if (
      candidate !== undefined &&
      candidate.width > 0 &&
      candidate.height > 0
    ) {
      if (size.width > candidate.width && size.height > candidate.height) {
        const srcAspect = size.width / size.height;
        const dstAspect = candidate.width / candidate.height;
        if (Math.abs(srcAspect - dstAspect) / dstAspect <= 0.03) {
          return { width: candidate.width, height: candidate.height };
        }
      }
    }
    return undefined;
  }

  /**
   * Reads up to 16 MiB of a raw portal PNG so a HiDPI capture (e.g. 2880×1800 or 4K)
   * can still be downscaled to logical coordinates before enforcing `MAX_PNG_BYTES`.
   */
  private async readScreenshot(handle: FileHandle): Promise<Uint8Array> {
    const maxRawBytes = Math.max(MAX_PNG_BYTES, 16 * 1024 * 1024);
    const limit = maxRawBytes + 1;
    const buffer = new Uint8Array(limit);
    let total = 0;
    while (total < limit) {
      const { bytesRead } = await handle.read(
        buffer,
        total,
        limit - total,
        null,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return buffer.subarray(0, total);
  }

  // ── The RemoteDesktop session ───────────────────────────────────────────────

  private async ensureSession(
    connection: DBusConnection,
  ): Promise<PortalSession> {
    const ov = this.override?.check();
    if (ov !== undefined && !ov.ok) {
      throw new GuiBackendError(ov.code, "override active");
    }
    if (this.session !== undefined) return this.session;
    this.session = await this.createSession(connection);
    return this.session;
  }

  private async createSession(
    connection: DBusConnection,
  ): Promise<PortalSession> {
    const created = await this.request(
      connection,
      REMOTE_DESKTOP_INTERFACE,
      "CreateSession",
      (token) => ({
        signature: "a{sv}",
        body: [
          this.options({
            handle_token: new Variant("s", token),
            session_handle_token: new Variant("s", token),
          }),
        ],
      }),
      this.timeouts.callMs,
      "unsupported",
    );
    this.checkResponse(
      created,
      "unsupported",
      "the desktop refused a remote-desktop session",
    );
    const handle = handleResult(created.results, "session_handle");
    if (handle === undefined) {
      throw new GuiBackendError("unsupported", "the session has no handle");
    }
    try {
      const restoreToken = await this.readRestoreToken();
      const devices = await this.request(
        connection,
        REMOTE_DESKTOP_INTERFACE,
        "SelectDevices",
        (token) => ({
          signature: "oa{sv}",
          body: [
            handle,
            this.options({
              handle_token: new Variant("s", token),
              types: new Variant("u", 3),
              persist_mode: new Variant("u", 2),
              ...(restoreToken === undefined
                ? {}
                : { restore_token: new Variant("s", restoreToken) }),
            }),
          ],
        }),
        this.timeouts.callMs,
        "unsupported",
      );
      this.checkResponse(
        devices,
        "unsupported",
        "the desktop refused keyboard and pointer access",
      );
      const sources = await this.request(
        connection,
        SCREEN_CAST_INTERFACE,
        "SelectSources",
        (token) => ({
          signature: "oa{sv}",
          body: [
            handle,
            this.options({
              handle_token: new Variant("s", token),
              types: new Variant("u", 1),
              multiple: new Variant("b", true),
            }),
          ],
        }),
        this.timeouts.callMs,
        "unsupported",
      );
      this.checkResponse(
        sources,
        "unsupported",
        "the desktop refused the screen",
      );
      const started = await this.request(
        connection,
        REMOTE_DESKTOP_INTERFACE,
        "Start",
        (token) => ({
          signature: "osa{sv}",
          body: [
            handle,
            "",
            this.options({ handle_token: new Variant("s", token) }),
          ],
        }),
        this.timeouts.startMs,
        "no_consent",
      );
      this.checkResponse(
        started,
        "unsupported",
        "the desktop did not start the remote-desktop session",
      );
      // No stream is not a failed session: the keyboard does not need one, and Plasma
      // 6.0/6.1's portal omits position on the streams it does report. The pointer is
      // refused only when it actually cannot be mapped (positionedStreams).
      const streams = positionedStreams(parseStreams(started.results));
      const rotated = stringResult(started.results, "restore_token");
      if (rotated !== undefined) await this.saveRestoreToken(rotated);
      return await this.watchSession(
        connection,
        handle,
        streams.streams,
        streams.refusal,
      );
    } catch (error) {
      await this.closeHandle(connection, handle);
      throw error;
    }
  }

  private async watchSession(
    connection: DBusConnection,
    handle: string,
    streams: readonly PositionedPortalStream[],
    pointerRefusal: string | undefined,
  ): Promise<PortalSession> {
    let unsubscribe: (() => Promise<void>) | undefined;
    const session: PortalSession = {
      handle,
      streams,
      pointerRefusal,
      async unsubscribe(): Promise<void> {
        const stop = unsubscribe;
        unsubscribe = undefined;
        if (stop !== undefined) await stop().catch(() => {});
      },
    };
    try {
      unsubscribe = await connection.onSignal(
        {
          sender: PORTAL_BUS,
          path: handle,
          interface: SESSION_INTERFACE,
          member: "Closed",
        },
        () => {
          if (this.session === session) this.session = undefined;
          this.pipewire?.onSessionClosed(handle);
          this.override?.onPortalSessionClosed();
          void session.unsubscribe();
        },
      );
    } catch {
      // Still usable; a Notify failure below drops it so the next action asks again.
    }
    return session;
  }

  private forgetSession(): void {
    const session = this.session;
    this.session = undefined;
    if (session !== undefined) void session.unsubscribe();
  }

  private dropSessionOnFailure(error: unknown): void {
    if (error instanceof GuiBackendError) return;
    // A session that outlived its portal must not be reused: the next action starts
    // a new one (and asks again), rather than failing forever on a dead handle.
    this.forgetSession();
  }

  private async closeHandle(
    connection: DBusConnection,
    handle: string,
  ): Promise<void> {
    await connection
      .call(
        {
          destination: PORTAL_BUS,
          path: handle,
          interface: SESSION_INTERFACE,
          member: "Close",
        },
        { timeoutMs: this.timeouts.callMs },
      )
      .catch(() => {});
  }

  private async notify(
    connection: DBusConnection,
    session: PortalSession,
    member: string,
    signature: string,
    values: readonly DBusValue[],
  ): Promise<void> {
    await connection.call({
      destination: PORTAL_BUS,
      path: PORTAL_PATH,
      interface: REMOTE_DESKTOP_INTERFACE,
      member,
      signature,
      body: [session.handle, emptyOptions(), ...values],
    });
  }

  private async notifyPointerMotion(
    connection: DBusConnection,
    session: PortalSession,
    x: number,
    y: number,
    fallback?: PositionedPortalStream,
  ): Promise<void> {
    const stream = streamAt(session.streams, x, y) ?? fallback;
    if (stream === undefined) {
      throw new GuiBackendError(
        "out_of_bounds",
        "the point is outside every screen",
      );
    }
    await this.notify(
      connection,
      session,
      "NotifyPointerMotionAbsolute",
      "oa{sv}udd",
      [stream.nodeId, x - stream.x, y - stream.y],
    );
    this.pointerX = x;
    this.pointerY = y;
    this.override?.recordBotPointer(x, y);
  }

  private async notifyButton(
    connection: DBusConnection,
    session: PortalSession,
    button: number,
    state: 0 | 1,
  ): Promise<void> {
    await this.notify(connection, session, "NotifyPointerButton", "oa{sv}iu", [
      button,
      state,
    ]);
  }

  private async notifyAxis(
    connection: DBusConnection,
    session: PortalSession,
    axis: 0 | 1,
    steps: number,
  ): Promise<void> {
    await this.notify(
      connection,
      session,
      "NotifyPointerAxisDiscrete",
      "oa{sv}ui",
      [axis, steps],
    );
  }

  private async notifyKey(
    connection: DBusConnection,
    session: PortalSession,
    keysym: number,
    state: 0 | 1,
  ): Promise<void> {
    await this.notify(connection, session, "NotifyKeyboardKeysym", "oa{sv}iu", [
      keysym,
      state,
    ]);
  }

  private async doMouse(
    connection: DBusConnection,
    request: MouseRequest,
  ): Promise<{ x: number; y: number }> {
    // The node's schema requires a position for these actions; a helper that is asked
    // anyway acts at the top left rather than at nothing (X11Backend's rule).
    const x = request.x ?? 0;
    const y = request.y ?? 0;
    const session = await this.ensureSession(connection);
    if (session.pointerRefusal !== undefined) {
      throw new GuiBackendError("unsupported", session.pointerRefusal);
    }
    switch (request.action) {
      case "move": {
        await this.notifyPointerMotion(connection, session, x, y);
        break;
      }
      case "click":
      case "double_click":
      case "right_click": {
        const button =
          request.action === "right_click"
            ? EVDEV_BUTTON.right
            : EVDEV_BUTTON[request.button];
        const repeat = request.action === "double_click" ? 2 : 1;
        await this.notifyPointerMotion(connection, session, x, y);
        for (let index = 0; index < repeat; index += 1) {
          await this.notifyButton(connection, session, button, 1);
          await this.notifyButton(connection, session, button, 0);
        }
        break;
      }
      case "drag": {
        const toX = request.toX ?? x;
        const toY = request.toY ?? y;
        const startStream = streamAt(session.streams, x, y);
        if (
          startStream === undefined ||
          streamAt(session.streams, toX, toY) === undefined
        ) {
          throw new GuiBackendError(
            "out_of_bounds",
            "a drag endpoint is outside every screen",
          );
        }
        const button = EVDEV_BUTTON[request.button];
        await this.notifyPointerMotion(connection, session, x, y);
        await this.notifyButton(connection, session, button, 1);
        try {
          await this.dragTo(
            connection,
            session,
            startStream,
            x,
            y,
            toX,
            toY,
            request.durationMs,
          );
        } finally {
          // A failed drag must not leave the button held down.
          await this.notifyButton(connection, session, button, 0);
        }
        break;
      }
      case "scroll": {
        const vertical = request.dy ?? 0;
        const horizontal = request.dx ?? 0;
        if (vertical === 0 && horizontal === 0) {
          throw new GuiBackendError("unsupported", "no scroll amount");
        }
        if (vertical !== 0) {
          // Positive dy is a wheel turn down, the way X11Backend's button 5 is.
          await this.notifyAxis(connection, session, 0, scrollSteps(vertical));
        }
        if (horizontal !== 0) {
          await this.notifyAxis(
            connection,
            session,
            1,
            scrollSteps(horizontal),
          );
        }
        break;
      }
    }
    return { x: this.pointerX, y: this.pointerY };
  }

  private async dragTo(
    connection: DBusConnection,
    session: PortalSession,
    fallback: PositionedPortalStream,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs: number | undefined,
  ): Promise<void> {
    const steps = Math.min(20, Math.max(1, Math.round((durationMs ?? 0) / 50)));
    let atX = fromX;
    let atY = fromY;
    for (let step = 1; step <= steps; step += 1) {
      const x = Math.round(fromX + ((toX - fromX) * step) / steps);
      const y = Math.round(fromY + ((toY - fromY) * step) / steps);
      if (x !== atX || y !== atY) {
        await this.notifyPointerMotion(connection, session, x, y, fallback);
        atX = x;
        atY = y;
      }
      if (durationMs !== undefined && durationMs > 0) {
        await Bun.sleep(durationMs / steps);
      }
    }
  }

  private async doKeyboard(
    connection: DBusConnection,
    request: KeyboardRequest,
  ): Promise<void> {
    const session = await this.ensureSession(connection);
    switch (request.action) {
      case "type": {
        for (const keysym of textKeySyms(request.text ?? "")) {
          await this.notifyKey(connection, session, keysym, 1);
          await this.notifyKey(connection, session, keysym, 0);
        }
        break;
      }
      case "press": {
        const keysym = keySym(request.key ?? "");
        if (keysym === undefined) {
          throw new GuiBackendError("unsupported", "unknown key");
        }
        await this.notifyKey(connection, session, keysym, 1);
        await this.notifyKey(connection, session, keysym, 0);
        break;
      }
      case "hotkey": {
        const keysyms: number[] = [];
        for (const name of request.keys ?? []) {
          const keysym = keySym(name);
          if (keysym === undefined) {
            throw new GuiBackendError("unsupported", "unknown key");
          }
          keysyms.push(keysym);
        }
        // Modifiers in order, then the key; every key comes up in reverse (xdotool's
        // `key ctrl+alt+t` has the same down/up shape).
        for (const keysym of keysyms) {
          await this.notifyKey(connection, session, keysym, 1);
        }
        for (const keysym of [...keysyms].reverse()) {
          await this.notifyKey(connection, session, keysym, 0);
        }
        break;
      }
    }
  }

  // ── The restore token ───────────────────────────────────────────────────────

  private async readRestoreToken(): Promise<string | undefined> {
    let directory: string;
    try {
      directory = await this.stateDirectory();
    } catch {
      return undefined;
    }
    try {
      const bytes = await this.readFileImpl(
        join(directory, REMOTE_DESKTOP_SESSION_FILE),
      );
      const token = decoder.decode(bytes).trim();
      return token.length > 0 && token.length <= 1024 ? token : undefined;
    } catch {
      // No token, an unreadable one or a stale one: the portal simply asks again.
      return undefined;
    }
  }

  private async saveRestoreToken(token: string): Promise<void> {
    let directory: string;
    try {
      directory = await this.stateDirectory();
    } catch {
      return;
    }
    const path = join(directory, REMOTE_DESKTOP_SESSION_FILE);
    const temporary = join(
      directory,
      `.${REMOTE_DESKTOP_SESSION_FILE}.${this.nowImpl()}.${this.token()}`,
    );
    try {
      await this.writeFileImpl(temporary, encoder.encode(token), 0o600);
      await this.renameImpl(temporary, path);
    } catch {
      await this.unlinkImpl(temporary).catch(() => {});
      // The token is single-use, so a stored one we could not replace must not be
      // replayed: with none, the next Start asks the user again.
      await this.unlinkImpl(path).catch(() => {});
    }
  }

  private stateDirectory(): Promise<string> {
    this.stateDirPromise ??= (async () => {
      await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
      await chmod(this.stateDir, 0o700);
      return this.stateDir;
    })().catch((error: unknown) => {
      this.stateDirPromise = undefined;
      throw error;
    });
    return this.stateDirPromise;
  }

  // ── Umbriel IPC window list & virtual input fallback ────────────────────────

  private async queryUmbriel(cmd: "windows" | "outputs"): Promise<unknown> {
    if (this.umbrielQueryImpl !== undefined) {
      return await this.umbrielQueryImpl(cmd, this.timeouts.windowListMs);
    }
    const socketPath = umbrielSocketPath(this.env);
    if (socketPath === null) {
      throw new GuiBackendError(
        "no_window_list",
        "no Umbriel IPC socket path in environment",
      );
    }
    const ok = await checkUmbrielSocket(
      socketPath,
      this.uid,
      this.umbrielLstatImpl,
    );
    if (!ok) {
      throw new GuiBackendError(
        "no_window_list",
        "Umbriel IPC socket is missing or not owned by this user",
      );
    }
    return await queryUmbrielSocket(
      socketPath,
      cmd,
      this.timeouts.windowListMs,
    );
  }

  private async doUmbrielFocusWindow(windowId: string): Promise<void> {
    if (this.umbrielFocusWindowImpl !== undefined) {
      await this.umbrielFocusWindowImpl(windowId, this.timeouts.windowListMs);
      return;
    }
    const socketPath = umbrielSocketPath(this.env);
    if (socketPath === null) {
      throw new GuiBackendError(
        "no_window_list",
        "no Umbriel IPC socket path in environment",
      );
    }
    const ok = await checkUmbrielSocket(
      socketPath,
      this.uid,
      this.umbrielLstatImpl,
    );
    if (!ok) {
      throw new GuiBackendError(
        "no_window_list",
        "Umbriel IPC socket is missing or not owned by this user",
      );
    }
    await focusUmbrielWindow(socketPath, windowId, this.timeouts.windowListMs);
  }

  private async umbrielWindows(): Promise<{
    displays: GuiDisplay[];
    windows: GuiWindow[];
    positionedDisplays: UmbrielDisplay[];
  }> {
    const [windowsRaw, outputsRaw] = await Promise.all([
      this.queryUmbriel("windows"),
      this.queryUmbriel("outputs"),
    ]);
    const parsed = parseUmbrielWindowList(windowsRaw, outputsRaw);
    if (parsed === null) {
      throw new GuiBackendError(
        "no_window_list",
        "Umbriel's window list did not parse",
      );
    }
    this.lastPositionedDisplays = parsed.positionedDisplays;
    return parsed;
  }

  private async queryHyprland(
    socketPath: string | null,
    cmd: HyprlandCommand,
  ): Promise<unknown> {
    if (this.hyprlandQueryImpl !== undefined) {
      return await this.hyprlandQueryImpl(cmd, this.timeouts.windowListMs);
    }
    if (socketPath === null) {
      throw new GuiBackendError(
        "no_window_list",
        "Hyprland IPC socket is missing or not owned by this user",
      );
    }
    return await queryHyprlandSocket(
      socketPath,
      cmd,
      this.timeouts.windowListMs,
    );
  }

  private async hyprlandWindows(): Promise<{
    displays: GuiDisplay[];
    windows: GuiWindow[];
    positionedDisplays: UmbrielDisplay[];
  }> {
    const socketPath =
      this.hyprlandQueryImpl !== undefined
        ? null
        : await resolveHyprlandSocket(this.env, this.uid, {
            ...(this.hyprlandLstatImpl !== undefined
              ? { lstat: this.hyprlandLstatImpl }
              : {}),
            ...(this.hyprlandReaddirImpl !== undefined
              ? { readdir: this.hyprlandReaddirImpl }
              : {}),
          });
    if (this.hyprlandQueryImpl === undefined && socketPath === null) {
      throw new GuiBackendError(
        "no_window_list",
        "Hyprland IPC socket is missing or not owned by this user",
      );
    }
    const [clientsRaw, monitorsRaw, activeRaw] = await Promise.all([
      this.queryHyprland(socketPath, "j/clients"),
      this.queryHyprland(socketPath, "j/monitors"),
      this.queryHyprland(socketPath, "j/activewindow"),
    ]);
    const parsed = parseHyprlandWindowList(clientsRaw, monitorsRaw, activeRaw);
    if (parsed === null) {
      throw new GuiBackendError(
        "no_window_list",
        "Hyprland's window list did not parse",
      );
    }
    this.lastPositionedDisplays = parsed.positionedDisplays;
    return parsed;
  }

  private getVirtualInput(): WaylandVirtualInputClient {
    this.virtualInput ??= new WaylandVirtualInput({
      env: this.env,
      sleep: this.sleepImpl,
      timeoutMs: this.timeouts.callMs,
    });
    return this.virtualInput;
  }

  private async doVirtualMouse(
    request: MouseRequest,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }> {
    const ov = this.override?.check();
    if (ov !== undefined && !ov.ok) {
      throw new GuiBackendError(ov.code, "override active");
    }
    let displays = this.lastPositionedDisplays;
    if (displays === undefined || displays.length === 0) {
      const listed =
        this.desktopKind === "umbriel"
          ? await this.umbrielWindows()
          : await this.hyprlandWindows();
      displays = listed.positionedDisplays;
    }
    const pos = await this.getVirtualInput().mouse(request, displays, options);
    this.pointerX = pos.x;
    this.pointerY = pos.y;
    this.override?.recordBotPointer(pos.x, pos.y);
    return pos;
  }

  private async doVirtualKeyboard(request: KeyboardRequest): Promise<void> {
    const ov = this.override?.check();
    if (ov !== undefined && !ov.ok) {
      throw new GuiBackendError(ov.code, "override active");
    }
    await this.getVirtualInput().keyboard(request);
  }

  // ── Window lists ────────────────────────────────────────────────────────────

  private async gnomeWindows(
    connection: DBusConnection,
  ): Promise<{ displays: GuiDisplay[]; windows: GuiWindow[] }> {
    let reply: Awaited<ReturnType<DBusConnection["call"]>>;
    try {
      reply = await connection.call(
        {
          destination: GNOME_BUS,
          path: GNOME_PATH,
          interface: GNOME_INTERFACE,
          member: "List",
        },
        { timeoutMs: this.timeouts.callMs },
      );
    } catch {
      throw new GuiBackendError(
        "no_window_list",
        "the GNOME Shell extension did not answer",
      );
    }
    const json = reply.signature === "s" ? reply.body[0] : undefined;
    const parsed = typeof json === "string" ? parseWindowList(json) : null;
    if (parsed === null) {
      throw new GuiBackendError(
        "no_window_list",
        "the GNOME Shell extension's list did not parse",
      );
    }
    return parsed;
  }

  private async kdeWindows(
    connection: DBusConnection,
  ): Promise<{ displays: GuiDisplay[]; windows: GuiWindow[] }> {
    const runtime = this.env.XDG_RUNTIME_DIR;
    if (runtime === undefined || runtime === "") {
      throw new GuiBackendError(
        "no_window_list",
        "no XDG_RUNTIME_DIR to write the KWin script in",
      );
    }
    const token = this.token();
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
      throw new GuiBackendError(
        "no_window_list",
        "the KWin report token is not usable",
      );
    }
    const plugin = `bokybot-windows-${token}`;
    const scriptPath = join(runtime, `bokybot-kwin-${token}.js`);
    let report: ((json: string) => void) | undefined;
    const reported = new Promise<string>((resolve) => {
      report = resolve;
    });
    const unexport = connection.exportObject(
      WINDOW_SINK_PATH,
      WINDOW_SINK_INTERFACE,
      {
        Report: (message) => {
          const [sentToken, json] = message.body;
          // The token is the script's credential: a report with any other one is not
          // this request's answer, and the first valid report wins.
          if (
            message.signature === "ss" &&
            sentToken === token &&
            typeof json === "string"
          ) {
            report?.(json);
            report = undefined;
          }
          return { signature: "", body: [] };
        },
      },
    );
    try {
      const script = renderKwinScript(connection.uniqueName, token);
      await this.writeFileImpl(scriptPath, encoder.encode(script), 0o600);
      const loaded = await connection.call(
        {
          destination: KWIN_BUS,
          path: KWIN_SCRIPTING_PATH,
          interface: KWIN_SCRIPTING_INTERFACE,
          member: "loadScript",
          signature: "ss",
          body: [scriptPath, plugin],
        },
        { timeoutMs: this.timeouts.callMs },
      );
      const id = loaded.signature === "i" ? loaded.body[0] : undefined;
      if (typeof id !== "number" || !Number.isInteger(id)) {
        throw new GuiBackendError(
          "no_window_list",
          "KWin did not load the script",
        );
      }
      await connection.call(
        {
          destination: KWIN_BUS,
          path: `/Scripting/Script${id}`,
          interface: KWIN_SCRIPT_INTERFACE,
          member: "run",
        },
        { timeoutMs: this.timeouts.callMs },
      );
      const json = await withTimeout(
        reported,
        this.timeouts.windowListMs,
        () =>
          new GuiBackendError(
            "no_window_list",
            "KWin did not report a window list",
          ),
      );
      const parsed = parseWindowList(json);
      if (parsed === null) {
        throw new GuiBackendError(
          "no_window_list",
          "KWin's window list did not parse",
        );
      }
      return parsed;
    } catch (error) {
      throw asBackendError(error, "unsupported");
    } finally {
      unexport();
      await connection
        .call(
          {
            destination: KWIN_BUS,
            path: KWIN_SCRIPTING_PATH,
            interface: KWIN_SCRIPTING_INTERFACE,
            member: "unloadScript",
            signature: "s",
            body: [plugin],
          },
          { timeoutMs: this.timeouts.callMs },
        )
        .catch(() => {});
      // The script holds the report token; it must not outlive the request.
      await this.unlinkImpl(scriptPath).catch(() => {});
    }
  }
}

/** A wheel turn is 100 pixels on the helper wire, as X11Backend counts them. */
function scrollSteps(pixels: number): number {
  const notches = Math.min(20, Math.max(1, Math.round(Math.abs(pixels) / 100)));
  return pixels > 0 ? notches : -notches;
}

/**
 * Where the restore token lives: `$XDG_STATE_HOME/bokybot`, or the XDG default
 * (`~/.local/state/bokybot`). It is per-user state, not configuration.
 */
function defaultStateDir(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const configured = env.XDG_STATE_HOME;
  if (configured !== undefined && configured !== "") {
    return join(configured, "bokybot");
  }
  const home = env.HOME ?? homedir();
  return join(home, ".local", "state", "bokybot");
}

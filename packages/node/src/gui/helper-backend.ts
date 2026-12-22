/**
 * The desktop side of the GUI helper (N-20, S-05): the part that actually touches the
 * user's screen.
 *
 * S-05 decided on a signed Rust helper (`xcap` + `enigo`) that runs in the user's
 * session; for the alpha this is a process in the same session that drives the desktop
 * through the tools the desktop already has: `xdotool` for the pointer and the keyboard,
 * ImageMagick's `import` for a capture and `wmctrl` for the window list, on X11. It
 * answers the same contract the Rust helper will answer, so swapping it out changes
 * nothing on the node's side (`spikes/S-05/FINDINGS.md`).
 *
 * Why the tools and not the OS APIs: the node must spawn nothing (N-20: no argv to
 * inject) and the alpha ships no native binary. The helper is the half that is trusted
 * with the session: it listens on a socket only the user's own uid may open, and the
 * node only sends a call after a person approved it on the Hub.
 *
 * Wayland is not here: it has no X11 tools to drive, and the sanctioned path is the XDG
 * desktop portals (`wayland-backend.ts`, RA-11). macOS and Windows answer `no_backend`
 * for now: the node refuses a Windows pipe until its server SID can be checked (SEC-40).
 */
import {
  type A11yNode,
  computeFrameLumaDigestFromRgba,
  downscaleRgba,
  encodePngRgba,
} from "../a11y/index.ts";
import { AtspiClient } from "./atspi.ts";
import {
  BATCH_WINDOW_RECHECK_MS,
  type GuiArrangeState,
  type GuiButton,
  type GuiPace,
  MAX_PNG_BYTES,
} from "./def.ts";
import { windowIsProtected } from "./guard.ts";
import type { GuiDisplay, GuiRequest, GuiWindow } from "./helper.ts";
import type { OverrideMonitor } from "./override.ts";
import type { UiaProvider } from "./uia.ts";
import { type X11CaptureClient, X11NativeCapture } from "./x11-capture.ts";

/** The refusals the node turns into a message (`helper.ts`'s `REFUSALS`). */
export type BackendRefusal =
  | "no_backend"
  | "no_consent"
  | "no_window_list"
  | "display_not_found"
  | "window_not_found"
  | "out_of_bounds"
  | "unsupported"
  | "user_intervened"
  | "kill_switch"
  | "stale_ref"
  | "gui_protected_app"
  | "window_offscreen"
  | "target_occluded";

export class GuiBackendError extends Error {
  constructor(
    readonly code: BackendRefusal,
    /** What went wrong, for the helper's own log. Never sent to the node. */
    readonly detail: string,
  ) {
    super(code);
    this.name = "GuiBackendError";
  }
}

export type MouseRequest = Extract<GuiRequest, { op: "mouse" }>;
export type KeyboardRequest = Extract<GuiRequest, { op: "keyboard" }>;
export type A11yTreeRequest = Extract<GuiRequest, { op: "a11y_tree" }>;
export type A11yActRequest = Extract<GuiRequest, { op: "a11y_act" }>;

export interface BackendScreenshot {
  /** The PNG, already size-checked by the node. */
  png: Uint8Array;
  width: number;
  height: number;
  /** The display's id, as `gui_windows` named it. */
  display?: string;
  /**
   * The 16×16 luma digest of the encoded pixels, when the backend still had raw RGBA in
   * hand: the frame buffer then skips decoding its own PNG again (`frame-buffer.ts`).
   */
  lumaDigest?: Uint8Array;
}

/** How fast injected input may go. */
export interface InputOptions {
  readonly pace?: GuiPace | undefined;
}

/** One polyline with the button held from the first point to the last. */
export interface StrokeRequest {
  readonly points: readonly { readonly x: number; readonly y: number }[];
  readonly button: GuiButton;
  /** Delay between two points, ms. */
  readonly stepMs: number;
}

export type WindowListing = { displays: GuiDisplay[]; windows: GuiWindow[] };

/**
 * Per-point hooks the helper's batch runner uses to keep SEC-40 live during a stroke.
 * `beforePoint` may throw to abort; the backend then releases the button (`finally`).
 * `listWindows` reads the window list without re-entering the backend's own queue.
 */
export interface StrokeHooks {
  beforePoint?(
    x: number,
    y: number,
    index: number,
    listWindows: () => Promise<WindowListing>,
  ): Promise<void>;
  afterPoint?(x: number, y: number, index: number): void;
}

/** A window's own box as the compositor reports it, before any clipping. */
export interface RawWindowGeometry {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly minimized?: boolean;
  readonly fullscreen?: boolean;
  readonly floating?: boolean;
}

export interface BackendScreenshotOptions {
  /**
   * When true (e.g. live preview ticks), backends MUST NOT open interactive OS portal
   * consent dialogs (such as PipeWire ScreenCast share pickers).
   */
  readonly nonInteractive?: boolean;
}

/** What the helper can do to the desktop. The server owns the protocol, not the desktop. */
export interface GuiBackend {
  screenshot(
    display?: string,
    options?: BackendScreenshotOptions,
  ): Promise<BackendScreenshot>;
  mouse(
    request: MouseRequest,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }>;
  keyboard(request: KeyboardRequest, options?: InputOptions): Promise<void>;
  windows(): Promise<{ displays: GuiDisplay[]; windows: GuiWindow[] }>;
  /**
   * Optional polyline stroke with a button held throughout (`gui_batch`). The button is
   * always released in `finally`, whatever a hook or the desktop throws.
   */
  stroke?(
    request: StrokeRequest,
    hooks?: StrokeHooks,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }>;
  /**
   * Optional canonical geometry: focus the (non-protected) window, then maximize or
   * fullscreen it idempotently, wait for the geometry to settle and re-check SEC-40.
   */
  arrangeWindow?(
    windowId: string,
    state: GuiArrangeState,
    denyApps?: readonly string[],
  ): Promise<GuiWindow>;
  /** Optional raw (unclipped) window boxes, for window-relative batch coordinates. */
  rawWindows?(): Promise<RawWindowGeometry[]>;
  /**
   * Optional SEC-40-guarded window focus action: validates the target window against the
   * fresh raw compositor window list, refuses protected/missing/duplicate IDs fail-closed,
   * focuses the window, polls until geometry stabilizes, and re-checks for protected apps.
   */
  focusWindow?(
    windowId: string,
    denyApps?: readonly string[],
  ): Promise<GuiWindow>;
  /** Optional accessibility tree provider (AT-SPI2 on Linux, UIA on Windows). */
  a11yTree?(
    request: A11yTreeRequest,
    denyApps?: readonly string[],
  ): Promise<{ available: boolean; nodes: A11yNode[] }>;
  /** Optional background semantic action executor (cursorless). */
  a11yAct?(request: A11yActRequest): Promise<void>;
  /** Optional live cursor position query for physical-override drift detection. */
  pointerPosition?(): Promise<{ x: number; y: number }>;
}

export interface CommandResult {
  code: number;
  stdout: Uint8Array;
  stderr: string;
}

/** How a command is run. Injected so a test never depends on the machine's tools. */
export type RunCommand = (
  cmd: readonly string[],
  options?: { env?: Record<string, string>; stdin?: string },
) => Promise<CommandResult>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A command's output as text. `Uint8Array.toString` would not decode it. */
function text(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/** Runs a command with Bun, without a shell: no argv is ever re-parsed by one. */
export const bunRunner: RunCommand = async (cmd, options) => {
  const proc = Bun.spawn({
    cmd: [...cmd],
    stdin:
      options?.stdin === undefined ? "ignore" : encoder.encode(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...(options?.env ?? {}) },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, stdout: new Uint8Array(stdout), stderr };
};

/** True when the command isn't installed, so a missing tool is a refusal, not a crash. */
function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** Standard X11 keycode for the Escape key (`xinput test-xi2 --root`). */
export const X11_ESCAPE_KEYCODE = 9;

export interface KeyWatcherProcess {
  readonly stdout: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
  kill(): void;
}

async function* iterateChunks(
  src: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  if ("getReader" in src) {
    const reader = src.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) yield value;
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  for await (const chunk of src) yield chunk;
}

export type SpawnKeyWatcher = (
  cmd: readonly string[],
  options: { env: Record<string, string> },
) => KeyWatcherProcess | null;

/**
 * Stateful line parser for `xinput test-xi2 --root` output. Emits `"Escape"` for
 * keycode `9` (`RawKeyPress` / `KeyPress`) and `"key_<n>"` for other keys so an
 * intervening non-Escape press resets the double-Escape detector. Deduplicates a
 * paired `KeyPress` immediately following `RawKeyPress` for the same keycode.
 */
export function createXi2KeyParser(
  onKey: (key: string) => void,
): (chunk: string) => void {
  let buffer = "";
  let currentEvent: string | undefined;
  let sawRawPressForKey: number | undefined;
  const eventRe = /^EVENT\s+type\s+\d+\s+\((\w+)\)/;
  const detailRe = /^\s*detail:\s*(\d+)/;

  return (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const ev = eventRe.exec(line);
      if (ev !== null) {
        currentEvent = ev[1];
      } else if (currentEvent !== undefined) {
        const det = detailRe.exec(line);
        if (det !== null) {
          const code = Number(det[1]);
          const evName = currentEvent;
          currentEvent = undefined;
          if (evName === "RawKeyPress") {
            sawRawPressForKey = code;
            onKey(code === X11_ESCAPE_KEYCODE ? "Escape" : `key_${code}`);
          } else if (evName === "KeyPress") {
            if (sawRawPressForKey === code) {
              sawRawPressForKey = undefined;
            } else {
              onKey(code === X11_ESCAPE_KEYCODE ? "Escape" : `key_${code}`);
            }
          } else if (evName === "RawKeyRelease" || evName === "KeyRelease") {
            if (sawRawPressForKey === code) sawRawPressForKey = undefined;
          }
        }
      }
      nl = buffer.indexOf("\n");
    }
  };
}

function defaultSpawnKeyWatcher(
  cmd: readonly string[],
  options: { env: Record<string, string> },
): KeyWatcherProcess | null {
  try {
    const proc = Bun.spawn({
      cmd: [...cmd],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, ...options.env },
    });
    return {
      stdout: proc.stdout,
      kill: () => {
        try {
          proc.kill();
        } catch {
          // Process already exited.
        }
      },
    };
  } catch {
    return null;
  }
}

export interface AtspiProviderOptions {
  readonly client?: AtspiClient;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: OverrideMonitor;
  readonly denyApps?: readonly string[];
}

function allowWindowByDenyApps(
  denyApps: readonly string[],
): (app: string, title: string) => boolean {
  return (app, title) => {
    if (app === "" && title === "") return true;
    return !windowIsProtected({ app: app || "window", title }, denyApps);
  };
}

/**
 * Shared Linux AT-SPI2 provider wired into both `X11Backend` and `WaylandBackend`.
 * Enforces `allowWindow` pre-query exclusion so `GetText` and `GetExtents` are never
 * called on protected password-manager or banking windows.
 */
export function createAtspiA11yProvider(options: AtspiProviderOptions = {}): {
  a11yTree(
    request: A11yTreeRequest,
    extraDenyApps?: readonly string[],
  ): Promise<{ available: boolean; nodes: A11yNode[] }>;
  a11yAct(request: A11yActRequest): Promise<void>;
  close(): void;
} {
  const baseDeny = options.denyApps ?? [];
  let client = options.client;
  const ensureClient = (): AtspiClient => {
    client ??= new AtspiClient({ env: options.env ?? process.env });
    return client;
  };
  return {
    async a11yTree(request, extraDenyApps) {
      const deny =
        extraDenyApps !== undefined && extraDenyApps.length > 0
          ? [...baseDeny, ...extraDenyApps]
          : baseDeny;
      const res = await ensureClient().getTree({
        ...(request.interactiveOnly !== undefined
          ? { interactiveOnly: request.interactiveOnly }
          : {}),
        ...(request.maxNodes !== undefined
          ? { maxNodes: request.maxNodes }
          : {}),
        allowWindow: allowWindowByDenyApps(deny),
      });
      return { available: res.available, nodes: res.nodes };
    },
    async a11yAct(request) {
      const status = options.override?.check();
      if (status !== undefined && !status.ok) {
        throw new GuiBackendError(status.code, "override active");
      }
      if (request.handle.kind !== "atspi") {
        throw new GuiBackendError("unsupported", "expected atspi handle");
      }
      const res = await ensureClient().performAction({
        busName: request.handle.busName,
        objectPath: request.handle.objectPath,
        action: request.action,
        ...(request.text !== undefined ? { text: request.text } : {}),
        ...(request.childIndex !== undefined
          ? { childIndex: request.childIndex }
          : {}),
      });
      if (!res.ok) {
        throw new GuiBackendError("unsupported", res.reason ?? "atspi_failed");
      }
    },
    close() {
      client?.close();
      client = undefined;
    },
  };
}

/** Strict X11 window ID format passed to `wmctrl -i -a`. */
export const X11_WINDOW_ID_RE = /^0x[0-9a-fA-F]{1,16}$/;
const X11_FOCUS_SETTLE_TIMEOUT_MS = 400;
const X11_FOCUS_POLL_INTERVAL_MS = 40;
/** Geometry may take a compositor animation to settle after maximize/fullscreen. */
const X11_ARRANGE_SETTLE_TIMEOUT_MS = 800;
/**
 * Most stroke points per `xdotool` invocation (chained `mousemove`s), so 4096 points ≠
 * 4096 spawns. Fewer when `stepMs` is large: one chunk never plays for longer than
 * {@link BATCH_WINDOW_RECHECK_MS}, so the hooks still run at least that often.
 */
const X11_STROKE_CHUNK = 16;

/** Points per `xdotool` invocation for a stroke paced at `stepMs`. */
export function x11StrokeChunk(stepMs: number): number {
  if (stepMs <= 0) return X11_STROKE_CHUNK;
  return Math.max(
    1,
    Math.min(X11_STROKE_CHUNK, Math.floor(BATCH_WINDOW_RECHECK_MS / stepMs)),
  );
}

export interface X11BackendOptions {
  /** The X display, e.g. ":0". Default: `$DISPLAY`. */
  display?: string | undefined;
  /** How a command is run. Default: {@link bunRunner}. */
  run?: RunCommand;
  /** Where a child's environment comes from. Default: `process.env`. */
  env?: Record<string, string | undefined>;
  /** Optional physical-override and kill-switch monitor. */
  override?: OverrideMonitor;
  /** Optional AT-SPI2 client. Created lazily on demand when omitted. */
  atspi?: AtspiClient;
  /** Extra protected apps excluded before AT-SPI2 extents/text queries. */
  denyApps?: readonly string[];
  /** Injectable `xinput test-xi2 --root` spawner for tests. */
  spawnKeyWatcher?: SpawnKeyWatcher;
  /** Injectable native X11 capture client (defaults to {@link X11NativeCapture}). */
  captureClient?: X11CaptureClient;
  /** Injectable clock for deterministic focus settle tests. */
  now?: () => number;
  /** Injectable sleep for deterministic focus settle tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The X11 backend. Screen capture runs in-process over pure-TS X11 wire + `MIT-SHM`
 * (`X11NativeCapture`, zero `import`/`scrot`/`maim` dependency).
 */
export class X11Backend implements GuiBackend {
  private readonly run: RunCommand;
  private readonly display: string | undefined;
  private readonly env: Record<string, string | undefined>;
  private readonly override: OverrideMonitor | undefined;
  private readonly denyApps: readonly string[];
  private readonly atspiA11y: ReturnType<typeof createAtspiA11yProvider>;
  private readonly spawnKeyWatcher: SpawnKeyWatcher;
  private readonly nowImpl: () => number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private captureClient: X11CaptureClient | undefined;
  private keyWatcher: KeyWatcherProcess | undefined;
  private watcherStopped = false;
  private injectingKeyboard = false;

  constructor(options: X11BackendOptions = {}) {
    this.run = options.run ?? bunRunner;
    this.display =
      options.display ?? (options.env ?? process.env).DISPLAY ?? undefined;
    this.env = options.env ?? process.env;
    this.override = options.override;
    this.denyApps = options.denyApps ?? [];
    this.spawnKeyWatcher = options.spawnKeyWatcher ?? defaultSpawnKeyWatcher;
    this.nowImpl = options.now ?? Date.now;
    this.sleepImpl = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.captureClient = options.captureClient;
    this.atspiA11y = createAtspiA11yProvider({
      ...(options.atspi !== undefined ? { client: options.atspi } : {}),
      env: this.env,
      ...(this.override !== undefined ? { override: this.override } : {}),
      ...(options.denyApps !== undefined ? { denyApps: options.denyApps } : {}),
    });
  }

  /**
   * Spawns an optional `xinput test-xi2 --root` Escape-key watcher to trigger the
   * X11 double-Escape kill switch. Degrades silently with zero errors if `xinput` is
   * absent; stopped cleanly by {@link stop}.
   */
  start(): void {
    if (this.override === undefined || this.keyWatcher !== undefined) return;
    this.watcherStopped = false;
    const watcherEnv: Record<string, string> = {};
    if (this.display !== undefined && this.display !== "") {
      watcherEnv.DISPLAY = this.display;
    }
    const proc = this.spawnKeyWatcher(["xinput", "test-xi2", "--root"], {
      env: watcherEnv,
    });
    if (proc === null) return;
    this.keyWatcher = proc;
    const override = this.override;
    const parse = createXi2KeyParser((key) => {
      if (this.watcherStopped || this.injectingKeyboard) return;
      override.recordKeyEvent(key);
    });
    const streamDecoder = new TextDecoder();
    void (async () => {
      try {
        for await (const chunk of iterateChunks(proc.stdout)) {
          if (this.watcherStopped) break;
          parse(streamDecoder.decode(chunk, { stream: true }));
        }
      } catch {
        // Watcher exited or stdout closed: degrade silently.
      } finally {
        if (this.keyWatcher === proc) this.keyWatcher = undefined;
      }
    })();
  }

  /** Releases active native X11 capture / SHM resources without stopping the `xinput` watcher. */
  releaseCapture(): void {
    const client = this.captureClient;
    this.captureClient = undefined;
    try {
      client?.close();
    } catch {
      // Already closed.
    }
  }

  /** Kills the `xinput` key watcher, detaches native X11 SHM, and closes AT-SPI2. */
  stop(): void {
    this.watcherStopped = true;
    const proc = this.keyWatcher;
    this.keyWatcher = undefined;
    try {
      proc?.kill();
    } catch {
      // Already exited.
    }
    this.releaseCapture();
    this.atspiA11y.close();
  }

  /**
   * The display's id, as `gui_windows` names it: the X display with everything that is
   * not a letter or a digit turned into a dash, so it is a safe token (`:0` becomes
   * `x11-0`, `:0.1` becomes `x11-0-1`).
   */
  get displayId(): string {
    const name = (this.display ?? "")
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return `x11-${name}`;
  }

  async screenshot(display?: string): Promise<BackendScreenshot> {
    if (display !== undefined && display !== this.displayId) {
      // The helper drives the one display it was started on; anything else is a
      // different session, which this helper has no business reaching.
      throw new GuiBackendError("display_not_found", display);
    }
    const client = this.ensureCaptureClient();
    const frame = await client.capture();
    let width = frame.width;
    let height = frame.height;
    let rgba = frame.rgba;
    let png: Uint8Array;
    let lumaDigest: Uint8Array | undefined;
    try {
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
      lumaDigest = computeFrameLumaDigestFromRgba(rgba, width, height);
    } finally {
      rgba.fill(0);
      frame.rgba.fill(0);
    }
    if (png.byteLength > MAX_PNG_BYTES) {
      lumaDigest?.fill(0);
      throw new GuiBackendError("unsupported", "the capture is too large");
    }
    return {
      png,
      width,
      height,
      display: this.displayId,
      ...(lumaDigest !== undefined ? { lumaDigest } : {}),
    };
  }

  private ensureCaptureClient(): X11CaptureClient {
    this.captureClient ??= new X11NativeCapture({
      ...(this.display !== undefined ? { display: this.display } : {}),
      env: this.env,
    });
    return this.captureClient;
  }

  async mouse(
    request: MouseRequest,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }> {
    this.checkOverride();
    await this.checkDrift();
    const button = BUTTONS[request.button];
    // The node's schema requires a position for these actions; a helper that is asked
    // anyway acts at the top left rather than at nothing.
    const x = request.x ?? 0;
    const y = request.y ?? 0;
    switch (request.action) {
      case "move": {
        await this.movePointer(x, y);
        break;
      }
      case "click":
      case "double_click":
      case "right_click": {
        const which = request.action === "right_click" ? 3 : button;
        const repeat = request.action === "double_click" ? 2 : 1;
        await this.movePointer(x, y);
        await this.exec([
          "xdotool",
          "click",
          "--repeat",
          String(repeat),
          "--delay",
          options?.pace === "fast" ? "60" : "120",
          String(which),
        ]);
        break;
      }
      case "drag": {
        await this.movePointer(x, y);
        await this.exec(["xdotool", "mousedown", String(button)]);
        await this.dragTo(
          x,
          y,
          request.toX ?? x,
          request.toY ?? y,
          request.durationMs,
        );
        await this.exec(["xdotool", "mouseup", String(button)]);
        break;
      }
      case "scroll": {
        const vertical = request.dy ?? 0;
        const horizontal = request.dx ?? 0;
        if (vertical === 0 && horizontal === 0) {
          throw new GuiBackendError("unsupported", "no scroll amount");
        }
        if (vertical !== 0) {
          // 4 is up, 5 is down: a positive dy scrolls down, the way a wheel does.
          await this.scroll(vertical, vertical > 0 ? 5 : 4);
        }
        if (horizontal !== 0) {
          await this.scroll(horizontal, horizontal > 0 ? 7 : 6);
        }
        break;
      }
    }
    const after = await this.pointer();
    this.override?.recordBotPointer(after.x, after.y);
    return after;
  }

  private async checkDrift(): Promise<void> {
    if (this.override === undefined) return;
    const live = await this.pointer();
    const drift = this.override.checkPointerDrift(live.x, live.y);
    if (!drift.ok) {
      throw new GuiBackendError("user_intervened", "pointer moved by user");
    }
  }

  /**
   * A polyline with the button held: press at the first point, chained `mousemove`s in
   * chunks (one `xdotool` per {@link x11StrokeChunk} points, each hook-checked before
   * the chunk runs), and the button released in `finally` whatever happened.
   */
  async stroke(
    request: StrokeRequest,
    hooks?: StrokeHooks,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }> {
    this.checkOverride();
    await this.checkDrift();
    const points = request.points;
    const first = points[0];
    if (first === undefined) {
      throw new GuiBackendError("unsupported", "empty stroke");
    }
    const button = String(BUTTONS[request.button] ?? 1);
    const list = () => this.windows();
    await hooks?.beforePoint?.(first.x, first.y, 0, list);
    await this.movePointer(first.x, first.y);
    this.override?.recordBotPointer(first.x, first.y);
    hooks?.afterPoint?.(first.x, first.y, 0);
    let last = first;
    const size = x11StrokeChunk(request.stepMs);
    try {
      // Pressed inside the `try`: a press that times out after landing is still released.
      await this.exec(["xdotool", "mousedown", button]);
      await this.sleepImpl(options?.pace === "fast" ? 12 : 16);
      const pause =
        request.stepMs > 0 ? (request.stepMs / 1000).toFixed(3) : undefined;
      for (let i = 1; i < points.length; i += size) {
        const chunk = points.slice(i, i + size);
        for (const [j, p] of chunk.entries()) {
          await hooks?.beforePoint?.(p.x, p.y, i + j, list);
        }
        const argv = ["xdotool"];
        for (const p of chunk) {
          argv.push("mousemove", String(p.x), String(p.y));
          if (pause !== undefined) argv.push("sleep", pause);
        }
        await this.exec(argv);
        for (const [j, p] of chunk.entries()) {
          this.override?.recordBotPointer(p.x, p.y);
          hooks?.afterPoint?.(p.x, p.y, i + j);
          last = p;
        }
      }
    } finally {
      // A stroke that failed half-way must never leave the button held down.
      await this.exec(["xdotool", "mouseup", button]).catch(() => {});
    }
    return { x: last.x, y: last.y };
  }

  /**
   * Moves the pointer to a place, unless it is already there: `mousemove --sync` waits
   * for the pointer to arrive, and it never arrives when there is nothing to move.
   */
  private async movePointer(x: number, y: number): Promise<void> {
    const at = await this.pointer();
    if (at.x === x && at.y === y) return;
    await this.exec(["xdotool", "mousemove", "--sync", String(x), String(y)]);
  }

  /**
   * A drag in steps, so it takes the time it was asked for and travels the line it was
   * asked to travel.
   */
  private async dragTo(
    fromX: number,
    fromY: number,
    toX: number | undefined,
    toY: number | undefined,
    durationMs: number | undefined,
  ): Promise<void> {
    const steps = Math.min(20, Math.max(1, Math.round((durationMs ?? 0) / 50)));
    let at = { x: fromX, y: fromY };
    for (let step = 1; step <= steps; step++) {
      const x = Math.round(fromX + ((toX ?? fromX) - fromX) * (step / steps));
      const y = Math.round(fromY + ((toY ?? fromY) - fromY) * (step / steps));
      if (x !== at.x || y !== at.y) {
        await this.exec([
          "xdotool",
          "mousemove",
          "--sync",
          String(x),
          String(y),
        ]);
        at = { x, y };
      }
      if (durationMs !== undefined && durationMs > 0) {
        await Bun.sleep(durationMs / steps);
      }
    }
  }

  /** A scroll in notches: the tool counts pixels, a wheel click is one notch. */
  private async scroll(pixels: number, button: number): Promise<void> {
    const notches = Math.min(
      20,
      Math.max(1, Math.round(Math.abs(pixels) / 100)),
    );
    await this.exec([
      "xdotool",
      "click",
      "--repeat",
      String(notches),
      "--delay",
      "60",
      String(button),
    ]);
  }

  /** Where the pointer is now, so the node can report it. */
  private async pointer(): Promise<{ x: number; y: number }> {
    const result = await this.exec(["xdotool", "getmouselocation", "--shell"]);
    const x = /^X=(\d+)$/m.exec(text(result.stdout))?.[1];
    const y = /^Y=(\d+)$/m.exec(text(result.stdout))?.[1];
    return { x: Number(x ?? 0), y: Number(y ?? 0) };
  }

  async keyboard(
    request: KeyboardRequest,
    _options?: InputOptions,
  ): Promise<void> {
    this.checkOverride();
    // Set for this one keyboard exchange only, never across pointer steps: the watcher
    // must still see the user's own double-Escape between batch steps.
    this.injectingKeyboard = true;
    try {
      switch (request.action) {
        case "type": {
          // The text goes in on stdin, never in argv: it is the model's own words and
          // may be a password.
          await this.exec(
            [
              "xdotool",
              "type",
              "--clearmodifiers",
              "--delay",
              "12",
              "--file",
              "-",
            ],
            { stdin: request.text ?? "" },
          );
          break;
        }
        case "press": {
          await this.exec([
            "xdotool",
            "key",
            normalizeX11Key(request.key ?? ""),
          ]);
          break;
        }
        case "hotkey": {
          await this.exec([
            "xdotool",
            "key",
            (request.keys ?? []).map(normalizeX11Key).join("+"),
          ]);
          break;
        }
      }
    } finally {
      this.injectingKeyboard = false;
    }
  }

  async windows(): Promise<{ displays: GuiDisplay[]; windows: GuiWindow[] }> {
    const geometry = await this.exec(["xdotool", "getdisplaygeometry"]);
    const [width = 0, height = 0] = text(geometry.stdout)
      .trim()
      .split(/\s+/)
      .map((n) => Number(n) || 0);
    const displays: GuiDisplay[] = [
      {
        id: this.displayId,
        name: `X11 ${this.display ?? ""}`.slice(0, 200),
        width,
        height,
        primary: true,
      },
    ];
    const listing = await this.windowList();
    const focused = await this.activeWindow();
    const windows: GuiWindow[] = [];
    for (const line of text(listing.stdout).split("\n")) {
      const window = parseWindow(line, focused);
      if (window !== null) windows.push(window);
    }
    return { displays, windows };
  }

  async focusWindow(
    windowId: string,
    extraDenyApps: readonly string[] = [],
  ): Promise<GuiWindow> {
    this.checkOverride();
    await this.checkDrift();
    if (!X11_WINDOW_ID_RE.test(windowId)) {
      throw new GuiBackendError("unsupported", "invalid X11 window id");
    }
    const deny =
      extraDenyApps.length > 0
        ? [...this.denyApps, ...extraDenyApps]
        : this.denyApps;

    // Fetch fresh RAW wmctrl window list BEFORE any off-screen clipBox filtering.
    const rawListing = await this.windowList();
    const rawMatches: Array<{ id: string; app: string; title: string }> = [];
    for (const line of text(rawListing.stdout).split("\n")) {
      const raw = parseRawWmctrlLine(line);
      if (raw !== null && raw.id === windowId) {
        rawMatches.push(raw);
      }
    }
    if (rawMatches.length === 0) {
      throw new GuiBackendError("window_not_found", "window not found");
    }
    if (rawMatches.length > 1) {
      throw new GuiBackendError("unsupported", "duplicate window id");
    }
    const targetRaw = rawMatches[0];
    if (targetRaw === undefined || windowIsProtected(targetRaw, deny)) {
      throw new GuiBackendError(
        "gui_protected_app",
        "target window is protected",
      );
    }

    await this.exec(["wmctrl", "-i", "-a", windowId]);
    return await this.settleWindow(windowId, deny, X11_FOCUS_SETTLE_TIMEOUT_MS);
  }

  /**
   * Canonical geometry via EWMH `_NET_WM_STATE` (`wmctrl -b`), idempotent by nature: `add`
   * on a state already set is a no-op. Maximize first leaves fullscreen.
   */
  async arrangeWindow(
    windowId: string,
    state: GuiArrangeState,
    extraDenyApps: readonly string[] = [],
  ): Promise<GuiWindow> {
    // Validates the id, refuses protected targets fail-closed, focuses and settles.
    await this.focusWindow(windowId, extraDenyApps);
    this.checkOverride();
    const deny =
      extraDenyApps.length > 0
        ? [...this.denyApps, ...extraDenyApps]
        : this.denyApps;
    if (state === "fullscreen") {
      await this.exec(["wmctrl", "-i", "-r", windowId, "-b", "add,fullscreen"]);
    } else {
      await this.exec([
        "wmctrl",
        "-i",
        "-r",
        windowId,
        "-b",
        "remove,fullscreen",
      ]);
      await this.exec([
        "wmctrl",
        "-i",
        "-r",
        windowId,
        "-b",
        "add,maximized_vert,maximized_horz",
      ]);
    }
    const settled = await this.settleWindow(
      windowId,
      deny,
      X11_ARRANGE_SETTLE_TIMEOUT_MS,
    );
    const fullscreen = await this.isFullscreen(windowId);
    return fullscreen === undefined ? settled : { ...settled, fullscreen };
  }

  /** `_NET_WM_STATE_FULLSCREEN` on the window, or undefined when unreadable. */
  private async isFullscreen(windowId: string): Promise<boolean | undefined> {
    try {
      const result = await this.exec([
        "xprop",
        "-id",
        windowId,
        "_NET_WM_STATE",
      ]);
      return text(result.stdout).includes("_NET_WM_STATE_FULLSCREEN");
    } catch {
      return undefined;
    }
  }

  async rawWindows(): Promise<RawWindowGeometry[]> {
    const listing = await this.windowList();
    const out: RawWindowGeometry[] = [];
    for (const line of text(listing.stdout).split("\n")) {
      const raw = parseRawWmctrlLine(line);
      if (raw === null) continue;
      if (![raw.x, raw.y, raw.width, raw.height].every(Number.isFinite)) {
        continue;
      }
      out.push({
        id: raw.id,
        x: raw.x,
        y: raw.y,
        width: raw.width,
        height: raw.height,
      });
    }
    return out;
  }

  /**
   * Polls until the window is focused and its geometry is the same on two reads, re-checking
   * SEC-40 on every read: a window that moves can reveal a protected one.
   */
  private async settleWindow(
    windowId: string,
    deny: readonly string[],
    timeoutMs: number,
  ): Promise<GuiWindow> {
    const deadline = this.nowImpl() + timeoutMs;
    let prevGeom: string | undefined;
    let stableReads = 0;
    let lastTarget: GuiWindow | undefined;

    while (true) {
      this.checkOverride();
      const listed = await this.windows();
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
      await this.sleepImpl(Math.min(X11_FOCUS_POLL_INTERVAL_MS, remaining));
    }

    if (lastTarget !== undefined) {
      return lastTarget;
    }
    throw new GuiBackendError("window_not_found", "window not found");
  }

  /**
   * The window list. A desktop that will not list its windows (no window manager) cannot
   * be guarded: the deny-list reads this list, so the helper refuses rather than act on
   * a screen whose windows it cannot see.
   */
  private async windowList(): Promise<CommandResult> {
    try {
      return await this.exec(["wmctrl", "-lxG"]);
    } catch (e) {
      if (e instanceof GuiBackendError && e.code === "no_consent") {
        throw new GuiBackendError("unsupported", "no window list");
      }
      throw e;
    }
  }

  /** The window that has the focus, as the desktop's own answer. */
  private async activeWindow(): Promise<string | undefined> {
    try {
      const result = await this.exec(["xprop", "-root", "_NET_ACTIVE_WINDOW"]);
      // `xprop` writes the property on stdout; a build that warns puts it on stderr.
      const answer = `${text(result.stdout)}${result.stderr}`;
      return /window id # (0x[0-9a-fA-F]+)/.exec(answer)?.[1]?.toLowerCase();
    } catch {
      return undefined;
    }
  }

  async pointerPosition(): Promise<{ x: number; y: number }> {
    return this.pointer();
  }

  async a11yTree(
    request: A11yTreeRequest,
    denyApps?: readonly string[],
  ): Promise<{ available: boolean; nodes: A11yNode[] }> {
    return this.atspiA11y.a11yTree(request, denyApps);
  }

  async a11yAct(request: A11yActRequest): Promise<void> {
    return this.atspiA11y.a11yAct(request);
  }

  private checkOverride(): void {
    const status = this.override?.check();
    if (status !== undefined && !status.ok) {
      throw new GuiBackendError(status.code, "override active");
    }
  }

  /** Runs a command, turning "not installed" into a refusal the node can report. */
  private async exec(
    cmd: readonly string[],
    options?: { env?: Record<string, string>; stdin?: string },
  ): Promise<CommandResult> {
    let result: CommandResult;
    try {
      result = await this.run(cmd, {
        env: {
          ...(this.display ? { DISPLAY: this.display } : {}),
          ...(options?.env ?? {}),
        },
        ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
      });
    } catch (e) {
      if (isMissing(e)) {
        throw new GuiBackendError("no_backend", cmd[0] ?? "command");
      }
      throw e;
    }
    if (result.code !== 0 && result.stdout.byteLength === 0) {
      throw new GuiBackendError(
        "no_consent",
        result.stderr.trim().slice(0, 200) || cmd[0] || "command",
      );
    }
    return result;
  }
}

/** X11's pointer buttons: left, middle, right. */
const BUTTONS: Record<string, number> = { left: 1, middle: 2, right: 3 };

function parseRawWmctrlLine(line: string): {
  id: string;
  app: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
} | null {
  const fields = line.trim().split(/\s+/);
  if (fields.length < 8) return null;
  const id = fields[0];
  const app = fields[6];
  if (id === undefined || app === undefined) return null;
  const title = fields.slice(8).join(" ");
  return {
    id,
    app: app.split(".").pop() ?? app,
    title: title.slice(0, 400),
    x: Number(fields[2]),
    y: Number(fields[3]),
    width: Number(fields[4]),
    height: Number(fields[5]),
  };
}

/**
 * One line of `wmctrl -lxG`: the window id, the desktop it is on, the geometry (x, y,
 * width, height), the WM_CLASS, the host and the title (the rest of the line). A line
 * that doesn't parse is skipped: the window list is a listing, and a window the helper
 * can't read is one the deny-list can't see, so the node treats an unreadable window as
 * absent rather than as safe.
 */
export function parseWindow(
  line: string,
  focused: string | undefined,
): GuiWindow | null {
  const fields = line.trim().split(/\s+/);
  // Eight columns are the window itself: the title may be empty, and an empty title is
  // still a window the deny-list has to see.
  if (fields.length < 8) return null;
  const [id, , x, y, width, height, app] = fields;
  if (id === undefined || app === undefined) return null;
  const title = fields.slice(8).join(" ");
  const box = clipBox(Number(x), Number(y), Number(width), Number(height));
  // A box with no on-screen area cannot be hit or seen; a line without one is as
  // unreadable as a line with too few columns.
  if (box === null) return null;
  return {
    id,
    // The class is "instance.class"; the class is the app's own name.
    app: app.split(".").pop() ?? app,
    title: title.slice(0, 400),
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    ...(focused !== undefined && sameWindow(id, focused)
      ? { focused: true }
      : {}),
  };
}

/**
 * The on-screen part of one window box, or `null` when none is left. The origin moves to
 * 0 but the far edge stays put: clamping x alone would turn an 800 px window at x = -400
 * (which really spans [-400, 400)) into [0, 800) and let it cover a protected window at
 * x = 600. The helper wire has no negative coordinates, so the off-screen part is cut.
 */
function clipBox(
  x: number,
  y: number,
  width: number,
  height: number,
): { x: number; y: number; width: number; height: number } | null {
  if (![x, y, width, height].every(Number.isFinite)) {
    // Unreadable geometry: keep the window as a zero-area box, so a protected app still
    // makes the screenshot guard refuse, but no point can land in it.
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const clippedWidth = x + width - left;
  const clippedHeight = y + height - top;
  if (clippedWidth <= 0 || clippedHeight <= 0) return null;
  return { x: left, y: top, width: clippedWidth, height: clippedHeight };
}

/** Two ids of the same window, however each of them wrote the number. */
function sameWindow(a: string, b: string): boolean {
  const left = Number.parseInt(a.replace(/^0x/i, ""), 16);
  const right = Number.parseInt(b.replace(/^0x/i, ""), 16);
  return Number.isFinite(left) && left === right;
}

/** Normalizes cross-platform BokyBot key aliases onto X11/xdotool keysym names. */
function normalizeX11Key(key: string): string {
  switch (key.toLowerCase()) {
    case "cmd":
    case "command":
    case "win":
    case "meta":
    case "super":
      return "Super_L";
    case "option":
      return "Alt_L";
    default:
      return key;
  }
}

/**
 * Wires a Windows `UiaProvider` behind `GuiBackend` (a11yTree / a11yAct).
 */
export function withUiaProvider(
  base: GuiBackend,
  uia: UiaProvider,
): GuiBackend {
  const pointerPosition = base.pointerPosition;
  const focusWindow = base.focusWindow;
  const stroke = base.stroke;
  const arrangeWindow = base.arrangeWindow;
  const rawWindows = base.rawWindows;
  return {
    screenshot: (display, options) => base.screenshot(display, options),
    mouse: (req, options) => base.mouse(req, options),
    keyboard: (req, options) => base.keyboard(req, options),
    windows: () => base.windows(),
    ...(stroke !== undefined
      ? {
          stroke: (req, hooks, options) =>
            stroke.call(base, req, hooks, options),
        }
      : {}),
    ...(arrangeWindow !== undefined
      ? {
          arrangeWindow: (windowId, state, denyApps) =>
            arrangeWindow.call(base, windowId, state, denyApps),
        }
      : {}),
    ...(rawWindows !== undefined
      ? { rawWindows: () => rawWindows.call(base) }
      : {}),
    ...(focusWindow !== undefined
      ? {
          focusWindow: (windowId, denyApps) =>
            focusWindow.call(base, windowId, denyApps),
        }
      : {}),
    ...(pointerPosition !== undefined
      ? { pointerPosition: () => pointerPosition.call(base) }
      : {}),
    async a11yTree(request, denyApps) {
      const deny = denyApps ?? [];
      const res = await uia.getTree({
        ...(request.interactiveOnly !== undefined
          ? { interactiveOnly: request.interactiveOnly }
          : {}),
        ...(request.maxNodes !== undefined
          ? { maxNodes: request.maxNodes }
          : {}),
        allowWindow: allowWindowByDenyApps(deny),
      });
      return { available: res.available, nodes: res.nodes };
    },
    async a11yAct(request) {
      if (request.handle.kind !== "uia") {
        throw new GuiBackendError("unsupported", "expected uia handle");
      }
      const res = await uia.performAction({
        runtimeId: request.handle.runtimeId,
        action: request.action,
        ...(request.text !== undefined ? { text: request.text } : {}),
      });
      if (!res.ok) {
        throw new GuiBackendError("unsupported", res.reason ?? "uia_failed");
      }
    },
  };
}

/**
 * A PNG's own width and height, from its header. The helper doesn't need an image
 * library to know how big the picture is.
 */
export function pngSize(
  png: Uint8Array,
): { width: number; height: number } | null {
  if (png.byteLength < 24) return null;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  if (view.getUint32(0) !== 0x89504e47) return null;
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

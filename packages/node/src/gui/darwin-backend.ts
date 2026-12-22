/**
 * Native macOS (`darwin`) GUI backend implementing full Skydive-speed parity with Linux:
 * - Zero per-step process spawns (`CGEvent` mouse/stroke/scroll/keyboard, `CGWindowList`
 *   Z-order listing, `AXUIElement` focus/maximize/fullscreen, `CGEventSourceKeyState`
 *   Esc+Esc monitoring via `darwin-native.ts`).
 * - Retina 1:1 HiDPI coordinate accuracy: captures physical Retina pixels (e.g. 2880×1800)
 *   and downscales to logical display points (1440×900) BEFORE encoding PNG at zlib level 2,
 *   so screenshot pixels, `CGWindowBounds`, and `CGEvent` points match 1:1 everywhere.
 * - Atomic `gui_batch` + smooth polyline `stroke` with per-point SEC-40 hooks and
 *   button-release `finally` guarantee.
 * - Canonical window geometry (`arrangeWindow("maximize" | "fullscreen")`, idempotent)
 *   using Accessibility `AXFullScreen` and `AXPosition`/`AXSize`.
 * - macOS TCC permission checks (`AXIsProcessTrusted` / `CGPreflightScreenCaptureAccess`)
 *   returning `no_consent`, physical user cursor-drift yield (`> 24px`), and `Esc+Esc`
 *   kill-switch latching.
 */
import {
  computeFrameLumaDigestFromRgba,
  downscaleRgba,
  encodePngRgba,
} from "../a11y/index.ts";
import {
  DARWIN_KEYCODES,
  DARWIN_MODIFIER_FLAGS,
  type DarwinMouseEventKind,
  type DarwinNativeApi,
  type DarwinRawDisplay,
  type DarwinRawWindow,
  loadDarwinNativeApi,
} from "./darwin-native.ts";
import {
  type GuiArrangeState,
  type GuiButton,
  MAX_LISTED,
  MAX_PNG_BYTES,
} from "./def.ts";
import { windowIsProtected } from "./guard.ts";
import type { GuiDisplay, GuiWindow } from "./helper.ts";
import {
  type BackendScreenshot,
  type GuiBackend,
  GuiBackendError,
  type InputOptions,
  type KeyboardRequest,
  type MouseRequest,
  type RawWindowGeometry,
  type StrokeHooks,
  type StrokeRequest,
} from "./helper-backend.ts";
import type { OverrideMonitor } from "./override.ts";

const FOCUS_SETTLE_TIMEOUT_MS = 400;
const FOCUS_POLL_INTERVAL_MS = 40;
const ARRANGE_SETTLE_TIMEOUT_MS = 900;
const ESC_POLL_INTERVAL_MS = 25;

export interface DarwinBackendOptions {
  /** Injectable native macOS API (defaults to lazy `bun:ffi` `loadDarwinNativeApi()`). */
  api?: DarwinNativeApi | null;
  /** Physical-override and kill-switch monitor. */
  override?: OverrideMonitor;
  /** Extra protected apps (SEC-40). */
  denyApps?: readonly string[];
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

function buttonKinds(button: GuiButton): {
  down: DarwinMouseEventKind;
  up: DarwinMouseEventKind;
  drag: DarwinMouseEventKind;
} {
  switch (button) {
    case "right":
      return { down: "right_down", up: "right_up", drag: "right_drag" };
    case "middle":
      return { down: "other_down", up: "other_up", drag: "other_drag" };
    case "left":
      return { down: "left_down", up: "left_up", drag: "left_drag" };
  }
}

function clipWindowBox(
  x: number,
  y: number,
  width: number,
  height: number,
): { x: number; y: number; width: number; height: number } | null {
  if (![x, y, width, height].every(Number.isFinite)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const left = Math.max(0, Math.round(x));
  const top = Math.max(0, Math.round(y));
  const clippedW = Math.round(x + width) - left;
  const clippedH = Math.round(y + height) - top;
  if (clippedW <= 0 || clippedH <= 0) return null;
  return { x: left, y: top, width: clippedW, height: clippedH };
}

function toGuiWindow(raw: DarwinRawWindow): GuiWindow | null {
  const box = clipWindowBox(raw.x, raw.y, raw.width, raw.height);
  if (box === null) return null;
  return {
    id: raw.id,
    app: raw.app.slice(0, 200) || "app",
    title: raw.title.slice(0, 400),
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    ...(raw.focused ? { focused: true } : {}),
    ...(raw.minimized ? { minimized: true } : {}),
    ...(raw.fullscreen ? { fullscreen: true } : {}),
  };
}

function resolveKeycode(name: string): number {
  const code = DARWIN_KEYCODES[name.toLowerCase()];
  if (code === undefined) {
    throw new GuiBackendError("unsupported", `unknown macOS key: ${name}`);
  }
  return code;
}

function containingDisplay(
  win: DarwinRawWindow,
  displays: readonly DarwinRawDisplay[],
): DarwinRawDisplay | undefined {
  const cx = win.x + win.width / 2;
  const cy = win.y + win.height / 2;
  return (
    displays.find(
      (d) =>
        cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height,
    ) ??
    displays.find((d) => d.primary) ??
    displays[0]
  );
}

export class DarwinBackend implements GuiBackend {
  private readonly override: OverrideMonitor | undefined;
  private readonly baseDenyApps: readonly string[];
  private readonly nowImpl: () => number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly apiOverride: DarwinNativeApi | null | undefined;
  private apiInstance: DarwinNativeApi | null | undefined;
  private escTimer: ReturnType<typeof setInterval> | undefined;
  private escWasDown = false;
  private injectingKeyboard = false;

  constructor(options: DarwinBackendOptions = {}) {
    this.apiOverride = options.api;
    this.override = options.override;
    this.baseDenyApps = options.denyApps ?? [];
    this.nowImpl = options.now ?? Date.now;
    this.sleepImpl = options.sleep ?? ((ms) => Bun.sleep(ms));
  }

  private requireApi(): DarwinNativeApi {
    if (this.apiInstance === undefined) {
      this.apiInstance =
        this.apiOverride !== undefined
          ? this.apiOverride
          : loadDarwinNativeApi();
    }
    if (this.apiInstance === null) {
      throw new GuiBackendError("no_backend", "darwin native API unavailable");
    }
    return this.apiInstance;
  }

  private requireAccessibility(api: DarwinNativeApi): void {
    if (!api.isAccessibilityTrusted()) {
      throw new GuiBackendError(
        "no_consent",
        "macOS Accessibility permission not granted",
      );
    }
  }

  /** Starts the background `Esc+Esc` physical kill-switch poller. */
  start(): void {
    if (this.escTimer !== undefined || this.override === undefined) return;
    let api: DarwinNativeApi;
    try {
      api = this.requireApi();
    } catch {
      return;
    }
    this.escWasDown = false;
    this.escTimer = setInterval(() => {
      try {
        const down = api.isEscapePressed();
        if (down && !this.escWasDown && !this.injectingKeyboard) {
          this.override?.recordKeyEvent("Escape");
        }
        this.escWasDown = down;
      } catch {
        // Ignore transient poll errors.
      }
    }, ESC_POLL_INTERVAL_MS);
    this.escTimer.unref?.();
  }

  /** Stops the background `Esc+Esc` poller and closes the resident JXA worker. */
  stop(): void {
    if (this.escTimer !== undefined) {
      clearInterval(this.escTimer);
      this.escTimer = undefined;
    }
    this.escWasDown = false;
    this.apiInstance?.close();
  }

  /** Releases any transient capture resources on physical override / panic. */
  releaseCapture(): void {
    // Capture is per-request; no persistent capture stream to tear down.
  }

  private checkOverride(): void {
    const status = this.override?.check();
    if (status !== undefined && !status.ok) {
      throw new GuiBackendError(status.code, "override active");
    }
  }

  private async checkDrift(api: DarwinNativeApi): Promise<void> {
    if (this.override === undefined) return;
    const live = await api.getCursorPos();
    const drift = this.override.checkPointerDrift(live.x, live.y);
    if (!drift.ok) {
      throw new GuiBackendError("user_intervened", "pointer moved by user");
    }
  }

  async pointerPosition(): Promise<{ x: number; y: number }> {
    return this.requireApi().getCursorPos();
  }

  async windows(): Promise<{ displays: GuiDisplay[]; windows: GuiWindow[] }> {
    const api = this.requireApi();
    const rawDisplays = await api.listDisplays();
    const displays: GuiDisplay[] = rawDisplays
      .slice(0, MAX_LISTED)
      .map((d) => ({
        id: d.id,
        name: d.name,
        width: d.width,
        height: d.height,
        primary: d.primary,
      }));
    const windows: GuiWindow[] = [];
    for (const raw of api.listWindows()) {
      const converted = toGuiWindow(raw);
      if (converted !== null) windows.push(converted);
      if (windows.length >= MAX_LISTED) break;
    }
    return { displays, windows };
  }

  async rawWindows(): Promise<RawWindowGeometry[]> {
    const api = this.requireApi();
    return api
      .listWindows()
      .slice(0, MAX_LISTED)
      .map((w) => ({
        id: w.id,
        x: Math.round(w.x),
        y: Math.round(w.y),
        width: Math.max(0, Math.round(w.width)),
        height: Math.max(0, Math.round(w.height)),
        ...(w.minimized ? { minimized: true } : {}),
        ...(w.fullscreen ? { fullscreen: true } : {}),
      }));
  }

  async screenshot(display?: string): Promise<BackendScreenshot> {
    const api = this.requireApi();
    if (!api.hasScreenCapturePermission()) {
      throw new GuiBackendError(
        "no_consent",
        "macOS Screen Recording permission not granted",
      );
    }
    const displays = await api.listDisplays();
    const target =
      display !== undefined
        ? displays.find((d) => d.id === display || d.name === display)
        : (displays.find((d) => d.primary) ?? displays[0]);
    if (target === undefined) {
      throw new GuiBackendError(
        display !== undefined ? "display_not_found" : "no_backend",
        display ?? "no active display",
      );
    }
    let frame: { rgba: Uint8Array; width: number; height: number };
    try {
      frame = await api.captureDisplay(target);
    } catch (error) {
      throw new GuiBackendError(
        "unsupported",
        error instanceof Error ? error.message : "capture failed",
      );
    }
    let width = frame.width;
    let height = frame.height;
    let rgba = frame.rgba;
    let png: Uint8Array;
    let lumaDigest: Uint8Array | undefined;
    try {
      // Retina HiDPI normalization: downscale physical backing pixels (e.g. 2880x1800)
      // to logical display points (1440x900) so screenshot coords == CGEvent points 1:1.
      if (
        target.width > 0 &&
        target.height > 0 &&
        (width > target.width || height > target.height)
      ) {
        const logicalRgba = downscaleRgba(
          rgba,
          width,
          height,
          target.width,
          target.height,
        );
        rgba.fill(0);
        rgba = logicalRgba;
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
      display: target.id,
      ...(lumaDigest !== undefined ? { lumaDigest } : {}),
    };
  }

  async mouse(
    request: MouseRequest,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }> {
    const api = this.requireApi();
    this.requireAccessibility(api);
    this.checkOverride();
    await this.checkDrift(api);
    const x = request.x ?? 0;
    const y = request.y ?? 0;

    switch (request.action) {
      case "move": {
        api.postMouseEvent("move", x, y);
        break;
      }
      case "click":
      case "double_click":
      case "right_click": {
        const which: GuiButton =
          request.action === "right_click" ? "right" : request.button;
        const { down, up } = buttonKinds(which);
        api.postMouseEvent("move", x, y);
        api.postMouseEvent(down, x, y, 1);
        api.postMouseEvent(up, x, y, 1);
        if (request.action === "double_click") {
          await this.sleepImpl(options?.pace === "fast" ? 30 : 50);
          this.checkOverride();
          api.postMouseEvent(down, x, y, 2);
          api.postMouseEvent(up, x, y, 2);
        }
        break;
      }
      case "drag": {
        const toX = request.toX ?? x;
        const toY = request.toY ?? y;
        const { down, up, drag } = buttonKinds(request.button);
        api.postMouseEvent("move", x, y);
        api.postMouseEvent(down, x, y, 1);
        try {
          const steps = Math.min(
            20,
            Math.max(1, Math.round((request.durationMs ?? 0) / 30)),
          );
          for (let s = 1; s <= steps; s += 1) {
            this.checkOverride();
            const px = Math.round(x + ((toX - x) * s) / steps);
            const py = Math.round(y + ((toY - y) * s) / steps);
            api.postMouseEvent(drag, px, py);
            if (request.durationMs !== undefined && request.durationMs > 0) {
              await this.sleepImpl(Math.max(1, request.durationMs / steps));
            }
          }
        } finally {
          try {
            api.postMouseEvent(up, toX, toY, 1);
          } catch {
            // Never leave button held.
          }
        }
        break;
      }
      case "scroll": {
        const vertical = request.dy ?? 0;
        const horizontal = request.dx ?? 0;
        if (vertical === 0 && horizontal === 0) {
          throw new GuiBackendError("unsupported", "no scroll amount");
        }
        if (request.x !== undefined && request.y !== undefined) {
          api.postMouseEvent("move", request.x, request.y);
        }
        // CoreGraphics pixel scroll: negative Y scrolls down (matches wheel convention).
        api.postScrollEvent(-vertical, -horizontal);
        break;
      }
    }
    const after =
      request.action === "scroll" &&
      request.x === undefined &&
      request.y === undefined
        ? await api.getCursorPos()
        : request.action === "drag"
          ? { x: request.toX ?? x, y: request.toY ?? y }
          : { x, y };
    this.override?.recordBotPointer(after.x, after.y);
    return after;
  }

  /**
   * Smooth polyline stroke with the mouse button held throughout (`gui_batch`).
   * Posts `kCGEvent*MouseDown` -> `kCGEvent*MouseDragged` per point -> `kCGEvent*MouseUp`
   * in `finally`, running per-point SEC-40 hooks and `recordBotPointer`.
   */
  async stroke(
    request: StrokeRequest,
    hooks?: StrokeHooks,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }> {
    const api = this.requireApi();
    this.requireAccessibility(api);
    this.checkOverride();
    await this.checkDrift(api);
    const points = request.points;
    const first = points[0];
    if (first === undefined) {
      throw new GuiBackendError("unsupported", "empty stroke");
    }
    const { down, up, drag } = buttonKinds(request.button);
    const list = () => this.windows();

    await hooks?.beforePoint?.(first.x, first.y, 0, list);
    api.postMouseEvent("move", first.x, first.y);
    this.override?.recordBotPointer(first.x, first.y);
    hooks?.afterPoint?.(first.x, first.y, 0);

    let last = first;
    try {
      api.postMouseEvent(down, first.x, first.y, 1);
      const holdMs = options?.pace === "fast" ? 8 : 14;
      if (holdMs > 0) await this.sleepImpl(holdMs);

      for (let i = 1; i < points.length; i += 1) {
        const p = points[i];
        if (p === undefined) continue;
        await hooks?.beforePoint?.(p.x, p.y, i, list);
        api.postMouseEvent(drag, p.x, p.y);
        this.override?.recordBotPointer(p.x, p.y);
        hooks?.afterPoint?.(p.x, p.y, i);
        last = p;
        if (request.stepMs > 0 && i < points.length - 1) {
          await this.sleepImpl(request.stepMs);
        }
      }
    } finally {
      try {
        api.postMouseEvent(up, last.x, last.y, 1);
      } catch {
        // Never leave the mouse button stuck down.
      }
    }
    return { x: last.x, y: last.y };
  }

  async keyboard(
    request: KeyboardRequest,
    _options?: InputOptions,
  ): Promise<void> {
    const api = this.requireApi();
    this.requireAccessibility(api);
    this.checkOverride();
    this.injectingKeyboard = true;
    try {
      switch (request.action) {
        case "type": {
          const text = request.text ?? "";
          let segment = "";
          const flushSegment = (): void => {
            if (segment.length === 0) return;
            this.checkOverride();
            api.postUnicodeText(segment);
            segment = "";
          };
          for (let i = 0; i < text.length; i += 1) {
            const ch = text[i] ?? "";
            if (ch === "\n") {
              flushSegment();
              api.postKeyEvent(0x24, true, 0n);
              api.postKeyEvent(0x24, false, 0n);
            } else if (ch === "\r") {
              if (text[i + 1] !== "\n") {
                flushSegment();
                api.postKeyEvent(0x24, true, 0n);
                api.postKeyEvent(0x24, false, 0n);
              }
            } else if (ch === "\t") {
              flushSegment();
              api.postKeyEvent(0x30, true, 0n);
              api.postKeyEvent(0x30, false, 0n);
            } else {
              segment += ch;
            }
          }
          flushSegment();
          break;
        }
        case "press": {
          const code = resolveKeycode(request.key ?? "");
          api.postKeyEvent(code, true, 0n);
          api.postKeyEvent(code, false, 0n);
          break;
        }
        case "hotkey": {
          const keys = request.keys ?? [];
          if (keys.length === 0) {
            throw new GuiBackendError("unsupported", "empty hotkey");
          }
          const modifiers: { code: number; flag: bigint }[] = [];
          const primaries: number[] = [];
          for (const k of keys) {
            const lower = k.toLowerCase();
            const flag = DARWIN_MODIFIER_FLAGS[lower];
            const code = resolveKeycode(lower);
            if (flag !== undefined) {
              modifiers.push({ code, flag });
            } else {
              primaries.push(code);
            }
          }
          let flags = 0n;
          const pressedMods: { code: number; flagsBefore: bigint }[] = [];
          try {
            for (const m of modifiers) {
              const prev = flags;
              flags |= m.flag;
              api.postKeyEvent(m.code, true, flags);
              pressedMods.push({ code: m.code, flagsBefore: prev });
            }
            for (const code of primaries) {
              api.postKeyEvent(code, true, flags);
              api.postKeyEvent(code, false, flags);
            }
          } finally {
            for (const m of [...pressedMods].reverse()) {
              try {
                api.postKeyEvent(m.code, false, m.flagsBefore);
              } catch {
                // Always release modifiers.
              }
            }
          }
          break;
        }
      }
    } finally {
      this.injectingKeyboard = false;
    }
  }

  private findRawTarget(
    api: DarwinNativeApi,
    windowId: string,
    denyApps: readonly string[],
  ): DarwinRawWindow {
    const matches = api.listWindows().filter((w) => w.id === windowId);
    if (matches.length > 1) {
      throw new GuiBackendError("unsupported", "duplicate window id");
    }
    const target = matches[0];
    if (target === undefined) {
      throw new GuiBackendError("window_not_found", windowId);
    }
    if (windowIsProtected(target, denyApps)) {
      throw new GuiBackendError("gui_protected_app", "protected target window");
    }
    return target;
  }

  async focusWindow(
    windowId: string,
    denyApps: readonly string[] = [],
  ): Promise<GuiWindow> {
    const api = this.requireApi();
    this.requireAccessibility(api);
    this.checkOverride();
    const deny = [...this.baseDenyApps, ...denyApps];
    const target = this.findRawTarget(api, windowId, deny);
    await api.focusWindow(target.pid, target.title);

    const deadline = this.nowImpl() + FOCUS_SETTLE_TIMEOUT_MS;
    let latest: DarwinRawWindow = target;
    let prevSig = `${target.x},${target.y},${target.width},${target.height}`;
    while (this.nowImpl() < deadline) {
      await this.sleepImpl(FOCUS_POLL_INTERVAL_MS);
      const cur = api.listWindows().find((w) => w.id === windowId);
      if (cur === undefined) break;
      if (windowIsProtected(cur, deny)) {
        throw new GuiBackendError(
          "gui_protected_app",
          "protected target window",
        );
      }
      latest = cur;
      const sig = `${cur.x},${cur.y},${cur.width},${cur.height}`;
      if (cur.focused && sig === prevSig) break;
      prevSig = sig;
    }
    const converted = toGuiWindow(latest);
    if (converted === null) {
      throw new GuiBackendError("window_offscreen", windowId);
    }
    return converted;
  }

  async arrangeWindow(
    windowId: string,
    state: GuiArrangeState,
    denyApps: readonly string[] = [],
  ): Promise<GuiWindow> {
    const api = this.requireApi();
    this.requireAccessibility(api);
    this.checkOverride();
    const deny = [...this.baseDenyApps, ...denyApps];
    await this.focusWindow(windowId, denyApps);
    const before = this.findRawTarget(api, windowId, deny);
    const displays = await api.listDisplays();
    const targetDisplay = containingDisplay(before, displays);
    const curFullScreen =
      api.getWindowFullScreen(before.pid, before.title) ?? before.fullscreen;

    if (state === "fullscreen") {
      if (!curFullScreen) {
        const setOk = api.setWindowFullScreen(before.pid, before.title, true);
        if (!setOk) {
          // Fallback to standard macOS Control+Command+F fullscreen shortcut.
          await this.keyboard({
            id: "arrange",
            op: "keyboard",
            action: "hotkey",
            keys: ["ctrl", "cmd", "f"],
          });
        }
      }
    } else {
      if (curFullScreen) {
        const exited = api.setWindowFullScreen(before.pid, before.title, false);
        if (!exited) {
          await this.keyboard({
            id: "arrange",
            op: "keyboard",
            action: "hotkey",
            keys: ["ctrl", "cmd", "f"],
          });
        }
        await this.sleepImpl(200);
      }
      if (targetDisplay !== undefined) {
        const afterExit = this.findRawTarget(api, windowId, deny);
        const alreadyMaximized =
          Math.abs(afterExit.x - targetDisplay.visibleX) <= 4 &&
          Math.abs(afterExit.y - targetDisplay.visibleY) <= 4 &&
          Math.abs(afterExit.width - targetDisplay.visibleWidth) <= 8 &&
          Math.abs(afterExit.height - targetDisplay.visibleHeight) <= 8;
        if (!alreadyMaximized) {
          api.setWindowFrame(
            afterExit.pid,
            afterExit.title,
            targetDisplay.visibleX,
            targetDisplay.visibleY,
            targetDisplay.visibleWidth,
            targetDisplay.visibleHeight,
          );
        }
      }
    }

    const deadline = this.nowImpl() + ARRANGE_SETTLE_TIMEOUT_MS;
    let latest = this.findRawTarget(api, windowId, deny);
    let prevSig = `${latest.x},${latest.y},${latest.width},${latest.height},${latest.fullscreen}`;
    let stableTicks = 0;
    while (this.nowImpl() < deadline) {
      await this.sleepImpl(FOCUS_POLL_INTERVAL_MS);
      const cur = api.listWindows().find((w) => w.id === windowId);
      if (cur === undefined) break;
      if (windowIsProtected(cur, deny)) {
        throw new GuiBackendError(
          "gui_protected_app",
          "protected target window",
        );
      }
      latest = cur;
      const fsNow =
        api.getWindowFullScreen(cur.pid, cur.title) ?? cur.fullscreen;
      const sig = `${cur.x},${cur.y},${cur.width},${cur.height},${fsNow}`;
      const desiredMet = state === "fullscreen" ? fsNow : !fsNow;
      if (sig === prevSig) {
        stableTicks += 1;
        if (desiredMet && stableTicks >= 2) break;
      } else {
        stableTicks = 0;
        prevSig = sig;
      }
    }
    const finalFs =
      api.getWindowFullScreen(latest.pid, latest.title) ?? latest.fullscreen;
    const converted = toGuiWindow({ ...latest, fullscreen: finalFs });
    if (converted === null) {
      throw new GuiBackendError("window_offscreen", windowId);
    }
    return converted;
  }
}

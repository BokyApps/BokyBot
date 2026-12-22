/**
 * Native Windows (`win32`) GUI backend implementing full Skydive-speed parity with Linux:
 * - Zero per-step process spawns (`SendInput`, `BitBlt`, `GetCursorPos`, `ShowWindowAsync`,
 *   `SetForegroundWindow` via `win32-native.ts`).
 * - Atomic `gui_batch` + smooth polyline `stroke` with per-point SEC-40 hooks and
 *   button-release `finally` guarantee.
 * - Canonical window geometry (`arrangeWindow("maximize" | "fullscreen")`, idempotent)
 *   and `focusWindow` with foreground-lock handling and focus verification before toggles.
 * - Per-Monitor V2 DPI Awareness so displays, window boxes, UIA bounds, screenshots,
 *   and pointer coordinates match 1:1 across 100%/125%/150%/200% HiDPI scaling.
 * - SEC-40 protected-app filtering (including negative-origin secondary monitors and
 *   fail-closed unnamed windows), physical user cursor-drift yield (`> 24px`),
 *   background `Esc+Esc` kill-switch polling, and Windows UI Automation (`UiaProvider`).
 */
import {
  type A11yNode,
  computeFrameLumaDigestFromRgba,
  downscaleRgba,
  encodePngRgba,
} from "../a11y/index.ts";
import {
  type GuiArrangeState,
  type GuiButton,
  MAX_LISTED,
  MAX_PNG_BYTES,
} from "./def.ts";
import { windowIsProtected } from "./guard.ts";
import type { GuiDisplay, GuiWindow } from "./helper.ts";
import {
  type A11yActRequest,
  type A11yTreeRequest,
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
import { UiaProvider } from "./uia.ts";
import {
  KEYEVENTF_EXTENDEDKEY,
  KEYEVENTF_KEYUP,
  KEYEVENTF_UNICODE,
  loadWin32NativeApi,
  MOUSEEVENTF_ABSOLUTE,
  MOUSEEVENTF_HWHEEL,
  MOUSEEVENTF_LEFTDOWN,
  MOUSEEVENTF_LEFTUP,
  MOUSEEVENTF_MIDDLEDOWN,
  MOUSEEVENTF_MIDDLEUP,
  MOUSEEVENTF_MOVE,
  MOUSEEVENTF_RIGHTDOWN,
  MOUSEEVENTF_RIGHTUP,
  MOUSEEVENTF_VIRTUALDESK,
  MOUSEEVENTF_WHEEL,
  toWin32AbsoluteCoords,
  WHEEL_DELTA,
  WIN32_EXTENDED_VKS,
  WIN32_VK,
  type Win32KeyEvent,
  type Win32MouseEvent,
  type Win32NativeApi,
  type Win32RawWindow,
} from "./win32-native.ts";

const FOCUS_SETTLE_TIMEOUT_MS = 400;
const FOCUS_POLL_INTERVAL_MS = 40;
const ARRANGE_SETTLE_TIMEOUT_MS = 800;
const ESC_POLL_INTERVAL_MS = 25;
const MAX_WIN32_TYPE_CHUNK = 128;

export interface Win32BackendOptions {
  /** Injectable native Win32 API (defaults to lazy `bun:ffi` `loadWin32NativeApi()`). */
  api?: Win32NativeApi | null;
  /** Physical-override and kill-switch monitor. */
  override?: OverrideMonitor;
  /** Extra protected apps excluded before UIA queries. */
  denyApps?: readonly string[];
  /** Optional Windows UIA provider (created lazily when omitted). */
  uia?: UiaProvider;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

function buttonFlags(button: GuiButton): { down: number; up: number } {
  switch (button) {
    case "right":
      return { down: MOUSEEVENTF_RIGHTDOWN, up: MOUSEEVENTF_RIGHTUP };
    case "middle":
      return { down: MOUSEEVENTF_MIDDLEDOWN, up: MOUSEEVENTF_MIDDLEUP };
    case "left":
      return { down: MOUSEEVENTF_LEFTDOWN, up: MOUSEEVENTF_LEFTUP };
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

function toGuiWindow(raw: Win32RawWindow): GuiWindow {
  // Never drop an unminimized window on a negative-offset secondary monitor: emit a
  // zero-area sentinel so screenshotGuard / keyboardGuard / SEC-40 still see it.
  const box = raw.minimized
    ? {
        x: Math.max(0, Math.round(raw.x)),
        y: Math.max(0, Math.round(raw.y)),
        width: Math.max(0, Math.round(raw.width)),
        height: Math.max(0, Math.round(raw.height)),
      }
    : (clipWindowBox(raw.x, raw.y, raw.width, raw.height) ?? {
        x: 0,
        y: 0,
        width: 0,
        height: 0,
      });
  return {
    id: raw.id,
    // Keep empty app name empty so guard.ts `appIsDenied("")` fails closed (SEC-40).
    app: raw.app.slice(0, 200),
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

function resolveVk(keyName: string): number {
  const vk = WIN32_VK[keyName.toLowerCase()];
  if (vk === undefined) {
    throw new GuiBackendError("unsupported", `unknown win32 key: ${keyName}`);
  }
  return vk;
}

function keyEvent(vk: number, up: boolean): Win32KeyEvent {
  let flags = up ? KEYEVENTF_KEYUP : 0;
  if (WIN32_EXTENDED_VKS.has(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
  return { vk, scan: 0, flags };
}

export class Win32Backend implements GuiBackend {
  private readonly override: OverrideMonitor | undefined;
  private readonly baseDenyApps: readonly string[];
  private readonly nowImpl: () => number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly apiOverride: Win32NativeApi | null | undefined;
  private apiInstance: Win32NativeApi | null | undefined;
  private dpiInitialized = false;
  private uia: UiaProvider | undefined;
  private escTimer: ReturnType<typeof setInterval> | undefined;
  private escWasDown = false;
  private injectingKeyboard = false;

  constructor(options: Win32BackendOptions = {}) {
    this.apiOverride = options.api;
    this.override = options.override;
    this.baseDenyApps = options.denyApps ?? [];
    this.uia = options.uia;
    this.nowImpl = options.now ?? Date.now;
    this.sleepImpl = options.sleep ?? ((ms) => Bun.sleep(ms));
  }

  private requireApi(): Win32NativeApi {
    if (this.apiInstance === undefined) {
      this.apiInstance =
        this.apiOverride !== undefined
          ? this.apiOverride
          : loadWin32NativeApi();
    }
    if (this.apiInstance === null) {
      throw new GuiBackendError("no_backend", "win32 native API unavailable");
    }
    if (!this.dpiInitialized) {
      this.dpiInitialized = true;
      this.apiInstance.enableDpiAwareness();
    }
    return this.apiInstance;
  }

  /** Starts the background `Esc+Esc` physical kill-switch poller. */
  start(): void {
    if (this.escTimer !== undefined || this.override === undefined) return;
    let api: Win32NativeApi;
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
        // Never crash the helper on a transient poll failure.
      }
    }, ESC_POLL_INTERVAL_MS);
    this.escTimer.unref?.();
  }

  /** Stops the background `Esc+Esc` poller. */
  stop(): void {
    if (this.escTimer !== undefined) {
      clearInterval(this.escTimer);
      this.escTimer = undefined;
    }
    this.escWasDown = false;
  }

  /** Releases any transient capture resources on physical override / panic. */
  releaseCapture(): void {
    // GDI BitBlt acquires and releases its DC per capture; no persistent stream to tear down.
  }

  private checkOverride(): void {
    const status = this.override?.check();
    if (status !== undefined && !status.ok) {
      throw new GuiBackendError(status.code, "override active");
    }
  }

  private checkDrift(api: Win32NativeApi): void {
    if (this.override === undefined) return;
    const live = api.getCursorPos();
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
    const rawDisplays = api.listDisplays();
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
      windows.push(toGuiWindow(raw));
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
    const displays = api.listDisplays();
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
    let width = target.width;
    let height = target.height;
    let rgba: Uint8Array;
    try {
      rgba = api.captureRect(target.x, target.y, width, height);
    } catch (error) {
      throw new GuiBackendError(
        "unsupported",
        error instanceof Error ? error.message : "capture failed",
      );
    }
    const rawOriginal = rgba;
    let png: Uint8Array;
    let lumaDigest: Uint8Array | undefined;
    try {
      png = encodePngRgba(width, height, rgba, { level: 2, rgb: true });
      if (png.byteLength > MAX_PNG_BYTES && width > 1280) {
        png.fill(0);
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
      rawOriginal.fill(0);
    }
    if (png.byteLength > MAX_PNG_BYTES) {
      png.fill(0);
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
    this.checkOverride();
    this.checkDrift(api);
    const vdesk = api.getVirtualDesktop();
    const x = request.x ?? 0;
    const y = request.y ?? 0;
    const moveTo = (tx: number, ty: number): Win32MouseEvent => {
      const abs = toWin32AbsoluteCoords(tx, ty, vdesk);
      return {
        dx: abs.dx,
        dy: abs.dy,
        mouseData: 0,
        flags:
          MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
      };
    };

    switch (request.action) {
      case "move": {
        api.sendMouseInput([moveTo(x, y)]);
        break;
      }
      case "click":
      case "double_click":
      case "right_click": {
        const which: GuiButton =
          request.action === "right_click" ? "right" : request.button;
        const { down, up } = buttonFlags(which);
        const abs = toWin32AbsoluteCoords(x, y, vdesk);
        const posFlags =
          MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
        api.sendMouseInput([
          { dx: abs.dx, dy: abs.dy, mouseData: 0, flags: posFlags },
          { dx: abs.dx, dy: abs.dy, mouseData: 0, flags: down },
          { dx: abs.dx, dy: abs.dy, mouseData: 0, flags: up },
        ]);
        if (request.action === "double_click") {
          await this.sleepImpl(options?.pace === "fast" ? 30 : 50);
          this.checkOverride();
          api.sendMouseInput([
            { dx: abs.dx, dy: abs.dy, mouseData: 0, flags: down },
            { dx: abs.dx, dy: abs.dy, mouseData: 0, flags: up },
          ]);
        }
        break;
      }
      case "drag": {
        const toX = request.toX ?? x;
        const toY = request.toY ?? y;
        const { down, up } = buttonFlags(request.button);
        const startAbs = toWin32AbsoluteCoords(x, y, vdesk);
        api.sendMouseInput([
          {
            dx: startAbs.dx,
            dy: startAbs.dy,
            mouseData: 0,
            flags:
              MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
          },
          { dx: startAbs.dx, dy: startAbs.dy, mouseData: 0, flags: down },
        ]);
        this.override?.recordBotPointer(x, y);
        try {
          const steps = Math.min(
            20,
            Math.max(1, Math.round((request.durationMs ?? 0) / 30)),
          );
          for (let s = 1; s <= steps; s += 1) {
            this.checkOverride();
            this.checkDrift(api);
            const px = Math.round(x + ((toX - x) * s) / steps);
            const py = Math.round(y + ((toY - y) * s) / steps);
            api.sendMouseInput([moveTo(px, py)]);
            this.override?.recordBotPointer(px, py);
            if (request.durationMs !== undefined && request.durationMs > 0) {
              await this.sleepImpl(Math.max(1, request.durationMs / steps));
            }
          }
        } finally {
          const endAbs = toWin32AbsoluteCoords(toX, toY, vdesk);
          try {
            api.sendMouseInput([
              { dx: endAbs.dx, dy: endAbs.dy, mouseData: 0, flags: up },
            ]);
          } catch {
            // Best-effort release.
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
        const events: Win32MouseEvent[] = [];
        if (request.x !== undefined && request.y !== undefined) {
          events.push(moveTo(request.x, request.y));
        }
        if (vertical !== 0) {
          const notches = Math.min(
            20,
            Math.max(1, Math.round(Math.abs(vertical) / 100)),
          );
          const delta = (vertical > 0 ? -WHEEL_DELTA : WHEEL_DELTA) * notches;
          events.push({
            dx: 0,
            dy: 0,
            mouseData: delta,
            flags: MOUSEEVENTF_WHEEL,
          });
        }
        if (horizontal !== 0) {
          const notches = Math.min(
            20,
            Math.max(1, Math.round(Math.abs(horizontal) / 100)),
          );
          const delta = (horizontal > 0 ? WHEEL_DELTA : -WHEEL_DELTA) * notches;
          events.push({
            dx: 0,
            dy: 0,
            mouseData: delta,
            flags: MOUSEEVENTF_HWHEEL,
          });
        }
        api.sendMouseInput(events);
        break;
      }
    }
    const after = api.getCursorPos();
    this.override?.recordBotPointer(after.x, after.y);
    return after;
  }

  /**
   * Smooth polyline stroke with the mouse button held throughout (`gui_batch`).
   * Runs entirely in-process via `SendInput` with millisecond cadence, per-point SEC-40
   * hook checks, `recordBotPointer`, and guaranteed button release in `finally`.
   */
  async stroke(
    request: StrokeRequest,
    hooks?: StrokeHooks,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }> {
    const api = this.requireApi();
    this.checkOverride();
    this.checkDrift(api);
    const points = request.points;
    const first = points[0];
    if (first === undefined) {
      throw new GuiBackendError("unsupported", "empty stroke");
    }
    const vdesk = api.getVirtualDesktop();
    const { down, up } = buttonFlags(request.button);
    const list = () => this.windows();
    const posFlags =
      MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;

    await hooks?.beforePoint?.(first.x, first.y, 0, list);
    const firstAbs = toWin32AbsoluteCoords(first.x, first.y, vdesk);
    api.sendMouseInput([
      { dx: firstAbs.dx, dy: firstAbs.dy, mouseData: 0, flags: posFlags },
    ]);
    this.override?.recordBotPointer(first.x, first.y);
    hooks?.afterPoint?.(first.x, first.y, 0);

    let last = first;
    try {
      api.sendMouseInput([
        { dx: firstAbs.dx, dy: firstAbs.dy, mouseData: 0, flags: down },
      ]);
      const holdMs = options?.pace === "fast" ? 8 : 14;
      if (holdMs > 0) await this.sleepImpl(holdMs);

      for (let i = 1; i < points.length; i += 1) {
        const p = points[i];
        if (p === undefined) continue;
        await hooks?.beforePoint?.(p.x, p.y, i, list);
        const abs = toWin32AbsoluteCoords(p.x, p.y, vdesk);
        api.sendMouseInput([
          { dx: abs.dx, dy: abs.dy, mouseData: 0, flags: posFlags },
        ]);
        this.override?.recordBotPointer(p.x, p.y);
        hooks?.afterPoint?.(p.x, p.y, i);
        last = p;
        if (request.stepMs > 0 && i < points.length - 1) {
          await this.sleepImpl(request.stepMs);
        }
      }
    } finally {
      const lastAbs = toWin32AbsoluteCoords(last.x, last.y, vdesk);
      try {
        api.sendMouseInput([
          { dx: lastAbs.dx, dy: lastAbs.dy, mouseData: 0, flags: up },
        ]);
      } catch {
        // Never leave the button stuck down.
      }
    }
    return { x: last.x, y: last.y };
  }

  private assertSafeFocusedWindow(
    api: Win32NativeApi,
    denyApps: readonly string[],
  ): void {
    const visible = api.listWindows().filter((w) => !w.minimized);
    const focused = visible.find((w) => w.focused);
    if (focused !== undefined) {
      if (windowIsProtected(focused, denyApps)) {
        throw new GuiBackendError(
          "gui_protected_app",
          "focused window is protected",
        );
      }
      return;
    }
    if (visible.some((w) => windowIsProtected(w, denyApps))) {
      throw new GuiBackendError(
        "gui_protected_app",
        "protected window visible without safe focus",
      );
    }
  }

  async keyboard(
    request: KeyboardRequest,
    _options?: InputOptions,
  ): Promise<void> {
    const api = this.requireApi();
    this.checkOverride();
    this.injectingKeyboard = true;
    try {
      switch (request.action) {
        case "type": {
          const text = request.text ?? "";
          const events: Win32KeyEvent[] = [];
          for (let i = 0; i < text.length; i += 1) {
            const unit = text.charCodeAt(i);
            if (unit === 0x0a) {
              events.push(keyEvent(0x0d, false), keyEvent(0x0d, true));
            } else if (unit === 0x0d) {
              if (text.charCodeAt(i + 1) !== 0x0a) {
                events.push(keyEvent(0x0d, false), keyEvent(0x0d, true));
              }
            } else if (unit === 0x09) {
              events.push(keyEvent(0x09, false), keyEvent(0x09, true));
            } else {
              events.push(
                { vk: 0, scan: unit, flags: KEYEVENTF_UNICODE },
                {
                  vk: 0,
                  scan: unit,
                  flags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                },
              );
            }
            if (events.length >= MAX_WIN32_TYPE_CHUNK * 2) {
              this.checkOverride();
              this.assertSafeFocusedWindow(api, this.baseDenyApps);
              api.sendKeyInput(events);
              events.length = 0;
              this.injectingKeyboard = false;
              await this.sleepImpl(0);
              this.injectingKeyboard = true;
            }
          }
          if (events.length > 0) {
            this.checkOverride();
            this.assertSafeFocusedWindow(api, this.baseDenyApps);
            api.sendKeyInput(events);
          }
          break;
        }
        case "press": {
          const vk = resolveVk(request.key ?? "");
          api.sendKeyInput([keyEvent(vk, false), keyEvent(vk, true)]);
          break;
        }
        case "hotkey": {
          const keys = request.keys ?? [];
          if (keys.length === 0) {
            throw new GuiBackendError("unsupported", "empty hotkey");
          }
          const vks = keys.map(resolveVk);
          const pressed: number[] = [];
          try {
            const downEvents: Win32KeyEvent[] = [];
            for (const vk of vks) {
              downEvents.push(keyEvent(vk, false));
              pressed.push(vk);
            }
            api.sendKeyInput(downEvents);
          } finally {
            if (pressed.length > 0) {
              const upEvents = [...pressed]
                .reverse()
                .map((vk) => keyEvent(vk, true));
              try {
                api.sendKeyInput(upEvents);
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
    api: Win32NativeApi,
    windowId: string,
    denyApps: readonly string[],
  ): Win32RawWindow {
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
    this.checkOverride();
    this.checkDrift(api);
    const deny = [...this.baseDenyApps, ...denyApps];
    const target = this.findRawTarget(api, windowId, deny);
    api.focusWindow(target.hwnd);

    const deadline = this.nowImpl() + FOCUS_SETTLE_TIMEOUT_MS;
    let latest: Win32RawWindow = target;
    let prevSig = `${target.x},${target.y},${target.width},${target.height}`;
    while (this.nowImpl() < deadline) {
      await this.sleepImpl(FOCUS_POLL_INTERVAL_MS);
      this.checkOverride();
      this.checkDrift(api);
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
      if (cur.focused && !cur.minimized && sig === prevSig) break;
      prevSig = sig;
    }
    if (!latest.focused) {
      throw new GuiBackendError("unsupported", "window did not take focus");
    }
    return toGuiWindow(latest);
  }

  async arrangeWindow(
    windowId: string,
    state: GuiArrangeState,
    denyApps: readonly string[] = [],
  ): Promise<GuiWindow> {
    const api = this.requireApi();
    this.checkOverride();
    const deny = [...this.baseDenyApps, ...denyApps];
    await this.focusWindow(windowId, denyApps);
    const before = this.findRawTarget(api, windowId, deny);
    const assertCanSendGlobalToggle = (): void => {
      const visible = api.listWindows().filter((w) => !w.minimized);
      if (visible.some((w) => windowIsProtected(w, deny))) {
        throw new GuiBackendError(
          "gui_protected_app",
          "protected window visible before fullscreen toggle",
        );
      }
      const focusedNow = visible.find((w) => w.id === windowId);
      if (focusedNow === undefined || !focusedNow.focused) {
        throw new GuiBackendError(
          "unsupported",
          "target window lost focus before arrange toggle",
        );
      }
    };

    if (state === "maximize") {
      if (before.fullscreen) {
        assertCanSendGlobalToggle();
        await this.keyboard({
          id: "arrange",
          op: "keyboard",
          action: "press",
          key: "f11",
        });
        await this.sleepImpl(120);
      }
      const afterExit = this.findRawTarget(api, windowId, deny);
      if (!afterExit.maximized) {
        api.maximizeWindow(afterExit.hwnd);
      }
    } else {
      if (!before.fullscreen) {
        assertCanSendGlobalToggle();
        await this.keyboard({
          id: "arrange",
          op: "keyboard",
          action: "press",
          key: "f11",
        });
      }
    }

    const deadline = this.nowImpl() + ARRANGE_SETTLE_TIMEOUT_MS;
    let latest = this.findRawTarget(api, windowId, deny);
    let prevSig = `${latest.x},${latest.y},${latest.width},${latest.height},${latest.maximized},${latest.fullscreen}`;
    let stableTicks = 0;
    while (this.nowImpl() < deadline) {
      await this.sleepImpl(FOCUS_POLL_INTERVAL_MS);
      this.checkOverride();
      this.checkDrift(api);
      const cur = api.listWindows().find((w) => w.id === windowId);
      if (cur === undefined) break;
      if (windowIsProtected(cur, deny)) {
        throw new GuiBackendError(
          "gui_protected_app",
          "protected target window",
        );
      }
      latest = cur;
      const sig = `${cur.x},${cur.y},${cur.width},${cur.height},${cur.maximized},${cur.fullscreen}`;
      const desiredMet =
        state === "fullscreen"
          ? cur.fullscreen
          : cur.maximized && !cur.fullscreen;
      if (sig === prevSig) {
        stableTicks += 1;
        if (desiredMet && stableTicks >= 2) break;
      } else {
        stableTicks = 0;
        prevSig = sig;
      }
    }
    return toGuiWindow(latest);
  }

  private ensureUia(): UiaProvider {
    this.uia ??= new UiaProvider();
    return this.uia;
  }

  async a11yTree(
    request: A11yTreeRequest,
    denyApps: readonly string[] = [],
  ): Promise<{ available: boolean; nodes: A11yNode[] }> {
    const deny = [...this.baseDenyApps, ...denyApps];
    const res = await this.ensureUia().getTree({
      ...(request.interactiveOnly !== undefined
        ? { interactiveOnly: request.interactiveOnly }
        : {}),
      ...(request.maxNodes !== undefined ? { maxNodes: request.maxNodes } : {}),
      allowWindow: (app, title) => !windowIsProtected({ app, title }, deny),
    });
    return { available: res.available, nodes: res.nodes };
  }

  async a11yAct(request: A11yActRequest): Promise<void> {
    this.checkOverride();
    if (request.handle.kind !== "uia") {
      throw new GuiBackendError("unsupported", "expected uia handle");
    }
    const res = await this.ensureUia().performAction({
      runtimeId: request.handle.runtimeId,
      action: request.action,
      ...(request.text !== undefined ? { text: request.text } : {}),
    });
    if (!res.ok) {
      throw new GuiBackendError("unsupported", res.reason ?? "uia_failed");
    }
  }
}

/**
 * Pure `bun:ffi` Win32 native desktop driver (`user32.dll`, `gdi32.dll`, `kernel32.dll`,
 * `dwmapi.dll`) for `Win32Backend`.
 *
 * Design invariants:
 * - **Zero per-step process spawns:** every mouse click, polyline stroke point, scroll,
 *   keystroke, window query, focus/maximize, cursor read, Esc+Esc check, and GDI capture
 *   runs directly in-process through Win32 system DLLs.
 * - **Zero C callbacks:** uses `GetTopWindow` + `GetWindow(GW_HWNDNEXT)` for exact
 *   topmost-first Z-order enumeration and `EnumDisplayDevicesW` + `EnumDisplaySettingsW`
 *   for display enumeration.
 * - **Per-Monitor V2 DPI Awareness:** enabled on thread + process init so display sizes,
 *   `DWMWA_EXTENDED_FRAME_BOUNDS`, `BitBlt` captures, `GetCursorPos`, and `SendInput`
 *   all operate in a single 1:1 physical pixel coordinate space at 100%/125%/150%/200%.
 * - **Non-blocking window state changes:** uses `ShowWindowAsync` so hung windows never
 *   stall the event loop or `Esc+Esc` kill switch.
 * - **100% MIT / zero dependencies:** lazy `require("bun:ffi")` guarded by `win32` +
 *   64-bit (`x64`/`arm64`), so importing on Linux or macOS never touches DLLs.
 */
import { windowIsProtected } from "./guard.ts";
import { encodeWin32Utf16Z } from "./win32-endpoint.ts";

export interface Win32RawDisplay {
  readonly id: string;
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly primary: boolean;
  readonly scale: number;
}

export interface Win32RawWindow {
  readonly hwnd: bigint;
  readonly id: string;
  readonly app: string;
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly focused: boolean;
  readonly minimized: boolean;
  readonly maximized: boolean;
  readonly fullscreen: boolean;
}

export interface Win32Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Win32MouseEvent {
  readonly dx: number;
  readonly dy: number;
  readonly mouseData: number;
  readonly flags: number;
}

export interface Win32KeyEvent {
  readonly vk: number;
  readonly scan: number;
  readonly flags: number;
}

/** Injectable Win32 native surface so `Win32Backend` is 100% unit-testable on Linux/macOS. */
export interface Win32NativeApi {
  enableDpiAwareness(): void;
  getVirtualDesktop(): Win32Rect;
  listDisplays(): Win32RawDisplay[];
  listWindows(): Win32RawWindow[];
  captureRect(x: number, y: number, width: number, height: number): Uint8Array;
  getCursorPos(): { x: number; y: number };
  sendMouseInput(events: readonly Win32MouseEvent[]): void;
  sendKeyInput(events: readonly Win32KeyEvent[]): void;
  isEscapePressed(): boolean;
  focusWindow(hwnd: bigint): boolean;
  maximizeWindow(hwnd: bigint): boolean;
  restoreWindow(hwnd: bigint): boolean;
}

// ── Win32 constants ───────────────────────────────────────────────────────────

export const INPUT_MOUSE = 0;
export const INPUT_KEYBOARD = 1;
/** 64-bit Windows `sizeof(INPUT)` (4-byte type + 4-byte pad + 32-byte union). */
export const WIN32_INPUT_SIZE = 40;

export const MOUSEEVENTF_MOVE = 0x0001;
export const MOUSEEVENTF_LEFTDOWN = 0x0002;
export const MOUSEEVENTF_LEFTUP = 0x0004;
export const MOUSEEVENTF_RIGHTDOWN = 0x0008;
export const MOUSEEVENTF_RIGHTUP = 0x0010;
export const MOUSEEVENTF_MIDDLEDOWN = 0x0020;
export const MOUSEEVENTF_MIDDLEUP = 0x0040;
export const MOUSEEVENTF_WHEEL = 0x0800;
export const MOUSEEVENTF_HWHEEL = 0x1000;
export const MOUSEEVENTF_VIRTUALDESK = 0x4000;
export const MOUSEEVENTF_ABSOLUTE = 0x8000;
export const WHEEL_DELTA = 120;

export const KEYEVENTF_EXTENDEDKEY = 0x0001;
export const KEYEVENTF_KEYUP = 0x0002;
export const KEYEVENTF_UNICODE = 0x0004;

const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SM_CXVIRTUALSCREEN = 78;
const SM_CYVIRTUALSCREEN = 79;
const SM_CXSCREEN = 0;
const SM_CYSCREEN = 1;

const GW_HWNDNEXT = 2;
const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const WS_CAPTION = 0x00c0_0000;
const WS_THICKFRAME = 0x0004_0000;
const WS_EX_TOOLWINDOW = 0x0000_0080;
const WS_EX_APPWINDOW = 0x0004_0000;

const SW_MAXIMIZE = 3;
const SW_RESTORE = 9;

const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
const DWMWA_CLOAKED = 14;

const DISPLAY_DEVICE_ACTIVE = 0x0000_0001;
const DISPLAY_DEVICE_PRIMARY_DEVICE = 0x0000_0004;
const ENUM_CURRENT_SETTINGS = 0xffff_ffff;
const DISPLAY_DEVICEW_BYTES = 840;
const DEVMODEW_BYTES = 220;

const SRCCOPY = 0x00cc_0020;
const CAPTUREBLT = 0x4000_0000;
const DIB_RGB_COLORS = 0;
const BI_RGB = 0;

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4n;
const VK_ESCAPE = 0x1b;

// ── Virtual-Key mapping ───────────────────────────────────────────────────────

/** Standard Win32 Virtual-Key codes for every BokyBot key name (`KEY_RE`). */
export const WIN32_VK: Readonly<Record<string, number>> = (() => {
  const map: Record<string, number> = {
    backspace: 0x08,
    tab: 0x09,
    enter: 0x0d,
    return: 0x0d,
    shift: 0x10,
    shift_l: 0xa0,
    shift_r: 0xa1,
    ctrl: 0x11,
    control: 0x11,
    control_l: 0xa2,
    control_r: 0xa3,
    alt: 0x12,
    alt_l: 0xa4,
    alt_r: 0xa5,
    option: 0x12,
    pause: 0x13,
    capslock: 0x14,
    escape: 0x1b,
    esc: 0x1b,
    space: 0x20,
    pageup: 0x21,
    page_up: 0x21,
    pagedown: 0x22,
    page_down: 0x22,
    end: 0x23,
    home: 0x24,
    left: 0x25,
    arrowleft: 0x25,
    up: 0x26,
    arrowup: 0x26,
    right: 0x27,
    arrowright: 0x27,
    down: 0x28,
    arrowdown: 0x28,
    printscreen: 0x2c,
    insert: 0x2d,
    delete: 0x2e,
    super: 0x5b,
    super_l: 0x5b,
    super_r: 0x5c,
    win: 0x5b,
    meta: 0x5b,
    cmd: 0x5b,
    command: 0x5b,
    semicolon: 0xba,
    equal: 0xbb,
    comma: 0xbc,
    minus: 0xbd,
    period: 0xbe,
    slash: 0xbf,
    grave: 0xc0,
    bracketleft: 0xdb,
    backslash: 0xdc,
    bracketright: 0xdd,
    apostrophe: 0xde,
  };
  for (let n = 1; n <= 24; n += 1) {
    map[`f${n}`] = 0x70 + n - 1;
  }
  for (let i = 0; i < 26; i += 1) {
    map[String.fromCharCode(97 + i)] = 0x41 + i;
  }
  for (let i = 0; i < 10; i += 1) {
    map[String(i)] = 0x30 + i;
  }
  return map;
})();

/** Keys that require `KEYEVENTF_EXTENDEDKEY` on Windows. */
export const WIN32_EXTENDED_VKS = new Set<number>([
  0x21, // PageUp
  0x22, // PageDown
  0x23, // End
  0x24, // Home
  0x25, // Left
  0x26, // Up
  0x27, // Right
  0x28, // Down
  0x2d, // Insert
  0x2e, // Delete
  0x5b, // LWin
  0x5c, // RWin
  0xa3, // RCtrl
  0xa5, // RAlt
]);

/** Maps a virtual-desktop pixel `(x, y)` to Win32 `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK` `0..65535`. */
export function toWin32AbsoluteCoords(
  x: number,
  y: number,
  virtualDesktop: Win32Rect,
): { dx: number; dy: number } {
  const denomX = Math.max(1, virtualDesktop.width - 1);
  const denomY = Math.max(1, virtualDesktop.height - 1);
  const dx = Math.max(
    0,
    Math.min(65_535, Math.round(((x - virtualDesktop.x) * 65_535) / denomX)),
  );
  const dy = Math.max(
    0,
    Math.min(65_535, Math.round(((y - virtualDesktop.y) * 65_535) / denomY)),
  );
  return { dx, dy };
}

/** Encodes `Win32MouseEvent[]` into a 64-bit Windows `INPUT[]` buffer (40 bytes per entry). */
export function buildWin32MouseInputBuffer(
  events: readonly Win32MouseEvent[],
): Uint8Array {
  const buf = new Uint8Array(events.length * WIN32_INPUT_SIZE);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev === undefined) continue;
    const base = i * WIN32_INPUT_SIZE;
    view.setUint32(base, INPUT_MOUSE, true);
    view.setInt32(base + 8, Math.trunc(ev.dx), true);
    view.setInt32(base + 12, Math.trunc(ev.dy), true);
    view.setUint32(base + 16, ev.mouseData >>> 0, true);
    view.setUint32(base + 20, ev.flags >>> 0, true);
    view.setUint32(base + 24, 0, true);
    view.setBigUint64(base + 32, 0n, true);
  }
  return buf;
}

/** Encodes `Win32KeyEvent[]` into a 64-bit Windows `INPUT[]` buffer (40 bytes per entry). */
export function buildWin32KeyInputBuffer(
  events: readonly Win32KeyEvent[],
): Uint8Array {
  const buf = new Uint8Array(events.length * WIN32_INPUT_SIZE);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev === undefined) continue;
    const base = i * WIN32_INPUT_SIZE;
    view.setUint32(base, INPUT_KEYBOARD, true);
    view.setUint16(base + 8, ev.vk & 0xffff, true);
    view.setUint16(base + 10, ev.scan & 0xffff, true);
    view.setUint32(base + 12, ev.flags >>> 0, true);
    view.setUint32(base + 16, 0, true);
    view.setBigUint64(base + 24, 0n, true);
  }
  return buf;
}

/** Converts top-down 32-bit BGRA pixels from `GetDIBits` into opaque RGBA bytes in-place. */
export function bgraToRgbaInPlace(pixels: Uint8Array): Uint8Array {
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    const b = pixels[i] ?? 0;
    const r = pixels[i + 2] ?? 0;
    pixels[i] = r;
    pixels[i + 2] = b;
    pixels[i + 3] = 255;
  }
  return pixels;
}

/** Decodes a NUL-terminated UTF-16LE slice from a byte buffer. */
export function decodeWin32Utf16Z(
  buf: Uint8Array,
  byteOffset = 0,
  maxUnits = Math.floor((buf.byteLength - byteOffset) / 2),
): string {
  const view = new DataView(buf.buffer, buf.byteOffset + byteOffset);
  const units: number[] = [];
  for (let i = 0; i < maxUnits; i += 1) {
    const u = view.getUint16(i * 2, true);
    if (u === 0) break;
    units.push(u);
  }
  return String.fromCharCode(...units);
}

/** Sanitizes a Win32 device name like `\\.\DISPLAY1` into a helper-valid display ID (`DISPLAY1`). */
export function sanitizeWin32DisplayId(rawName: string, index: number): string {
  const cleaned = rawName
    .replace(/^\\\\\.\\/, "")
    .replace(/[^A-Za-z0-9._:-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : `display-${index + 1}`;
}

/** Extracts the process basename without `.exe` from a full Windows executable path, or `""` when unknown. */
export function extractWin32AppName(fullPath: string): string {
  const base = fullPath.split(/[\\/]/).pop()?.trim() ?? "";
  return base.replace(/\.exe$/i, "");
}

/**
 * Heuristic for borderless/style-stripped fullscreen windows on Windows:
 * covers >= 99% of its containing display and either lacks a standard titlebar/frame
 * or matches the full display rectangle (covering the taskbar).
 */
export function isWin32WindowFullscreen(
  win: Win32Rect,
  style: number,
  maximized: boolean,
  displays: readonly Win32RawDisplay[],
): boolean {
  if (win.width <= 0 || win.height <= 0) return false;
  const cx = win.x + win.width / 2;
  const cy = win.y + win.height / 2;
  const mon =
    displays.find(
      (d) =>
        cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height,
    ) ??
    displays.find((d) => d.primary) ??
    displays[0];
  if (mon === undefined || mon.width <= 0 || mon.height <= 0) return false;
  const coversMonitor =
    win.x <= mon.x + 2 &&
    win.y <= mon.y + 2 &&
    win.x + win.width >= mon.x + mon.width - 2 &&
    win.y + win.height >= mon.y + mon.height - 2;
  if (!coversMonitor) return false;
  const hasFrame =
    (style & WS_CAPTION) === WS_CAPTION || (style & WS_THICKFRAME) !== 0;
  return !hasFrame || !maximized;
}

// ── Lazy FFI loader (Windows x64/arm64 only) ──────────────────────────────────

let cachedNative: Win32NativeApi | null | undefined;

export function loadWin32NativeApi(): Win32NativeApi | null {
  if (cachedNative !== undefined) return cachedNative;
  cachedNative = null;
  if (
    process.platform !== "win32" ||
    (process.arch !== "x64" && process.arch !== "arm64")
  ) {
    return cachedNative;
  }
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const user32 = ffi.dlopen("user32.dll", {
      SetProcessDpiAwarenessContext: { args: ["i64"], returns: "i32" },
      SetThreadDpiAwarenessContext: { args: ["i64"], returns: "i64" },
      SetProcessDPIAware: { args: [], returns: "i32" },
      GetSystemMetrics: { args: ["i32"], returns: "i32" },
      GetTopWindow: { args: ["i64"], returns: "i64" },
      GetWindow: { args: ["i64", "u32"], returns: "i64" },
      GetForegroundWindow: { args: [], returns: "i64" },
      IsWindowVisible: { args: ["i64"], returns: "i32" },
      IsIconic: { args: ["i64"], returns: "i32" },
      IsZoomed: { args: ["i64"], returns: "i32" },
      GetWindowLongW: { args: ["i64", "i32"], returns: "i32" },
      GetWindowTextLengthW: { args: ["i64"], returns: "i32" },
      GetWindowTextW: { args: ["i64", "ptr", "i32"], returns: "i32" },
      GetWindowRect: { args: ["i64", "ptr"], returns: "i32" },
      GetWindowThreadProcessId: { args: ["i64", "ptr"], returns: "u32" },
      EnumDisplayDevicesW: {
        args: ["ptr", "u32", "ptr", "u32"],
        returns: "i32",
      },
      EnumDisplaySettingsW: {
        args: ["ptr", "u32", "ptr"],
        returns: "i32",
      },
      GetDC: { args: ["i64"], returns: "i64" },
      ReleaseDC: { args: ["i64", "i64"], returns: "i32" },
      GetCursorPos: { args: ["ptr"], returns: "i32" },
      SendInput: { args: ["u32", "ptr", "i32"], returns: "u32" },
      GetAsyncKeyState: { args: ["i32"], returns: "i16" },
      ShowWindowAsync: { args: ["i64", "i32"], returns: "i32" },
      SetForegroundWindow: { args: ["i64"], returns: "i32" },
      BringWindowToTop: { args: ["i64"], returns: "i32" },
      AttachThreadInput: { args: ["u32", "u32", "i32"], returns: "i32" },
    });
    const gdi32 = ffi.dlopen("gdi32.dll", {
      CreateCompatibleDC: { args: ["i64"], returns: "i64" },
      CreateCompatibleBitmap: { args: ["i64", "i32", "i32"], returns: "i64" },
      SelectObject: { args: ["i64", "i64"], returns: "i64" },
      BitBlt: {
        args: ["i64", "i32", "i32", "i32", "i32", "i64", "i32", "i32", "u32"],
        returns: "i32",
      },
      GetDIBits: {
        args: ["i64", "i64", "u32", "u32", "ptr", "ptr", "u32"],
        returns: "i32",
      },
      DeleteObject: { args: ["i64"], returns: "i32" },
      DeleteDC: { args: ["i64"], returns: "i32" },
    });
    const kernel32 = ffi.dlopen("kernel32.dll", {
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "i64" },
      QueryFullProcessImageNameW: {
        args: ["i64", "u32", "ptr", "ptr"],
        returns: "i32",
      },
      CloseHandle: { args: ["i64"], returns: "i32" },
      GetCurrentThreadId: { args: [], returns: "u32" },
    });
    let dwmGetWindowAttribute:
      | ((hwnd: bigint, attr: number, buf: Uint8Array, size: number) => number)
      | undefined;
    try {
      const dwmapi = ffi.dlopen("dwmapi.dll", {
        DwmGetWindowAttribute: {
          args: ["i64", "u32", "ptr", "u32"],
          returns: "i32",
        },
      });
      dwmGetWindowAttribute = dwmapi.symbols
        .DwmGetWindowAttribute as unknown as (
        hwnd: bigint,
        attr: number,
        buf: Uint8Array,
        size: number,
      ) => number;
    } catch {
      dwmGetWindowAttribute = undefined;
    }

    const u = user32.symbols as unknown as {
      SetProcessDpiAwarenessContext(ctx: bigint): number;
      SetThreadDpiAwarenessContext(ctx: bigint): bigint;
      SetProcessDPIAware(): number;
      GetSystemMetrics(idx: number): number;
      GetTopWindow(hwnd: bigint): bigint;
      GetWindow(hwnd: bigint, cmd: number): bigint;
      GetForegroundWindow(): bigint;
      IsWindowVisible(hwnd: bigint): number;
      IsIconic(hwnd: bigint): number;
      IsZoomed(hwnd: bigint): number;
      GetWindowLongW(hwnd: bigint, idx: number): number;
      GetWindowTextLengthW(hwnd: bigint): number;
      GetWindowTextW(hwnd: bigint, buf: Uint8Array, maxChars: number): number;
      GetWindowRect(hwnd: bigint, rect: Int32Array): number;
      GetWindowThreadProcessId(hwnd: bigint, pidOut: Uint32Array): number;
      EnumDisplayDevicesW(
        device: Uint8Array | null,
        devNum: number,
        out: Uint8Array,
        flags: number,
      ): number;
      EnumDisplaySettingsW(
        device: Uint8Array,
        modeNum: number,
        devMode: Uint8Array,
      ): number;
      GetDC(hwnd: bigint): bigint;
      ReleaseDC(hwnd: bigint, hdc: bigint): number;
      GetCursorPos(pt: Int32Array): number;
      SendInput(count: number, inputs: Uint8Array, cbSize: number): number;
      GetAsyncKeyState(vk: number): number;
      ShowWindowAsync(hwnd: bigint, cmd: number): number;
      SetForegroundWindow(hwnd: bigint): number;
      BringWindowToTop(hwnd: bigint): number;
      AttachThreadInput(
        attach: number,
        attachTo: number,
        fAttach: number,
      ): number;
    };
    const g = gdi32.symbols as unknown as {
      CreateCompatibleDC(hdc: bigint): bigint;
      CreateCompatibleBitmap(hdc: bigint, w: number, h: number): bigint;
      SelectObject(hdc: bigint, obj: bigint): bigint;
      BitBlt(
        dest: bigint,
        x: number,
        y: number,
        w: number,
        h: number,
        src: bigint,
        sx: number,
        sy: number,
        rop: number,
      ): number;
      GetDIBits(
        hdc: bigint,
        bmp: bigint,
        start: number,
        lines: number,
        bits: Uint8Array,
        bmi: Uint8Array,
        usage: number,
      ): number;
      DeleteObject(obj: bigint): number;
      DeleteDC(hdc: bigint): number;
    };
    const k = kernel32.symbols as unknown as {
      OpenProcess(access: number, inherit: number, pid: number): bigint;
      QueryFullProcessImageNameW(
        proc: bigint,
        flags: number,
        buf: Uint8Array,
        lenOut: Uint32Array,
      ): number;
      CloseHandle(h: bigint): number;
      GetCurrentThreadId(): number;
    };

    const readProcessApp = (pid: number): string => {
      if (pid <= 0) return "";
      const hProc = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
      if (hProc === 0n || hProc === -1n) return "";
      try {
        const buf = new Uint8Array(1024);
        const lenOut = new Uint32Array([512]);
        if (k.QueryFullProcessImageNameW(hProc, 0, buf, lenOut) === 0) {
          return "";
        }
        const chars = Math.min(512, lenOut[0] ?? 0);
        return extractWin32AppName(decodeWin32Utf16Z(buf, 0, chars));
      } finally {
        k.CloseHandle(hProc);
      }
    };

    const listDisplaysImpl = (): Win32RawDisplay[] => {
      const displays: Win32RawDisplay[] = [];
      const dd = new Uint8Array(DISPLAY_DEVICEW_BYTES);
      const ddView = new DataView(dd.buffer);
      const dm = new Uint8Array(DEVMODEW_BYTES);
      const dmView = new DataView(dm.buffer);
      for (let i = 0; i < 32; i += 1) {
        dd.fill(0);
        ddView.setUint32(0, DISPLAY_DEVICEW_BYTES, true);
        if (u.EnumDisplayDevicesW(null, i, dd, 0) === 0) break;
        const stateFlags = ddView.getUint32(324, true);
        if ((stateFlags & DISPLAY_DEVICE_ACTIVE) === 0) continue;
        const rawDevName = decodeWin32Utf16Z(dd, 4, 32);
        const rawDevString = decodeWin32Utf16Z(dd, 68, 128);
        if (rawDevName === "") continue;
        dm.fill(0);
        dmView.setUint16(68, DEVMODEW_BYTES, true);
        if (
          u.EnumDisplaySettingsW(
            encodeWin32Utf16Z(rawDevName),
            ENUM_CURRENT_SETTINGS,
            dm,
          ) === 0
        ) {
          continue;
        }
        const x = dmView.getInt32(76, true);
        const y = dmView.getInt32(80, true);
        const width = dmView.getUint32(172, true);
        const height = dmView.getUint32(176, true);
        const logPixels = dmView.getUint16(166, true);
        if (width === 0 || height === 0) continue;
        const id = sanitizeWin32DisplayId(rawDevName, displays.length);
        displays.push({
          id,
          name: (rawDevString || id).slice(0, 200),
          x,
          y,
          width,
          height,
          primary: (stateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE) !== 0,
          scale: logPixels >= 96 ? logPixels / 96 : 1,
        });
      }
      if (displays.length === 0) {
        const w = u.GetSystemMetrics(SM_CXSCREEN);
        const h = u.GetSystemMetrics(SM_CYSCREEN);
        if (w > 0 && h > 0) {
          displays.push({
            id: "DISPLAY1",
            name: "Primary Display",
            x: 0,
            y: 0,
            width: w,
            height: h,
            primary: true,
            scale: 1,
          });
        }
      }
      return displays;
    };

    cachedNative = {
      enableDpiAwareness() {
        try {
          u.SetThreadDpiAwarenessContext(
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
          );
        } catch {
          // Best-effort.
        }
        try {
          if (
            u.SetProcessDpiAwarenessContext(
              DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            ) !== 0
          ) {
            return;
          }
        } catch {
          // Fall back to older DPI awareness API.
        }
        try {
          u.SetProcessDPIAware();
        } catch {
          // Best-effort.
        }
      },

      getVirtualDesktop(): Win32Rect {
        const x = u.GetSystemMetrics(SM_XVIRTUALSCREEN);
        const y = u.GetSystemMetrics(SM_YVIRTUALSCREEN);
        const width = u.GetSystemMetrics(SM_CXVIRTUALSCREEN);
        const height = u.GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if (width > 0 && height > 0) return { x, y, width, height };
        return {
          x: 0,
          y: 0,
          width: Math.max(1, u.GetSystemMetrics(SM_CXSCREEN)),
          height: Math.max(1, u.GetSystemMetrics(SM_CYSCREEN)),
        };
      },

      listDisplays: listDisplaysImpl,

      listWindows(): Win32RawWindow[] {
        const displays = listDisplaysImpl();
        const fg = u.GetForegroundWindow();
        const windows: Win32RawWindow[] = [];
        const rectBuf = new Int32Array(4);
        const dwmRectBytes = new Uint8Array(16);
        const dwmRectView = new DataView(dwmRectBytes.buffer);
        const cloakedBytes = new Uint8Array(4);
        const cloakedView = new DataView(cloakedBytes.buffer);
        const pidOut = new Uint32Array(1);
        const titleBuf = new Uint8Array(1024);

        let hwnd = u.GetTopWindow(0n);
        let guard = 0;
        while (hwnd !== 0n && guard < 2048) {
          guard += 1;
          const next = u.GetWindow(hwnd, GW_HWNDNEXT);
          if (u.IsWindowVisible(hwnd) !== 0) {
            let cloaked = false;
            if (dwmGetWindowAttribute !== undefined) {
              cloakedView.setUint32(0, 0, true);
              if (
                dwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloakedBytes, 4) ===
                  0 &&
                cloakedView.getUint32(0, true) !== 0
              ) {
                cloaked = true;
              }
            }
            if (!cloaked) {
              const exStyle = u.GetWindowLongW(hwnd, GWL_EXSTYLE);
              const isToolWindow =
                (exStyle & WS_EX_TOOLWINDOW) !== 0 &&
                (exStyle & WS_EX_APPWINDOW) === 0;
              const titleLen = u.GetWindowTextLengthW(hwnd);
              const minimized = u.IsIconic(hwnd) !== 0;
              const focused = hwnd === fg;
              let title = "";
              if (titleLen > 0) {
                const maxChars = Math.min(511, titleLen + 1);
                const readChars = u.GetWindowTextW(hwnd, titleBuf, maxChars);
                title = decodeWin32Utf16Z(titleBuf, 0, Math.max(0, readChars));
              }
              pidOut[0] = 0;
              u.GetWindowThreadProcessId(hwnd, pidOut);
              const app = readProcessApp(pidOut[0] ?? 0);
              // Never skip a protected window (e.g. CredentialUIBroker or floating vault popup).
              const protectedWin = windowIsProtected({ app, title });
              if (!isToolWindow || focused || protectedWin) {
                if (title !== "" || focused || protectedWin) {
                  let left = 0;
                  let top = 0;
                  let right = 0;
                  let bottom = 0;
                  let gotRect = false;
                  if (!minimized && dwmGetWindowAttribute !== undefined) {
                    if (
                      dwmGetWindowAttribute(
                        hwnd,
                        DWMWA_EXTENDED_FRAME_BOUNDS,
                        dwmRectBytes,
                        16,
                      ) === 0
                    ) {
                      left = dwmRectView.getInt32(0, true);
                      top = dwmRectView.getInt32(4, true);
                      right = dwmRectView.getInt32(8, true);
                      bottom = dwmRectView.getInt32(12, true);
                      gotRect = true;
                    }
                  }
                  if (!gotRect && u.GetWindowRect(hwnd, rectBuf) !== 0) {
                    left = rectBuf[0] ?? 0;
                    top = rectBuf[1] ?? 0;
                    right = rectBuf[2] ?? 0;
                    bottom = rectBuf[3] ?? 0;
                    gotRect = true;
                  }
                  const width = Math.max(0, right - left);
                  const height = Math.max(0, bottom - top);
                  if (gotRect && (minimized || (width > 1 && height > 1))) {
                    const style = u.GetWindowLongW(hwnd, GWL_STYLE);
                    const maximized = u.IsZoomed(hwnd) !== 0;
                    const fullscreen =
                      !minimized &&
                      isWin32WindowFullscreen(
                        { x: left, y: top, width, height },
                        style,
                        maximized,
                        displays,
                      );
                    const unsignedHwnd = BigInt.asUintN(64, hwnd);
                    windows.push({
                      hwnd,
                      id: `0x${unsignedHwnd.toString(16)}`,
                      app,
                      title: title.slice(0, 400),
                      x: left,
                      y: top,
                      width,
                      height,
                      focused,
                      minimized,
                      maximized,
                      fullscreen,
                    });
                  }
                }
              }
            }
          }
          hwnd = next;
        }
        return windows;
      },

      captureRect(
        x: number,
        y: number,
        width: number,
        height: number,
      ): Uint8Array {
        if (width <= 0 || height <= 0 || width > 16_384 || height > 16_384) {
          throw new Error("invalid capture dimensions");
        }
        const screenDc = u.GetDC(0n);
        if (screenDc === 0n) throw new Error("GetDC failed");
        let memDc = 0n;
        let bmp = 0n;
        let prevObj = 0n;
        try {
          memDc = g.CreateCompatibleDC(screenDc);
          if (memDc === 0n) throw new Error("CreateCompatibleDC failed");
          bmp = g.CreateCompatibleBitmap(screenDc, width, height);
          if (bmp === 0n) throw new Error("CreateCompatibleBitmap failed");
          prevObj = g.SelectObject(memDc, bmp);
          if (
            g.BitBlt(
              memDc,
              0,
              0,
              width,
              height,
              screenDc,
              x,
              y,
              SRCCOPY | CAPTUREBLT,
            ) === 0
          ) {
            throw new Error("BitBlt failed");
          }
          // Win32 GDI requires deselecting `bmp` from `memDc` before calling `GetDIBits`.
          g.SelectObject(memDc, prevObj);
          prevObj = 0n;

          const bmi = new Uint8Array(40);
          const bmiView = new DataView(bmi.buffer);
          bmiView.setUint32(0, 40, true);
          bmiView.setInt32(4, width, true);
          bmiView.setInt32(8, -height, true); // Top-down DIB.
          bmiView.setUint16(12, 1, true);
          bmiView.setUint16(14, 32, true);
          bmiView.setUint32(16, BI_RGB, true);

          const pixels = new Uint8Array(width * height * 4);
          const scanLines = g.GetDIBits(
            memDc,
            bmp,
            0,
            height,
            pixels,
            bmi,
            DIB_RGB_COLORS,
          );
          if (scanLines === 0) {
            pixels.fill(0);
            throw new Error("GetDIBits failed");
          }
          return bgraToRgbaInPlace(pixels);
        } finally {
          if (memDc !== 0n && prevObj !== 0n) g.SelectObject(memDc, prevObj);
          if (bmp !== 0n) g.DeleteObject(bmp);
          if (memDc !== 0n) g.DeleteDC(memDc);
          u.ReleaseDC(0n, screenDc);
        }
      },

      getCursorPos(): { x: number; y: number } {
        const pt = new Int32Array(2);
        if (u.GetCursorPos(pt) === 0) return { x: 0, y: 0 };
        return { x: pt[0] ?? 0, y: pt[1] ?? 0 };
      },

      sendMouseInput(events: readonly Win32MouseEvent[]): void {
        if (events.length === 0) return;
        const buf = buildWin32MouseInputBuffer(events);
        const sent = u.SendInput(events.length, buf, WIN32_INPUT_SIZE);
        if (sent === 0) throw new Error("SendInput mouse failed");
      },

      sendKeyInput(events: readonly Win32KeyEvent[]): void {
        if (events.length === 0) return;
        const buf = buildWin32KeyInputBuffer(events);
        const sent = u.SendInput(events.length, buf, WIN32_INPUT_SIZE);
        if (sent === 0) throw new Error("SendInput keyboard failed");
      },

      isEscapePressed(): boolean {
        return (u.GetAsyncKeyState(VK_ESCAPE) & 0x8000) !== 0;
      },

      focusWindow(hwnd: bigint): boolean {
        if (u.IsIconic(hwnd) !== 0) {
          u.ShowWindowAsync(hwnd, SW_RESTORE);
        }
        const fg = u.GetForegroundWindow();
        if (fg === hwnd) return true;
        const selfTid = k.GetCurrentThreadId();
        const pidTmp = new Uint32Array(1);
        const fgTid = fg !== 0n ? u.GetWindowThreadProcessId(fg, pidTmp) : 0;
        const targetTid = u.GetWindowThreadProcessId(hwnd, pidTmp);

        let attachedFg = false;
        let attachedTarget = false;
        try {
          if (fgTid !== 0 && fgTid !== selfTid) {
            attachedFg = u.AttachThreadInput(selfTid, fgTid, 1) !== 0;
          }
          if (targetTid !== 0 && targetTid !== selfTid && targetTid !== fgTid) {
            attachedTarget = u.AttachThreadInput(selfTid, targetTid, 1) !== 0;
          }
          u.BringWindowToTop(hwnd);
          return (
            u.SetForegroundWindow(hwnd) !== 0 ||
            u.GetForegroundWindow() === hwnd
          );
        } finally {
          if (attachedTarget) u.AttachThreadInput(selfTid, targetTid, 0);
          if (attachedFg) u.AttachThreadInput(selfTid, fgTid, 0);
        }
      },

      maximizeWindow(hwnd: bigint): boolean {
        return u.ShowWindowAsync(hwnd, SW_MAXIMIZE) !== 0;
      },

      restoreWindow(hwnd: bigint): boolean {
        return u.ShowWindowAsync(hwnd, SW_RESTORE) !== 0;
      },
    };
  } catch {
    cachedNative = null;
  }
  return cachedNative;
}

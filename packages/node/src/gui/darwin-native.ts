/**
 * Pure `bun:ffi` macOS (`darwin`) native desktop driver (`CoreGraphics`,
 * `ApplicationServices`, `CoreFoundation`) for `DarwinBackend`.
 *
 * Design invariants:
 * - **Zero per-step process spawns:** `CGEvent` mouse clicks, smooth polyline strokes,
 *   fixed-arg `CGEventCreateScrollWheelEvent2` scrolling (Apple Silicon arm64 ABI-safe),
 *   keyboard typing/hotkeys, `CGWindowListCopyWindowInfo` Z-order listing, `AXUIElement`
 *   focus/maximize/fullscreen (with 150 ms Mach IPC timeout), TCC checks, and
 *   `CGEventSourceKeyState` Esc+Esc checks all run directly in-process.
 * - **SEC-40 elevated-layer visibility:** never drops `SecurityAgent`, `CoreAuthUI`
 *   (Touch ID / Keychain prompts), or floating password-manager panels at non-zero layers.
 * - **Zero C struct-return FFI hazards:** every FFI binding uses scalar/pointer returns;
 *   `CGPoint` args pass as two `f64`s (exact HFA on arm64 & x64).
 * - **Persistent JXA micro-worker (with per-request `NSAutoreleasePool` + `CFRelease`):**
 *   handles `CGEventGetLocation` (returning `null` fail-closed on timeout/error), `NSScreen`
 *   visible frames, and `NSRunningApplication.activateWithOptions` with zero per-step spawns.
 * - **macOS 15+ ScreenCaptureKit compatibility:** tries in-process 32bpp/8bpc
 *   `CGDisplayCreateImage` first, and falls back to timed `/usr/sbin/screencapture -x -t png`
 *   (overwriting and deleting the 0700 temp file in `finally`) on macOS 15+ or 10-bit/16-bit XDR.
 * - **100% MIT / zero dependencies:** lazy `require("bun:ffi")` guarded by `darwin` +
 *   64-bit (`arm64`/`x64`).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePngRgba } from "../a11y/index.ts";
import { windowIsProtected } from "./guard.ts";

export interface DarwinRawDisplay {
  readonly displayId: number;
  readonly id: string;
  readonly name: string;
  /** Logical point origin & dimensions (matching CGWindowBounds and CGEvent). */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Visible work-area rectangle (excluding menu bar / Dock), in logical points. */
  readonly visibleX: number;
  readonly visibleY: number;
  readonly visibleWidth: number;
  readonly visibleHeight: number;
  readonly primary: boolean;
  /** Retina backing scale factor (e.g. 2 for Retina, 1 for standard). */
  readonly scale: number;
  /** 1-based display index for `screencapture -D`. */
  readonly index: number;
}

export interface DarwinWindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DarwinRawWindow {
  readonly windowNumber: number;
  readonly id: string;
  readonly pid: number;
  readonly app: string;
  readonly title: string;
  /** Logical point coordinates (matching CGEvent). */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly focused: boolean;
  readonly minimized: boolean;
  readonly fullscreen: boolean;
}

export interface DarwinCapturedFrame {
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export type DarwinMouseEventKind =
  | "move"
  | "left_down"
  | "left_up"
  | "left_drag"
  | "right_down"
  | "right_up"
  | "right_drag"
  | "other_down"
  | "other_up"
  | "other_drag";

/** Injectable macOS native surface so `DarwinBackend` is 100% unit-testable on Linux/Windows. */
export interface DarwinNativeApi {
  isAccessibilityTrusted(): boolean;
  hasScreenCapturePermission(): boolean;
  listDisplays(): Promise<DarwinRawDisplay[]>;
  listWindows(): DarwinRawWindow[];
  captureDisplay(display: DarwinRawDisplay): Promise<DarwinCapturedFrame>;
  /** Returns live logical cursor position, or `null` when unreadable (fail-closed). */
  getCursorPos(): Promise<{ x: number; y: number } | null>;
  postMouseEvent(
    kind: DarwinMouseEventKind,
    x: number,
    y: number,
    clickState?: number,
  ): void;
  postScrollEvent(deltaY: number, deltaX: number): void;
  postKeyEvent(keycode: number, keyDown: boolean, flags: bigint): void;
  postUnicodeText(text: string): void;
  isEscapePressed(): boolean;
  focusWindow(
    pid: number,
    windowTitle: string,
    bounds?: DarwinWindowBounds,
  ): Promise<boolean>;
  getWindowFullScreen(
    pid: number,
    windowTitle: string,
    bounds?: DarwinWindowBounds,
  ): boolean | undefined;
  setWindowFullScreen(
    pid: number,
    windowTitle: string,
    fullscreen: boolean,
    bounds?: DarwinWindowBounds,
  ): boolean;
  setWindowFrame(
    pid: number,
    windowTitle: string,
    x: number,
    y: number,
    width: number,
    height: number,
    bounds?: DarwinWindowBounds,
  ): boolean;
  close(): void;
}

// ── macOS Virtual Keycodes (Carbon Events.h / HIToolbox) ─────────────────────

export const DARWIN_FLAG_SHIFT = 0x0002_0000n;
export const DARWIN_FLAG_CONTROL = 0x0004_0000n;
export const DARWIN_FLAG_ALTERNATE = 0x0008_0000n;
export const DARWIN_FLAG_COMMAND = 0x0010_0000n;

export const DARWIN_MODIFIER_FLAGS: Readonly<Record<string, bigint>> = {
  shift: DARWIN_FLAG_SHIFT,
  shift_l: DARWIN_FLAG_SHIFT,
  shift_r: DARWIN_FLAG_SHIFT,
  ctrl: DARWIN_FLAG_CONTROL,
  control: DARWIN_FLAG_CONTROL,
  control_l: DARWIN_FLAG_CONTROL,
  control_r: DARWIN_FLAG_CONTROL,
  alt: DARWIN_FLAG_ALTERNATE,
  alt_l: DARWIN_FLAG_ALTERNATE,
  alt_r: DARWIN_FLAG_ALTERNATE,
  option: DARWIN_FLAG_ALTERNATE,
  cmd: DARWIN_FLAG_COMMAND,
  command: DARWIN_FLAG_COMMAND,
  meta: DARWIN_FLAG_COMMAND,
  super: DARWIN_FLAG_COMMAND,
  super_l: DARWIN_FLAG_COMMAND,
  super_r: DARWIN_FLAG_COMMAND,
  win: DARWIN_FLAG_COMMAND,
};

export const DARWIN_KEYCODES: Readonly<Record<string, number>> = {
  a: 0x00,
  s: 0x01,
  d: 0x02,
  f: 0x03,
  h: 0x04,
  g: 0x05,
  z: 0x06,
  x: 0x07,
  c: 0x08,
  v: 0x09,
  b: 0x0b,
  q: 0x0c,
  w: 0x0d,
  e: 0x0e,
  r: 0x0f,
  y: 0x10,
  t: 0x11,
  "1": 0x12,
  "2": 0x13,
  "3": 0x14,
  "4": 0x15,
  "6": 0x16,
  "5": 0x17,
  equal: 0x18,
  "9": 0x19,
  "7": 0x1a,
  minus: 0x1b,
  "8": 0x1c,
  "0": 0x1d,
  bracketright: 0x1e,
  o: 0x1f,
  u: 0x20,
  bracketleft: 0x21,
  i: 0x22,
  p: 0x23,
  enter: 0x24,
  return: 0x24,
  l: 0x25,
  j: 0x26,
  apostrophe: 0x27,
  k: 0x28,
  semicolon: 0x29,
  backslash: 0x2a,
  comma: 0x2b,
  slash: 0x2c,
  n: 0x2d,
  m: 0x2e,
  period: 0x2f,
  tab: 0x30,
  space: 0x31,
  grave: 0x32,
  backspace: 0x33,
  escape: 0x35,
  esc: 0x35,
  cmd: 0x37,
  command: 0x37,
  meta: 0x37,
  super: 0x37,
  super_l: 0x37,
  super_r: 0x36,
  win: 0x37,
  shift: 0x38,
  shift_l: 0x38,
  shift_r: 0x3c,
  capslock: 0x39,
  alt: 0x3a,
  alt_l: 0x3a,
  alt_r: 0x3d,
  option: 0x3a,
  ctrl: 0x3b,
  control: 0x3b,
  control_l: 0x3b,
  control_r: 0x3e,
  f5: 0x60,
  f6: 0x61,
  f7: 0x62,
  f3: 0x63,
  f8: 0x64,
  f9: 0x65,
  f11: 0x67,
  f13: 0x69,
  f14: 0x6b,
  f10: 0x6d,
  f12: 0x6f,
  f15: 0x71,
  insert: 0x72,
  home: 0x73,
  pageup: 0x74,
  page_up: 0x74,
  delete: 0x75,
  f4: 0x76,
  end: 0x77,
  f2: 0x78,
  pagedown: 0x79,
  page_down: 0x79,
  f1: 0x7a,
  left: 0x7b,
  arrowleft: 0x7b,
  right: 0x7c,
  arrowright: 0x7c,
  down: 0x7d,
  arrowdown: 0x7d,
  up: 0x7e,
  arrowup: 0x7e,
};

export const DARWIN_ESCAPE_KEYCODE = 0x35;

// ── CGEvent / CoreFoundation / AX constants ───────────────────────────────────

const K_CG_HID_EVENT_TAP = 0;
const K_CG_SCROLL_EVENT_UNIT_PIXEL = 0;
const K_CG_MOUSE_EVENT_CLICK_STATE = 1;
const K_CG_EVENT_SOURCE_STATE_HID_SYSTEM = 1;
const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY = 1 << 0;
const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS = 1 << 4;
const K_CF_STRING_ENCODING_UTF8 = 0x0800_0100;
const K_CF_NUMBER_SINT64_TYPE = 4n;
const K_AX_VALUE_TYPE_CGPOINT = 1;
const K_AX_VALUE_TYPE_CGSIZE = 2;
const AX_MESSAGING_TIMEOUT_SEC = 0.15;
const SCREENCAPTURE_TIMEOUT_MS = 5_000;

/** Known non-protected macOS system UI chrome owners skipped when `layer !== 0`. */
const DARWIN_SYSTEM_CHROME_OWNERS = new Set([
  "window server",
  "dock",
  "systemuiserver",
  "control center",
  "notification center",
  "spotlight",
]);

const CG_EVENT_TYPE: Record<
  DarwinMouseEventKind,
  { type: number; button: number }
> = {
  move: { type: 5, button: 0 }, // kCGEventMouseMoved
  left_down: { type: 1, button: 0 }, // kCGEventLeftMouseDown
  left_up: { type: 2, button: 0 }, // kCGEventLeftMouseUp
  left_drag: { type: 6, button: 0 }, // kCGEventLeftMouseDragged
  right_down: { type: 3, button: 1 }, // kCGEventRightMouseDown
  right_up: { type: 4, button: 1 }, // kCGEventRightMouseUp
  right_drag: { type: 7, button: 1 }, // kCGEventRightMouseDragged
  other_down: { type: 25, button: 2 }, // kCGEventOtherMouseDown
  other_up: { type: 26, button: 2 }, // kCGEventOtherMouseUp
  other_drag: { type: 27, button: 2 }, // kCGEventOtherMouseDragged
};

/**
 * Decides whether an on-screen macOS `CGWindow` at `layer` should be included in the
 * window listing. Protected windows (`SecurityAgent`, `CoreAuthUI`, floating password
 * manager panels) are ALWAYS kept at any layer (`layer >= 0`) so SEC-40 never blinds itself.
 */
export function shouldIncludeDarwinWindow(
  layer: number,
  app: string,
  title: string,
): boolean {
  if (layer < 0) return false;
  if (windowIsProtected({ app, title })) return true;
  if (layer === 0) return true;
  if (DARWIN_SYSTEM_CHROME_OWNERS.has(app.trim().toLowerCase())) return false;
  // Keep floating/modal app panels (e.g. sheet dialogs) at low non-zero layers.
  return layer <= 10;
}

/** Converts CoreGraphics 32bpp BGRA/RGBA bytes into packed opaque RGBA bytes. */
export function cgImageBytesToRgba(
  src: Uint8Array,
  width: number,
  height: number,
  bytesPerRow: number,
  isBgra = true,
): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const srcRow = y * bytesPerRow;
    const dstRow = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const si = srcRow + x * 4;
      const di = dstRow + x * 4;
      if (isBgra) {
        out[di] = src[si + 2] ?? 0;
        out[di + 1] = src[si + 1] ?? 0;
        out[di + 2] = src[si] ?? 0;
      } else {
        out[di] = src[si] ?? 0;
        out[di + 1] = src[si + 1] ?? 0;
        out[di + 2] = src[si + 2] ?? 0;
      }
      out[di + 3] = 255;
    }
  }
  return out;
}

// ── Persistent JXA micro-worker for struct-returning Cocoa/CG calls ───────────

/**
 * Fixed, zero-interpolation JXA script kept resident over stdin/stdout NDJSON.
 * Drains an `NSAutoreleasePool` per request and explicitly `CFRelease`s `CGEventRef`
 * so long sessions leak zero CF/ObjC objects.
 */
const JXA_WORKER_SCRIPT = [
  "ObjC.import('Cocoa');",
  "ObjC.import('CoreGraphics');",
  "ObjC.import('Foundation');",
  "var stdin = $.NSFileHandle.fileHandleWithStandardInput;",
  "var stdout = $.NSFileHandle.fileHandleWithStandardOutput;",
  "function writeLine(obj) {",
  "  var s = JSON.stringify(obj) + '\\n';",
  "  var d = $.NSString.alloc.initWithUTF8String(s).dataUsingEncoding($.NSUTF8StringEncoding);",
  "  stdout.writeData(d);",
  "}",
  "var buf = '';",
  "while (true) {",
  "  var pool = $.NSAutoreleasePool.alloc.init;",
  "  try {",
  "    var chunk = stdin.availableData;",
  "    if (!chunk || chunk.length === 0) break;",
  "    var str = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(chunk, $.NSUTF8StringEncoding));",
  "    if (!str) continue;",
  "    buf += str;",
  "    var nl;",
  "    while ((nl = buf.indexOf('\\n')) >= 0) {",
  "      var line = buf.slice(0, nl).trim();",
  "      buf = buf.slice(nl + 1);",
  "      if (!line) continue;",
  "      try {",
  "        var req = JSON.parse(line);",
  "        if (req.op === 'cursor') {",
  "          var ev = $.CGEventCreate(null);",
  "          try {",
  "            var loc = $.CGEventGetLocation(ev);",
  "            writeLine({ ok: true, x: Math.round(loc.x), y: Math.round(loc.y) });",
  "          } finally {",
  "            if (ev) $.CFRelease(ev);",
  "          }",
  "        } else if (req.op === 'screens') {",
  "          $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.001));",
  "          var screens = $.NSScreen.screens;",
  "          var n = screens.count;",
  "          var mainFrame = n > 0 ? screens.objectAtIndex(0).frame : { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } };",
  "          var primaryH = mainFrame.size.height;",
  "          var out = [];",
  "          for (var i = 0; i < n; i++) {",
  "            var sc = screens.objectAtIndex(i);",
  "            var f = sc.frame;",
  "            var vf = sc.visibleFrame;",
  "            var desc = sc.deviceDescription;",
  "            var num = desc.objectForKey('NSScreenNumber');",
  "            var did = num ? num.unsignedIntValue : (i + 1);",
  "            var scale = sc.backingScaleFactor || 1;",
  "            var cgY = primaryH - (f.origin.y + f.size.height);",
  "            var cgVisY = primaryH - (vf.origin.y + vf.size.height);",
  "            out.push({",
  "              displayId: did,",
  "              x: Math.round(f.origin.x),",
  "              y: Math.round(cgY),",
  "              width: Math.round(f.size.width),",
  "              height: Math.round(f.size.height),",
  "              visibleX: Math.round(vf.origin.x),",
  "              visibleY: Math.round(cgVisY),",
  "              visibleWidth: Math.round(vf.size.width),",
  "              visibleHeight: Math.round(vf.size.height),",
  "              scale: scale,",
  "              primary: i === 0,",
  "              index: i + 1",
  "            });",
  "          }",
  "          writeLine({ ok: true, screens: out });",
  "        } else if (req.op === 'activate') {",
  "          var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(req.pid | 0);",
  "          var ok = app ? Boolean(app.activateWithOptions(1 << 1)) : false;",
  "          writeLine({ ok: ok });",
  "        } else {",
  "          writeLine({ ok: false });",
  "        }",
  "      } catch (e) {",
  "        writeLine({ ok: false });",
  "      }",
  "    }",
  "  } finally {",
  "    pool.release;",
  "  }",
  "}",
].join("\n");

class PersistentJxaWorker {
  private proc: ReturnType<typeof Bun.spawn> | undefined;
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  private buffer = "";
  private queue: Promise<unknown> = Promise.resolve();
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  private ensureStarted(): boolean {
    if (this.proc !== undefined) return true;
    try {
      const proc = Bun.spawn({
        cmd: [
          "/usr/bin/osascript",
          "-l",
          "JavaScript",
          "-e",
          JXA_WORKER_SCRIPT,
        ],
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
      this.proc = proc;
      this.reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
      this.buffer = "";
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  request<T>(
    payload: Record<string, unknown>,
    timeoutMs = 1_500,
  ): Promise<T | null> {
    const run = async (): Promise<T | null> => {
      if (
        !this.ensureStarted() ||
        this.proc === undefined ||
        this.reader === undefined
      ) {
        return null;
      }
      const stdin = this.proc.stdin;
      if (typeof stdin === "number" || stdin === undefined) return null;
      try {
        stdin.write(this.encoder.encode(`${JSON.stringify(payload)}\n`));
        await stdin.flush();
      } catch {
        this.close();
        return null;
      }
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const nl = this.buffer.indexOf("\n");
        if (nl >= 0) {
          const line = this.buffer.slice(0, nl);
          this.buffer = this.buffer.slice(nl + 1);
          try {
            return JSON.parse(line) as T;
          } catch {
            return null;
          }
        }
        const remaining = Math.max(10, deadline - Date.now());
        let timer: ReturnType<typeof setTimeout> | undefined;
        const readResult = await Promise.race([
          this.reader.read(),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), remaining);
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        if (readResult === null || readResult.done) {
          this.close();
          return null;
        }
        this.buffer += this.decoder.decode(readResult.value, { stream: true });
      }
      this.close();
      return null;
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  close(): void {
    try {
      this.reader?.releaseLock();
    } catch {
      // Ignore.
    }
    this.reader = undefined;
    try {
      this.proc?.kill();
    } catch {
      // Ignore.
    }
    this.proc = undefined;
    this.buffer = "";
  }
}

// ── Lazy FFI loader (macOS arm64/x64 only) ────────────────────────────────────

let cachedNative: DarwinNativeApi | null | undefined;

export function loadDarwinNativeApi(): DarwinNativeApi | null {
  if (cachedNative !== undefined) return cachedNative;
  cachedNative = null;
  if (
    process.platform !== "darwin" ||
    (process.arch !== "arm64" && process.arch !== "x64")
  ) {
    return cachedNative;
  }
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const cf = ffi.dlopen(
      "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
      {
        CFRelease: { args: ["u64"], returns: "void" },
        CFArrayGetCount: { args: ["u64"], returns: "i64" },
        CFArrayGetValueAtIndex: { args: ["u64", "i64"], returns: "u64" },
        CFDictionaryGetValue: { args: ["u64", "u64"], returns: "u64" },
        CFStringCreateWithCString: {
          args: ["u64", "ptr", "u32"],
          returns: "u64",
        },
        CFStringGetCString: {
          args: ["u64", "ptr", "i64", "u32"],
          returns: "i8",
        },
        CFNumberGetValue: { args: ["u64", "i64", "ptr"], returns: "i8" },
        CFBooleanGetValue: { args: ["u64"], returns: "i8" },
        CFDataGetBytePtr: { args: ["u64"], returns: "ptr" },
        CFDataGetLength: { args: ["u64"], returns: "i64" },
        CFGetTypeID: { args: ["u64"], returns: "u64" },
        CFBooleanGetTypeID: { args: [], returns: "u64" },
        CFStringGetTypeID: { args: [], returns: "u64" },
        CFNumberGetTypeID: { args: [], returns: "u64" },
        CFArrayGetTypeID: { args: [], returns: "u64" },
      },
    );
    const cg = ffi.dlopen(
      "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics",
      {
        CGPreflightScreenCaptureAccess: { args: [], returns: "i8" },
        CGMainDisplayID: { args: [], returns: "u32" },
        CGGetActiveDisplayList: {
          args: ["u32", "ptr", "ptr"],
          returns: "i32",
        },
        CGDisplayCopyDisplayMode: { args: ["u32"], returns: "u64" },
        CGDisplayModeGetWidth: { args: ["u64"], returns: "u64" },
        CGDisplayModeGetHeight: { args: ["u64"], returns: "u64" },
        CGDisplayModeGetPixelWidth: { args: ["u64"], returns: "u64" },
        CGDisplayModeGetPixelHeight: { args: ["u64"], returns: "u64" },
        CGDisplayCreateImage: { args: ["u32"], returns: "u64" },
        CGImageGetWidth: { args: ["u64"], returns: "u64" },
        CGImageGetHeight: { args: ["u64"], returns: "u64" },
        CGImageGetBytesPerRow: { args: ["u64"], returns: "u64" },
        CGImageGetBitsPerPixel: { args: ["u64"], returns: "u64" },
        CGImageGetBitsPerComponent: { args: ["u64"], returns: "u64" },
        CGImageGetBitmapInfo: { args: ["u64"], returns: "u32" },
        CGImageGetDataProvider: { args: ["u64"], returns: "u64" },
        CGDataProviderCopyData: { args: ["u64"], returns: "u64" },
        CGWindowListCopyWindowInfo: { args: ["u32", "u32"], returns: "u64" },
        CGRectMakeWithDictionaryRepresentation: {
          args: ["u64", "ptr"],
          returns: "i8",
        },
        CGEventCreateMouseEvent: {
          args: ["u64", "u32", "f64", "f64", "u32"],
          returns: "u64",
        },
        // Non-variadic fixed-arg scroll event (macOS 10.13+, Apple Silicon arm64 ABI-safe).
        CGEventCreateScrollWheelEvent2: {
          args: ["u64", "u32", "u32", "i32", "i32", "i32"],
          returns: "u64",
        },
        CGEventCreateKeyboardEvent: {
          args: ["u64", "u16", "i8"],
          returns: "u64",
        },
        CGEventKeyboardSetUnicodeString: {
          args: ["u64", "u64", "ptr"],
          returns: "void",
        },
        CGEventSetFlags: { args: ["u64", "u64"], returns: "void" },
        CGEventSetIntegerValueField: {
          args: ["u64", "u32", "i64"],
          returns: "void",
        },
        CGEventPost: { args: ["u32", "u64"], returns: "void" },
        CGEventSourceKeyState: { args: ["i32", "u16"], returns: "i8" },
      },
    );
    const appSvc = ffi.dlopen(
      "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
      {
        AXIsProcessTrusted: { args: [], returns: "i8" },
        AXUIElementCreateApplication: { args: ["i32"], returns: "u64" },
        AXUIElementSetMessagingTimeout: {
          args: ["u64", "f32"],
          returns: "i32",
        },
        AXUIElementCopyAttributeValue: {
          args: ["u64", "u64", "ptr"],
          returns: "i32",
        },
        AXUIElementSetAttributeValue: {
          args: ["u64", "u64", "u64"],
          returns: "i32",
        },
        AXUIElementPerformAction: { args: ["u64", "u64"], returns: "i32" },
        AXValueCreate: { args: ["i32", "ptr"], returns: "u64" },
        AXValueGetValue: { args: ["u64", "i32", "ptr"], returns: "i8" },
      },
    );

    const cfS = cf.symbols as unknown as {
      CFRelease(ref: bigint): void;
      CFArrayGetCount(arr: bigint): bigint;
      CFArrayGetValueAtIndex(arr: bigint, idx: bigint): bigint;
      CFDictionaryGetValue(dict: bigint, key: bigint): bigint;
      CFStringCreateWithCString(
        alloc: bigint,
        cstr: Uint8Array,
        enc: number,
      ): bigint;
      CFStringGetCString(
        ref: bigint,
        buf: Uint8Array,
        bufSize: bigint,
        enc: number,
      ): number;
      CFNumberGetValue(ref: bigint, type: bigint, out: BigInt64Array): number;
      CFBooleanGetValue(ref: bigint): number;
      CFDataGetBytePtr(ref: bigint): number;
      CFDataGetLength(ref: bigint): bigint;
      CFGetTypeID(ref: bigint): bigint;
      CFBooleanGetTypeID(): bigint;
      CFStringGetTypeID(): bigint;
      CFNumberGetTypeID(): bigint;
      CFArrayGetTypeID(): bigint;
    };
    const cgS = cg.symbols as unknown as {
      CGPreflightScreenCaptureAccess(): number;
      CGMainDisplayID(): number;
      CGGetActiveDisplayList(
        maxDisplays: number,
        displays: Uint32Array,
        countOut: Uint32Array,
      ): number;
      CGDisplayCopyDisplayMode(display: number): bigint;
      CGDisplayModeGetWidth(mode: bigint): bigint;
      CGDisplayModeGetHeight(mode: bigint): bigint;
      CGDisplayModeGetPixelWidth(mode: bigint): bigint;
      CGDisplayModeGetPixelHeight(mode: bigint): bigint;
      CGDisplayCreateImage(display: number): bigint;
      CGImageGetWidth(img: bigint): bigint;
      CGImageGetHeight(img: bigint): bigint;
      CGImageGetBytesPerRow(img: bigint): bigint;
      CGImageGetBitsPerPixel(img: bigint): bigint;
      CGImageGetBitsPerComponent(img: bigint): bigint;
      CGImageGetBitmapInfo(img: bigint): number;
      CGImageGetDataProvider(img: bigint): bigint;
      CGDataProviderCopyData(provider: bigint): bigint;
      CGWindowListCopyWindowInfo(opt: number, rel: number): bigint;
      CGRectMakeWithDictionaryRepresentation(
        dict: bigint,
        rectOut: Float64Array,
      ): number;
      CGEventCreateMouseEvent(
        src: bigint,
        type: number,
        x: number,
        y: number,
        button: number,
      ): bigint;
      CGEventCreateScrollWheelEvent2(
        src: bigint,
        units: number,
        count: number,
        wheel1: number,
        wheel2: number,
        wheel3: number,
      ): bigint;
      CGEventCreateKeyboardEvent(
        src: bigint,
        keycode: number,
        keyDown: number,
      ): bigint;
      CGEventKeyboardSetUnicodeString(
        ev: bigint,
        len: bigint,
        buf: Uint16Array,
      ): void;
      CGEventSetFlags(ev: bigint, flags: bigint): void;
      CGEventSetIntegerValueField(ev: bigint, field: number, val: bigint): void;
      CGEventPost(tap: number, ev: bigint): void;
      CGEventSourceKeyState(stateId: number, key: number): number;
    };
    const axS = appSvc.symbols as unknown as {
      AXIsProcessTrusted(): number;
      AXUIElementCreateApplication(pid: number): bigint;
      AXUIElementSetMessagingTimeout(el: bigint, seconds: number): number;
      AXUIElementCopyAttributeValue(
        el: bigint,
        attr: bigint,
        out: BigUint64Array,
      ): number;
      AXUIElementSetAttributeValue(
        el: bigint,
        attr: bigint,
        val: bigint,
      ): number;
      AXUIElementPerformAction(el: bigint, action: bigint): number;
      AXValueCreate(type: number, valPtr: Float64Array): bigint;
      AXValueGetValue(val: bigint, type: number, outPtr: Float64Array): number;
    };

    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const cfStrCache = new Map<string, bigint>();
    const cfStr = (s: string): bigint => {
      const hit = cfStrCache.get(s);
      if (hit !== undefined) return hit;
      const bytes = enc.encode(`${s}\0`);
      const ref = cfS.CFStringCreateWithCString(
        0n,
        bytes,
        K_CF_STRING_ENCODING_UTF8,
      );
      cfStrCache.set(s, ref);
      return ref;
    };

    const cfBoolType = cfS.CFBooleanGetTypeID();
    const cfStrType = cfS.CFStringGetTypeID();
    const cfNumType = cfS.CFNumberGetTypeID();
    const cfArrType = cfS.CFArrayGetTypeID();

    const readCfString = (ref: bigint): string => {
      if (ref === 0n || cfS.CFGetTypeID(ref) !== cfStrType) return "";
      const buf = new Uint8Array(4096);
      if (
        cfS.CFStringGetCString(ref, buf, 4096n, K_CF_STRING_ENCODING_UTF8) === 0
      ) {
        return "";
      }
      const zero = buf.indexOf(0);
      return dec.decode(zero >= 0 ? buf.subarray(0, zero) : buf);
    };

    const readCfInt = (ref: bigint): number | undefined => {
      if (ref === 0n || cfS.CFGetTypeID(ref) !== cfNumType) return undefined;
      const out = new BigInt64Array(1);
      if (cfS.CFNumberGetValue(ref, K_CF_NUMBER_SINT64_TYPE, out) === 0) {
        return undefined;
      }
      return Number(out[0] ?? 0n);
    };

    const copyAxAttr = (el: bigint, attr: string): bigint => {
      const out = new BigUint64Array(1);
      const err = axS.AXUIElementCopyAttributeValue(el, cfStr(attr), out);
      return err === 0 ? (out[0] ?? 0n) : 0n;
    };

    const readAxBounds = (winEl: bigint): DarwinWindowBounds | undefined => {
      const posRef = copyAxAttr(winEl, "AXPosition");
      const sizeRef = copyAxAttr(winEl, "AXSize");
      try {
        if (posRef === 0n || sizeRef === 0n) return undefined;
        const pt = new Float64Array(2);
        const sz = new Float64Array(2);
        if (axS.AXValueGetValue(posRef, K_AX_VALUE_TYPE_CGPOINT, pt) === 0) {
          return undefined;
        }
        if (axS.AXValueGetValue(sizeRef, K_AX_VALUE_TYPE_CGSIZE, sz) === 0) {
          return undefined;
        }
        return {
          x: Math.round(pt[0] ?? 0),
          y: Math.round(pt[1] ?? 0),
          width: Math.round(sz[0] ?? 0),
          height: Math.round(sz[1] ?? 0),
        };
      } finally {
        if (posRef !== 0n) cfS.CFRelease(posRef);
        if (sizeRef !== 0n) cfS.CFRelease(sizeRef);
      }
    };

    const withAxWindow = <T>(
      pid: number,
      title: string,
      bounds: DarwinWindowBounds | undefined,
      fn: (appEl: bigint, winEl: bigint) => T,
    ): T | undefined => {
      const appEl = axS.AXUIElementCreateApplication(pid);
      if (appEl === 0n) return undefined;
      axS.AXUIElementSetMessagingTimeout(appEl, AX_MESSAGING_TIMEOUT_SEC);
      const winsRef = copyAxAttr(appEl, "AXWindows");
      try {
        let winEl = 0n;
        if (winsRef !== 0n && cfS.CFGetTypeID(winsRef) === cfArrType) {
          const count = Number(cfS.CFArrayGetCount(winsRef));
          let singleWin = 0n;
          let boundsMatch = 0n;
          for (let i = 0; i < count; i += 1) {
            const w = cfS.CFArrayGetValueAtIndex(winsRef, BigInt(i));
            if (w === 0n) continue;
            if (count === 1) singleWin = w;
            if (bounds !== undefined && boundsMatch === 0n) {
              const b = readAxBounds(w);
              if (
                b !== undefined &&
                Math.abs(b.x - bounds.x) <= 4 &&
                Math.abs(b.y - bounds.y) <= 4 &&
                Math.abs(b.width - bounds.width) <= 8 &&
                Math.abs(b.height - bounds.height) <= 8
              ) {
                boundsMatch = w;
              }
            }
            if (title !== "") {
              const tRef = copyAxAttr(w, "AXTitle");
              try {
                if (tRef !== 0n && readCfString(tRef) === title) {
                  winEl = w;
                  break;
                }
              } finally {
                if (tRef !== 0n) cfS.CFRelease(tRef);
              }
            }
          }
          if (winEl === 0n) winEl = boundsMatch || singleWin;
        }
        if (winEl === 0n) return undefined;
        return fn(appEl, winEl);
      } finally {
        if (winsRef !== 0n) cfS.CFRelease(winsRef);
        cfS.CFRelease(appEl);
      }
    };

    // Resolve CoreFoundation kCFBooleanTrue / kCFBooleanFalse via libSystem dlsym(RTLD_DEFAULT).
    let kCFBooleanTrueRef = 0n;
    let kCFBooleanFalseRef = 0n;
    try {
      const libSys = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
        dlsym: { args: ["i64", "ptr"], returns: "ptr" },
      });
      const dlsym = libSys.symbols.dlsym as unknown as (
        handle: bigint,
        sym: Uint8Array,
      ) => number;
      const RTLD_DEFAULT = -2n;
      const readGlobalCfRef = (name: string): bigint => {
        const addr = dlsym(RTLD_DEFAULT, enc.encode(`${name}\0`));
        if (!addr) return 0n;
        const ab = ffi.toArrayBuffer(
          addr as Parameters<typeof ffi.toArrayBuffer>[0],
          0,
          8,
        );
        return new DataView(ab).getBigUint64(0, true);
      };
      kCFBooleanTrueRef = readGlobalCfRef("kCFBooleanTrue");
      kCFBooleanFalseRef = readGlobalCfRef("kCFBooleanFalse");
    } catch {
      kCFBooleanTrueRef = 0n;
      kCFBooleanFalseRef = 0n;
    }

    const jxa = new PersistentJxaWorker();

    cachedNative = {
      isAccessibilityTrusted(): boolean {
        return axS.AXIsProcessTrusted() !== 0;
      },

      hasScreenCapturePermission(): boolean {
        return cgS.CGPreflightScreenCaptureAccess() !== 0;
      },

      async listDisplays(): Promise<DarwinRawDisplay[]> {
        const jxaRes = await jxa.request<{
          ok: boolean;
          screens?: Array<{
            displayId: number;
            x: number;
            y: number;
            width: number;
            height: number;
            visibleX: number;
            visibleY: number;
            visibleWidth: number;
            visibleHeight: number;
            scale: number;
            primary: boolean;
            index: number;
          }>;
        }>({ op: "screens" });
        if (
          jxaRes?.ok &&
          Array.isArray(jxaRes.screens) &&
          jxaRes.screens.length > 0
        ) {
          return jxaRes.screens.map((s) => ({
            displayId: s.displayId,
            id: `display-${s.displayId}`,
            name: `Display ${s.index}`,
            x: s.x,
            y: s.y,
            width: s.width,
            height: s.height,
            visibleX: s.visibleX,
            visibleY: s.visibleY,
            visibleWidth: s.visibleWidth,
            visibleHeight: s.visibleHeight,
            primary: s.primary,
            scale: s.scale > 0 ? s.scale : 1,
            index: s.index,
          }));
        }
        const mainId = cgS.CGMainDisplayID();
        const ids = new Uint32Array(16);
        const countOut = new Uint32Array(1);
        cgS.CGGetActiveDisplayList(16, ids, countOut);
        const count = Math.min(16, countOut[0] ?? 0);
        const displays: DarwinRawDisplay[] = [];
        for (let i = 0; i < count; i += 1) {
          const did = ids[i] ?? 0;
          if (did === 0) continue;
          const mode = cgS.CGDisplayCopyDisplayMode(did);
          if (mode === 0n) continue;
          try {
            const logicalW = Number(cgS.CGDisplayModeGetWidth(mode));
            const logicalH = Number(cgS.CGDisplayModeGetHeight(mode));
            const pixelW = Number(cgS.CGDisplayModeGetPixelWidth(mode));
            const scale = logicalW > 0 && pixelW > 0 ? pixelW / logicalW : 1;
            const primary = did === mainId || i === 0;
            const menuBarH = primary ? 25 : 0;
            displays.push({
              displayId: did,
              id: `display-${did}`,
              name: `Display ${i + 1}`,
              x: 0,
              y: 0,
              width: logicalW,
              height: logicalH,
              visibleX: 0,
              visibleY: menuBarH,
              visibleWidth: logicalW,
              visibleHeight: Math.max(1, logicalH - menuBarH),
              primary,
              scale,
              index: i + 1,
            });
          } finally {
            cfS.CFRelease(mode);
          }
        }
        return displays;
      },

      listWindows(): DarwinRawWindow[] {
        const listRef = cgS.CGWindowListCopyWindowInfo(
          K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY |
            K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
          0,
        );
        if (listRef === 0n) return [];
        const windows: DarwinRawWindow[] = [];
        const rectOut = new Float64Array(4);
        const kNumber = cfStr("kCGWindowNumber");
        const kOwnerName = cfStr("kCGWindowOwnerName");
        const kName = cfStr("kCGWindowName");
        const kOwnerPid = cfStr("kCGWindowOwnerPID");
        const kLayer = cfStr("kCGWindowLayer");
        const kBounds = cfStr("kCGWindowBounds");
        try {
          const count = Number(cfS.CFArrayGetCount(listRef));
          let sawFirstWindow = false;
          for (let i = 0; i < count; i += 1) {
            const dict = cfS.CFArrayGetValueAtIndex(listRef, BigInt(i));
            if (dict === 0n) continue;
            const layer =
              readCfInt(cfS.CFDictionaryGetValue(dict, kLayer)) ?? 0;
            const app = readCfString(
              cfS.CFDictionaryGetValue(dict, kOwnerName),
            );
            const title = readCfString(cfS.CFDictionaryGetValue(dict, kName));
            if (!shouldIncludeDarwinWindow(layer, app, title)) continue;
            const winNum = readCfInt(cfS.CFDictionaryGetValue(dict, kNumber));
            const pid = readCfInt(cfS.CFDictionaryGetValue(dict, kOwnerPid));
            if (winNum === undefined || pid === undefined) continue;
            const boundsDict = cfS.CFDictionaryGetValue(dict, kBounds);
            if (
              boundsDict === 0n ||
              cgS.CGRectMakeWithDictionaryRepresentation(
                boundsDict,
                rectOut,
              ) === 0
            ) {
              continue;
            }
            const x = Math.round(rectOut[0] ?? 0);
            const y = Math.round(rectOut[1] ?? 0);
            const width = Math.round(rectOut[2] ?? 0);
            const height = Math.round(rectOut[3] ?? 0);
            if (width <= 1 || height <= 1) continue;
            const focused = !sawFirstWindow;
            sawFirstWindow = true;
            windows.push({
              windowNumber: winNum,
              id: `cg-${winNum}`,
              pid,
              app: app.slice(0, 200),
              title: title.slice(0, 400),
              x,
              y,
              width,
              height,
              focused,
              minimized: false,
              fullscreen: false,
            });
          }
        } finally {
          cfS.CFRelease(listRef);
        }
        return windows;
      },

      async captureDisplay(
        display: DarwinRawDisplay,
      ): Promise<DarwinCapturedFrame> {
        // Fast path: in-process 32bpp/8bpc CGDisplayCreateImage (zero spawns).
        // Skip directly to screencapture for 10-bit/16-bit XDR or macOS 15+ NULL returns.
        const imgRef = cgS.CGDisplayCreateImage(display.displayId);
        if (imgRef !== 0n) {
          let dataRef = 0n;
          try {
            const width = Number(cgS.CGImageGetWidth(imgRef));
            const height = Number(cgS.CGImageGetHeight(imgRef));
            const bytesPerRow = Number(cgS.CGImageGetBytesPerRow(imgRef));
            const bpp = Number(cgS.CGImageGetBitsPerPixel(imgRef));
            const bpc = Number(cgS.CGImageGetBitsPerComponent(imgRef));
            const bitmapInfo = cgS.CGImageGetBitmapInfo(imgRef);
            const byteOrder = bitmapInfo & 0x7000; // kCGBitmapByteOrderMask
            const is32Little = byteOrder === 0x2000; // kCGBitmapByteOrder32Little
            const provider = cgS.CGImageGetDataProvider(imgRef);
            if (
              provider !== 0n &&
              width > 0 &&
              height > 0 &&
              bpp === 32 &&
              bpc === 8
            ) {
              dataRef = cgS.CGDataProviderCopyData(provider);
              if (dataRef !== 0n) {
                const bytePtr = cfS.CFDataGetBytePtr(dataRef);
                const byteLen = Number(cfS.CFDataGetLength(dataRef));
                if (bytePtr && byteLen >= height * bytesPerRow) {
                  const ab = ffi.toArrayBuffer(
                    bytePtr as Parameters<typeof ffi.toArrayBuffer>[0],
                    0,
                    byteLen,
                  );
                  const rgba = cgImageBytesToRgba(
                    new Uint8Array(ab),
                    width,
                    height,
                    bytesPerRow,
                    is32Little,
                  );
                  return { rgba, width, height };
                }
              }
            }
          } finally {
            if (dataRef !== 0n) cfS.CFRelease(dataRef);
            cfS.CFRelease(imgRef);
          }
        }

        // Fallback (macOS 15+ Sequoia ScreenCaptureKit / 10-bit XDR): bounded screencapture.
        const dir = mkdtempSync(join(tmpdir(), "boky-mac-cap-"));
        const file = join(dir, "shot.png");
        try {
          const proc = Bun.spawn({
            cmd: [
              "/usr/sbin/screencapture",
              "-x",
              "-t",
              "png",
              "-D",
              String(display.index),
              file,
            ],
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          });
          let timer: ReturnType<typeof setTimeout> | undefined;
          const code = await Promise.race([
            proc.exited,
            new Promise<number>((resolve) => {
              timer = setTimeout(() => {
                try {
                  proc.kill();
                } catch {
                  // Ignore.
                }
                resolve(-1);
              }, SCREENCAPTURE_TIMEOUT_MS);
            }),
          ]).finally(() => {
            if (timer !== undefined) clearTimeout(timer);
          });
          if (code !== 0) {
            throw new Error(`screencapture exited ${code}`);
          }
          const png = new Uint8Array(readFileSync(file));
          const decoded = decodePngRgba(png);
          png.fill(0);
          if (!decoded.ok) {
            throw new Error(
              `screencapture PNG decode failed: ${decoded.reason}`,
            );
          }
          return {
            rgba: decoded.rgba,
            width: decoded.width,
            height: decoded.height,
          };
        } finally {
          try {
            writeFileSync(file, new Uint8Array(0));
          } catch {
            // Best-effort overwrite before unlink.
          }
          rmSync(dir, { recursive: true, force: true });
        }
      },

      async getCursorPos(): Promise<{ x: number; y: number } | null> {
        const res = await jxa.request<{ ok: boolean; x?: number; y?: number }>({
          op: "cursor",
        });
        if (res?.ok && typeof res.x === "number" && typeof res.y === "number") {
          return { x: res.x, y: res.y };
        }
        // Fail closed: never return stale bot coordinates when live cursor cannot be read.
        return null;
      },

      postMouseEvent(
        kind: DarwinMouseEventKind,
        x: number,
        y: number,
        clickState?: number,
      ): void {
        const spec = CG_EVENT_TYPE[kind];
        const ev = cgS.CGEventCreateMouseEvent(
          0n,
          spec.type,
          x,
          y,
          spec.button,
        );
        if (ev === 0n) throw new Error("CGEventCreateMouseEvent failed");
        try {
          if (clickState !== undefined && clickState > 0) {
            cgS.CGEventSetIntegerValueField(
              ev,
              K_CG_MOUSE_EVENT_CLICK_STATE,
              BigInt(clickState),
            );
          }
          cgS.CGEventPost(K_CG_HID_EVENT_TAP, ev);
        } finally {
          cfS.CFRelease(ev);
        }
      },

      postScrollEvent(deltaY: number, deltaX: number): void {
        const ev = cgS.CGEventCreateScrollWheelEvent2(
          0n,
          K_CG_SCROLL_EVENT_UNIT_PIXEL,
          2,
          Math.trunc(deltaY),
          Math.trunc(deltaX),
          0,
        );
        if (ev === 0n) throw new Error("CGEventCreateScrollWheelEvent2 failed");
        try {
          cgS.CGEventPost(K_CG_HID_EVENT_TAP, ev);
        } finally {
          cfS.CFRelease(ev);
        }
      },

      postKeyEvent(keycode: number, keyDown: boolean, flags: bigint): void {
        const ev = cgS.CGEventCreateKeyboardEvent(
          0n,
          keycode & 0xffff,
          keyDown ? 1 : 0,
        );
        if (ev === 0n) throw new Error("CGEventCreateKeyboardEvent failed");
        try {
          cgS.CGEventSetFlags(ev, flags);
          cgS.CGEventPost(K_CG_HID_EVENT_TAP, ev);
        } finally {
          cfS.CFRelease(ev);
        }
      },

      postUnicodeText(text: string): void {
        const CHUNK = 16;
        for (let offset = 0; offset < text.length; offset += CHUNK) {
          const slice = text.slice(offset, offset + CHUNK);
          const units = new Uint16Array(slice.length);
          for (let i = 0; i < slice.length; i += 1) {
            units[i] = slice.charCodeAt(i);
          }
          const down = cgS.CGEventCreateKeyboardEvent(0n, 0, 1);
          const up = cgS.CGEventCreateKeyboardEvent(0n, 0, 0);
          if (down === 0n || up === 0n) {
            if (down !== 0n) cfS.CFRelease(down);
            if (up !== 0n) cfS.CFRelease(up);
            throw new Error("CGEventCreateKeyboardEvent unicode failed");
          }
          try {
            cgS.CGEventSetFlags(down, 0n);
            cgS.CGEventSetFlags(up, 0n);
            cgS.CGEventKeyboardSetUnicodeString(
              down,
              BigInt(units.length),
              units,
            );
            cgS.CGEventKeyboardSetUnicodeString(
              up,
              BigInt(units.length),
              units,
            );
            cgS.CGEventPost(K_CG_HID_EVENT_TAP, down);
            cgS.CGEventPost(K_CG_HID_EVENT_TAP, up);
          } finally {
            cfS.CFRelease(down);
            cfS.CFRelease(up);
          }
        }
      },

      isEscapePressed(): boolean {
        return (
          cgS.CGEventSourceKeyState(
            K_CG_EVENT_SOURCE_STATE_HID_SYSTEM,
            DARWIN_ESCAPE_KEYCODE,
          ) !== 0
        );
      },

      async focusWindow(
        pid: number,
        windowTitle: string,
        bounds?: DarwinWindowBounds,
      ): Promise<boolean> {
        const axOk =
          withAxWindow(pid, windowTitle, bounds, (appEl, winEl) => {
            if (kCFBooleanTrueRef !== 0n) {
              axS.AXUIElementSetAttributeValue(
                appEl,
                cfStr("AXFrontmost"),
                kCFBooleanTrueRef,
              );
              axS.AXUIElementSetAttributeValue(
                winEl,
                cfStr("AXMain"),
                kCFBooleanTrueRef,
              );
            }
            return axS.AXUIElementPerformAction(winEl, cfStr("AXRaise")) === 0;
          }) ?? false;
        const jxaAct = await jxa.request<{ ok: boolean }>({
          op: "activate",
          pid,
        });
        return axOk || jxaAct?.ok === true;
      },

      getWindowFullScreen(
        pid: number,
        windowTitle: string,
        bounds?: DarwinWindowBounds,
      ): boolean | undefined {
        return withAxWindow(pid, windowTitle, bounds, (_appEl, winEl) => {
          const fsRef = copyAxAttr(winEl, "AXFullScreen");
          if (fsRef === 0n) return undefined;
          try {
            if (cfS.CFGetTypeID(fsRef) !== cfBoolType) return undefined;
            return cfS.CFBooleanGetValue(fsRef) !== 0;
          } finally {
            cfS.CFRelease(fsRef);
          }
        });
      },

      setWindowFullScreen(
        pid: number,
        windowTitle: string,
        fullscreen: boolean,
        bounds?: DarwinWindowBounds,
      ): boolean {
        const boolRef = fullscreen ? kCFBooleanTrueRef : kCFBooleanFalseRef;
        if (boolRef === 0n) return false;
        return (
          withAxWindow(pid, windowTitle, bounds, (_appEl, winEl) => {
            const err = axS.AXUIElementSetAttributeValue(
              winEl,
              cfStr("AXFullScreen"),
              boolRef,
            );
            return err === 0;
          }) ?? false
        );
      },

      setWindowFrame(
        pid: number,
        windowTitle: string,
        x: number,
        y: number,
        width: number,
        height: number,
        bounds?: DarwinWindowBounds,
      ): boolean {
        return (
          withAxWindow(pid, windowTitle, bounds, (_appEl, winEl) => {
            const ptBuf = new Float64Array([x, y]);
            const szBuf = new Float64Array([width, height]);
            const posVal = axS.AXValueCreate(K_AX_VALUE_TYPE_CGPOINT, ptBuf);
            const sizeVal = axS.AXValueCreate(K_AX_VALUE_TYPE_CGSIZE, szBuf);
            try {
              const pErr =
                posVal !== 0n
                  ? axS.AXUIElementSetAttributeValue(
                      winEl,
                      cfStr("AXPosition"),
                      posVal,
                    )
                  : -1;
              const sErr =
                sizeVal !== 0n
                  ? axS.AXUIElementSetAttributeValue(
                      winEl,
                      cfStr("AXSize"),
                      sizeVal,
                    )
                  : -1;
              return pErr === 0 && sErr === 0;
            } finally {
              if (posVal !== 0n) cfS.CFRelease(posVal);
              if (sizeVal !== 0n) cfS.CFRelease(sizeVal);
            }
          }) ?? false
        );
      },

      close(): void {
        jxa.close();
      },
    };
  } catch {
    cachedNative = null;
  }
  return cachedNative;
}

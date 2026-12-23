/**
 * Native Win32 System Tray implementation (`Shell_NotifyIconW`, `CreatePopupMenu`,
 * `TrackPopupMenuEx`, `PeekMessageW`, `ShellExecuteW`) via pure `bun:ffi`.
 *
 * Design invariants:
 * - **100% MIT / zero dependencies:** lazy `require("bun:ffi")` guarded by `win32` +
 *   64-bit (`x64`/`arm64`), compiles cleanly for `windows/amd64` and `windows/arm64` on Linux.
 * - **Zero event-loop blocking:** pumps Win32 messages non-blockingly via `PeekMessageW`
 *   on a lightweight timer (`50ms`), keeping Bun's WebSocket/Node event loop responsive.
 * - **Zero C->JS->C re-entrancy:** `WndProc` only enqueues event records and delegates
 *   default messages to `DefWindowProcW`; popup menus (`TrackPopupMenuEx` with
 *   `TPM_RETURNCMD`) and callbacks always run from the JS timer outside `WndProc`.
 * - **Explorer-restart & shutdown resilient:** uses a normal hidden top-level window
 *   (NOT `HWND_MESSAGE`) so it receives `TaskbarCreated` broadcasts and `WM_QUERYENDSESSION`.
 * - **Safe `ShellExecuteW`:** only opens validated `https://` / loopback `http://` URLs
 *   or existing local paths with no control characters.
 */

import { existsSync, statSync } from "node:fs";
import { extname, isAbsolute } from "node:path";
import { isLoopbackHost } from "../url.ts";
import { encodeUtf16Z } from "./console.ts";
import { getBokyBotIconPng } from "./icon.ts";
import {
  MAX_TRAY_TOOLTIP_CHARS,
  sanitizeTrayText,
  type TrayMenuItem,
} from "./tray-state.ts";

// ── Win32 constants & 64-bit struct sizes ─────────────────────────────────────

export const WNDCLASSEXW_SIZE = 80;
export const MSG_SIZE = 48;
export const NOTIFYICONDATAW_SIZE = 976;

export const WM_NULL = 0x0000;
export const WM_DESTROY = 0x0002;
export const WM_CLOSE = 0x0010;
export const WM_QUERYENDSESSION = 0x0011;
export const WM_ENDSESSION = 0x0016;
export const WM_CONTEXTMENU = 0x007b;
export const WM_TIMER = 0x0113;
export const WM_LBUTTONUP = 0x0202;
export const WM_LBUTTONDBLCLK = 0x0203;
export const WM_RBUTTONUP = 0x0205;
export const WM_APP = 0x8000;
export const WM_TRAYICON = WM_APP + 1;
export const NIN_SELECT = 0x0400;

export const PM_REMOVE = 0x0001;

export const NIM_ADD = 0x0000_0000;
export const NIM_MODIFY = 0x0000_0001;
export const NIM_DELETE = 0x0000_0002;

export const NIF_MESSAGE = 0x0000_0001;
export const NIF_ICON = 0x0000_0002;
export const NIF_TIP = 0x0000_0004;
export const NIF_INFO = 0x0000_0010;
export const NIIF_INFO = 0x0000_0001;

export const MF_STRING = 0x0000_0000;
export const MF_GRAYED = 0x0000_0001;
export const MF_DISABLED = 0x0000_0002;
export const MF_CHECKED = 0x0000_0008;
export const MF_SEPARATOR = 0x0000_0800;

export const TPM_LEFTALIGN = 0x0000;
export const TPM_RIGHTBUTTON = 0x0002;
export const TPM_BOTTOMALIGN = 0x0020;
export const TPM_NONOTIFY = 0x0080;
export const TPM_RETURNCMD = 0x0100;

export const SW_SHOWNORMAL = 1;
const IDI_APPLICATION = 32512n;
const ICON_RES_VERSION = 0x0003_0000;
const TRAY_ICON_UID = 1;
const MENU_TIMEOUT_TIMER_ID = 1;
const MENU_TIMEOUT_MS = 15_000;
const PUMP_INTERVAL_MS = 200;
const ICON_RETRY_EVERY_TICKS = 10;

// ── Struct encoders (exported for cross-platform unit tests) ──────────────────

function writeUtf16Fixed(
  view: DataView,
  byteOffset: number,
  maxCharsWithNul: number,
  text: string,
): void {
  const maxChars = Math.max(0, maxCharsWithNul - 1);
  const clipped = text.slice(0, maxChars);
  for (let i = 0; i < clipped.length; i++) {
    view.setUint16(byteOffset + i * 2, clipped.charCodeAt(i), true);
  }
  view.setUint16(byteOffset + clipped.length * 2, 0, true);
}

/** Encodes a 64-bit `WNDCLASSEXW` (80 bytes) with explicit `ArrayBuffer` backing. */
export function encodeWndClassExW(params: {
  wndProcPtr: bigint;
  hInstance: bigint;
  classNamePtr: bigint;
  hIcon?: bigint;
}): Uint8Array {
  const buf = new Uint8Array(new ArrayBuffer(WNDCLASSEXW_SIZE));
  const view = new DataView(buf.buffer);
  view.setUint32(0, WNDCLASSEXW_SIZE, true); // cbSize
  view.setUint32(4, 0, true); // style
  view.setBigInt64(8, params.wndProcPtr, true); // lpfnWndProc
  view.setInt32(16, 0, true); // cbClsExtra
  view.setInt32(20, 0, true); // cbWndExtra
  view.setBigInt64(24, params.hInstance, true); // hInstance
  view.setBigInt64(32, params.hIcon ?? 0n, true); // hIcon
  view.setBigInt64(40, 0n, true); // hCursor
  view.setBigInt64(48, 0n, true); // hbrBackground
  view.setBigInt64(56, 0n, true); // lpszMenuName
  view.setBigInt64(64, params.classNamePtr, true); // lpszClassName
  view.setBigInt64(72, params.hIcon ?? 0n, true); // hIconSm
  return buf;
}

/** Encodes a 64-bit Vista+ `NOTIFYICONDATAW` (976 bytes) with explicit `ArrayBuffer` backing. */
export function encodeNotifyIconDataW(params: {
  hwnd: bigint;
  uid?: number;
  flags: number;
  callbackMessage?: number;
  hIcon?: bigint;
  tooltip?: string;
  infoTitle?: string;
  infoText?: string;
  infoFlags?: number;
}): Uint8Array {
  const buf = new Uint8Array(new ArrayBuffer(NOTIFYICONDATAW_SIZE));
  const view = new DataView(buf.buffer);
  view.setUint32(0, NOTIFYICONDATAW_SIZE, true); // cbSize
  view.setBigInt64(8, params.hwnd, true); // hWnd
  view.setUint32(16, params.uid ?? TRAY_ICON_UID, true); // uID
  view.setUint32(20, params.flags, true); // uFlags
  view.setUint32(24, params.callbackMessage ?? WM_TRAYICON, true); // uCallbackMessage
  view.setBigInt64(32, params.hIcon ?? 0n, true); // hIcon
  if (params.tooltip !== undefined) {
    writeUtf16Fixed(
      view,
      40,
      128,
      sanitizeTrayText(params.tooltip, MAX_TRAY_TOOLTIP_CHARS),
    );
  }
  if (params.infoText !== undefined) {
    writeUtf16Fixed(view, 304, 256, sanitizeTrayText(params.infoText, 255));
  }
  if (params.infoTitle !== undefined) {
    writeUtf16Fixed(view, 820, 64, sanitizeTrayText(params.infoTitle, 63));
  }
  if (params.infoFlags !== undefined) {
    view.setUint32(948, params.infoFlags, true);
  }
  return buf;
}

/**
 * Parses and validates a browser URL before passing it to `ShellExecuteW`.
 * Enforces INV-18 (`https:` or loopback `http:`) and returns the canonical serialized
 * `.href` (escaping quotes/spaces) so raw untrusted input never reaches `ShellExecuteW`.
 */
export function parseSafeBrowserUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return parsed.href;
    if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

/** Validates a URL before passing it to `ShellExecuteW`: only `https:` or loopback `http:`. */
export function isSafeBrowserUrl(rawUrl: string): boolean {
  return parseSafeBrowserUrl(rawUrl) !== null;
}

const ALLOWED_LOCAL_OPEN_EXTS = new Set([".log", ".txt"]);

/**
 * Validates a local log file or directory path before passing it to `ShellExecuteW`.
 * Rejects control characters, relative paths, UNC paths (`\\server\share` which could leak
 * NTLM credentials), and executables — allowing only existing directories or `.log`/`.txt`.
 */
export function isSafeLocalOpenPath(filePath: string): boolean {
  if (!filePath || filePath.trim() === "") return false;
  for (let i = 0; i < filePath.length; i++) {
    const c = filePath.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  if (filePath.startsWith("\\\\") || filePath.startsWith("//")) return false;
  const isWinDriveAbs = /^[A-Za-z]:[\\/]/.test(filePath);
  if (!isWinDriveAbs && !isAbsolute(filePath)) return false;
  if (!existsSync(filePath)) return false;
  try {
    const st = statSync(filePath);
    if (st.isDirectory()) return true;
    if (!st.isFile()) return false;
    return ALLOWED_LOCAL_OPEN_EXTS.has(extname(filePath).toLowerCase());
  } catch {
    return false;
  }
}

// ── Tray host interface (injectable for cross-platform tests) ─────────────────

export interface TrayHostHandlers {
  getMenuItems(): TrayMenuItem[];
  onCommand(commandId: number): void;
  onActivate(): void;
  onSystemShutdown(): void;
}

export interface Win32TrayHost {
  setTooltip(tooltip: string): void;
  showNotification(title: string, message: string): void;
  openUrl(url: string): boolean;
  openPath(filePath: string): boolean;
  destroy(): void;
}

type QueuedWindowEvent =
  | { readonly kind: "tray"; readonly event: number }
  | { readonly kind: "taskbar_created" }
  | { readonly kind: "shutdown" };

/** Creates the live Win32 System Tray host via `bun:ffi` (returns `null` off 64-bit Windows). */
export function createNativeWin32TrayHost(
  initialTooltip: string,
  handlers: TrayHostHandlers,
): Win32TrayHost | null {
  if (
    process.platform !== "win32" ||
    (process.arch !== "x64" && process.arch !== "arm64")
  ) {
    return null;
  }

  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");

    const kernel32 = ffi.dlopen("kernel32.dll", {
      GetModuleHandleW: { args: ["ptr"], returns: "i64" },
    });
    const user32 = ffi.dlopen("user32.dll", {
      RegisterClassExW: { args: ["ptr"], returns: "u16" },
      UnregisterClassW: { args: ["ptr", "i64"], returns: "i32" },
      CreateWindowExW: {
        args: [
          "u32",
          "ptr",
          "ptr",
          "u32",
          "i32",
          "i32",
          "i32",
          "i32",
          "i64",
          "i64",
          "i64",
          "i64",
        ],
        returns: "i64",
      },
      DestroyWindow: { args: ["i64"], returns: "i32" },
      DefWindowProcW: { args: ["i64", "u32", "u64", "i64"], returns: "i64" },
      PeekMessageW: {
        args: ["ptr", "i64", "u32", "u32", "u32"],
        returns: "i32",
      },
      TranslateMessage: { args: ["ptr"], returns: "i32" },
      DispatchMessageW: { args: ["ptr"], returns: "i64" },
      PostMessageW: { args: ["i64", "u32", "u64", "i64"], returns: "i32" },
      RegisterWindowMessageW: { args: ["ptr"], returns: "u32" },
      CreateIconFromResourceEx: {
        args: ["ptr", "u32", "i32", "u32", "i32", "i32", "u32"],
        returns: "i64",
      },
      LoadIconW: { args: ["i64", "u64"], returns: "i64" },
      DestroyIcon: { args: ["i64"], returns: "i32" },
      CreatePopupMenu: { args: [], returns: "i64" },
      AppendMenuW: { args: ["i64", "u32", "u64", "ptr"], returns: "i32" },
      DestroyMenu: { args: ["i64"], returns: "i32" },
      EndMenu: { args: [], returns: "i32" },
      SetTimer: { args: ["i64", "u64", "u32", "i64"], returns: "u64" },
      KillTimer: { args: ["i64", "u64"], returns: "i32" },
      GetCursorPos: { args: ["ptr"], returns: "i32" },
      SetForegroundWindow: { args: ["i64"], returns: "i32" },
      TrackPopupMenuEx: {
        args: ["i64", "u32", "i32", "i32", "i64", "i64"],
        returns: "i32",
      },
    });
    const shell32 = ffi.dlopen("shell32.dll", {
      Shell_NotifyIconW: { args: ["u32", "ptr"], returns: "i32" },
      ShellExecuteW: {
        args: ["i64", "ptr", "ptr", "ptr", "ptr", "i32"],
        returns: "i64",
      },
    });

    const hInstance = BigInt(kernel32.symbols.GetModuleHandleW(null));
    const wmTaskbarCreated = Number(
      user32.symbols.RegisterWindowMessageW(encodeUtf16Z("TaskbarCreated")),
    );

    // Create crisp BokyBot HICON from embedded 32x32 PNG (fallback to system icon if needed).
    const iconPng = getBokyBotIconPng();
    let customIcon = BigInt(
      user32.symbols.CreateIconFromResourceEx(
        iconPng,
        iconPng.byteLength,
        1,
        ICON_RES_VERSION,
        0,
        0,
        0,
      ),
    );
    const hIcon =
      customIcon !== 0n
        ? customIcon
        : BigInt(user32.symbols.LoadIconW(0n, IDI_APPLICATION));

    const className = `BokyBotNodeTray_${process.pid}_${Date.now()}`;
    const classNameBuf = encodeUtf16Z(className);
    const windowTitleBuf = encodeUtf16Z("BokyBot Node");
    const openVerbBuf = encodeUtf16Z("open");
    const msgBuf = new Uint8Array(new ArrayBuffer(MSG_SIZE));
    const ptBuf = new Uint8Array(new ArrayBuffer(8));
    const ptView = new DataView(ptBuf.buffer);

    const queue: QueuedWindowEvent[] = [];
    let destroyed = false;
    let iconAdded = false;
    let iconRetryTicks = 0;
    let currentTooltip = initialTooltip;
    let menuOpen = false;
    let hwnd = 0n;

    const wndProc = new ffi.JSCallback(
      (cbHwnd: bigint, msg: number, wParam: bigint, lParam: bigint): bigint => {
        if (msg === WM_TRAYICON) {
          queue.push({ kind: "tray", event: Number(lParam & 0xffffn) });
          return 0n;
        }
        if (wmTaskbarCreated !== 0 && msg === wmTaskbarCreated) {
          iconAdded = false;
          queue.push({ kind: "taskbar_created" });
          return 0n;
        }
        if (
          msg === WM_TIMER &&
          wParam === BigInt(MENU_TIMEOUT_TIMER_ID) &&
          menuOpen
        ) {
          // Dismiss an abandoned popup menu so TrackPopupMenuEx never stalls the event loop.
          user32.symbols.EndMenu();
          return 0n;
        }
        if (msg === WM_QUERYENDSESSION) {
          return 1n;
        }
        if (msg === WM_ENDSESSION) {
          if (wParam !== 0n) {
            // Remove the tray icon synchronously before Windows terminates the process.
            if (iconAdded && cbHwnd !== 0n) {
              iconAdded = false;
              const nid = encodeNotifyIconDataW({ hwnd: cbHwnd, flags: 0 });
              shell32.symbols.Shell_NotifyIconW(NIM_DELETE, nid);
            }
            queue.push({ kind: "shutdown" });
          }
          return 0n;
        }
        if (msg === WM_CLOSE || msg === WM_DESTROY) {
          queue.push({ kind: "shutdown" });
          return 0n;
        }
        return BigInt(
          user32.symbols.DefWindowProcW(cbHwnd, msg, wParam, lParam),
        );
      },
      { args: ["i64", "u32", "u64", "i64"], returns: "i64" },
    );

    const wndClassBuf = encodeWndClassExW({
      wndProcPtr: BigInt(wndProc.ptr as unknown as number),
      hInstance,
      classNamePtr: BigInt(ffi.ptr(classNameBuf) as unknown as number),
      hIcon,
    });

    const atom = Number(user32.symbols.RegisterClassExW(wndClassBuf));
    if (atom === 0) {
      wndProc.close();
      if (customIcon !== 0n) user32.symbols.DestroyIcon(customIcon);
      return null;
    }

    hwnd = BigInt(
      user32.symbols.CreateWindowExW(
        0,
        classNameBuf,
        windowTitleBuf,
        0,
        0,
        0,
        0,
        0,
        0n,
        0n,
        hInstance,
        0n,
      ),
    );
    if (hwnd === 0n) {
      user32.symbols.UnregisterClassW(classNameBuf, hInstance);
      wndProc.close();
      if (customIcon !== 0n) user32.symbols.DestroyIcon(customIcon);
      return null;
    }

    const addIcon = (): boolean => {
      if (destroyed) return false;
      const nid = encodeNotifyIconDataW({
        hwnd,
        flags: NIF_MESSAGE | NIF_ICON | NIF_TIP,
        callbackMessage: WM_TRAYICON,
        hIcon,
        tooltip: currentTooltip,
      });
      iconAdded = Number(shell32.symbols.Shell_NotifyIconW(NIM_ADD, nid)) !== 0;
      return iconAdded;
    };

    addIcon();

    const showContextMenu = (): void => {
      if (destroyed || menuOpen) return;
      menuOpen = true;
      user32.symbols.SetTimer(
        hwnd,
        BigInt(MENU_TIMEOUT_TIMER_ID),
        MENU_TIMEOUT_MS,
        0n,
      );
      try {
        const hMenu = BigInt(user32.symbols.CreatePopupMenu());
        if (hMenu === 0n) return;
        try {
          const items = handlers.getMenuItems();
          for (const item of items) {
            if (item.kind === "separator") {
              user32.symbols.AppendMenuW(hMenu, MF_SEPARATOR, 0n, null);
            } else {
              let flags = MF_STRING;
              if (item.disabled) flags |= MF_GRAYED | MF_DISABLED;
              if (item.checked) flags |= MF_CHECKED;
              user32.symbols.AppendMenuW(
                hMenu,
                flags,
                BigInt(item.id),
                encodeUtf16Z(item.label),
              );
            }
          }
          user32.symbols.GetCursorPos(ptBuf);
          const x = ptView.getInt32(0, true);
          const y = ptView.getInt32(4, true);
          user32.symbols.SetForegroundWindow(hwnd);
          const chosen = Number(
            user32.symbols.TrackPopupMenuEx(
              hMenu,
              TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_LEFTALIGN | TPM_BOTTOMALIGN,
              x,
              y,
              hwnd,
              0n,
            ),
          );
          // Documented KB135788 fix so subsequent menu opens dismiss properly on click-away.
          user32.symbols.PostMessageW(hwnd, WM_NULL, 0n, 0n);
          if (chosen > 0) {
            handlers.onCommand(chosen);
          }
        } finally {
          user32.symbols.DestroyMenu(hMenu);
        }
      } finally {
        user32.symbols.KillTimer(hwnd, BigInt(MENU_TIMEOUT_TIMER_ID));
        menuOpen = false;
      }
    };

    const pump = (): void => {
      if (destroyed) return;
      try {
        while (
          Number(user32.symbols.PeekMessageW(msgBuf, 0n, 0, 0, PM_REMOVE)) !== 0
        ) {
          user32.symbols.TranslateMessage(msgBuf);
          user32.symbols.DispatchMessageW(msgBuf);
          if (destroyed) break;
        }
        if (destroyed) return;
        // Retry transient Shell_NotifyIconW(NIM_ADD) logon failures until Explorer is ready.
        if (!iconAdded) {
          iconRetryTicks += 1;
          if (iconRetryTicks >= ICON_RETRY_EVERY_TICKS) {
            iconRetryTicks = 0;
            addIcon();
          }
        }
        if (queue.length === 0) return;
        const events = queue.splice(0);
        for (const ev of events) {
          if (destroyed) break;
          if (ev.kind === "taskbar_created") {
            iconAdded = false;
            addIcon();
          } else if (ev.kind === "shutdown") {
            handlers.onSystemShutdown();
          } else if (ev.kind === "tray") {
            if (ev.event === WM_RBUTTONUP || ev.event === WM_CONTEXTMENU) {
              showContextMenu();
            } else if (ev.event === WM_LBUTTONDBLCLK) {
              handlers.onActivate();
            }
          }
        }
      } catch {
        // Never allow an unhandled exception inside the timer pump to crash the process.
      }
    };

    const timer = setInterval(pump, PUMP_INTERVAL_MS);

    const destroy = (): void => {
      if (destroyed) return;
      destroyed = true;
      process.off("exit", onProcessExit);
      clearInterval(timer);
      if (iconAdded) {
        iconAdded = false;
        const nid = encodeNotifyIconDataW({ hwnd, flags: 0 });
        shell32.symbols.Shell_NotifyIconW(NIM_DELETE, nid);
      }
      user32.symbols.DestroyWindow(hwnd);
      user32.symbols.UnregisterClassW(classNameBuf, hInstance);
      if (customIcon !== 0n) {
        user32.symbols.DestroyIcon(customIcon);
        customIcon = 0n;
      }
      wndProc.close();
    };

    const onProcessExit = (): void => {
      destroy();
    };
    process.on("exit", onProcessExit);

    return {
      setTooltip(tooltip: string): void {
        currentTooltip = tooltip;
        if (destroyed) return;
        if (!iconAdded) {
          addIcon();
          return;
        }
        const nid = encodeNotifyIconDataW({
          hwnd,
          flags: NIF_TIP,
          tooltip,
        });
        shell32.symbols.Shell_NotifyIconW(NIM_MODIFY, nid);
      },
      showNotification(title: string, message: string): void {
        if (destroyed) return;
        if (!iconAdded) addIcon();
        if (!iconAdded) return;
        const nid = encodeNotifyIconDataW({
          hwnd,
          flags: NIF_INFO,
          infoTitle: title,
          infoText: message,
          infoFlags: NIIF_INFO,
        });
        shell32.symbols.Shell_NotifyIconW(NIM_MODIFY, nid);
      },
      openUrl(url: string): boolean {
        const safeHref = parseSafeBrowserUrl(url);
        if (!safeHref) return false;
        const res = BigInt(
          shell32.symbols.ShellExecuteW(
            0n,
            openVerbBuf,
            encodeUtf16Z(safeHref),
            null,
            null,
            SW_SHOWNORMAL,
          ),
        );
        return res > 32n;
      },
      openPath(filePath: string): boolean {
        if (!isSafeLocalOpenPath(filePath)) return false;
        const res = BigInt(
          shell32.symbols.ShellExecuteW(
            0n,
            openVerbBuf,
            encodeUtf16Z(filePath),
            null,
            null,
            SW_SHOWNORMAL,
          ),
        );
        return res > 32n;
      },
      destroy,
    };
  } catch {
    return null;
  }
}

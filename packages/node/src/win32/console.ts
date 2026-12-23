/**
 * Windows console attachment for GUI-subsystem (`--windows-hide-console`) binaries.
 *
 * `bokybot-node.exe` is compiled with `--windows-hide-console` (`IMAGE_SUBSYSTEM_WINDOWS_GUI`)
 * so double-clicking it, starting it from Task Scheduler at login, running `gui-helper`, or
 * respawning after a self-update NEVER flashes or leaves behind a black console window.
 *
 * When a user invokes a CLI subcommand (`--version`, `--help`, `status`, `login`, `pair`,
 * `gui-setup`, `hub-info`, `run --foreground`) interactively from PowerShell, Windows Terminal,
 * or cmd.exe without redirecting stdout/stderr, Windows leaves the standard handles unbound.
 * This module inspects `GetFileType(GetStdHandle(...))`:
 * - Redirected pipes/files (e.g. `--self-check`, `login --json`, PowerShell pipelines,
 *   `execFile`) are left completely untouched so `process.stdout`/`process.stderr` work natively.
 * - Un-redirected interactive terminal runs attach to the parent console via
 *   `AttachConsole(ATTACH_PARENT_PROCESS)` and write directly to `CONOUT$` via `WriteConsoleW`.
 * - Pure `bun:ffi` (`kernel32.dll`), lazy-loaded on `win32` 64-bit only, 100% MIT.
 */

export const STD_INPUT_HANDLE = -10;
export const STD_OUTPUT_HANDLE = -11;
export const STD_ERROR_HANDLE = -12;
export const ATTACH_PARENT_PROCESS = 0xffff_ffff;
export const FILE_TYPE_UNKNOWN = 0x0000;
export const GENERIC_READ = 0x8000_0000;
export const GENERIC_WRITE = 0x4000_0000;
export const FILE_SHARE_READ = 0x0000_0001;
export const FILE_SHARE_WRITE = 0x0000_0002;
export const OPEN_EXISTING = 3;
export const INVALID_HANDLE_VALUE = -1n;

/** Minimal `CliIo`-compatible sink pair. */
export interface ConsoleIo {
  out(text: string): void;
  err(text: string): void;
}

/** Injectable Win32 console FFI surface so every branch is unit-testable on Linux/macOS. */
export interface Win32ConsoleNative {
  getStdHandle(nStdHandle: number): bigint;
  getFileType(handle: bigint): number;
  attachConsole(processId: number): boolean;
  allocConsole(): boolean;
  openConsoleOutput(): bigint;
  openConsoleInput(): bigint;
  writeConsole(handle: bigint, text: string): boolean;
  readConsole(handle: bigint, maxChars: number): string | null;
  closeHandle(handle: bigint): void;
}

export interface AttachedWindowsConsole {
  readonly io: ConsoleIo;
  readonly attached: boolean;
  readonly readStdin?: () => Promise<string>;
  cleanup(): void;
}

/** Encodes a JS string as an explicit `ArrayBuffer`-backed NUL-terminated UTF-16LE buffer. */
export function encodeUtf16Z(text: string): Uint8Array {
  const bytes = new Uint8Array(new ArrayBuffer((text.length + 1) * 2));
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < text.length; i++) {
    view.setUint16(i * 2, text.charCodeAt(i), true);
  }
  return bytes;
}

function isValidHandle(handle: bigint): boolean {
  return handle !== 0n && handle !== INVALID_HANDLE_VALUE;
}

/** True when a standard handle is connected to a real pipe, file, or console character device. */
export function isHandleBound(
  native: Pick<Win32ConsoleNative, "getStdHandle" | "getFileType">,
  stdHandle: number,
): boolean {
  const h = native.getStdHandle(stdHandle);
  if (!isValidHandle(h)) return false;
  return native.getFileType(h) !== FILE_TYPE_UNKNOWN;
}

let cachedNative: Win32ConsoleNative | null | undefined;

/** Loads `kernel32.dll` console symbols lazily on 64-bit Windows; returns `null` elsewhere. */
export function loadWin32ConsoleNative(): Win32ConsoleNative | null {
  if (cachedNative !== undefined) return cachedNative;
  if (
    process.platform !== "win32" ||
    (process.arch !== "x64" && process.arch !== "arm64")
  ) {
    cachedNative = null;
    return cachedNative;
  }
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const kernel32 = ffi.dlopen("kernel32.dll", {
      GetStdHandle: { args: ["i32"], returns: "i64" },
      GetFileType: { args: ["i64"], returns: "u32" },
      AttachConsole: { args: ["u32"], returns: "i32" },
      AllocConsole: { args: [], returns: "i32" },
      CreateFileW: {
        args: ["ptr", "u32", "u32", "i64", "u32", "u32", "i64"],
        returns: "i64",
      },
      WriteConsoleW: {
        args: ["i64", "ptr", "u32", "ptr", "i64"],
        returns: "i32",
      },
      ReadConsoleW: {
        args: ["i64", "ptr", "u32", "ptr", "i64"],
        returns: "i32",
      },
      CloseHandle: { args: ["i64"], returns: "i32" },
    });
    const syms = kernel32.symbols;
    const conOutPath = encodeUtf16Z("CONOUT$");
    const conInPath = encodeUtf16Z("CONIN$");

    cachedNative = {
      getStdHandle: (id) => BigInt(syms.GetStdHandle(id)),
      getFileType: (handle) => Number(syms.GetFileType(handle)),
      attachConsole: (pid) => Number(syms.AttachConsole(pid)) !== 0,
      allocConsole: () => Number(syms.AllocConsole()) !== 0,
      openConsoleOutput: () =>
        BigInt(
          syms.CreateFileW(
            conOutPath,
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            0n,
            OPEN_EXISTING,
            0,
            0n,
          ),
        ),
      openConsoleInput: () =>
        BigInt(
          syms.CreateFileW(
            conInPath,
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            0n,
            OPEN_EXISTING,
            0,
            0n,
          ),
        ),
      writeConsole: (handle, text) => {
        if (text.length === 0) return true;
        const buf = new Uint8Array(new ArrayBuffer(text.length * 2));
        const view = new DataView(buf.buffer);
        for (let i = 0; i < text.length; i++) {
          view.setUint16(i * 2, text.charCodeAt(i), true);
        }
        const written = new Uint32Array(new ArrayBuffer(4));
        return (
          Number(syms.WriteConsoleW(handle, buf, text.length, written, 0n)) !==
          0
        );
      },
      readConsole: (handle, maxChars) => {
        const cap = Math.max(1, Math.min(maxChars, 4096));
        const buf = new Uint8Array(new ArrayBuffer(cap * 2));
        const readCount = new Uint32Array(new ArrayBuffer(4));
        const ok =
          Number(syms.ReadConsoleW(handle, buf, cap, readCount, 0n)) !== 0;
        if (!ok) return null;
        const count = Math.min(readCount[0] ?? 0, cap);
        let out = "";
        const view = new DataView(buf.buffer);
        for (let i = 0; i < count; i++) {
          out += String.fromCharCode(view.getUint16(i * 2, true));
        }
        return out;
      },
      closeHandle: (handle) => {
        if (isValidHandle(handle)) syms.CloseHandle(handle);
      },
    };
    return cachedNative;
  } catch {
    cachedNative = null;
    return cachedNative;
  }
}

export interface PrepareWindowsConsoleOptions {
  /** Whether the CLI command wants terminal output (false for tray mode & gui-helper). */
  interactive: boolean;
  /** If true and no parent console exists, allocate a fresh console (for explicit `--foreground`). */
  allowAlloc?: boolean;
  platform?: NodeJS.Platform;
  native?: Win32ConsoleNative | null;
}

/**
 * Prepares `CliIo` for Windows CLI invocations.
 *
 * - Non-Windows or non-interactive runs (`--tray`, `gui-helper`): returns `baseIo` unchanged.
 * - Redirected pipes/files: keeps `baseIo` untouched so pipes and `--json` / `--self-check`
 *   work cleanly without touching any console.
 * - Interactive terminal runs with unbound stdout/stderr: attaches parent console and routes
 *   unbound streams to `CONOUT$`.
 */
export function prepareWindowsConsole(
  baseIo: ConsoleIo,
  options: PrepareWindowsConsoleOptions,
): AttachedWindowsConsole {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" || !options.interactive) {
    return { io: baseIo, attached: false, cleanup: () => {} };
  }
  const native =
    options.native === undefined ? loadWin32ConsoleNative() : options.native;
  if (!native) {
    return { io: baseIo, attached: false, cleanup: () => {} };
  }

  const outBound = isHandleBound(native, STD_OUTPUT_HANDLE);
  const errBound = isHandleBound(native, STD_ERROR_HANDLE);
  const inBound = isHandleBound(native, STD_INPUT_HANDLE);
  if (outBound && errBound) {
    return { io: baseIo, attached: false, cleanup: () => {} };
  }

  let attached = native.attachConsole(ATTACH_PARENT_PROCESS);
  if (!attached && options.allowAlloc) {
    attached = native.allocConsole();
  }
  if (!attached) {
    return { io: baseIo, attached: false, cleanup: () => {} };
  }

  const conOut = native.openConsoleOutput();
  if (!isValidHandle(conOut)) {
    return { io: baseIo, attached: false, cleanup: () => {} };
  }

  let closed = false;
  const writeConOut = (text: string) => {
    if (closed) return;
    native.writeConsole(conOut, text);
  };

  const io: ConsoleIo = {
    out: outBound ? baseIo.out : writeConOut,
    err: errBound ? baseIo.err : writeConOut,
  };

  const readStdin = inBound
    ? undefined
    : async (): Promise<string> => {
        const conIn = native.openConsoleInput();
        if (!isValidHandle(conIn)) return "";
        try {
          return native.readConsole(conIn, 4096) ?? "";
        } finally {
          native.closeHandle(conIn);
        }
      };

  return {
    io,
    attached: true,
    ...(readStdin ? { readStdin } : {}),
    cleanup: () => {
      if (closed) return;
      closed = true;
      native.closeHandle(conOut);
    },
  };
}

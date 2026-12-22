/**
 * SEC-40 Windows named-pipe endpoint verification (`checkGuiEndpoint` on `win32`).
 *
 * On Windows, `\\.\pipe\*` is a machine-wide namespace: another local user could squat a
 * pipe name before our helper starts and receive keystrokes or return spoofed screen data.
 * Before the node sends a single byte, this module verifies BOTH:
 * 1. The pipe object's owner SID (`GetSecurityInfo(OWNER_SECURITY_INFORMATION)`) matches
 *    the current process token's user SID (`EqualSid`).
 * 2. The pipe server process's token user SID (`GetNamedPipeServerProcessId` ->
 *    `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` -> `OpenProcessToken` ->
 *    `GetTokenInformation(TokenUser)`) ALSO matches the current process's user SID.
 *
 * Note: An elevated helper running under a split admin token owns its pipe as
 * `BUILTIN\Administrators` and therefore fails closed as `"other"` against a standard-user
 * node; both the node and helper must run at the same non-elevated user level.
 *
 * Uses lazy `bun:ffi` (`kernel32.dll` + `advapi32.dll`) on `win32` — zero external deps,
 * zero process spawns, synchronous (< 0.2 ms), and fail-closed on every error path.
 */

/** Strictly local Windows named pipe (`\\.\pipe\<alnum...>`), never UNC or `.`/`..`. */
export const WIN32_PIPE_RE =
  /^\\\\\.\\pipe\\[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/i;

const INVALID_HANDLE_VALUE = -1n;
const ERROR_PIPE_BUSY = 231;
const FILE_READ_ATTRIBUTES = 0x0000_0080;
const READ_CONTROL = 0x0002_0000;
const OPEN_EXISTING = 3;
const SE_KERNEL_OBJECT = 6;
const OWNER_SECURITY_INFORMATION = 0x0000_0001;
const TOKEN_QUERY = 0x0008;
const TOKEN_USER_INFO_CLASS = 1;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PIPE_WAIT_MS = 250;

export type Win32PipeOwnership = "self" | "other" | "missing" | "error";

/** Minimal injectable seam so Windows pipe SID verification is unit-testable on any OS. */
export interface Win32PipeSecurityOps {
  inspectPipe(endpoint: string): Win32PipeOwnership;
}

interface Win32PipeFfiSymbols {
  readonly CreateFileW: (
    fileName: Uint8Array,
    desiredAccess: number,
    shareMode: number,
    securityAttributes: bigint,
    creationDisposition: number,
    flagsAndAttributes: number,
    templateFile: bigint,
  ) => bigint;
  readonly WaitNamedPipeW: (name: Uint8Array, timeoutMs: number) => number;
  readonly GetLastError: () => number;
  readonly CloseHandle: (handle: bigint) => number;
  readonly LocalFree: (mem: bigint) => bigint;
  readonly GetCurrentProcess: () => bigint;
  readonly GetNamedPipeServerProcessId: (
    pipe: bigint,
    pidOut: Uint32Array,
  ) => number;
  readonly OpenProcess: (
    desiredAccess: number,
    inheritHandle: number,
    pid: number,
  ) => bigint;
  readonly OpenProcessToken: (
    processHandle: bigint,
    desiredAccess: number,
    tokenHandleOut: BigInt64Array,
  ) => number;
  readonly GetTokenInformation: (
    tokenHandle: bigint,
    infoClass: number,
    infoBuf: Uint8Array | null,
    infoLen: number,
    returnLenOut: Uint32Array,
  ) => number;
  readonly GetSecurityInfo: (
    handle: bigint,
    objectType: number,
    securityInfo: number,
    ppsidOwner: BigUint64Array,
    ppsidGroup: bigint,
    ppDacl: bigint,
    ppSacl: bigint,
    ppSecurityDescriptor: BigUint64Array,
  ) => number;
  readonly EqualSid: (sid1: bigint, sid2: bigint) => number;
}

let cachedOps: Win32PipeSecurityOps | null | undefined;

/** Encodes a JS string as NUL-terminated UTF-16LE bytes for Win32 `*W` APIs. */
export function encodeWin32Utf16Z(text: string): Uint8Array {
  const buf = new Uint8Array((text.length + 1) * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < text.length; i += 1) {
    view.setUint16(i * 2, text.charCodeAt(i), true);
  }
  view.setUint16(text.length * 2, 0, true);
  return buf;
}

function readTokenUserSid(
  syms: Win32PipeFfiSymbols,
  ptrOf: typeof import("bun:ffi").ptr,
  processHandle: bigint,
): { sid: bigint; backing: Uint8Array } | null {
  const tokenOut = new BigInt64Array(1);
  if (syms.OpenProcessToken(processHandle, TOKEN_QUERY, tokenOut) === 0) {
    return null;
  }
  const hToken = tokenOut[0] ?? 0n;
  if (hToken === 0n || hToken === INVALID_HANDLE_VALUE) return null;
  try {
    const needed = new Uint32Array(1);
    syms.GetTokenInformation(hToken, TOKEN_USER_INFO_CLASS, null, 0, needed);
    const size = needed[0] ?? 0;
    if (size < 16 || size > 65_536) return null;
    // Allocate via explicit ArrayBuffer BEFORE the native call so JSC never relocates
    // small fast-typed-array storage when reading the self-referential TOKEN_USER.Sid ptr.
    const backingAb = new ArrayBuffer(size);
    const buf = new Uint8Array(backingAb);
    const view = new DataView(backingAb);
    if (
      syms.GetTokenInformation(
        hToken,
        TOKEN_USER_INFO_CLASS,
        buf,
        size,
        needed,
      ) === 0
    ) {
      return null;
    }
    const basePtr = BigInt(ptrOf(buf));
    const sidPtr = view.getBigUint64(0, true);
    if (sidPtr === 0n || sidPtr < basePtr || sidPtr >= basePtr + BigInt(size)) {
      return null;
    }
    return { sid: sidPtr, backing: buf };
  } finally {
    syms.CloseHandle(hToken);
  }
}

function loadWin32PipeOps(): Win32PipeSecurityOps | null {
  if (cachedOps !== undefined) return cachedOps;
  cachedOps = null;
  if (
    process.platform !== "win32" ||
    (process.arch !== "x64" && process.arch !== "arm64")
  ) {
    return cachedOps;
  }
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const k32 = ffi.dlopen("kernel32.dll", {
      CreateFileW: {
        args: ["ptr", "u32", "u32", "u64", "u32", "u32", "u64"],
        returns: "i64",
      },
      WaitNamedPipeW: { args: ["ptr", "u32"], returns: "i32" },
      GetLastError: { args: [], returns: "u32" },
      CloseHandle: { args: ["i64"], returns: "i32" },
      LocalFree: { args: ["u64"], returns: "u64" },
      GetCurrentProcess: { args: [], returns: "i64" },
      GetNamedPipeServerProcessId: { args: ["i64", "ptr"], returns: "i32" },
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "i64" },
    });
    const adv = ffi.dlopen("advapi32.dll", {
      OpenProcessToken: { args: ["i64", "u32", "ptr"], returns: "i32" },
      GetTokenInformation: {
        args: ["i64", "u32", "ptr", "u32", "ptr"],
        returns: "i32",
      },
      GetSecurityInfo: {
        args: ["i64", "u32", "u32", "ptr", "u64", "u64", "u64", "ptr"],
        returns: "u32",
      },
      EqualSid: { args: ["u64", "u64"], returns: "i32" },
    });
    const syms: Win32PipeFfiSymbols = {
      ...(k32.symbols as unknown as Pick<
        Win32PipeFfiSymbols,
        | "CreateFileW"
        | "WaitNamedPipeW"
        | "GetLastError"
        | "CloseHandle"
        | "LocalFree"
        | "GetCurrentProcess"
        | "GetNamedPipeServerProcessId"
        | "OpenProcess"
      >),
      ...(adv.symbols as unknown as Pick<
        Win32PipeFfiSymbols,
        | "OpenProcessToken"
        | "GetTokenInformation"
        | "GetSecurityInfo"
        | "EqualSid"
      >),
    };

    cachedOps = {
      inspectPipe(endpoint: string): Win32PipeOwnership {
        if (!WIN32_PIPE_RE.test(endpoint)) return "error";
        const selfUser = readTokenUserSid(
          syms,
          ffi.ptr,
          syms.GetCurrentProcess(),
        );
        if (selfUser === null) return "error";

        const pathUtf16 = encodeWin32Utf16Z(endpoint);
        const desiredAccess = FILE_READ_ATTRIBUTES | READ_CONTROL;
        let hPipe = syms.CreateFileW(
          pathUtf16,
          desiredAccess,
          0,
          0n,
          OPEN_EXISTING,
          0,
          0n,
        );
        if (hPipe === INVALID_HANDLE_VALUE) {
          const err = syms.GetLastError();
          if (err === ERROR_PIPE_BUSY) {
            if (syms.WaitNamedPipeW(pathUtf16, PIPE_WAIT_MS) !== 0) {
              hPipe = syms.CreateFileW(
                pathUtf16,
                desiredAccess,
                0,
                0n,
                OPEN_EXISTING,
                0,
                0n,
              );
            }
          }
          if (hPipe === INVALID_HANDLE_VALUE) {
            const finalErr = syms.GetLastError();
            return finalErr === 2
              ? "missing"
              : finalErr === 5
                ? "other"
                : "error";
          }
        }

        let pSecDesc = 0n;
        let hServerProc = 0n;
        try {
          // 1. Verify the pipe object's own owner SID matches the current user.
          const ownerSidOut = new BigUint64Array(1);
          const secDescOut = new BigUint64Array(1);
          const secStatus = syms.GetSecurityInfo(
            hPipe,
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION,
            ownerSidOut,
            0n,
            0n,
            0n,
            secDescOut,
          );
          pSecDesc = secDescOut[0] ?? 0n;
          const ownerSid = ownerSidOut[0] ?? 0n;
          if (secStatus !== 0 || ownerSid === 0n) return "error";
          if (syms.EqualSid(ownerSid, selfUser.sid) === 0) return "other";

          // 2. Verify the pipe server process's user SID also matches the current user.
          const pidOut = new Uint32Array(1);
          if (syms.GetNamedPipeServerProcessId(hPipe, pidOut) === 0) {
            return "error";
          }
          const serverPid = pidOut[0] ?? 0;
          if (serverPid === 0) return "error";
          hServerProc = syms.OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            serverPid,
          );
          if (hServerProc === 0n || hServerProc === INVALID_HANDLE_VALUE) {
            return "other";
          }
          const serverUser = readTokenUserSid(syms, ffi.ptr, hServerProc);
          if (serverUser === null) return "other";
          const matched = syms.EqualSid(serverUser.sid, selfUser.sid) !== 0;
          if (
            selfUser.backing.byteLength === 0 ||
            serverUser.backing.byteLength === 0
          ) {
            return "error";
          }
          return matched ? "self" : "other";
        } finally {
          if (hServerProc !== 0n && hServerProc !== INVALID_HANDLE_VALUE) {
            syms.CloseHandle(hServerProc);
          }
          if (pSecDesc !== 0n) syms.LocalFree(pSecDesc);
          syms.CloseHandle(hPipe);
        }
      },
    };
  } catch {
    cachedOps = null;
  }
  return cachedOps;
}

/**
 * Verifies a Windows named pipe endpoint (`\\.\pipe\...`) is live and owned by the
 * current user's SID (both pipe object owner SID and server process token SID).
 * Fails closed (`false`) on any non-local pipe name, missing pipe, or SID mismatch.
 */
export function verifyWin32PipeOwner(
  endpoint: string,
  ops?: Win32PipeSecurityOps | null,
): boolean {
  if (!WIN32_PIPE_RE.test(endpoint)) return false;
  const driver = ops === undefined ? loadWin32PipeOps() : ops;
  if (driver === null) return false;
  try {
    return driver.inspectPipe(endpoint) === "self";
  } catch {
    return false;
  }
}

/**
 * Inspects a Windows named pipe before the helper binds it: returns `"other"` when
 * another user already squatted the pipe name, `"missing"` when free, `"self"` when
 * already bound by this user, or `"error"` when the name is invalid.
 */
export function inspectWin32PipeEndpoint(
  endpoint: string,
  ops?: Win32PipeSecurityOps | null,
): Win32PipeOwnership {
  if (!WIN32_PIPE_RE.test(endpoint)) return "error";
  const driver = ops === undefined ? loadWin32PipeOps() : ops;
  if (driver === null) return "error";
  try {
    return driver.inspectPipe(endpoint);
  } catch {
    return "error";
  }
}

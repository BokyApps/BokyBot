/**
 * Per-user Windows named-mutex single-instance guard (`kernel32.dll`).
 *
 * Prevents double-clicking `bokybot-node.exe` or overlapping Task Scheduler triggers from
 * spawning duplicate tray instances for the same user / `BOKY_NODE_HOME`.
 *
 * Uses the `Local\` session namespace (no elevated privilege required, isolated per user
 * session) keyed by a SHA-256 prefix of the normalized node home directory.
 */

import { createHash } from "node:crypto";
import { encodeUtf16Z } from "./console.ts";

export const ERROR_ALREADY_EXISTS = 183;
export const SYNCHRONIZE = 0x0010_0000;

export interface Win32MutexNative {
  createMutex(name: string): { handle: bigint; lastError: number };
  openMutex(name: string): bigint;
  releaseMutex(handle: bigint): void;
  closeHandle(handle: bigint): void;
}

export type SingleInstanceResult =
  | {
      readonly acquired: true;
      readonly name: string;
      release(): void;
    }
  | {
      readonly acquired: false;
      readonly alreadyRunning: true;
      readonly name: string;
    };

export interface SingleInstanceOptions {
  /** Wait up to this many ms for a previous instance (e.g. during self-update respawn) to release. */
  retryMs?: number;
  pollMs?: number;
  platform?: NodeJS.Platform;
  native?: Win32MutexNative | null;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Deterministic per-user, per-node-home Windows named mutex in the `Local\` namespace. */
export function win32MutexName(nodeHome: string): string {
  const normalized = nodeHome
    .trim()
    .replaceAll("/", "\\")
    .replace(/\\+$/, "")
    .toLowerCase();
  const digest = createHash("sha256")
    .update(normalized)
    .digest("hex")
    .slice(0, 16);
  return `Local\\BokyBotNode-${digest}`;
}

let cachedNative: Win32MutexNative | null | undefined;

export function loadWin32MutexNative(): Win32MutexNative | null {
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
      CreateMutexW: { args: ["i64", "i32", "ptr"], returns: "i64" },
      OpenMutexW: { args: ["u32", "i32", "ptr"], returns: "i64" },
      ReleaseMutex: { args: ["i64"], returns: "i32" },
      CloseHandle: { args: ["i64"], returns: "i32" },
      GetLastError: { args: [], returns: "u32" },
    });
    const syms = kernel32.symbols;
    cachedNative = {
      createMutex: (name) => {
        const handle = BigInt(syms.CreateMutexW(0n, 1, encodeUtf16Z(name)));
        const lastError = Number(syms.GetLastError());
        return { handle, lastError };
      },
      openMutex: (name) =>
        BigInt(syms.OpenMutexW(SYNCHRONIZE, 0, encodeUtf16Z(name))),
      releaseMutex: (handle) => {
        if (handle !== 0n) syms.ReleaseMutex(handle);
      },
      closeHandle: (handle) => {
        if (handle !== 0n) syms.CloseHandle(handle);
      },
    };
    return cachedNative;
  } catch {
    cachedNative = null;
    return cachedNative;
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Acquires the single-instance mutex for `nodeHome`.
 * When `retryMs > 0` (for example during self-update respawn or first-run relocation), retries
 * briefly until the exiting parent releases the mutex.
 */
export async function acquireSingleInstance(
  nodeHome: string,
  options: SingleInstanceOptions = {},
): Promise<SingleInstanceResult> {
  const name = win32MutexName(nodeHome);
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { acquired: true, name, release: () => {} };
  }
  const native =
    options.native === undefined ? loadWin32MutexNative() : options.native;
  if (!native) {
    return { acquired: true, name, release: () => {} };
  }

  const retryMs = Math.max(0, options.retryMs ?? 0);
  const pollMs = Math.max(25, options.pollMs ?? 150);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + retryMs;

  for (;;) {
    const { handle, lastError } = native.createMutex(name);
    if (handle === 0n) {
      // Failed to create mutex (unexpected OS error): fail open so the user isn't locked out.
      return { acquired: true, name, release: () => {} };
    }
    if (lastError !== ERROR_ALREADY_EXISTS) {
      let released = false;
      return {
        acquired: true,
        name,
        release: () => {
          if (released) return;
          released = true;
          native.releaseMutex(handle);
          native.closeHandle(handle);
        },
      };
    }
    native.closeHandle(handle);
    if (now() >= deadline) {
      return { acquired: false, alreadyRunning: true, name };
    }
    await sleep(Math.min(pollMs, Math.max(1, deadline - now())));
  }
}

/** Non-intrusive check (used by `bokybot-node status`) without taking ownership of the mutex. */
export function isSingleInstanceRunning(
  nodeHome: string,
  options: Pick<SingleInstanceOptions, "platform" | "native"> = {},
): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return false;
  const native =
    options.native === undefined ? loadWin32MutexNative() : options.native;
  if (!native) return false;
  const handle = native.openMutex(win32MutexName(nodeHome));
  if (handle === 0n) return false;
  native.closeHandle(handle);
  return true;
}

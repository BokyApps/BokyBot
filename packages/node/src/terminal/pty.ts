/**
 * OB-95: the PTY slave a `Bun.Terminal` holds, and `TIOCEXCL` on it.
 *
 * `Bun.Terminal` opens both ends of a PTY and keeps the slave open in this process (to
 * hand to children) without exposing its fd. `openPty` finds it by listing
 * `/proc/self/fd` before and after the synchronous constructor: nothing else runs in
 * between, so the one new `/dev/pts/N` link is the terminal's own.
 *
 * `TIOCEXCL` ("exclusive mode") makes every later `open()` of that terminal fail with
 * `EBUSY` unless the opener has `CAP_SYS_ADMIN`: `/dev/pts/N` and `/dev/tty` alike. The
 * system's setuid-root sudo still opens `/dev/tty` to ask; another program of the user's
 * (a reader in another session, `ssh` or `git` asking for a password) can't. It does not
 * touch fds already open, which the reader scan (`checkSudoPrompt`, item 5) covers.
 *
 * `ioctl` comes from libc through `bun:ffi`, loaded lazily like `harden.ts`'s `prctl`.
 * Linux only, and only on architectures with the generic ioctl numbers; anywhere else (or
 * if FFI fails) `exclusive` reports false and the callers go on without it: the residual
 * decisions.md OB-95 names.
 */
import { readdirSync, readlinkSync } from "node:fs";

/** asm-generic/ioctls.h: x86, arm, arm64, riscv, loongarch, s390. */
const TIOCEXCL = 0x540c;
const TIOCNXCL = 0x540d;
/** `_IOR('T', 0x40, int)`. */
const TIOCGEXCL = 0x80045440;
const GENERIC_IOCTL_ARCHES = new Set([
  "x64",
  "ia32",
  "arm",
  "arm64",
  "riscv64",
  "loong64",
  "s390x",
]);

interface Ioctl {
  ioctl(fd: number, request: number, arg: Int32Array | null): number;
}

let libc: Ioctl | null | undefined;

function loadIoctl(): Ioctl | null {
  if (libc !== undefined) return libc;
  libc = null;
  if (process.platform !== "linux" || !GENERIC_IOCTL_ARCHES.has(process.arch)) {
    return libc;
  }
  try {
    // Synchronous, so the flag is set in the same turn as the check that relies on it.
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    for (const lib of ["libc.so.6", "libc.so"]) {
      try {
        const { symbols } = ffi.dlopen(lib, {
          ioctl: { args: ["i32", "u64", "ptr"], returns: "i32" },
        });
        libc = symbols as unknown as Ioctl;
        break;
      } catch {
        // Try the next name (musl ships `libc.so`).
      }
    }
  } catch {
    libc = null;
  }
  return libc;
}

function ptsLinks(): Map<string, string> {
  const links = new Map<string, string>();
  let fds: string[];
  try {
    fds = readdirSync("/proc/self/fd");
  } catch {
    return links;
  }
  for (const fd of fds) {
    try {
      const target = readlinkSync(`/proc/self/fd/${fd}`);
      // A slave only: where /dev/ptmx links into devpts (containers), the master's
      // fds read as /dev/pts/ptmx, and counting them hid the slave (CI on #561).
      if (/^\/dev\/pts\/\d+$/.test(target)) links.set(fd, target);
    } catch {
      // Closed since the listing.
    }
  }
  return links;
}

export interface Pty {
  readonly terminal: Bun.Terminal;
  /** The slave fd this process holds, or undefined if it couldn't be found. */
  readonly slaveFd: number | undefined;
}

/** Creates a `Bun.Terminal` and finds the slave fd it holds (Linux; undefined elsewhere). */
export function openPty(options: Bun.TerminalOptions): Pty {
  const before = process.platform === "linux" ? ptsLinks() : undefined;
  const terminal = new Bun.Terminal(options);
  if (before === undefined) return { terminal, slaveFd: undefined };
  const fresh = [...ptsLinks().keys()].filter((fd) => !before.has(fd));
  return {
    terminal,
    slaveFd: fresh.length === 1 ? Number(fresh[0]) : undefined,
  };
}

/**
 * Sets or clears `TIOCEXCL` on `fd` and reads it back. True only when the terminal is now
 * in the asked-for mode.
 */
export function setExclusive(fd: number | undefined, on: boolean): boolean {
  if (fd === undefined) return false;
  const c = loadIoctl();
  if (!c) return false;
  try {
    if (c.ioctl(fd, on ? TIOCEXCL : TIOCNXCL, null) !== 0) return false;
    const now = new Int32Array(1);
    if (c.ioctl(fd, TIOCGEXCL, now) !== 0) return false;
    return (now[0] !== 0) === on;
  } catch {
    return false;
  }
}

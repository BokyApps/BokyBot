/**
 * Process hardening the node applies to itself at startup (INV-24, threat T8.02).
 *
 * Deleting `BOKY_NODE_TOKEN` from `process.env` doesn't remove it from what the kernel shows
 * in `/proc/<pid>/environ`, and every `shell` command is the node's own child, running as the
 * same user: `cat /proc/$PPID/environ` would read the token straight back. On Linux,
 * `PR_SET_DUMPABLE=0` makes `/proc/<pid>/*` owned by root and refuses `ptrace` from the same
 * user, which closes both doors. Children get the flag reset by `execve`, so tools are unaffected.
 *
 * It does not stop root, and it is no substitute for running the node as its own user and
 * keeping the key out of reach of tools (SEC-27, OQ-05). Elsewhere it is a no-op.
 */

const PR_SET_DUMPABLE = 4;
const PR_GET_DUMPABLE = 3;

export type HardenResult = "applied" | "unsupported" | "failed";

interface Prctl {
  prctl(option: number, a: number, b: number, c: number, d: number): number;
}

async function loadPrctl(): Promise<Prctl | null> {
  // bun:ffi is loaded lazily so the module stays importable where FFI is unavailable.
  const ffi = await import("bun:ffi");
  for (const lib of ["libc.so.6", "libc.so"]) {
    try {
      const { symbols } = ffi.dlopen(lib, {
        prctl: {
          args: ["i32", "u64", "u64", "u64", "u64"],
          returns: "i32",
        },
      });
      return symbols as unknown as Prctl;
    } catch {
      // Try the next name (musl ships `libc.so`).
    }
  }
  return null;
}

/** Makes this process non-dumpable on Linux. Never throws. */
export async function hardenProcess(
  platform: NodeJS.Platform = process.platform,
): Promise<HardenResult> {
  if (platform !== "linux") return "unsupported";
  try {
    const libc = await loadPrctl();
    if (!libc) return "failed";
    if (libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) !== 0) return "failed";
    return libc.prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) === 0 ? "applied" : "failed";
  } catch {
    return "failed";
  }
}

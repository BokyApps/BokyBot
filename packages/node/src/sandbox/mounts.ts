/**
 * The extra host folders a `scoped` run may mount in its container (SB-04).
 *
 * The Hub owns the *scope* — which folders a bot may use, and whether each one is `ro`
 * or `rw` (SB-02) — and the node owns the *deny-list*: every folder is re-checked here,
 * after `realpath`, so a symlink, a macOS firmlink or a node home the Hub does not know
 * about cannot smuggle a credential folder into the container. The Hub's own check is
 * lexical and knows only the default node config dir (SB-02 review, #178), so the check
 * that has to hold is this one (SB-04's note).
 *
 * The rules, in the order they are applied:
 *
 * - the folder is an absolute path that exists and is a directory;
 * - it is not the node's own config and state dir, and it neither sits inside it nor
 *   contains it (the node's home holds the device key and the Hub token, INV-08,
 *   INV-24);
 * - it passes SB-02's `sandboxPathRefusal` — never a home folder, `~/.ssh`, `/etc`, the
 *   Docker socket, Docker's data, the kernel's views or the Hub's data dir — checked on
 *   the real path *and* on every macOS firmlink spelling of it, which `realpath` does
 *   not resolve (`/System/Volumes/Data/etc` is `/etc`);
 * - the same folder is not mounted twice, and a read-only folder does not overlap a
 *   read-write one (inside it or holding it), so a read-only copy can never be bypassed
 *   through a read-write one;
 * - its name may not break the docker `--mount` spec it goes into (CSV), so it cannot
 *   smuggle another folder in as a second field.
 *
 * The mounted folders land in the container under `/mnt`, one per folder in the order
 * they were given: `/mnt/1`, `/mnt/2`, … The rule is fixed so the Hub can tell the model
 * where they are (SB-09).
 */
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  type ErrorInfo,
  hasControlChars,
  SANDBOX_MOUNT_ROOT,
  sandboxMountTarget,
  sandboxPathRefusal,
} from "@bokybot/protocol";
import {
  inside,
  isCarvedOut,
  type PathContext,
  resolveToolPath,
} from "../files/paths.ts";

/** How many extra host folders one call may mount (SB-04). */
export const MAX_SANDBOX_MOUNTS = 16;

/** Where the mounted folders land in the container: `/mnt/1`, `/mnt/2`, … (SB-04). */
export const MOUNT_ROOT = SANDBOX_MOUNT_ROOT;

/** One folder the call asks to mount. */
export interface MountRequest {
  /** The host path. Absolute. */
  host: string;
  /** Mounted read-only when true. */
  ro: boolean;
}

/** A folder that passed every check: what docker is told to mount. */
export interface ResolvedMount {
  /** The host path after `realpath`: the checked path and the mounted path are one. */
  host: string;
  /** Where it lands in the container. */
  target: string;
  /** Read-only when true. */
  ro: boolean;
}

export interface MountContext {
  /** The device user's home directory. */
  home: string;
  /** Which path rules apply. Injected so the rules are testable anywhere. */
  platform: NodeJS.Platform;
  /** The node's own config and state dirs (its home): never mountable. */
  protectedPaths: readonly string[];
  /** Strict descendants of protected paths carved out for workspaces. */
  allowedSubpaths?: readonly string[] | undefined;
}

export type MountCheck =
  | { ok: true; mounts: ResolvedMount[] }
  | { ok: false; error: ErrorInfo };

/** Where the n-th mounted folder lands in the container (0-based). */
export function mountTarget(index: number): string {
  return sandboxMountTarget(index);
}

/**
 * macOS firmlink spellings of one path (SB-04's note). `/System/Volumes/Data/etc` is
 * `/etc` reached through the data volume, and `/private/etc` is `/etc` reached through
 * `/private`; `realpath` resolves neither, so a denied folder reached through one would
 * pass the check. Each spelling is checked too.
 */
const FIRM_LINKS = ["/System/Volumes/Data", "/private"];

/** The path itself plus every firmlink spelling of it. */
export function firmLinkSpellings(abs: string): string[] {
  const out = [abs];
  for (const link of FIRM_LINKS) {
    if (abs.startsWith(`${link}/`)) out.push(abs.slice(link.length));
  }
  return out;
}

/** Use the non-Data spelling for path comparisons; keep actual mount paths unchanged. */
export function canonicalMountPath(abs: string): string {
  const data = "/System/Volumes/Data";
  if (abs === data) return "/";
  return abs.startsWith(`${data}/`) ? abs.slice(data.length) : abs;
}

/**
 * Why a path may not be put in a docker `--mount` spec, or null when it may (SB-04).
 *
 * The long `--mount` syntax is CSV: `type=bind,source=<path>,target=<path>`. A path with
 * a comma in it splits into two fields, and a field like `source=/etc` would win over the
 * one the node checked — the folder the deny-list refused would be mounted all the same.
 * A double quote opens a CSV field and a control character ends the record, and the CLI
 * refuses a value with a space at either end. So a path with any of those never reaches
 * the command line.
 */
export function mountSpecRefusal(path: string): string | null {
  if (path.includes(",")) return "a folder may not contain a comma";
  if (path.includes('"')) return "a folder may not contain a double quote";
  if (hasControlChars(path))
    return "a folder may not contain control characters";
  if (path !== path.trim()) return "a folder may not start or end with a space";
  return null;
}

/** `p` and its real path, when they differ: `/home` is a symlink on some systems. */
function withRealPath(p: string): string[] {
  try {
    const real = realpathSync(p);
    return real === p ? [p] : [p, real];
  } catch {
    return [p];
  }
}

/**
 * Why SB-02's deny-list refuses this folder, or null when it may be mounted. The macOS
 * firmlink spellings of the path are checked too, since `realpath` does not resolve them.
 * `real` is a real path, so the home folder is matched by its real path as well: where
 * `/home` is a symlink (`/var/home` on Fedora Atomic), the lexical home alone would let
 * the user's real home through.
 */
export function mountDenyReason(
  real: string,
  ctx: {
    home: string;
    protectedPaths: readonly string[];
    allowedSubpaths?: readonly string[] | undefined;
    platform?: NodeJS.Platform;
  },
): string | null {
  const dataVolume = "/System/Volumes/Data";
  // The volume root exposes every firmlink target. Its ancestors expose the volume
  // itself, so reject them before checking individual protected paths (INV-24).
  if (
    real === dataVolume ||
    dataVolume.startsWith(`${real === "/" ? "" : real}/`)
  ) {
    return "not a protected system or credential folder";
  }
  const homes = withRealPath(ctx.home);
  const pathCtx: PathContext = {
    home: ctx.home,
    platform: ctx.platform ?? process.platform,
    pid: process.pid,
    protectedPaths: ctx.protectedPaths,
  };
  const allowedReal = (ctx.allowedSubpaths ?? [])
    .flatMap(withRealPath)
    .map(canonicalMountPath);
  const deniedRoots = [
    "/etc",
    "/private/etc",
    "/proc",
    "/sys",
    "/dev",
    "/run",
    "/var/run",
    "/private/var/run",
    "/var/lib/docker",
    "/var/snap/docker",
    "/var/lib/containers",
    ...homes.flatMap((home) => [
      path.posix.join(home, ".ssh"),
      path.posix.join(home, ".docker"),
      path.posix.join(home, ".local/share/docker"),
      path.posix.join(home, ".local/share/containers"),
      path.posix.join(home, ".config/bokybot-node"),
    ]),
    ...ctx.protectedPaths,
  ]
    .flatMap(withRealPath)
    .map(canonicalMountPath);
  for (const spelling of firmLinkSpellings(real)) {
    const comparable = canonicalMountPath(spelling);
    for (const home of homes) {
      const why = sandboxPathRefusal(spelling, { home });
      if (why !== null) return why;
      // The node's own home is denied too, when the node has one.
      for (const nodeHome of ctx.protectedPaths.map(canonicalMountPath)) {
        if (isCarvedOut(comparable, nodeHome, pathCtx, allowedReal)) continue;
        const withNodeHome = sandboxPathRefusal(spelling, { home, nodeHome });
        if (withNodeHome !== null) return withNodeHome;
      }
    }
    if (
      deniedRoots.some(
        (root) =>
          (inside(comparable, root, pathCtx) &&
            !isCarvedOut(comparable, root, pathCtx, allowedReal)) ||
          inside(root, comparable, pathCtx),
      )
    )
      return "not a protected system or credential folder";
  }
  return null;
}

/**
 * Checks every folder of a call and returns what may be mounted, or the refusal. The
 * refusal names the rule, never the path: it came from the model and may hold anything.
 */
export function checkMounts(
  requests: readonly MountRequest[],
  ctx: MountContext,
): MountCheck {
  const p = ctx.platform === "win32" ? path.win32 : path.posix;
  const pathCtx: PathContext = {
    home: ctx.home,
    platform: ctx.platform,
    pid: process.pid,
    protectedPaths: ctx.protectedPaths,
    ...(ctx.allowedSubpaths ? { allowedSubpaths: ctx.allowedSubpaths } : {}),
  };
  // The protected paths are resolved first, once, so the check that follows is against
  // a fixed set (the same order as the sandbox tool's own workdir check).
  const protectedReal = ctx.protectedPaths.map((entry) => {
    try {
      return canonicalMountPath(realpathSync(entry));
    } catch {
      return canonicalMountPath(entry);
    }
  });
  const allowedReal = (ctx.allowedSubpaths ?? []).map((entry) => {
    try {
      return canonicalMountPath(realpathSync(entry));
    } catch {
      return canonicalMountPath(entry);
    }
  });
  const mounts: ResolvedMount[] = [];
  const seen = new Set<string>();
  for (const request of requests) {
    // Reuse file-path validation so Windows UNC/device paths are rejected before stat
    // can contact a remote share (INV-24).
    const validated = resolveToolPath(request.host, pathCtx);
    if (!validated.ok) return { ok: false, error: validated.error };
    if (!p.isAbsolute(request.host)) {
      return {
        ok: false,
        error: {
          code: "invalid_path",
          message: "mounts: a folder must be an absolute path",
        },
      };
    }
    let real: string;
    try {
      if (!statSync(request.host).isDirectory()) {
        return {
          ok: false,
          error: {
            code: "not_a_directory",
            message: "mounts: not a directory",
          },
        };
      }
      real = realpathSync(request.host);
    } catch {
      return {
        ok: false,
        error: { code: "not_found", message: "mounts: no such folder" },
      };
    }
    // The node's own config and state dir: the folder may not be it, sit inside it or
    // contain it. The node's home holds the device key and the Hub token (INV-08,
    // INV-24), and the Hub's check only knows the default config dir (SB-04's note).
    const comparableReal = canonicalMountPath(real);
    if (
      protectedReal.some(
        (entry) =>
          (inside(comparableReal, entry, pathCtx) &&
            !isCarvedOut(comparableReal, entry, pathCtx, allowedReal)) ||
          inside(entry, comparableReal, pathCtx),
      )
    ) {
      return {
        ok: false,
        error: {
          code: "path_protected",
          message: "mounts: this node's own credential files are off limits",
        },
      };
    }
    // The folder goes into a docker `--mount` spec, which is CSV: a comma in the name
    // would smuggle a second field (another `source=`) past the checks above.
    const unsafe = mountSpecRefusal(real);
    if (unsafe !== null) {
      return {
        ok: false,
        error: { code: "invalid_path", message: `mounts: ${unsafe}` },
      };
    }
    // SB-02's deny-list, on the real path and on every firmlink spelling of it.
    const why = mountDenyReason(real, {
      home: ctx.home,
      protectedPaths: ctx.protectedPaths,
      allowedSubpaths: ctx.allowedSubpaths,
      platform: ctx.platform,
    });
    if (why !== null) {
      return {
        ok: false,
        error: { code: "mount_refused", message: `mounts: ${why}` },
      };
    }
    // The same folder twice: a read-only copy beside a read-write one would be a hole.
    if (seen.has(comparableReal)) {
      return {
        ok: false,
        error: {
          code: "mount_refused",
          message: "mounts: the same folder twice",
        },
      };
    }
    seen.add(comparableReal);
    // A read-only folder inside a read-write one (or holding one) is writable through
    // the read-write mount whatever its own says, so ro and rw may not overlap (#198
    // review). Two folders of the same kind may.
    if (
      mounts.some(
        (m) =>
          m.ro !== request.ro &&
          (inside(canonicalMountPath(m.host), comparableReal, pathCtx) ||
            inside(comparableReal, canonicalMountPath(m.host), pathCtx)),
      )
    ) {
      return {
        ok: false,
        error: {
          code: "mount_refused",
          message:
            "mounts: a read-only folder may not overlap a read-write one",
        },
      };
    }
    mounts.push({
      host: real,
      target: mountTarget(mounts.length),
      ro: request.ro,
    });
  }
  return { ok: true, mounts };
}

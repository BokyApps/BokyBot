/**
 * How a `files_*` tool turns the model's path into one on this machine (N-03), and which
 * paths no file tool may touch.
 *
 * A file tool acts as the node's user, so there is no sandbox root to stay under: what keeps
 * the user safe is the Hub's per-device policy (read is auto, write asks, INV-09). These rules
 * close the holes that policy cannot see, because they hide behind an innocent-looking read:
 *
 * - A path is resolved against the home directory, never the node's working directory, so the
 *   same call means the same file wherever the service was started. `~` and `~/…` expand.
 * - Windows accepts `/` and `\`. UNC (`\\host\share`) and device (`\\.\`, `\\?\`) paths are
 *   refused: opening `\\attacker\x` makes Windows send the user's NTLM credentials to that
 *   host, and device paths reach raw disks. A drive-relative `C:foo` is refused as ambiguous.
 * - The node's own process files are protected (INV-24): on Linux `/proc/self/environ` and
 *   `/proc/self/cmdline` hold `BOKY_NODE_TOKEN` or `--token`, and a read-risk tool must not
 *   hand them to the model. `protectedPaths` adds the node's config and key files.
 *
 * Errors name the rule, never the path: it came from the model and may carry anything.
 */
import { existsSync } from "node:fs";
import { type FileHandle, mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  deviceShareFolderRefusal,
  type ErrorInfo,
  sandboxPathRefusal,
  type ToolCallSandbox,
} from "@bokybot/protocol";

export const MAX_PATH_LENGTH = 4096;

export interface PathContext {
  /** The user's home directory, absolute. Relative paths resolve against it. */
  home: string;
  /** Which path rules apply. Injected so Windows rules are testable anywhere. */
  platform: NodeJS.Platform;
  /** This process's id, for the `/proc` rule. */
  pid: number;
  /** Paths no file tool may read or write, nor anything below them. */
  protectedPaths: readonly string[];
  /** Strict descendants of a protected path carved out for workspaces (never the protected root). */
  allowedSubpaths?: readonly string[] | undefined;
}

export type Resolved =
  | { ok: true; path: string }
  | { ok: false; error: ErrorInfo };

function refuse(code: string, message: string): Resolved {
  return { ok: false, error: { code, message } };
}

function flavour(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

/** The absolute path `input` names, or why it is refused. Pure: touches no file system. */
export function resolveToolPath(input: string, ctx: PathContext): Resolved {
  if (input.length === 0 || input.length > MAX_PATH_LENGTH) {
    return refuse("invalid_path", "path: empty or too long");
  }
  if (input.includes("\0")) {
    return refuse("invalid_path", "path: contains a NUL character");
  }
  const p = flavour(ctx.platform);
  const win = ctx.platform === "win32";
  const text = win ? input.replaceAll("/", "\\") : input;

  if (win && text.startsWith("\\\\")) {
    return refuse(
      "path_refused",
      "path: UNC and device paths are refused (they can send this machine's credentials to another host)",
    );
  }
  if (win && /^[A-Za-z]:(?![\\])/.test(text)) {
    return refuse(
      "invalid_path",
      "path: a drive-relative path is ambiguous; write it as C:\\…",
    );
  }

  let expanded = text;
  const sep = win ? "\\" : "/";
  if (text === "~") expanded = ctx.home;
  else if (text.startsWith(`~${sep}`)) {
    expanded = p.join(ctx.home, text.slice(2));
  } else if (text.startsWith("~")) {
    return refuse("invalid_path", "path: ~user is not supported");
  }
  return { ok: true, path: p.resolve(ctx.home, expanded) };
}

/**
 * The real path of `target` (symlinks resolved), or of its nearest existing ancestor joined
 * with the rest, so a file about to be created is judged by where it will really land.
 */
export async function realTarget(
  target: string,
  ctx: PathContext,
): Promise<string> {
  const p = flavour(ctx.platform);
  const rest: string[] = [];
  let current = target;
  for (;;) {
    try {
      const real = await realpath(current);
      return rest.length === 0 ? real : p.join(real, ...rest.reverse());
    } catch {
      const parent = p.dirname(current);
      if (parent === current) return target;
      rest.push(p.basename(current));
      current = parent;
    }
  }
}

export function inside(
  child: string,
  parent: string,
  ctx: PathContext,
): boolean {
  const p = flavour(ctx.platform);
  const fold = (s: string) => (ctx.platform === "win32" ? s.toLowerCase() : s);
  const rel = p.relative(fold(parent), fold(child));
  // `..` alone or `../…` is outside; a *name* that starts with `..` (`..node.key`) is inside.
  const up = rel === ".." || rel.startsWith(`..${p.sep}`);
  return rel === "" || (!up && !p.isAbsolute(rel));
}

/**
 * True only when `target` lies inside an allowed subpath that is a *strict descendant* of
 * `protectedEntry` (e.g. `<dataDir>/hub-home` inside `<dataDir>`). Never carves out the
 * protected root itself, an unrelated protected path, or `/proc`.
 */
export function isCarvedOut(
  target: string,
  protectedEntry: string,
  ctx: PathContext,
  allowedReal: readonly string[],
): boolean {
  return allowedReal.some(
    (a) =>
      !inside(protectedEntry, a, ctx) &&
      inside(a, protectedEntry, ctx) &&
      inside(target, a, ctx),
  );
}

/**
 * Whether `real` (a resolved real path) belongs to this node process on Linux: `/proc/<pid>`,
 * or `/proc/<tid>` for one of its threads (a worker thread's tid also opens the process).
 */
function isOwnProc(real: string, ctx: PathContext): boolean {
  if (ctx.platform !== "linux") return false;
  const m = /^\/proc\/(\d+)(?:\/|$)/.exec(real);
  if (!m) return real === "/proc/self" || real.startsWith("/proc/self/");
  const n = Number(m[1]);
  return n === ctx.pid || existsSync(`/proc/${ctx.pid}/task/${n}`);
}

/** Null if a tool may touch `real`, else the refusal. */
export function protectedError(
  real: string,
  ctx: PathContext,
  protectedReal: readonly string[],
  allowedReal: readonly string[] = [],
): ErrorInfo | null {
  if (
    isOwnProc(real, ctx) ||
    protectedReal.some(
      (p) => inside(real, p, ctx) && !isCarvedOut(real, p, ctx, allowedReal),
    )
  ) {
    return {
      code: "path_protected",
      message:
        "path: this node's own process and credential files are off limits",
    };
  }
  return null;
}

/** Real paths of the protected list, resolved once (a missing one is kept as written). */
export async function realProtected(ctx: PathContext): Promise<string[]> {
  return Promise.all(ctx.protectedPaths.map((p) => realTarget(p, ctx)));
}

/** Real paths of the carved-out workspace subpaths, resolved once. */
export async function realAllowed(ctx: PathContext): Promise<string[]> {
  return Promise.all(
    (ctx.allowedSubpaths ?? []).map((p) => realTarget(p, ctx)),
  );
}

/** Resolves `input` and checks it against the protected list, in one step. */
export async function checkedPath(
  input: string,
  ctx: PathContext,
  protectedReal: readonly string[],
  allowedReal?: readonly string[],
): Promise<Resolved> {
  const resolved = resolveToolPath(input, ctx);
  if (!resolved.ok) return resolved;
  const real = await realTarget(resolved.path, ctx);
  const allowed = allowedReal ?? (await realAllowed(ctx));
  const error = protectedError(real, ctx, protectedReal, allowed);
  return error ? { ok: false, error } : resolved;
}

/** Where each bot's scratch folder lives, under the node user's home (SB-03). */
export const SCRATCH_DIR = "bokybot-scratch";

export function isAbsoluteToolPath(
  raw: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") {
    return /^[A-Za-z]:[\\/]/.test(raw);
  }
  return raw.startsWith("/");
}

/**
 * The real folders a `sandboxed` or `scoped` call may use (SB-03, INV-26): the bot's scratch
 * folder first (`rw`), then its `scoped` roots. When `strictRoots` is true (folder-scoped
 * device shares), no scratch folder is created or added and only `roots` are accessible.
 */
export interface Confinement {
  roots: readonly [
    { path: string; ro: boolean },
    ...{ path: string; ro: boolean }[],
  ];
  strictRoots?: boolean | undefined;
}

/**
 * The confinement for `sandbox`, or why there is none. The scratch folder is made on first
 * use (0700) and must be exactly where it should be: a `rw` root that holds it could
 * otherwise swap it for a symlink to `~/.ssh`. A root is dropped, so nothing under it is
 * reachable, when it is gone or its real path fails SB-02's rules (`sandboxPathRefusal`) or
 * overlaps the node's own files: the Hub checked the path as written, a symlink can lead
 * anywhere.
 */
const SANDBOX_BOT_ID_RE = /^bot_[A-Za-z0-9]{6,64}$/;
const SANDBOX_USER_ID_RE = /^usr_[A-Za-z0-9]{6,64}$/;

/**
 * Rewrites a container-relative `/work` or `/work/...` path to a scratch-relative path
 * for confined tool calls, so a Sandboxed bot can address files uniformly across
 * `sandbox` (`/work/...`), `desktop`, `browser` downloads, `files_*`, and `send_file`.
 * Any `..` escape is still caught by `resolveToolPath` / `confinedError` after `realpath`.
 */
export function normalizeSandboxWorkPath(raw: string): string {
  if (raw === "/work" || raw === "/work/") return "~";
  if (raw.startsWith("/work/")) return raw.slice("/work/".length) || "~";
  return raw;
}

export async function confinementFor(
  sandbox: ToolCallSandbox,
  ctx: PathContext,
  protectedReal: readonly string[],
): Promise<Confinement | ErrorInfo> {
  if (
    !SANDBOX_BOT_ID_RE.test(sandbox.bot) ||
    (sandbox.user !== undefined && !SANDBOX_USER_ID_RE.test(sandbox.user))
  ) {
    return {
      code: "sandbox_unavailable",
      message: "invalid sandbox scope",
    };
  }
  const p = flavour(ctx.platform);
  const allowedReal = await realAllowed(ctx);
  const overlaps = (real: string) =>
    protectedReal.some(
      (x) =>
        inside(x, real, ctx) ||
        (inside(real, x, ctx) && !isCarvedOut(real, x, ctx, allowedReal)),
    );
  if (sandbox.strictRoots === true) {
    let home: string;
    try {
      home = await realpath(ctx.home);
    } catch {
      home = ctx.home;
    }
    const listed: { path: string; ro: boolean }[] = [];
    for (const root of sandbox.roots) {
      let real: string;
      try {
        real = await realpath(root.path);
        const info = await stat(real);
        if (!info.isDirectory()) continue;
      } catch {
        continue;
      }
      if (deviceShareFolderRefusal(real, { home }) || overlaps(real)) continue;
      listed.push({ path: real, ro: root.ro });
    }
    const [first, ...rest] = listed;
    if (!first) {
      return {
        code: "path_outside_sandbox",
        message: "path: no shared folders are accessible on this device",
      };
    }
    return { roots: [first, ...rest], strictRoots: true };
  }
  const segments =
    sandbox.user !== undefined
      ? [SCRATCH_DIR, sandbox.user, sandbox.bot]
      : [SCRATCH_DIR, sandbox.bot];
  const dir = p.join(ctx.home, ...segments);
  let scratch: string;
  let home: string;
  try {
    if (sandbox.user !== undefined) {
      await mkdir(p.join(ctx.home, SCRATCH_DIR, sandbox.user), {
        recursive: true,
        mode: 0o700,
      });
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    scratch = await realpath(dir);
    home = await realpath(ctx.home);
    if (scratch !== p.join(home, ...segments)) {
      throw new Error("moved");
    }
  } catch {
    return {
      code: "sandbox_unavailable",
      message: "this bot's scratch folder is missing, moved or a symlink",
    };
  }
  if (overlaps(scratch)) {
    return {
      code: "path_protected",
      message: "this bot's scratch folder overlaps this node's own files",
    };
  }
  const listed: { path: string; ro: boolean }[] = [];
  for (const root of sandbox.roots) {
    let real: string;
    try {
      real = await realpath(root.path);
    } catch {
      continue;
    }
    if (sandboxPathRefusal(real, { home }) || overlaps(real)) continue;
    listed.push({ path: real, ro: root.ro });
  }
  return { roots: [{ path: scratch, ro: false }, ...listed] };
}

/** Null if `real` sits under one of the call's folders (a writable one to write). */
export function confinedError(
  real: string,
  confinement: Confinement,
  ctx: PathContext,
  write: boolean,
): ErrorInfo | null {
  const under = confinement.roots.filter((r) => inside(real, r.path, ctx));
  if (under.length === 0) {
    return {
      code: "path_outside_sandbox",
      message: "path: outside this bot's folders",
    };
  }
  if (write && under.some((r) => r.ro)) {
    return {
      code: "path_read_only",
      message: "path: this bot may only read that folder",
    };
  }
  return null;
}

/**
 * Refuses glob patterns that could escape the search root (absolute paths, `~`, NUL bytes,
 * or `..` traversal segments).
 */
export function globPatternRefusal(
  pattern: string,
  platform: NodeJS.Platform,
  confined: boolean,
): ErrorInfo | null {
  if (pattern.includes("\0")) {
    return {
      code: "invalid_pattern",
      message: "pattern: contains a NUL character",
    };
  }
  const slashed = pattern.replaceAll("\\", "/");
  const isAbsolute =
    slashed.startsWith("/") ||
    (platform === "win32" && /^[A-Za-z]:/.test(pattern)) ||
    /^[A-Za-z]:\//.test(slashed);
  const escapes =
    isAbsolute || slashed.startsWith("~") || slashed.split("/").includes("..");
  if (!escapes) return null;
  return confined
    ? {
        code: "path_outside_sandbox",
        message: "pattern: outside this bot's folders",
      }
    : {
        code: "invalid_pattern",
        message: "pattern: must stay inside the search directory",
      };
}

/**
 * Whether an opened file is still the one its path names, and `check` allows that path
 * (SB-03). On Linux the descriptor's own path (`/proc/self/fd/<fd>`) is what `check`
 * judges, so no later swap of the name matters. Elsewhere the path's real path is checked,
 * then the handle's inode is matched against it: a symlink swapped in after the first check
 * either moves the real path, which `check` judges again, or leaves the handle on another
 * file, which the inode catches — except a parent swapped out and back between the two
 * steps, a residual race outside Linux (no descriptor path; #190 review).
 */
export async function verifyOpened(
  handle: FileHandle,
  file: string,
  check: (real: string) => ErrorInfo | null,
): Promise<ErrorInfo | null> {
  const changed = {
    code: "path_changed",
    message: "path: changed while it was being opened",
  };
  let real: string;
  try {
    // On Linux, resolve the descriptor itself. Resolving the pathname first lets a
    // directory swap make the name appear confined while the descriptor is outside.
    real =
      process.platform === "linux"
        ? await realpath(`/proc/self/fd/${handle.fd}`)
        : await realpath(file);
  } catch {
    return changed;
  }
  const denied = check(real);
  if (denied) return denied;
  try {
    const opened = await handle.stat({ bigint: true });
    if (process.platform === "linux") return null;
    const named = await stat(real, { bigint: true });
    return opened.dev === named.dev && opened.ino === named.ino
      ? null
      : changed;
  } catch {
    return changed;
  }
}

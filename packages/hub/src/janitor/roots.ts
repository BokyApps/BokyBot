/**
 * H-89: the artifact roots a project declares, and the rules for what may be one.
 *
 * A project says where its artifacts live: the worktrees its card runs use, the caches
 * they fill and the build outputs they leave. The janitor cleans those roots and nothing
 * else, so a root is the one thing the janitor is allowed to delete inside.
 *
 * A root is therefore checked hard: an absolute path, no `..` anywhere in it, no control
 * character, and never the filesystem root itself. A root the Hub cannot make sense of is
 * refused with the rule, never the path (a path is the owner's, but the message goes to
 * a log too).
 */
import { isAbsolute, parse, resolve } from "node:path";
import type { ArtifactRoots } from "@bokybot/protocol";

/** Most roots one project may declare per kind (the protocol's own cap). */
export const ROOTS_MAX = 16;

/** The kinds of root a project declares, in the order the janitor cleans them. */
export const ROOT_KINDS = ["worktrees", "caches", "builds"] as const;
export type RootKind = (typeof ROOT_KINDS)[number];

/**
 * Checks one declared root. Returns the path to clean, or the reason it may not be
 * cleaned (naming the rule, never the value).
 */
export function checkRoot(
  path: string,
): { ok: true; path: string } | { ok: false; error: string } {
  if (path.length === 0) {
    return { ok: false, error: "root: must not be empty" };
  }
  if (path.length > 1024) {
    return { ok: false, error: "root: must be at most 1024 characters" };
  }
  // A control character (a NUL in particular) truncates a path in the syscall layer.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find them.
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    return { ok: false, error: "root: must hold no control characters" };
  }
  if (!isAbsolute(path)) {
    return { ok: false, error: "root: must be an absolute path" };
  }
  // The rule is on the path as it was written: `resolve` would quietly fold `..` away,
  // and a root that climbs out is a root the owner did not mean.
  if (path.split(/[/\\]/).includes("..")) {
    return { ok: false, error: "root: must not climb out with '..'" };
  }
  const full = resolve(path);
  if (parse(full).root === full) {
    return { ok: false, error: "root: must not be the filesystem root" };
  }
  return { ok: true, path: full };
}

/**
 * Checks a whole declaration: every root of every kind. Returns the roots to use, or the
 * first reason one of them may not be used.
 */
export function checkRoots(
  roots: ArtifactRoots,
): { ok: true; roots: ArtifactRoots } | { ok: false; error: string } {
  const out: Record<RootKind, string[]> = {
    worktrees: [],
    caches: [],
    builds: [],
  };
  for (const kind of ROOT_KINDS) {
    const list = roots[kind] ?? [];
    if (list.length > ROOTS_MAX) {
      return { ok: false, error: `root: at most ${ROOTS_MAX} ${kind} roots` };
    }
    for (const path of list) {
      const checked = checkRoot(path);
      if (!checked.ok) return { ok: false, error: checked.error };
      if (!out[kind].includes(checked.path)) out[kind].push(checked.path);
    }
  }
  return { ok: true, roots: out };
}

/**
 * The roots a project gets when it declares none: under the Hub's own data dir, one
 * directory per kind. The janitor cleans these whether or not the owner declared them,
 * so a fresh project never leaks.
 */
export function defaultRoots(
  dataDir: string,
  projectId: string,
): ArtifactRoots {
  const base = resolve(dataDir, "projects", projectId);
  return {
    worktrees: [resolve(base, "worktrees")],
    caches: [resolve(base, "cache")],
    builds: [resolve(base, "build")],
  };
}

/**
 * The roots the janitor cleans for a project: the ones it declared, or the defaults.
 * A declared root that no longer passes the rules is dropped (the file changed under
 * the Hub), never used as it is.
 */
export function rootsFor(
  project: { id: string; workspace: { roots?: ArtifactRoots | undefined } },
  dataDir: string,
): ArtifactRoots {
  const declared = project.workspace.roots;
  if (!declared) return defaultRoots(dataDir, project.id);
  const checked = checkRoots(declared);
  if (!checked.ok) return defaultRoots(dataDir, project.id);
  return checked.roots;
}

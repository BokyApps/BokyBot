/**
 * Skill loader (K-01). Reads a skills directory: each immediate subdirectory holding a SKILL.md
 * is one skill. The loader never follows a symlink, because a link inside a skill repo can
 * point at `/etc` or at the Hub's vault, and the skill is then the reader of that file.
 *
 * Progressive disclosure: `loadSkills` keeps only the frontmatter (name, description, meta) and
 * the body's byte count. The body is read on demand by `readSkillBody`, so a directory of a
 * few hundred skills costs their metadata in memory, not their instructions.
 *
 * Skill text is untrusted content. Once a run reads a body or a resource file it is tainted,
 * and every write, exec or destructive call after that resolves to at least `ask` (INV-10).
 * This module does not enforce that (the run does); it returns the text and says nothing more.
 */

import { createHash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { parseSkillMd, type SkillMeta } from "./frontmatter.ts";
import {
  hashOf,
  listTree,
  readLock,
  type SkillLock,
  treeHash,
} from "./lock.ts";

export const SKILL_FILE = "SKILL.md";
export const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
export const DEFAULT_MAX_SKILLS = 256;
const DEFAULT_BUNDLED_DIR = resolve(import.meta.dir, "../../skills");

export interface Skill {
  name: string;
  description: string;
  /** Absolute path of the skill directory. */
  dir: string;
  meta: SkillMeta;
  /** Size of the body in bytes. The body itself is not kept; see `readSkillBody`. */
  bodyBytes: number;
  /**
   * For a pinned skill (SEC-24): every file's sha256 as verified at load. Later reads must
   * match, so a file swapped after the load is refused rather than handed to the model.
   */
  pinned?: Readonly<Record<string, string>>;
  /**
   * True only when the lock pins `source.kind === "bundled"` AND the installed tree hash
   * matches the immutable bundled skill directory shipped with the Hub (`DEFAULT_BUNDLED_DIR`).
   */
  bundledVerified?: boolean;
}

export interface LoadOptions {
  /** Refuse any SKILL.md, or resource file, larger than this. */
  maxFileBytes?: number;
  /** Stop after this many skill directories. The rest are reported, not loaded. */
  maxSkills?: number;
  /**
   * Check every pinned skill against the lock (SEC-24). Default true; false only for tools
   * that inspect a tree without trusting it.
   */
  verifyLock?: boolean;
  /**
   * Bundled skills root to verify `bundled` lock entries against. Defaults to the Hub's
   * shipped `packages/hub/skills`; pass `null` to skip bundled-tree verification.
   */
  bundledDir?: string | null;
}

export interface SkillLoadError {
  dir: string;
  error: string;
}

export interface LoadedSkills {
  skills: Skill[];
  errors: SkillLoadError[];
}

export interface ReadOptions {
  maxFileBytes?: number;
}

/** Why a file could not be read. Mapped to a message that names the rule, not the content. */
type FileProblem =
  | "missing"
  | "symlink"
  | "not-a-file"
  | "too-large"
  | "unreadable";

const PROBLEM_TEXT: Record<FileProblem, string> = {
  missing: "is missing",
  symlink: "is a symlink",
  "not-a-file": "is not a regular file",
  "too-large": "is over the size limit",
  unreadable: "could not be read",
};

/**
 * Scan the immediate subdirectories of `root`. Never throws for a bad skill: each refusal is an
 * entry in `errors`, and the other skills still load. A missing `root` is an empty result.
 */
export async function loadSkills(
  root: string,
  options: LoadOptions = {},
): Promise<LoadedSkills> {
  const cap = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const max = options.maxSkills ?? DEFAULT_MAX_SKILLS;
  const bundledDir =
    options.bundledDir === undefined ? DEFAULT_BUNDLED_DIR : options.bundledDir;
  const base = resolve(root);

  let entries: Dirent[];
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch (err) {
    if (errorCode(err) === "ENOENT") return { skills: [], errors: [] };
    return {
      skills: [],
      errors: [{ dir: base, error: "the skills directory could not be read" }],
    };
  }
  // Sorted so that the cap and the error list do not depend on directory order.
  entries.sort((a, b) => compare(a.name, b.name));

  // A lock that can't be read can't say which skills were changed: load none (fail closed).
  let lock: SkillLock | undefined;
  if (options.verifyLock !== false) {
    const read = await readLock(base);
    if (!read.ok) {
      return {
        skills: [],
        errors: [{ dir: base, error: `${read.error}; no skill was loaded` }],
      };
    }
    lock = read.lock;
  }

  const found: Skill[] = [];
  const errors: SkillLoadError[] = [];
  let candidates = 0;
  for (const entry of entries) {
    const dir = join(base, entry.name);
    if (entry.isSymbolicLink()) {
      errors.push({ dir, error: "entry is a symlink" });
      continue;
    }
    if (!entry.isDirectory()) continue;
    // A directory without SKILL.md is not a skill, not an error (a `.git` or an `assets` dir).
    if (!(await exists(join(dir, SKILL_FILE)))) continue;

    if (candidates === max) {
      errors.push({
        dir: base,
        error: `more than ${max} skill directories; the rest are not loaded`,
      });
      break;
    }
    candidates++;

    // A pinned skill whose files changed is a new skill nobody approved (SEC-24). It is
    // hashed before it is read, and the SKILL.md that is parsed must be the one hashed.
    const changed = {
      dir,
      error:
        "changed since it was installed; review the change and re-approve it",
    };
    const pin = lock?.skills[entry.name];
    let pinned: Record<string, string> | undefined;
    let bundledVerified = false;
    if (pin) {
      const listed = await listTree(dir);
      if (!listed.ok || hashOf(listed.files) !== pin.hash) {
        errors.push(changed);
        continue;
      }
      pinned = Object.fromEntries(listed.files.map((f) => [f.path, f.sha256]));
      if (pin.source.kind === "bundled" && bundledDir !== null) {
        const bundled = await treeHash(join(bundledDir, entry.name));
        if (bundled.ok && bundled.hash === pin.hash) {
          bundledVerified = true;
        }
      }
    }
    const loaded = await loadOne(dir, cap);
    if (loaded.ok && pinned && loaded.sha256 !== pinned[SKILL_FILE]) {
      errors.push(changed);
      continue;
    }
    if (loaded.ok) {
      found.push({
        name: loaded.meta.name,
        description: loaded.meta.description,
        dir,
        meta: loaded.meta,
        bodyBytes: loaded.bodyBytes,
        ...(pinned ? { pinned } : {}),
        ...(bundledVerified ? { bundledVerified: true } : {}),
      });
    } else {
      errors.push({ dir, error: loaded.error });
    }
  }

  // Names equal directory names, and directory names are unique, so this cannot fire today.
  // It stays so that a later change cannot let one skill silently shadow another.
  const counts = new Map<string, number>();
  for (const s of found) counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
  const skills: Skill[] = [];
  for (const s of found) {
    if (counts.get(s.name) === 1) {
      skills.push(s);
    } else {
      errors.push({ dir: s.dir, error: "name is shared with another skill" });
    }
  }
  return { skills, errors };
}

/**
 * Read a skill's body now. The file is re-checked (not a symlink, under the cap, still valid),
 * because it may have changed since `loadSkills` ran. Throws with a rule-only message when the
 * skill is no longer loadable: the caller decides how to show that to the model.
 */
export async function readSkillBody(
  skill: Skill,
  options: ReadOptions = {},
): Promise<string> {
  const cap = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const loaded = await loadOne(skill.dir, cap);
  if (!loaded.ok) throw new Error(`skill ${loaded.error}`);
  if (skill.pinned && loaded.sha256 !== skill.pinned[SKILL_FILE]) {
    throw new Error("skill changed since it was loaded; reload the skills");
  }
  return loaded.body;
}

/**
 * Read one resource file (`scripts/`, `references/`, `assets/`) that a body refers to by a
 * relative path. A path is refused unless it is relative, free of `..` and NUL, names a
 * regular file, crosses no symlink, and resolves inside the skill directory. Binary and non-UTF-8
 * content is refused too: the result is text the model can read, nothing else.
 */
export async function readSkillFile(
  skill: Skill,
  relPath: string,
  options: ReadOptions = {},
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const cap = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const segments = relativeSegments(relPath);
  if (!segments.ok) return segments;

  const dirStat = await statOrNull(skill.dir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { ok: false, error: "skill directory is missing or a symlink" };
  }

  // Walk the path one component at a time and refuse any symlink on the way. A realpath check
  // on the whole path comes after, as a second line of defence.
  let current = skill.dir;
  for (const seg of segments.value) {
    current = join(current, seg);
    const st = await statOrNull(current);
    if (!st) return { ok: false, error: "file is missing" };
    if (st.isSymbolicLink()) {
      return { ok: false, error: "path crosses a symlink" };
    }
  }

  // The walk above already refused symlinks, so these two resolve to the same tree unless
  // something changed under us between the checks. Either way, a failed resolve is a refusal.
  let realDir: string;
  let realFile: string;
  try {
    realDir = await realpath(skill.dir);
    realFile = await realpath(current);
  } catch {
    return { ok: false, error: "file is missing" };
  }
  if (realFile !== realDir && !realFile.startsWith(realDir + sep)) {
    return { ok: false, error: "path resolves outside the skill directory" };
  }

  const file = await readRegularFile(current, cap);
  if (!file.ok)
    return { ok: false, error: `file ${PROBLEM_TEXT[file.problem]}` };
  if (skill.pinned) {
    const expected = skill.pinned[segments.value.join("/")];
    if (expected === undefined || sha256(file.bytes) !== expected) {
      return { ok: false, error: "file changed since the skill was loaded" };
    }
  }
  if (file.bytes.includes(0)) {
    return { ok: false, error: "file is binary (contains a NUL byte)" };
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
    return { ok: true, text };
  } catch {
    return { ok: false, error: "file is not valid UTF-8" };
  }
}

type LoadOne =
  | {
      ok: true;
      meta: SkillMeta;
      body: string;
      bodyBytes: number;
      /** Of the SKILL.md bytes that were parsed. */
      sha256: string;
    }
  | { ok: false; error: string };

/**
 * Everything that makes a skill directory loadable: not a symlink, a SKILL.md that is a
 * regular file under the cap and valid UTF-8, a parseable frontmatter, and a name equal to
 * the directory's name. Shared by the scan and by the on-demand body read.
 */
async function loadOne(dir: string, cap: number): Promise<LoadOne> {
  const dirStat = await statOrNull(dir);
  if (!dirStat) return { ok: false, error: "directory could not be read" };
  if (dirStat.isSymbolicLink()) {
    return { ok: false, error: "directory is a symlink" };
  }
  if (!dirStat.isDirectory()) {
    return { ok: false, error: "directory is not a directory" };
  }

  const file = await readRegularFile(join(dir, SKILL_FILE), cap);
  if (!file.ok) {
    return { ok: false, error: `SKILL.md ${PROBLEM_TEXT[file.problem]}` };
  }

  let text: string;
  try {
    // A UTF-8 BOM is stripped by the decoder by default, which is what the parser expects too.
    text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
  } catch {
    return { ok: false, error: "SKILL.md is not valid UTF-8" };
  }

  const parsed = parseSkillMd(text);
  if (!parsed.ok) return { ok: false, error: `SKILL.md: ${parsed.error}` };

  // The directory name is the skill's identity. A name that disagrees with it would let a repo
  // present itself under another skill's name in the prompt.
  if (parsed.meta.name !== basename(dir)) {
    return {
      ok: false,
      error: "name does not match the directory name",
    };
  }
  return {
    ok: true,
    meta: parsed.meta,
    body: parsed.body,
    bodyBytes: Buffer.byteLength(parsed.body, "utf8"),
    sha256: sha256(file.bytes),
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Read a regular file, never following a final symlink (O_NOFOLLOW where the platform has
 * it, and an lstat before it everywhere). The size is checked before reading and again while
 * reading, so a file that grows between the two cannot get past the cap.
 */
async function readRegularFile(
  path: string,
  cap: number,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; problem: FileProblem }> {
  let st: Stats;
  try {
    st = await lstat(path);
  } catch (err) {
    return {
      ok: false,
      problem: errorCode(err) === "ENOENT" ? "missing" : "unreadable",
    };
  }
  if (st.isSymbolicLink()) return { ok: false, problem: "symlink" };
  if (!st.isFile()) return { ok: false, problem: "not-a-file" };
  if (st.size > cap) return { ok: false, problem: "too-large" };

  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    // On Linux and macOS, O_NOFOLLOW makes opening a symlink fail with ELOOP.
    return {
      ok: false,
      problem: errorCode(err) === "ELOOP" ? "symlink" : "unreadable",
    };
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) return { ok: false, problem: "not-a-file" };
    if (opened.size > cap) return { ok: false, problem: "too-large" };

    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, cap + 1));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > cap) return { ok: false, problem: "too-large" };
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return { ok: true, bytes: Buffer.concat(chunks, total) };
  } catch {
    return { ok: false, problem: "unreadable" };
  } finally {
    await handle.close();
  }
}

/**
 * A resource path as a list of components. Refused before the filesystem is touched: absolute
 * paths (including drive letters and UNC), NUL bytes, and any `..` component. Splitting on
 * both separators makes the rule the same on every platform.
 */
function relativeSegments(
  relPath: string,
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (relPath.length === 0) return { ok: false, error: "path is empty" };
  if (relPath.includes("\0")) {
    return { ok: false, error: "path contains a NUL byte" };
  }
  if (
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    /^[A-Za-z]:/.test(relPath)
  ) {
    return { ok: false, error: "path must be relative to the skill directory" };
  }
  const parts = relPath.split(/[\\/]+/);
  if (parts.includes("..")) {
    return { ok: false, error: "path escapes the skill directory" };
  }
  const value = parts.filter((p) => p !== "" && p !== ".");
  if (value.length === 0) return { ok: false, error: "path names no file" };
  // Hidden files and directories (`.git/config`, `.env`) are never a skill's reference
  // material, and a cloned repository's `.git` can hold a token (review L-4).
  if (value.some((p) => p.startsWith("."))) {
    return { ok: false, error: "hidden files are not readable" };
  }
  return { ok: true, value };
}

async function statOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  return (await statOrNull(path)) !== null;
}

function errorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) {
    return undefined;
  }
  return typeof err.code === "string" ? err.code : undefined;
}

function compare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

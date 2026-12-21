/**
 * Skill loader (K-01): progressive disclosure, symlink-safe reads, and lock verification (SEC-24).
 */
import type { Dirent } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { parseSkillMd, type SkillMeta } from "./frontmatter.ts";
import {
  hashOf,
  listTree,
  readLock,
  type SkillLock,
  treeHash,
} from "./lock.ts";
import {
  compareNames,
  decodeUtf8,
  errorCode,
  PROBLEM_TEXT,
  readRegularFile,
  sha256,
  statOrNull,
} from "./shared.ts";

export const SKILL_FILE = "SKILL.md";
export const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
export const DEFAULT_MAX_SKILLS = 256;
function defaultBundledDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (env.BOKY_BUNDLED_SKILLS_DIR) return resolve(env.BOKY_BUNDLED_SKILLS_DIR);
  if (env.BOKY_RESOURCES_DIR)
    return join(resolve(env.BOKY_RESOURCES_DIR), "skills");
  return resolve(import.meta.dir, "../../skills");
}

export interface Skill {
  name: string;
  description: string;
  dir: string;
  meta: SkillMeta;
  bodyBytes: number;
  pinned?: Readonly<Record<string, string>>;
  bundledVerified?: boolean;
}

export interface LoadOptions {
  maxFileBytes?: number;
  maxSkills?: number;
  verifyLock?: boolean;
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

export async function loadSkills(
  root: string,
  options: LoadOptions = {},
): Promise<LoadedSkills> {
  const cap = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const max = options.maxSkills ?? DEFAULT_MAX_SKILLS;
  const bundledDir =
    options.bundledDir === undefined ? defaultBundledDir() : options.bundledDir;
  const base = resolve(root);

  let entries: Dirent[];
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch (err) {
    return errorCode(err) === "ENOENT"
      ? { skills: [], errors: [] }
      : {
          skills: [],
          errors: [
            { dir: base, error: "the skills directory could not be read" },
          ],
        };
  }
  entries.sort((a, b) => compareNames(a.name, b.name));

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
    if (
      !entry.isDirectory() ||
      (await statOrNull(join(dir, SKILL_FILE))) === null
    )
      continue;
    if (candidates === max) {
      errors.push({
        dir: base,
        error: `more than ${max} skill directories; the rest are not loaded`,
      });
      break;
    }
    candidates++;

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
        if (bundled.ok && bundled.hash === pin.hash) bundledVerified = true;
      }
    }
    const loaded = await readSkillDir(dir, cap, true);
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

  const counts = new Map<string, number>();
  for (const s of found) counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
  const skills: Skill[] = [];
  for (const s of found) {
    if (counts.get(s.name) === 1) skills.push(s);
    else
      errors.push({ dir: s.dir, error: "name is shared with another skill" });
  }
  return { skills, errors };
}

export async function readSkillBody(
  skill: Skill,
  options: ReadOptions = {},
): Promise<string> {
  const loaded = await readSkillDir(
    skill.dir,
    options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    true,
  );
  if (!loaded.ok) throw new Error(`skill ${loaded.error}`);
  if (skill.pinned && loaded.sha256 !== skill.pinned[SKILL_FILE]) {
    throw new Error("skill changed since it was loaded; reload the skills");
  }
  return loaded.body;
}

export async function readSkillFile(
  skill: Skill,
  relPath: string,
  options: ReadOptions = {},
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const err = (error: string) => ({ ok: false as const, error });
  if (!relPath) return err("path is empty");
  if (relPath.includes("\0")) return err("path contains a NUL byte");
  if (
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    /^[A-Za-z]:/.test(relPath)
  ) {
    return err("path must be relative to the skill directory");
  }
  const parts = relPath.split(/[\\/]+/);
  if (parts.includes("..")) return err("path escapes the skill directory");
  const segs = parts.filter((p) => p !== "" && p !== ".");
  if (!segs.length) return err("path names no file");
  if (segs.some((p) => p.startsWith(".")))
    return err("hidden files are not readable");

  const dirStat = await statOrNull(skill.dir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return err("skill directory is missing or a symlink");
  }

  let current = skill.dir;
  for (const seg of segs) {
    current = join(current, seg);
    const st = await statOrNull(current);
    if (!st) return err("file is missing");
    if (st.isSymbolicLink()) return err("path crosses a symlink");
  }

  let realDir: string;
  let realFile: string;
  try {
    [realDir, realFile] = await Promise.all([
      realpath(skill.dir),
      realpath(current),
    ]);
  } catch {
    return err("file is missing");
  }
  if (realFile !== realDir && !realFile.startsWith(realDir + sep)) {
    return err("path resolves outside the skill directory");
  }

  const file = await readRegularFile(
    current,
    options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
  );
  if (!file.ok) return err(`file ${PROBLEM_TEXT[file.problem]}`);
  if (skill.pinned) {
    const expected = skill.pinned[segs.join("/")];
    if (expected === undefined || sha256(file.bytes) !== expected) {
      return err("file changed since the skill was loaded");
    }
  }
  if (file.bytes.includes(0))
    return err("file is binary (contains a NUL byte)");
  const text = decodeUtf8(file.bytes);
  return text === null ? err("file is not valid UTF-8") : { ok: true, text };
}

export async function readSkillDir(
  dir: string,
  cap: number,
  checkDirName: boolean,
): Promise<
  | {
      ok: true;
      meta: SkillMeta;
      body: string;
      bodyBytes: number;
      sha256: string;
    }
  | { ok: false; error: string }
> {
  const err = (error: string) => ({ ok: false as const, error });
  const st = await statOrNull(dir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    return err(
      !checkDirName
        ? "the skill directory could not be read"
        : !st
          ? "directory could not be read"
          : st.isSymbolicLink()
            ? "directory is a symlink"
            : "directory is not a directory",
    );
  }
  const file = await readRegularFile(join(dir, SKILL_FILE), cap);
  if (!file.ok) {
    return err(
      !checkDirName && file.problem !== "too-large"
        ? "SKILL.md is missing or unreadable"
        : `SKILL.md ${PROBLEM_TEXT[file.problem]}`,
    );
  }
  const text = decodeUtf8(file.bytes);
  if (text === null) {
    return err(
      checkDirName
        ? "SKILL.md is not valid UTF-8"
        : "SKILL.md is missing or unreadable",
    );
  }
  const parsed = parseSkillMd(text);
  if (!parsed.ok) return err(`SKILL.md: ${parsed.error}`);
  if (checkDirName && parsed.meta.name !== basename(dir)) {
    return err("name does not match the directory name");
  }
  return {
    ok: true,
    meta: parsed.meta,
    body: parsed.body,
    bodyBytes: Buffer.byteLength(parsed.body, "utf8"),
    sha256: sha256(file.bytes),
  };
}

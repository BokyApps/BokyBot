/**
 * The skills lock (SEC-24): what each installed skill is, by source and by content.
 *
 * Every install through `install.ts` records the skill's source (git URL and commit, local
 * directory, or the bundled set) and a hash of its whole tree in `<root>/.skills.lock.json`.
 * The loader re-hashes each locked skill and refuses one whose files changed since: a skill is
 * instructions the model follows, so a silent edit (by a compromised tool, a bad sync, a
 * hand-edit that was meant to be reviewed) is a new skill nobody approved. Updates go through
 * `trust.ts`, which shows the diff and installs only the hash that was approved.
 *
 * A skill directory with no lock entry was put there by the operator by hand; it loads as the
 * operator's own file (it is still untrusted text to the model, INV-10).
 */
import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  lstat,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

export const LOCK_FILE = ".skills.lock.json";
/** Hashing stops past these: a skill tree that big was refused at install anyway. */
export const MAX_HASH_FILES = 4096;
export const MAX_HASH_BYTES = 64 * 1024 * 1024;
const MAX_LOCK_BYTES = 1024 * 1024;

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;

export type SkillSource =
  | { kind: "git"; url: string; commit: string | null }
  | { kind: "directory"; path: string }
  | { kind: "bundled" }
  /**
   * Written by the learning loop (H-42) from a run, or by a curator merge (K-03) from a
   * proposal, and in either case approved by the owner. A merge has no run behind it.
   */
  | {
      kind: "learned";
      /** Exactly one of the two is set; `SourceSchema` refuses a lock with both or neither. */
      runId?: string | undefined;
      proposalId?: string | undefined;
    };

export interface LockEntry {
  source: SkillSource;
  /** `sha256:` over every file's path and content; see `treeHash`. */
  hash: string;
  installedAt: string;
  /**
   * The owner let this skill's scripts run on the host instead of in the N-11 sandbox. Reset
   * by every update: new code is asked about again.
   */
  scriptsOnHost?: boolean;
}

export interface SkillLock {
  version: 1;
  skills: Record<string, LockEntry>;
}

export const SourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("git"),
    url: z.string().max(2048),
    commit: z
      .string()
      .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/)
      .nullable(),
  }),
  z.object({ kind: z.literal("directory"), path: z.string().max(4096) }),
  z.object({ kind: z.literal("bundled") }),
  z
    .object({
      kind: z.literal("learned"),
      runId: z
        .string()
        .regex(/^run_[A-Za-z0-9]{6,64}$/)
        .optional(),
      proposalId: z
        .string()
        .regex(/^skc_[A-Za-z0-9]{6,64}$/)
        .optional(),
    })
    // Exactly one origin: the run that drafted it, or the curator proposal that merged it.
    .refine((v) => (v.runId === undefined) !== (v.proposalId === undefined)),
]);

const LockSchema = z.object({
  version: z.literal(1),
  skills: z.record(
    z.string().regex(NAME_RE),
    z.object({
      source: SourceSchema,
      hash: z.string().regex(HASH_RE),
      installedAt: z.string().max(40),
      scriptsOnHost: z.boolean().optional(),
    }),
  ),
});

export function emptyLock(): SkillLock {
  return { version: 1, skills: {} };
}

export type LockRead =
  | { ok: true; lock: SkillLock }
  | { ok: false; error: string };

/** The lock for `root`. A missing file is an empty lock; anything unreadable is an error. */
export async function readLock(root: string): Promise<LockRead> {
  const file = join(resolve(root), LOCK_FILE);
  try {
    const st = await lstat(file);
    if (!st.isFile() || st.size > MAX_LOCK_BYTES) {
      return { ok: false, error: "the skills lock file is unreadable" };
    }
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") {
      return { ok: true, lock: emptyLock() };
    }
    return { ok: false, error: "the skills lock file is unreadable" };
  }
  try {
    const parsed = LockSchema.safeParse(
      JSON.parse(await readFile(file, "utf8")),
    );
    if (!parsed.success) {
      return { ok: false, error: "the skills lock file is unreadable" };
    }
    const lock: SkillLock = { version: 1, skills: {} };
    for (const [name, entry] of Object.entries(parsed.data.skills)) {
      lock.skills[name] = {
        source: entry.source,
        hash: entry.hash,
        installedAt: entry.installedAt,
        ...(entry.scriptsOnHost === undefined
          ? {}
          : { scriptsOnHost: entry.scriptsOnHost }),
      };
    }
    return { ok: true, lock };
  } catch {
    return { ok: false, error: "the skills lock file is unreadable" };
  }
}

/** Writes beside and renames over, so a crash never leaves half a lock. */
async function writeLock(root: string, lock: SkillLock): Promise<void> {
  const base = resolve(root);
  const tmp = join(base, `${LOCK_FILE}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, join(base, LOCK_FILE));
  } finally {
    await rm(tmp, { force: true });
  }
}

/** One lock writer per root at a time: read-modify-write must not interleave. */
const queues = new Map<string, Promise<unknown>>();

export function updateLock(
  root: string,
  change: (lock: SkillLock) => void,
): Promise<void> {
  const key = resolve(root);
  const run = (queues.get(key) ?? Promise.resolve()).then(async () => {
    const read = await readLock(key);
    if (!read.ok) throw new Error(read.error);
    change(read.lock);
    await writeLock(key, read.lock);
  });
  const settled = run.catch(() => {});
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return run;
}

export interface TreeFile {
  /** `/`-separated, relative to the skill directory. */
  path: string;
  sha256: string;
  size: number;
}

export type TreeList =
  | { ok: true; files: TreeFile[] }
  | { ok: false; error: string };

/** Every file under `dir`, sorted by path. Refuses symlinks and special files. */
export async function listTree(dir: string): Promise<TreeList> {
  const files: TreeFile[] = [];
  let bytes = 0;
  const stack: string[] = [""];
  while (stack.length > 0) {
    const rel = stack.pop() ?? "";
    let entries: Dirent[];
    try {
      entries = await readdir(rel === "" ? dir : join(dir, rel), {
        withFileTypes: true,
      });
    } catch {
      return { ok: false, error: "the skill directory could not be read" };
    }
    for (const entry of entries) {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        return { ok: false, error: "the skill contains a symlink" };
      }
      if (entry.isDirectory()) {
        stack.push(child);
        continue;
      }
      if (!entry.isFile()) {
        return { ok: false, error: "the skill contains a special file" };
      }
      if (files.length >= MAX_HASH_FILES) {
        return { ok: false, error: "the skill has too many files to check" };
      }
      let content: Buffer;
      try {
        content = await readFile(join(dir, child));
      } catch {
        return { ok: false, error: "the skill directory could not be read" };
      }
      bytes += content.length;
      if (bytes > MAX_HASH_BYTES) {
        return { ok: false, error: "the skill is too large to check" };
      }
      files.push({
        path: child,
        sha256: createHash("sha256").update(content).digest("hex"),
        size: content.length,
      });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ok: true, files };
}

/** The tree's identity: `sha256:` over each file's path and content hash, in path order. */
export function hashOf(files: readonly TreeFile[]): string {
  const h = createHash("sha256");
  for (const f of files) h.update(`${f.path}\0${f.sha256}\n`);
  return `sha256:${h.digest("hex")}`;
}

export async function treeHash(
  dir: string,
): Promise<{ ok: true; hash: string } | { ok: false; error: string }> {
  const listed = await listTree(dir);
  return listed.ok ? { ok: true, hash: hashOf(listed.files) } : listed;
}

/**
 * The commit a fresh clone checked out, read from its `.git` without running git. Null when
 * it can't be told (an unusual layout): the hash still pins the content.
 */
export async function readGitCommit(repo: string): Promise<string | null> {
  const commit = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
  try {
    const head = (await readFile(join(repo, ".git", "HEAD"), "utf8")).trim();
    if (commit.test(head)) return head;
    const ref = /^ref: (refs\/[A-Za-z0-9._/-]{1,200})$/.exec(head)?.[1];
    if (!ref || ref.includes("..")) return null;
    try {
      const direct = (await readFile(join(repo, ".git", ref), "utf8")).trim();
      if (commit.test(direct)) return direct;
    } catch {
      // Packed instead.
    }
    const packed = await readFile(join(repo, ".git", "packed-refs"), "utf8");
    for (const line of packed.split("\n")) {
      const [sha, name] = line.trim().split(" ");
      if (name === ref && sha && commit.test(sha)) return sha;
    }
    return null;
  } catch {
    return null;
  }
}

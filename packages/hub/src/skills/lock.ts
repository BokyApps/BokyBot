/**
 * Skills lock (SEC-24): pins each installed skill's source and full-tree sha256.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ErrorCode, RpcError } from "@bokybot/protocol";
import { z } from "zod";
import {
  errorCode,
  rmRf,
  rpcErr,
  SKILL_HASH_RE,
  SKILL_NAME_RE,
  walkSkillTree,
} from "./shared.ts";

export const LOCK_FILE = ".skills.lock.json";
export const MAX_HASH_FILES = 4096;
export const MAX_HASH_BYTES = 64 * 1024 * 1024;
const MAX_LOCK_BYTES = 1024 * 1024;

export type SkillSource =
  | { kind: "git"; url: string; commit: string | null }
  | { kind: "directory"; path: string }
  | { kind: "bundled" }
  | {
      kind: "learned";
      runId?: string | undefined;
      proposalId?: string | undefined;
    };

export interface LockEntry {
  source: SkillSource;
  hash: string;
  installedAt: string;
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
    .refine((v) => (v.runId === undefined) !== (v.proposalId === undefined)),
]);

const LockSchema = z.object({
  version: z.literal(1),
  skills: z.record(
    z.string().regex(SKILL_NAME_RE),
    z.object({
      source: SourceSchema,
      hash: z.string().regex(SKILL_HASH_RE),
      installedAt: z.string().max(40),
      scriptsOnHost: z.boolean().optional(),
    }),
  ),
});

export const emptyLock = (): SkillLock => ({ version: 1, skills: {} });

export type LockRead =
  | { ok: true; lock: SkillLock }
  | { ok: false; error: string };

export async function readLock(root: string): Promise<LockRead> {
  const file = join(resolve(root), LOCK_FILE);
  const bad = {
    ok: false as const,
    error: "the skills lock file is unreadable",
  };
  let st: Stats;
  try {
    st = await lstat(file);
  } catch (err) {
    return errorCode(err) === "ENOENT" ? { ok: true, lock: emptyLock() } : bad;
  }
  if (!st.isFile() || st.size > MAX_LOCK_BYTES) return bad;
  try {
    const parsed = LockSchema.safeParse(
      JSON.parse(await readFile(file, "utf8")),
    );
    if (!parsed.success) return bad;
    const skills: Record<string, LockEntry> = {};
    for (const [name, e] of Object.entries(parsed.data.skills)) {
      skills[name] = {
        source: e.source,
        hash: e.hash,
        installedAt: e.installedAt,
        ...(e.scriptsOnHost !== undefined
          ? { scriptsOnHost: e.scriptsOnHost }
          : {}),
      };
    }
    return { ok: true, lock: { version: 1, skills } };
  } catch {
    return bad;
  }
}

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
    const tmp = join(key, `${LOCK_FILE}.${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, `${JSON.stringify(read.lock, null, 2)}\n`, {
        mode: 0o600,
      });
      await rename(tmp, join(key, LOCK_FILE));
    } finally {
      await rmRf(tmp);
    }
  });
  const settled = run.catch(() => {});
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return run;
}

export interface TreeFile {
  path: string;
  sha256: string;
  size: number;
}

export type TreeList =
  | { ok: true; files: TreeFile[] }
  | { ok: false; error: string };

export const listTree = (dir: string): Promise<TreeList> =>
  walkSkillTree(dir, {
    maxFiles: MAX_HASH_FILES,
    maxBytes: MAX_HASH_BYTES,
    withHashes: true,
    tooManyFilesError: "the skill has too many files to check",
  });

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

export async function pinSkillTree(
  skillsDir: string,
  name: string,
  dir: string,
  source: SkillSource,
  installedAt: string,
  extraDeletes: readonly string[] = [],
): Promise<string> {
  const hashed = await treeHash(dir);
  if (!hashed.ok) throw new Error(hashed.error);
  await updateLock(resolve(skillsDir), (lock) => {
    lock.skills[name] = { source, hash: hashed.hash, installedAt };
    for (const del of extraDeletes) if (del !== name) delete lock.skills[del];
  });
  return hashed.hash;
}

export async function writeSkillMdAndPin(opts: {
  skillsDir: string;
  name: string;
  content: string;
  existing: boolean;
  source: SkillSource;
  installedAt: string;
  extraDeletes?: readonly string[];
}): Promise<void> {
  const dir = join(opts.skillsDir, opts.name);
  const file = join(dir, "SKILL.md");
  const pin = () =>
    pinSkillTree(
      opts.skillsDir,
      opts.name,
      dir,
      opts.source,
      opts.installedAt,
      opts.extraDeletes,
    );
  if (!opts.existing) {
    await mkdir(opts.skillsDir, { recursive: true });
    await mkdir(dir).catch(() =>
      rpcErr(ErrorCode.Conflict, "a skill with that name exists"),
    );
    try {
      await writeFile(file, opts.content, { flag: "wx" });
      await pin();
    } catch (e) {
      await rmRf(dir);
      throw e instanceof RpcError
        ? e
        : new RpcError(ErrorCode.Internal, "the skill could not be saved");
    }
    return;
  }
  const temp = join(opts.skillsDir, `.skill-${randomUUID()}`);
  let previous: Buffer | undefined;
  try {
    previous = await readFile(file);
    await writeFile(temp, opts.content, { flag: "wx" });
    await rename(temp, file);
    await pin();
  } catch {
    await rmRf(temp);
    if (previous !== undefined) await writeFile(file, previous).catch(() => {});
    rpcErr(ErrorCode.Internal, "the skill could not be saved");
  }
}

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

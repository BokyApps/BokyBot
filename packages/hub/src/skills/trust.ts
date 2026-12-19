/**
 * Skill trust model (SEC-24): staged diff-reviewed updates and host-script permissions.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { type InstallOptions, stageSkill } from "./install.ts";
import {
  hashOf,
  type LockEntry,
  listTree,
  readLock,
  type SkillSource,
  SourceSchema,
  type TreeFile,
  treeHash,
  updateLock,
} from "./lock.ts";
import {
  decodeUtf8,
  lineDiff,
  MAX_DIFF,
  MAX_DIFF_LINES,
  rmRf,
  SKILL_NAME_RE,
  sha256,
} from "./shared.ts";

export { lineDiff };

export const UPDATES_DIR = ".updates";
const UPDATE_ID = /^[0-9a-f]{32}$/;
const MAX_DIFF_FILE_BYTES = 256 * 1024;
const MAX_DIFF_CELLS = 20_000_000;

export type HiddenReason =
  | "binary"
  | "too-large"
  | "too-many-lines"
  | "truncated"
  | "diff-budget";

export interface ChangedFile {
  path: string;
  patch: string | null;
  reason?: HiddenReason;
}

export interface SkillDiff {
  added: ChangedFile[];
  removed: string[];
  changed: ChangedFile[];
  complete: boolean;
}

export type PlanResult =
  | { ok: true; unchanged: true }
  | {
      ok: true;
      unchanged: false;
      updateId: string;
      from: string;
      to: string;
      source: SkillSource;
      diff: SkillDiff;
    }
  | { ok: false; error: string };

const PlanSchema = z.object({
  name: z.string().regex(SKILL_NAME_RE),
  from: z.string(),
  to: z.string(),
  source: SourceSchema,
  complete: z.boolean(),
});

const fail = (error: string) => ({ ok: false as const, error });

export async function planSkillUpdate(
  root: string,
  name: string,
  options: InstallOptions = {},
): Promise<PlanResult> {
  const base = resolve(root);
  const read = await readLock(base);
  if (!read.ok) return read;
  const entry = read.lock.skills[name];
  if (!entry) return fail("the skill was not installed with a pinned source");
  const installed = await listTree(join(base, name));
  if (!installed.ok) return installed;
  if (hashOf(installed.files) !== entry.hash) {
    return fail(
      "the installed skill changed since it was pinned; reinstall it",
    );
  }

  const updateId = randomUUID().replaceAll("-", "");
  const dir = join(base, UPDATES_DIR, updateId);
  const abortPlan = async (error: string): Promise<PlanResult> => {
    await rmRf(dir);
    return fail(error);
  };

  const staged = await stageSkill(entry.source, name, dir, options);
  if (!staged.ok) return abortPlan(staged.error);
  const next = await listTree(staged.dir);
  if (!next.ok) return abortPlan(next.error);
  const to = hashOf(next.files);
  if (to === entry.hash) {
    await rmRf(dir);
    return { ok: true, unchanged: true };
  }
  const diff = await diffTrees(
    join(base, name),
    installed.files,
    staged.dir,
    next.files,
  );
  if (!diff) return abortPlan("the skill changed while the update was planned");

  await writeFile(
    join(dir, "plan.json"),
    JSON.stringify({
      name,
      from: entry.hash,
      to,
      source: staged.source,
      complete: diff.complete,
    }),
  );
  return {
    ok: true,
    unchanged: false,
    updateId,
    from: entry.hash,
    to,
    source: staged.source,
    diff,
  };
}

export async function applySkillUpdate(
  root: string,
  updateId: string,
  approvedHash: string,
  options: { now?: () => number; acceptIncomplete?: boolean } = {},
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  if (!UPDATE_ID.test(updateId)) return fail("no such update");
  const base = resolve(root);
  const dir = join(base, UPDATES_DIR, updateId);
  let plan: z.infer<typeof PlanSchema>;
  try {
    plan = PlanSchema.parse(
      JSON.parse(await readFile(join(dir, "plan.json"), "utf8")),
    );
  } catch {
    return fail("no such update");
  }
  if (plan.to !== approvedHash) {
    return fail("the approved hash is not the planned update");
  }
  if (!plan.complete && options.acceptIncomplete !== true) {
    return fail(
      "part of this update can't be shown as a diff; approve it explicitly to install it",
    );
  }

  const staged = join(dir, plan.name);
  const live = join(base, plan.name);
  const [stagedNow, liveNow, read] = await Promise.all([
    treeHash(staged),
    treeHash(live),
    readLock(base),
  ]);
  if (!stagedNow.ok || stagedNow.hash !== approvedHash) {
    return fail("the staged update changed after it was reviewed");
  }
  if (
    !liveNow.ok ||
    !read.ok ||
    liveNow.hash !== plan.from ||
    read.lock.skills[plan.name]?.hash !== plan.from
  ) {
    return fail("the installed skill changed after the update was planned");
  }

  const claim = join(dir, ".applying");
  try {
    await mkdir(claim);
  } catch {
    return fail("the update could not be installed");
  }
  const previous = join(dir, ".previous");
  try {
    await rename(live, previous);
  } catch {
    await rmRf(claim);
    return fail("the update could not be installed");
  }
  try {
    await rename(staged, live);
  } catch {
    await rename(previous, live);
    await rmRf(claim);
    return fail("the update could not be installed");
  }
  try {
    const installedAt = new Date((options.now ?? Date.now)()).toISOString();
    await updateLock(base, (lock) => {
      lock.skills[plan.name] = {
        source: plan.source,
        hash: approvedHash,
        installedAt,
      };
    });
  } catch {
    await rename(live, staged).catch(() => {});
    await rename(previous, live).catch(() => {});
    await rmRf(claim);
    return fail("the skills lock could not be written");
  }
  await rmRf(dir);
  return { ok: true, name: plan.name };
}

export const skillScriptMode = (
  entry: LockEntry | undefined,
): "sandbox" | "host" => (entry?.scriptsOnHost === true ? "host" : "sandbox");

export async function setSkillScriptsOnHost(
  root: string,
  name: string,
  allow: boolean,
): Promise<{ ok: true } | { ok: false; error: string }> {
  let found = false;
  try {
    await updateLock(root, (lock) => {
      const entry = lock.skills[name];
      if (!entry) return;
      found = true;
      if (allow) entry.scriptsOnHost = true;
      else delete entry.scriptsOnHost;
    });
  } catch {
    return fail("the skills lock could not be written");
  }
  return found
    ? { ok: true }
    : fail("the skill was not installed with a pinned source");
}

async function diffTrees(
  oldDir: string,
  oldFiles: readonly TreeFile[],
  newDir: string,
  newFiles: readonly TreeFile[],
): Promise<SkillDiff | null> {
  const before = new Map(oldFiles.map((f) => [f.path, f]));
  const after = new Map(newFiles.map((f) => [f.path, f]));
  const diff: SkillDiff = {
    added: [],
    removed: [],
    changed: [],
    complete: true,
  };
  const budget = { cells: MAX_DIFF_CELLS };
  const bytesOf = async (file: string, expected: TreeFile) => {
    try {
      const bytes = await readFile(file);
      return sha256(bytes) === expected.sha256 ? bytes : null;
    } catch {
      return null;
    }
  };
  for (const f of newFiles) {
    const old = before.get(f.path);
    if (old?.sha256 === f.sha256) continue;
    const next = await bytesOf(join(newDir, f.path), f);
    const prev = old
      ? await bytesOf(join(oldDir, f.path), old)
      : new Uint8Array();
    if (!next || !prev) return null;
    const shown = patchFor(prev, next, budget);
    if (shown.reason) diff.complete = false;
    (old ? diff.changed : diff.added).push({ path: f.path, ...shown });
  }
  for (const f of oldFiles) if (!after.has(f.path)) diff.removed.push(f.path);
  return diff;
}

function linesOf(bytes: Uint8Array): string[] | null {
  if (!bytes.length) return [];
  const text = decodeUtf8(bytes);
  return text === null || text.includes("\0") ? null : text.split("\n");
}

function patchFor(
  prev: Uint8Array,
  next: Uint8Array,
  budget: { cells: number },
): { patch: string | null; reason?: HiddenReason } {
  if (Math.max(prev.length, next.length) > MAX_DIFF_FILE_BYTES) {
    return { patch: null, reason: "too-large" };
  }
  const a = linesOf(prev);
  const b = linesOf(next);
  if (!a || !b) return { patch: null, reason: "binary" };
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    return { patch: null, reason: "too-many-lines" };
  }
  const cells = (a.length + 1) * (b.length + 1);
  if (cells > budget.cells) return { patch: null, reason: "diff-budget" };
  budget.cells -= cells;
  const patch = lineDiff(a, b);
  return patch.length > MAX_DIFF
    ? {
        patch: `${patch.slice(0, MAX_DIFF)}\n… (diff cut)`,
        reason: "truncated",
      }
    : { patch };
}

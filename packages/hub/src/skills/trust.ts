/**
 * The skill trust model (SEC-24), on top of the lock in `lock.ts`:
 *
 * - **Installs pin a source and a hash.** `install.ts` records both; the loader refuses a
 *   pinned skill whose files no longer match.
 * - **Updates are reviewed as a diff.** `planSkillUpdate` fetches the source again into a
 *   staging area beside the skills, and returns what changed, file by file, with a line diff
 *   for text. `applySkillUpdate` installs it only when given the hash that was reviewed, and
 *   only if neither the staged copy nor the installed one changed since: what the owner saw is
 *   exactly what lands.
 * - **Scripts run in the sandbox by default.** `skillScriptMode` is `sandbox` unless the owner
 *   let this skill's scripts run on the host, and every update takes that permission away.
 * - **Skills can't widen a bot's tools.** A skill's `allowed-tools` is never read as a grant:
 *   the agent loop offers the bot's own tools and nothing else (tests/security/skill-trust).
 *
 * Diffs show skill text, which is untrusted: render them as text, never as markup.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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

/** Updates are staged here, under the skills root. The loader skips it: it has no SKILL.md. */
export const UPDATES_DIR = ".updates";
const UPDATE_ID = /^[0-9a-f]{32}$/;
/**
 * Text diffs stop at these. Past them a file is reported with the reason it isn't shown, and
 * the whole diff is marked incomplete: applying it then takes an explicit second yes.
 */
const MAX_DIFF_FILE_BYTES = 256 * 1024;
const MAX_DIFF_LINES = 2000;
const MAX_PATCH_CHARS = 64 * 1024;
/** LCS cells per plan, so a repo of many big changed files can't stall the Hub (review B4). */
const MAX_DIFF_CELLS = 20_000_000;
const CONTEXT = 2;

export type HiddenReason =
  | "binary"
  | "too-large"
  | "too-many-lines"
  | "truncated"
  | "diff-budget";

export interface ChangedFile {
  path: string;
  /**
   * A line diff (`+`, `-`, ` ` prefixes; invisible and control characters shown as escapes),
   * or null when it can't be shown.
   */
  patch: string | null;
  /** Why the patch is missing or cut. Absent when the patch is the whole change. */
  reason?: HiddenReason;
}

export interface SkillDiff {
  added: ChangedFile[];
  removed: string[];
  changed: ChangedFile[];
  /** Every change is in a patch. False: some change can't be reviewed line by line. */
  complete: boolean;
}

export type PlanResult =
  | { ok: true; unchanged: true }
  | {
      ok: true;
      unchanged: false;
      updateId: string;
      /** The installed hash, and the hash to approve. */
      from: string;
      to: string;
      source: SkillSource;
      diff: SkillDiff;
    }
  | { ok: false; error: string };

const PlanSchema = z.object({
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  from: z.string(),
  to: z.string(),
  source: SourceSchema,
  complete: z.boolean(),
});

/**
 * Fetches `name` again from the source it was installed from and stages it for review. Only a
 * pinned skill can be updated: one placed by hand has no source to update from.
 */
export async function planSkillUpdate(
  root: string,
  name: string,
  options: InstallOptions = {},
): Promise<PlanResult> {
  const base = resolve(root);
  const read = await readLock(base);
  if (!read.ok) return read;
  const entry = read.lock.skills[name];
  if (!entry) {
    return {
      ok: false,
      error: "the skill was not installed with a pinned source",
    };
  }
  const installed = await listTree(join(base, name));
  if (!installed.ok) return installed;
  if (hashOf(installed.files) !== entry.hash) {
    return {
      ok: false,
      error: "the installed skill changed since it was pinned; reinstall it",
    };
  }

  const updateId = randomUUID().replaceAll("-", "");
  const dir = join(base, UPDATES_DIR, updateId);
  const staged = await stageSkill(entry.source, name, dir, options);
  if (!staged.ok) {
    await rm(dir, { recursive: true, force: true });
    return staged;
  }
  const next = await listTree(staged.dir);
  if (!next.ok) {
    await rm(dir, { recursive: true, force: true });
    return next;
  }
  const to = hashOf(next.files);
  if (to === entry.hash) {
    await rm(dir, { recursive: true, force: true });
    return { ok: true, unchanged: true };
  }
  const diff = await diffTrees(
    join(base, name),
    installed.files,
    staged.dir,
    next.files,
  );
  if (!diff) {
    await rm(dir, { recursive: true, force: true });
    return {
      ok: false,
      error: "the skill changed while the update was planned",
    };
  }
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

/**
 * Installs a staged update, if `approvedHash` is the hash that was planned and both copies are
 * still what they were then. The owner's permission to run scripts on the host is reset.
 */
export async function applySkillUpdate(
  root: string,
  updateId: string,
  approvedHash: string,
  options: {
    now?: () => number;
    /** The owner saw that part of the change has no line diff, and approves it anyway. */
    acceptIncomplete?: boolean;
  } = {},
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  if (!UPDATE_ID.test(updateId)) {
    return { ok: false, error: "no such update" };
  }
  const base = resolve(root);
  const dir = join(base, UPDATES_DIR, updateId);
  let plan: z.infer<typeof PlanSchema>;
  try {
    plan = PlanSchema.parse(
      JSON.parse(await readFile(join(dir, "plan.json"), "utf8")),
    );
  } catch {
    return { ok: false, error: "no such update" };
  }
  if (plan.to !== approvedHash) {
    return { ok: false, error: "the approved hash is not the planned update" };
  }
  if (!plan.complete && options.acceptIncomplete !== true) {
    return {
      ok: false,
      error:
        "part of this update can't be shown as a diff; approve it explicitly to install it",
    };
  }
  const staged = join(dir, plan.name);
  const live = join(base, plan.name);
  const [stagedNow, liveNow, read] = await Promise.all([
    treeHash(staged),
    treeHash(live),
    readLock(base),
  ]);
  if (!stagedNow.ok || stagedNow.hash !== approvedHash) {
    return {
      ok: false,
      error: "the staged update changed after it was reviewed",
    };
  }
  if (
    !liveNow.ok ||
    !read.ok ||
    liveNow.hash !== plan.from ||
    read.lock.skills[plan.name]?.hash !== plan.from
  ) {
    return {
      ok: false,
      error: "the installed skill changed after the update was planned",
    };
  }
  const source: SkillSource = plan.source;

  // One apply per plan (B5). An exclusive mkdir is atomic on every platform; the rename
  // below is not a lock on Windows, where both of two racing applies could land. Both
  // names start with a dot so no skill (`NAME_RE`) can be staged under them.
  const claim = join(dir, ".applying");
  try {
    await mkdir(claim);
  } catch {
    // Another apply of the same plan got there first, or already finished and removed it.
    return { ok: false, error: "the update could not be installed" };
  }
  const release = () => rm(claim, { recursive: true, force: true });
  const previous = join(dir, ".previous");
  try {
    await rename(live, previous);
  } catch {
    // The skill went away.
    await release();
    return { ok: false, error: "the update could not be installed" };
  }
  try {
    await rename(staged, live);
  } catch {
    await rename(previous, live);
    await release();
    return { ok: false, error: "the update could not be installed" };
  }
  try {
    const installedAt = new Date((options.now ?? Date.now)()).toISOString();
    await updateLock(base, (lock) => {
      lock.skills[plan.name] = { source, hash: approvedHash, installedAt };
    });
  } catch {
    // Put the reviewed-and-pinned version back: never leave files the lock doesn't match.
    await rename(live, staged).catch(() => {});
    await rename(previous, live).catch(() => {});
    await release();
    return { ok: false, error: "the skills lock could not be written" };
  }
  await rm(dir, { recursive: true, force: true });
  return { ok: true, name: plan.name };
}

/** Drops a staged update without installing it. */
export async function discardSkillUpdate(
  root: string,
  updateId: string,
): Promise<void> {
  if (!UPDATE_ID.test(updateId)) return;
  await rm(join(resolve(root), UPDATES_DIR, updateId), {
    recursive: true,
    force: true,
  });
}

/** Where a skill's bundled scripts run: the N-11 sandbox unless the owner said otherwise. */
export function skillScriptMode(
  entry: LockEntry | undefined,
): "sandbox" | "host" {
  return entry?.scriptsOnHost === true ? "host" : "sandbox";
}

/** The owner's choice to let a pinned skill's scripts run on the host (or to take it back). */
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
    return { ok: false, error: "the skills lock could not be written" };
  }
  return found
    ? { ok: true }
    : { ok: false, error: "the skill was not installed with a pinned source" };
}

/**
 * The per-file diff between two hashed trees, from the bytes that were hashed: a file whose
 * bytes no longer match its hash ends the plan (null) rather than show one tree and install
 * another (review B3).
 */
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
  for (const f of newFiles) {
    const old = before.get(f.path);
    if (old && old.sha256 === f.sha256) continue;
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

async function bytesOf(
  file: string,
  expected: TreeFile,
): Promise<Uint8Array | null> {
  try {
    const bytes = await readFile(file);
    const sha = createHash("sha256").update(bytes).digest("hex");
    return sha === expected.sha256 ? bytes : null;
  } catch {
    return null;
  }
}

/** Lines split on `\n` only, so a changed line ending shows up as a changed line. */
function linesOf(bytes: Uint8Array): string[] | null {
  if (bytes.length === 0) return [];
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (text.includes("\0")) return null;
  return text.split("\n");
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
  return patch.length > MAX_PATCH_CHARS
    ? {
        patch: `${patch.slice(0, MAX_PATCH_CHARS)}\n… (diff cut)`,
        reason: "truncated",
      }
    : { patch };
}

/**
 * A diff line as a reviewer must see it: carriage returns, control characters, bidi overrides
 * and zero-width characters are spelled out, so nothing in a patch is invisible (review B3).
 */
function visible(line: string): string {
  let out = "";
  for (const ch of line) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x09) out += ch;
    else if (c === 0x0d) out += "\\r";
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) {
      out += `\\x${c.toString(16).padStart(2, "0")}`;
    } else if (
      (c >= 0x200b && c <= 0x200f) ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2060 && c <= 0x2069) ||
      c === 0xfeff ||
      c === 0x2028 ||
      c === 0x2029
    ) {
      out += `\\u{${c.toString(16)}}`;
    } else out += ch;
  }
  return out;
}

/** A line diff by longest common subsequence: `-` old, `+` new, ` ` context. */
export function lineDiff(a: readonly string[], b: readonly string[]): string {
  const n = a.length;
  const m = b.length;
  // lcs[i][j] for suffixes, flattened; bounded by MAX_DIFF_LINES² cells.
  const lcs = new Uint32Array((n + 1) * (m + 1));
  const at = (i: number, j: number) => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[at(i, j)] =
        a[i] === b[j]
          ? (lcs[at(i + 1, j + 1)] ?? 0) + 1
          : Math.max(lcs[at(i + 1, j)] ?? 0, lcs[at(i, j + 1)] ?? 0);
    }
  }
  const ops: { op: " " | "-" | "+"; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push({ op: " ", line: a[i] ?? "" });
      i++;
      j++;
    } else if (
      i < n &&
      (j >= m || (lcs[at(i + 1, j)] ?? 0) >= (lcs[at(i, j + 1)] ?? 0))
    ) {
      ops.push({ op: "-", line: a[i] ?? "" });
      i++;
    } else {
      ops.push({ op: "+", line: b[j] ?? "" });
      j++;
    }
  }
  // Keep a little context around each change; long unchanged runs collapse to a marker.
  const keep = ops.map(() => false);
  ops.forEach((o, k) => {
    if (o.op === " ") return;
    for (let d = -CONTEXT; d <= CONTEXT; d++) {
      if (k + d >= 0 && k + d < ops.length) keep[k + d] = true;
    }
  });
  const out: string[] = [];
  let skipped = 0;
  ops.forEach((o, k) => {
    if (!keep[k]) {
      skipped++;
      return;
    }
    if (skipped > 0) out.push(`@@ ${skipped} unchanged lines @@`);
    skipped = 0;
    out.push(`${o.op} ${visible(o.line)}`);
  });
  if (skipped > 0) out.push(`@@ ${skipped} unchanged lines @@`);
  return out.join("\n");
}

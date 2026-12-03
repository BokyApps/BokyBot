/**
 * Skill installs (K-02): copy a skill into the Hub's skills root from a local
 * directory or a git URL, and seed the starter skills bundled with the Hub.
 *
 * The loader (K-01) reads whatever is in the root, so this module is the only
 * thing that decides what gets in. Every refusal names the rule, never the
 * content (a skill is attacker-chosen text once installed, and before that it
 * is someone else's files). Wiring the root into startup happens with the
 * agent loop in I-01; until then these are library calls with tests.
 *
 * Safety notes:
 * - A skill tree is copied file by file; symlinks, and anything that is not a
 *   regular file or a directory, refuse the whole install. The loader would
 *   refuse them at read time anyway — failing here keeps a half-installed
 *   skill from ever existing.
 * - `.git` is stripped on the way in. A cloned `.git` can hold a token
 *   (review L-4 on K-01), and nothing here needs the history. Re-install to
 *   update.
 * - Git URLs obey the provider rule: https, or http to loopback only, and never
 *   credentials in the URL. `git` must exist where the Hub runs; without it a
 *   URL install fails with a plain message and local-directory installs still
 *   work (the container image has no git).
 */
import { execFile } from "node:child_process";
import type { Dirent, Stats } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { hubChildEnv } from "../child-env.ts";
import { isLoopbackHost } from "../config.ts";
import {
  classifyHost,
  defaultLookup,
  type Lookup,
} from "../providers/hosts.ts";
import { parseSkillMd } from "./frontmatter.ts";
import { DEFAULT_MAX_FILE_BYTES } from "./loader.ts";
import {
  readGitCommit,
  type SkillSource,
  treeHash,
  updateLock,
} from "./lock.ts";

/** Where the starter skills shipped with the Hub live in the repository. */
export const BUNDLED_DIR = resolve(import.meta.dir, "../../skills");

export const DEFAULT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_FILES = 512;
export const DEFAULT_GIT_TIMEOUT_MS = 60_000;

export interface InstallOptions {
  /** Refuse any single file larger than this. */
  maxFileBytes?: number | undefined;
  /** Refuse a skill tree larger than this in total. */
  maxTotalBytes?: number | undefined;
  /** Refuse a skill tree with more files than this. */
  maxFiles?: number | undefined;
  /** Longest a `git clone` may take, in ms. */
  timeoutMs?: number | undefined;
  /** Runs `git`; injected so tests never spawn a process. */
  runGit?: GitRunner | undefined;
  /** Resolves the git host for the address check; injected in tests. */
  lookup?: Lookup | undefined;
  /** The install time recorded in the lock. Default `Date.now`. */
  now?: (() => number) | undefined;
}

/** Runs `git clone -- <url> <dir>` in `cwd`. Rejects when the clone fails. */
export type GitRunner = (
  url: string,
  dir: string,
  options: { cwd: string; timeoutMs: number },
) => Promise<void>;

export type InstallResult =
  | { ok: true; name: string; dir: string }
  | { ok: false; error: string };

async function defaultGit(
  url: string,
  dir: string,
  options: { cwd: string; timeoutMs: number },
): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    execFile(
      "git",
      ["clone", "--depth", "1", "--no-tags", "--", url, dir],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 1024 * 1024,
        env: gitEnv(process.env),
      },
      (err) => {
        if (err) {
          // Git's own stderr can echo the URL back; the URL carries no
          // credentials by construction (checked before the clone), and the
          // message still names only the rule.
          reject(new Error("git clone failed"));
        } else {
          resolvePromise();
        }
      },
    );
  });
}

/**
 * The environment `git clone` runs with: enough to find git and a proxy, nothing of the
 * Hub's own (provider keys, `BOKY_*`), and no user or system git config, so a stray
 * `url.insteadOf`, credential helper or hook path on the host can't change what runs.
 */
export function gitEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    // Only http(s): a redirect or a crafted remote can't switch git to another transport.
    GIT_ALLOW_PROTOCOL: "http:https",
  };
  for (const [key, value] of Object.entries(hubChildEnv(env))) {
    out[key] = value;
  }
  return out;
}

/**
 * Install a skill from a local directory into `root`. The skill takes its
 * validated name as its directory: `<root>/<name>/`.
 */
export async function installSkillFromDirectory(
  srcDir: string,
  root: string,
  options: InstallOptions = {},
): Promise<InstallResult> {
  const src = resolve(srcDir);
  return await installFromDirectory(
    src,
    root,
    { kind: "directory", path: src },
    options,
  );
}

/**
 * Install one bundled starter skill into `root`, pinned with source `bundled` exactly as
 * seeding pins it (H-52), so an update check reads it from the bundle, not from a path.
 */
export async function installBundledSkill(
  name: string,
  root: string,
  options: InstallOptions = {},
): Promise<InstallResult> {
  return await installFromDirectory(
    join(BUNDLED_DIR, name),
    root,
    { kind: "bundled" },
    options,
  );
}

async function installFromDirectory(
  src: string,
  root: string,
  source: SkillSource,
  options: InstallOptions,
): Promise<InstallResult> {
  const base = resolve(root);
  if (src === base) {
    return { ok: false, error: "the skill directory is the skills root" };
  }
  const meta = await readSourceMeta(src, options.maxFileBytes);
  if (!meta.ok) return meta;
  return await placeAndPin(src, base, meta.name, source, options);
}

/**
 * Install a skill from a git URL into `root`. Clones shallowly into a staging
 * directory beside the destination, validates, strips `.git`, and renames into
 * `<root>/<name>/` — either the whole install lands or nothing does. The lock
 * records the URL and the commit that was cloned (SEC-24).
 */
export async function installSkillFromGit(
  url: string,
  root: string,
  options: InstallOptions = {},
): Promise<InstallResult> {
  const base = resolve(root);
  const cloned = await cloneSkill(url, base, options);
  if (!cloned.ok) return cloned;
  try {
    const meta = await readSourceMeta(cloned.dir, options.maxFileBytes);
    if (!meta.ok) return meta;
    return await placeAndPin(
      cloned.dir,
      base,
      meta.name,
      { kind: "git", url, commit: cloned.commit },
      options,
    );
  } finally {
    await rm(cloned.dir, { recursive: true, force: true });
  }
}

/**
 * Clones a git skill into a staging directory WITHOUT placing or pinning it (H-52):
 * the caller checks the staged tree against its own pins first, then either commits it
 * with `placeStagedSkill` or removes it. Nothing lands and nothing is pinned here, so a
 * refused install stays atomic; the caller always removes the directory afterwards.
 */
export async function stageSkillFromGit(
  url: string,
  parent: string,
  options: InstallOptions = {},
): Promise<
  | { ok: true; dir: string; name: string; commit: string | null }
  | { ok: false; error: string }
> {
  const base = resolve(parent);
  const cloned = await cloneSkill(url, base, options);
  if (!cloned.ok) return cloned;
  const meta = await readSourceMeta(cloned.dir, options.maxFileBytes);
  if (!meta.ok) {
    await rm(cloned.dir, { recursive: true, force: true });
    return meta;
  }
  return { ok: true, dir: cloned.dir, name: meta.name, commit: cloned.commit };
}

/**
 * Copies a staged tree into `<root>/<name>/` and pins it: the second half of a verified
 * install, once the caller has checked the staged tree. Undone if the lock can't be
 * written, like every other install.
 */
export async function placeStagedSkill(
  stagedDir: string,
  name: string,
  root: string,
  source: SkillSource,
  options: InstallOptions = {},
): Promise<InstallResult> {
  return placeAndPin(stagedDir, resolve(root), name, source, options);
}

/**
 * Clones `url` into a fresh directory under `parent`, notes the commit, and
 * strips `.git`. The caller removes the directory.
 */
async function cloneSkill(
  url: string,
  parent: string,
  options: InstallOptions,
): Promise<
  | { ok: true; dir: string; commit: string | null }
  | { ok: false; error: string }
> {
  const checked = checkGitUrl(url);
  if (!checked.ok) return checked;
  // A LAN git server is fine (the owner may run one); metadata, link-local and the like
  // are never a git host, and are the SSRF targets (INV-19).
  const host = new URL(url).hostname;
  if (
    (await classifyHost(host, options.lookup ?? defaultLookup)) === "forbidden"
  ) {
    return {
      ok: false,
      error: "url: that host is on a reserved network, or doesn't resolve",
    };
  }
  const runGit = options.runGit ?? defaultGit;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
    return { ok: false, error: "timeout: must be a positive number" };
  }

  await mkdir(parent, { recursive: true });
  const staging = join(
    parent,
    `.install-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`,
  );
  try {
    await runGit(url, staging, { cwd: parent, timeoutMs });
  } catch {
    await rm(staging, { recursive: true, force: true });
    return { ok: false, error: "git clone failed" };
  }
  const commit = await readGitCommit(staging);
  // The clone's `.git` never becomes part of an installed skill.
  await rm(join(staging, ".git"), { recursive: true, force: true });
  return { ok: true, dir: staging, commit };
}

/**
 * Copies a fresh copy of the skill `name` from `source` into `<parent>/<name>/`,
 * validated like an install, for an update to be reviewed (SEC-24). The source
 * must still hold a skill of that name. Nothing is pinned here.
 */
export async function stageSkill(
  source: SkillSource,
  name: string,
  parent: string,
  options: InstallOptions = {},
): Promise<
  { ok: true; dir: string; source: SkillSource } | { ok: false; error: string }
> {
  const base = resolve(parent);
  await mkdir(base, { recursive: true });
  let src: string;
  let cloned: string | undefined;
  let staged: SkillSource = source;
  if (source.kind === "learned") {
    // Its only source is the run it was learned from: it changes through H-42 proposals.
    return { ok: false, error: "a learned skill has no source to fetch again" };
  }
  if (source.kind === "git") {
    const clone = await cloneSkill(source.url, base, options);
    if (!clone.ok) return clone;
    src = clone.dir;
    cloned = clone.dir;
    staged = { kind: "git", url: source.url, commit: clone.commit };
  } else {
    src = resolve(
      source.kind === "bundled" ? join(BUNDLED_DIR, name) : source.path,
    );
  }
  try {
    const meta = await readSourceMeta(src, options.maxFileBytes);
    if (!meta.ok) return meta;
    if (meta.name !== name) {
      return { ok: false, error: "the source now holds a different skill" };
    }
    const placed = await place(src, base, name, options);
    return placed.ok ? { ok: true, dir: placed.dir, source: staged } : placed;
  } finally {
    if (cloned) await rm(cloned, { recursive: true, force: true });
  }
}

/** Copies a validated tree into place and pins it; undone if the lock can't be written. */
async function placeAndPin(
  src: string,
  root: string,
  name: string,
  source: SkillSource,
  options: InstallOptions,
): Promise<InstallResult> {
  const placed = await place(src, root, name, options);
  if (!placed.ok) return placed;
  const hashed = await treeHash(placed.dir);
  try {
    if (!hashed.ok) throw new Error(hashed.error);
    const installedAt = new Date((options.now ?? Date.now)()).toISOString();
    await updateLock(root, (lock) => {
      lock.skills[name] = { source, hash: hashed.hash, installedAt };
    });
  } catch {
    await rm(placed.dir, { recursive: true, force: true });
    return { ok: false, error: "the skills lock could not be written" };
  }
  return placed;
}

/**
 * Install every bundled starter skill missing from `root`. Existing
 * directories are left alone, so an operator's edits are never overwritten,
 * and a name in `skip` is left out: the owner removed it (K-03), and a
 * restart must not undo that.
 */
export async function seedBundledSkills(
  root: string,
  options: InstallOptions & { skip?: ReadonlySet<string> } = {},
): Promise<{ installed: string[]; errors: { name: string; error: string }[] }> {
  const { skills, errors } = await listBundled();
  const installed: string[] = [];
  const failures: { name: string; error: string }[] = [
    ...errors.map((e) => ({ name: e.dir, error: e.error })),
  ];
  for (const name of skills) {
    if (options.skip?.has(name)) continue;
    let exists = true;
    try {
      const st = await lstat(join(resolve(root), name));
      exists = st.isDirectory() && !st.isSymbolicLink();
    } catch {
      exists = false;
    }
    if (exists) continue;
    const result = await installFromDirectory(
      join(BUNDLED_DIR, name),
      root,
      { kind: "bundled" },
      options,
    );
    if (result.ok) {
      installed.push(result.name);
    } else {
      failures.push({ name, error: result.error });
    }
  }
  installed.sort();
  return { installed, errors: failures };
}

/** The names of the skills bundled with the Hub, sorted. Empty when invalid. */
export async function listBundled(): Promise<{
  skills: string[];
  errors: { dir: string; error: string }[];
}> {
  const skills: string[] = [];
  const errors: { dir: string; error: string }[] = [];
  let entries: Dirent[];
  try {
    entries = await readdir(BUNDLED_DIR, { withFileTypes: true });
  } catch {
    return {
      skills: [],
      errors: [{ dir: BUNDLED_DIR, error: "the bundled skills are missing" }],
    };
  }
  const names = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const name of names) {
    const meta = await readSourceMeta(join(BUNDLED_DIR, name), undefined);
    if (meta.ok && meta.name === name) {
      skills.push(name);
    } else {
      errors.push({
        dir: name,
        error: meta.ok ? "name does not match the directory name" : meta.error,
      });
    }
  }
  return { skills, errors };
}

function checkGitUrl(url: string): { ok: true } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: "url: not a URL" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "url: must be http or https" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, error: "url: must not carry credentials" };
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return { ok: false, error: "url: must not have a query or fragment" };
  }
  // A key is never sent to the git host (no auth here at all), but plain http to a
  // remote host still leaks which skills an operator installs to anyone on the path.
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    return { ok: false, error: "url: plain http only to loopback" };
  }
  return { ok: true };
}

type SourceMeta = { ok: true; name: string } | { ok: false; error: string };

/** The skill name a source directory claims, validated before anything is copied. */
async function readSourceMeta(
  dir: string,
  maxFileBytes: number | undefined,
): Promise<SourceMeta> {
  const cap = maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  let st: Stats;
  try {
    st = await lstat(dir);
  } catch {
    return { ok: false, error: "the skill directory could not be read" };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, error: "the skill directory could not be read" };
  }
  let text: string;
  try {
    const bytes = await readFile(join(dir, "SKILL.md"));
    if (bytes.length > cap) {
      return { ok: false, error: "SKILL.md is over the size limit" };
    }
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, error: "SKILL.md is missing or unreadable" };
  }
  const parsed = parseSkillMd(text);
  if (!parsed.ok) return { ok: false, error: `SKILL.md: ${parsed.error}` };
  return { ok: true, name: parsed.meta.name };
}

interface TreeFile {
  rel: string;
  size: number;
}

/** Every file under `dir`, relative paths. Refuses symlinks and special files. */
async function collectFiles(
  dir: string,
  maxFiles: number,
): Promise<{ ok: true; files: TreeFile[] } | { ok: false; error: string }> {
  const files: TreeFile[] = [];
  const stack: string[] = [""];
  while (stack.length > 0) {
    const rel = stack.pop() as string;
    const abs = rel === "" ? dir : join(dir, rel);
    let entries: Dirent[];
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return { ok: false, error: "the skill directory could not be read" };
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const child = rel === "" ? entry.name : `${rel}${sep}${entry.name}`;
      // `.git` never ships: history can hold a token, and nothing here reads it.
      if (child === ".git" || child.startsWith(`.git${sep}`)) continue;
      const childAbs = join(dir, child);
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
      let size = 0;
      try {
        size = (await lstat(childAbs)).size;
      } catch {
        return { ok: false, error: "the skill directory could not be read" };
      }
      files.push({ rel: child, size });
      if (files.length > maxFiles) {
        return { ok: false, error: "the skill has more files than allowed" };
      }
    }
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { ok: true, files };
}

/**
 * Copy a validated source tree to `<root>/<name>/`. The file list is collected
 * before anything is written, so installing a directory that contains the root
 * still terminates; the destination must not exist.
 */
async function place(
  src: string,
  root: string,
  name: string,
  options: InstallOptions,
): Promise<InstallResult> {
  const cap = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const totalCap = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const dest = join(root, name);
  if (basename(dest) !== name || dest === root) {
    return { ok: false, error: "the skill name is not a directory name" };
  }
  try {
    await lstat(dest);
    return { ok: false, error: "a skill with this name is already installed" };
  } catch {
    // Absent: the expected case.
  }

  const collected = await collectFiles(src, maxFiles);
  if (!collected.ok) return collected;
  let total = 0;
  for (const file of collected.files) {
    total += file.size;
    if (file.size > cap) {
      return { ok: false, error: "a skill file is over the size limit" };
    }
  }
  if (total > totalCap) {
    return { ok: false, error: "the skill is over the total size limit" };
  }

  await mkdir(dest, { recursive: true });
  try {
    for (const file of collected.files) {
      const target = join(dest, file.rel);
      await mkdir(join(dest, dirOf(file.rel)), { recursive: true });
      const bytes = await readFile(join(src, file.rel));
      if (bytes.length > cap) {
        throw new Error("changed during install");
      }
      await writeFile(target, bytes);
    }
  } catch {
    await rm(dest, { recursive: true, force: true });
    return { ok: false, error: "the skill could not be written" };
  }

  // The copy is re-validated: what landed must parse under its own name.
  const meta = await readSourceMeta(dest, cap);
  if (!meta.ok || meta.name !== name) {
    await rm(dest, { recursive: true, force: true });
    return { ok: false, error: "the installed skill does not validate" };
  }
  return { ok: true, name, dir: dest };
}

function dirOf(rel: string): string {
  const index = rel.lastIndexOf(sep);
  return index === -1 ? "" : rel.slice(0, index);
}

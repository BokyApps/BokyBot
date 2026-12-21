/**
 * Skill installs (K-02): install from local directory, git URL, or bundled starter set.
 */
import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { hubChildEnv } from "../child-env.ts";
import { isLoopbackHost } from "../config.ts";
import {
  classifyHost,
  defaultLookup,
  type Lookup,
} from "../providers/hosts.ts";
import { DEFAULT_MAX_FILE_BYTES, readSkillDir } from "./loader.ts";
import { pinSkillTree, readGitCommit, type SkillSource } from "./lock.ts";
import { rmRf, statOrNull, walkSkillTree } from "./shared.ts";

export function resolveBundledSkillsDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (env.BOKY_BUNDLED_SKILLS_DIR) return resolve(env.BOKY_BUNDLED_SKILLS_DIR);
  if (env.BOKY_RESOURCES_DIR)
    return join(resolve(env.BOKY_RESOURCES_DIR), "skills");
  return resolve(import.meta.dir, "../../skills");
}

export const BUNDLED_DIR = resolveBundledSkillsDir();
export const DEFAULT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_FILES = 512;
export const DEFAULT_GIT_TIMEOUT_MS = 60_000;

export interface InstallOptions {
  maxFileBytes?: number | undefined;
  maxTotalBytes?: number | undefined;
  maxFiles?: number | undefined;
  timeoutMs?: number | undefined;
  runGit?: GitRunner | undefined;
  lookup?: Lookup | undefined;
  now?: (() => number) | undefined;
}

export type GitRunner = (
  url: string,
  dir: string,
  options: { cwd: string; timeoutMs: number },
) => Promise<void>;

export type InstallResult =
  | { ok: true; name: string; dir: string }
  | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({
  ok: false,
  error,
});

async function defaultGit(
  url: string,
  dir: string,
  options: { cwd: string; timeoutMs: number },
): Promise<void> {
  await new Promise<void>((res, rej) => {
    execFile(
      "git",
      ["clone", "--depth", "1", "--no-tags", "--", url, dir],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 1024 * 1024,
        env: gitEnv(process.env),
      },
      (err) => (err ? rej(new Error("git clone failed")) : res()),
    );
  });
}

export const gitEnv = (
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> => ({
  ...hubChildEnv(env),
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ALLOW_PROTOCOL: "http:https",
});

export const installSkillFromDirectory = (
  srcDir: string,
  root: string,
  options: InstallOptions = {},
): Promise<InstallResult> => {
  const src = resolve(srcDir);
  return installFromDirectory(
    src,
    root,
    { kind: "directory", path: src },
    options,
  );
};

export const installBundledSkill = (
  name: string,
  root: string,
  options: InstallOptions = {},
): Promise<InstallResult> =>
  installFromDirectory(
    join(resolveBundledSkillsDir(), name),
    root,
    { kind: "bundled" },
    options,
  );

async function installFromDirectory(
  src: string,
  root: string,
  source: SkillSource,
  options: InstallOptions,
): Promise<InstallResult> {
  const base = resolve(root);
  if (src === base) return fail("the skill directory is the skills root");
  const meta = await readSkillDir(
    src,
    options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    false,
  );
  return meta.ok
    ? placeAndPin(src, base, meta.meta.name, source, options)
    : meta;
}

export async function installSkillFromGit(
  url: string,
  root: string,
  options: InstallOptions = {},
): Promise<InstallResult> {
  const base = resolve(root);
  const cloned = await cloneSkill(url, base, options);
  if (!cloned.ok) return cloned;
  try {
    const meta = await readSkillDir(
      cloned.dir,
      options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      false,
    );
    return meta.ok
      ? await placeAndPin(
          cloned.dir,
          base,
          meta.meta.name,
          { kind: "git", url, commit: cloned.commit },
          options,
        )
      : meta;
  } finally {
    await rmRf(cloned.dir);
  }
}

export async function stageSkillFromGit(
  url: string,
  parent: string,
  options: InstallOptions = {},
): Promise<
  | { ok: true; dir: string; name: string; commit: string | null }
  | { ok: false; error: string }
> {
  const cloned = await cloneSkill(url, resolve(parent), options);
  if (!cloned.ok) return cloned;
  const meta = await readSkillDir(
    cloned.dir,
    options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    false,
  );
  if (!meta.ok) {
    await rmRf(cloned.dir);
    return meta;
  }
  return {
    ok: true,
    dir: cloned.dir,
    name: meta.meta.name,
    commit: cloned.commit,
  };
}

export const placeStagedSkill = (
  stagedDir: string,
  name: string,
  root: string,
  source: SkillSource,
  options: InstallOptions = {},
): Promise<InstallResult> =>
  placeAndPin(stagedDir, resolve(root), name, source, options);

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
  if (
    (await classifyHost(
      new URL(url).hostname,
      options.lookup ?? defaultLookup,
    )) === "forbidden"
  ) {
    return fail("url: that host is on a reserved network, or doesn't resolve");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
    return fail("timeout: must be a positive number");
  }
  await mkdir(parent, { recursive: true });
  const staging = join(
    parent,
    `.install-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`,
  );
  try {
    await (options.runGit ?? defaultGit)(url, staging, {
      cwd: parent,
      timeoutMs,
    });
  } catch {
    await rmRf(staging);
    return fail("git clone failed");
  }
  const commit = await readGitCommit(staging);
  await rmRf(join(staging, ".git"));
  return { ok: true, dir: staging, commit };
}

export async function stageSkill(
  source: SkillSource,
  name: string,
  parent: string,
  options: InstallOptions = {},
): Promise<
  { ok: true; dir: string; source: SkillSource } | { ok: false; error: string }
> {
  if (source.kind === "learned") {
    return fail("a learned skill has no source to fetch again");
  }
  const base = resolve(parent);
  await mkdir(base, { recursive: true });
  let src: string;
  let cloned: string | undefined;
  let staged: SkillSource = source;
  if (source.kind === "git") {
    const clone = await cloneSkill(source.url, base, options);
    if (!clone.ok) return clone;
    src = clone.dir;
    cloned = clone.dir;
    staged = { kind: "git", url: source.url, commit: clone.commit };
  } else {
    src = resolve(
      source.kind === "bundled"
        ? join(resolveBundledSkillsDir(), name)
        : source.path,
    );
  }
  try {
    const meta = await readSkillDir(
      src,
      options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      false,
    );
    if (!meta.ok) return meta;
    if (meta.meta.name !== name)
      return fail("the source now holds a different skill");
    const placed = await place(src, base, name, options);
    return placed.ok ? { ok: true, dir: placed.dir, source: staged } : placed;
  } finally {
    if (cloned) await rmRf(cloned);
  }
}

async function placeAndPin(
  src: string,
  root: string,
  name: string,
  source: SkillSource,
  options: InstallOptions,
): Promise<InstallResult> {
  const placed = await place(src, root, name, options);
  if (!placed.ok) return placed;
  try {
    await pinSkillTree(
      root,
      name,
      placed.dir,
      source,
      new Date((options.now ?? Date.now)()).toISOString(),
    );
  } catch {
    await rmRf(placed.dir);
    return fail("the skills lock could not be written");
  }
  return placed;
}

export async function seedBundledSkills(
  root: string,
  options: InstallOptions & { skip?: ReadonlySet<string> } = {},
): Promise<{ installed: string[]; errors: { name: string; error: string }[] }> {
  const { skills, errors } = await listBundled();
  const installed: string[] = [];
  const failures = errors.map((e) => ({ name: e.dir, error: e.error }));
  for (const name of skills) {
    if (options.skip?.has(name)) continue;
    const st = await statOrNull(join(resolve(root), name));
    if (st?.isDirectory() && !st.isSymbolicLink()) continue;
    const result = await installBundledSkill(name, root, options);
    if (result.ok) installed.push(result.name);
    else failures.push({ name, error: result.error });
  }
  installed.sort();
  return { installed, errors: failures };
}

export async function listBundled(): Promise<{
  skills: string[];
  errors: { dir: string; error: string }[];
}> {
  const bundledDir = resolveBundledSkillsDir();
  let entries: Dirent[];
  try {
    entries = await readdir(bundledDir, { withFileTypes: true });
  } catch {
    return {
      skills: [],
      errors: [{ dir: bundledDir, error: "the bundled skills are missing" }],
    };
  }
  const skills: string[] = [];
  const errors: { dir: string; error: string }[] = [];
  for (const name of entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()) {
    const meta = await readSkillDir(
      join(bundledDir, name),
      DEFAULT_MAX_FILE_BYTES,
      false,
    );
    if (meta.ok && meta.meta.name === name) skills.push(name);
    else {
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
    return fail("url: not a URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return fail("url: must be http or https");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return fail("url: must not carry credentials");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return fail("url: must not have a query or fragment");
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    return fail("url: plain http only to loopback");
  }
  return { ok: true };
}

async function place(
  src: string,
  root: string,
  name: string,
  options: InstallOptions,
): Promise<InstallResult> {
  const cap = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const totalCap = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const dest = join(root, name);
  if (basename(dest) !== name || dest === root) {
    return fail("the skill name is not a directory name");
  }
  try {
    await lstat(dest);
    return fail("a skill with this name is already installed");
  } catch {
    // Expected absent.
  }

  const walked = await walkSkillTree(src, {
    maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
    skipGit: true,
    tooManyFilesError: "the skill has more files than allowed",
  });
  if (!walked.ok) return walked;
  let total = 0;
  for (const file of walked.files) {
    total += file.size;
    if (file.size > cap) return fail("a skill file is over the size limit");
  }
  if (total > totalCap) return fail("the skill is over the total size limit");

  await mkdir(dest, { recursive: true });
  try {
    for (const file of walked.files) {
      const idx = file.path.lastIndexOf("/");
      await mkdir(join(dest, idx === -1 ? "" : file.path.slice(0, idx)), {
        recursive: true,
      });
      const bytes = await readFile(join(src, file.path));
      if (bytes.length > cap) throw new Error("changed during install");
      await writeFile(join(dest, file.path), bytes);
    }
  } catch {
    await rmRf(dest);
    return fail("the skill could not be written");
  }

  const meta = await readSkillDir(dest, cap, false);
  if (!meta.ok || meta.meta.name !== name) {
    await rmRf(dest);
    return fail("the installed skill does not validate");
  }
  return { ok: true, name, dir: dest };
}

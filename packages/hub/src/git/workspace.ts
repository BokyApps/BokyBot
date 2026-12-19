import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BotRepoPermission } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { egressPolicy } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import { scrubValues } from "../secrets/redact.ts";

export class GitWorkspaceError extends Error {}
export class GitPermissionError extends Error {}

export interface SyncRepoCloneOptions {
  targetDir: string;
  cloneUrl: string;
  username?: string;
  token?: string;
  gitName?: string;
  gitEmail?: string;
  defaultBranch?: string;
  allowPrivate?: boolean;
  lookup?: Lookup;
  timeoutMs?: number;
  signal?: AbortSignal;
  logger: Logger;
}

export interface SyncRepoResult {
  localPath: string;
  branch: string;
  headSha: string;
  defaultBranch: string;
  status: "cloned" | "updated" | "clean" | "dirty";
}

export interface PushRepoCloneOptions {
  targetDir: string;
  cloneUrl: string;
  username?: string;
  token?: string;
  permission: BotRepoPermission;
  defaultBranch?: string;
  branch?: string;
  force?: boolean;
  allowPrivate?: boolean;
  lookup?: Lookup;
  timeoutMs?: number;
  signal?: AbortSignal;
  logger: Logger;
}

export interface PushRepoResult {
  branch: string;
  headSha: string;
  output: string;
}

export interface DiffRepoCloneOptions {
  targetDir: string;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  logger: Logger;
}

export interface DiffRepoResult {
  branch: string;
  headSha: string;
  dirty: boolean;
  changedFiles: number;
  untrackedFiles: string[];
  diff: string;
  truncated: boolean;
}

const DEFAULT_MAX_DIFF_BYTES = 200_000;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const VALID_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const PRIVATE_RANGES = [
  "127.0.0.0/8",
  "::1",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "fc00::/7",
];
const DANGEROUS_SECTIONS = new Set([
  "filter",
  "diff",
  "alias",
  "http",
  "https",
  "credential",
  "include",
  "includeif",
  "uploadpack",
  "receivepack",
  "url",
]);
const DANGEROUS_KEYS = new Set([
  "sshcommand",
  "gitproxy",
  "hookspath",
  "fsmonitor",
  "uploadpack",
  "receivepack",
  "askpass",
  "credential",
  "helper",
  "textconv",
  "external",
  "command",
  "clean",
  "smudge",
  "process",
  "proxy",
  "insteadof",
  "pushinsteadof",
]);
const SAFE_GIT_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.sshCommand=false",
  "-c",
  "core.gitProxy=",
  "-c",
  "protocol.allow=user",
  "-c",
  "protocol.http.allow=always",
  "-c",
  "protocol.https.allow=always",
  "-c",
  "http.followRedirects=false",
  "-c",
  "credential.helper=",
  "-c",
  "core.fsmonitor=false",
];

const pathExists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

export function isSafeGitBranch(branch: string): boolean {
  return (
    Boolean(branch) &&
    branch !== "HEAD" &&
    VALID_BRANCH.test(branch) &&
    !branch.includes("..") &&
    !branch.includes("//") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".") &&
    !branch.endsWith(".lock")
  );
}

async function assertSafeRepoConfig(targetDir: string): Promise<void> {
  const gitDir = join(targetDir, ".git");
  const gs = await lstat(gitDir).catch(() => null);
  if (!gs) return;
  if (gs.isSymbolicLink() || !gs.isDirectory())
    throw new GitWorkspaceError("Unsafe .git entry in repository workspace");
  const cs = await lstat(join(gitDir, "config")).catch(() => null);
  if (!cs) return;
  if (cs.isSymbolicLink() || !cs.isFile() || cs.size > MAX_GIT_CONFIG_BYTES)
    throw new GitWorkspaceError("Unsafe .git/config file in repository");
  const raw = await readFile(join(gitDir, "config"), "utf8");
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const m = /^\[([A-Za-z0-9._-]+)/.exec(line);
      if (!m?.[1])
        throw new GitWorkspaceError("Malformed .git/config section header");
      const sec = m[1].toLowerCase();
      if (
        DANGEROUS_SECTIONS.has(sec) ||
        DANGEROUS_SECTIONS.has(sec.split(".")[0] ?? sec)
      ) {
        throw new GitWorkspaceError(`Disallowed .git/config section: ${m[1]}`);
      }
      continue;
    }
    const eq = line.indexOf("=");
    const key = (eq === -1 ? line : line.slice(0, eq)).trim().toLowerCase();
    const baseKey = key.split(".")[0] ?? key;
    if (
      DANGEROUS_KEYS.has(key) ||
      DANGEROUS_KEYS.has(baseKey) ||
      (key.includes(".") && DANGEROUS_SECTIONS.has(baseKey))
    ) {
      throw new GitWorkspaceError(`Disallowed .git/config directive: ${key}`);
    }
  }
}

async function assertCloneEgressAllowed(
  cloneUrl: string,
  allowPrivate = true,
  lookup: Lookup = defaultLookup,
): Promise<void> {
  if (!/^https?:\/\//i.test(cloneUrl)) return;
  let hostname: string;
  try {
    hostname = new URL(cloneUrl).hostname;
  } catch {
    throw new GitWorkspaceError("Invalid repository clone URL");
  }
  const addresses = await resolveHost(hostname, lookup);
  if (!addresses)
    throw new GitWorkspaceError("Could not resolve repository host");
  if (
    egressPolicy(allowPrivate ? PRIVATE_RANGES : []).check(addresses) !== "ok"
  ) {
    throw new GitWorkspaceError(
      "Repository host is blocked by Hub egress policy",
    );
  }
}

interface GitRunOpts {
  cwd?: string;
  token?: string;
  username?: string;
  cloneUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  logger: Logger;
}

async function runGit(
  args: readonly string[],
  opts: GitRunOpts,
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (opts.cwd) await assertSafeRepoConfig(opts.cwd);
  const secret = opts.token;
  const release = secret ? opts.logger.addSecret(secret) : undefined;
  let tempDir: string | undefined;
  try {
    tempDir = await mkdtemp(join(tmpdir(), "boky-git-"));
    await chmod(tempDir, 0o700);
    const homeDir = join(tempDir, "home");
    await mkdir(homeDir, { mode: 0o700 });
    let askpassFile: string | undefined;
    if (secret !== undefined) {
      askpassFile = join(tempDir, "askpass.sh");
      await writeFile(
        askpassFile,
        `#!/bin/sh\ncase "$1" in\n  *Username*|*username*) printf '%s\\n' "$BOKY_GIT_USERNAME" ;;\n  *) printf '%s\\n' "$BOKY_GIT_TOKEN" ;;\nesac\n`,
        { mode: 0o700 },
      );
    }
    const isLocalTestPath = Boolean(
      opts.cloneUrl && !/^[a-z][a-z0-9+.-]*:\/\//i.test(opts.cloneUrl),
    );
    const cmd = [
      "git",
      ...SAFE_GIT_FLAGS,
      ...(isLocalTestPath ? [] : ["-c", "protocol.file.allow=never"]),
      ...args,
    ];
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: homeDir,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ...(askpassFile
        ? {
            GIT_ASKPASS: askpassFile,
            BOKY_GIT_USERNAME: opts.username || "x-access-token",
            BOKY_GIT_TOKEN: secret ?? "",
          }
        : {}),
    };
    const ac = new AbortController();
    const onAbort = () => ac.abort(opts.signal?.reason);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => ac.abort(new Error("git command timed out")),
      opts.timeoutMs ?? 60_000,
    );
    try {
      const proc = Bun.spawn(cmd, {
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const killOnAbort = () => {
        try {
          proc.kill();
        } catch {}
      };
      if (ac.signal.aborted) killOnAbort();
      ac.signal.addEventListener("abort", killOnAbort, { once: true });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      ac.signal.removeEventListener("abort", killOnAbort);
      const scrub = (s: string) =>
        secret ? scrubValues(opts.logger, s, secret) : s;
      return { code, stdout: scrub(out), stderr: scrub(err) };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  } finally {
    if (tempDir)
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    release?.();
  }
}

async function resolveOriginDefaultBranch(
  targetDir: string,
  fallback: string,
  opts: {
    cloneUrl: string;
    hubDefaultBranch?: string;
    token?: string;
    username?: string;
    logger: Logger;
  },
): Promise<string> {
  const remote = await runGit(
    ["ls-remote", "--symref", opts.cloneUrl, "HEAD"],
    {
      cloneUrl: opts.cloneUrl,
      ...(opts.token !== undefined ? { token: opts.token } : {}),
      ...(opts.username !== undefined ? { username: opts.username } : {}),
      logger: opts.logger,
      timeoutMs: 5_000,
    },
  );
  if (remote.code === 0) {
    const branch = /^ref:\s+refs\/heads\/([^\t\r\n]+)\tHEAD$/m
      .exec(remote.stdout)?.[1]
      ?.trim();
    if (branch && isSafeGitBranch(branch)) return branch;
  }
  if (opts.hubDefaultBranch) return opts.hubDefaultBranch;
  const sym = await runGit(
    ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    {
      cwd: targetDir,
      cloneUrl: opts.cloneUrl,
      logger: opts.logger,
      timeoutMs: 5_000,
    },
  );
  if (sym.code === 0 && sym.stdout.trim().startsWith("refs/remotes/origin/")) {
    const b = sym.stdout.trim().slice("refs/remotes/origin/".length).trim();
    if (b && isSafeGitBranch(b)) return b;
  }
  return fallback;
}

async function currentBranchAndSha(
  targetDir: string,
  opts: { cloneUrl?: string; logger: Logger },
) {
  const common: GitRunOpts = {
    cwd: targetDir,
    ...(opts.cloneUrl ? { cloneUrl: opts.cloneUrl } : {}),
    logger: opts.logger,
    timeoutMs: 5_000,
  };
  const [br, sha] = await Promise.all([
    runGit(["rev-parse", "--abbrev-ref", "HEAD"], common),
    runGit(["rev-parse", "--short=12", "HEAD"], common),
  ]);
  return {
    branch: br.code === 0 ? br.stdout.trim() : "",
    headSha: sha.code === 0 ? sha.stdout.trim() : "",
  };
}

const gitFail = (
  res: { stdout: string; stderr: string },
  fallback: string,
  max = 500,
) =>
  new GitWorkspaceError(
    (res.stderr || res.stdout || fallback).trim().slice(0, max),
  );

export async function syncRepoClone(
  opts: SyncRepoCloneOptions,
): Promise<SyncRepoResult> {
  const { targetDir, cloneUrl, logger } = opts;
  await assertCloneEgressAllowed(cloneUrl, opts.allowPrivate, opts.lookup);
  const netOpts: GitRunOpts = {
    cloneUrl,
    ...(opts.token !== undefined ? { token: opts.token } : {}),
    ...(opts.username !== undefined ? { username: opts.username } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    logger,
  };
  const localOpts: GitRunOpts = {
    cwd: targetDir,
    cloneUrl,
    logger,
    timeoutMs: 5_000,
  };

  let status: SyncRepoResult["status"];
  if (!(await pathExists(join(targetDir, ".git")))) {
    await mkdir(dirname(targetDir), { recursive: true, mode: 0o700 });
    const cloned = await runGit(
      ["clone", "--no-recurse-submodules", cloneUrl, targetDir],
      netOpts,
    );
    if (cloned.code !== 0) throw gitFail(cloned, "git clone failed");
    status = "cloned";
  } else {
    await runGit(["remote", "set-url", "origin", cloneUrl], localOpts);
    const fetched = await runGit(["fetch", "--prune", "origin"], {
      ...netOpts,
      cwd: targetDir,
    });
    if (fetched.code !== 0) throw gitFail(fetched, "git fetch failed");
    const dirty = await runGit(["status", "--porcelain"], localOpts);
    if (dirty.stdout.trim() !== "") {
      status = "dirty";
    } else {
      const before = await currentBranchAndSha(targetDir, { cloneUrl, logger });
      if (before.branch && before.branch !== "HEAD") {
        const ff = await runGit(
          ["merge", "--ff-only", "--no-verify", `origin/${before.branch}`],
          { ...localOpts, timeoutMs: 15_000 },
        );
        const after = await currentBranchAndSha(targetDir, {
          cloneUrl,
          logger,
        });
        status =
          ff.code === 0 && after.headSha && after.headSha !== before.headSha
            ? "updated"
            : "clean";
      } else {
        status = "clean";
      }
    }
  }

  const authorName = opts.gitName?.trim() || opts.username?.trim() || "BokyBot";
  const authorEmail =
    opts.gitEmail?.trim() ||
    `${authorName.replace(/[^A-Za-z0-9._-]/g, "") || "bokybot"}@users.noreply.bokybot.local`;
  await runGit(["config", "user.name", authorName], localOpts);
  await runGit(["config", "user.email", authorEmail], localOpts);

  const info = await currentBranchAndSha(targetDir, { cloneUrl, logger });
  const defaultBranch = await resolveOriginDefaultBranch(
    targetDir,
    opts.defaultBranch || info.branch || "main",
    {
      cloneUrl,
      ...(opts.defaultBranch ? { hubDefaultBranch: opts.defaultBranch } : {}),
      ...(opts.token !== undefined ? { token: opts.token } : {}),
      ...(opts.username !== undefined ? { username: opts.username } : {}),
      logger,
    },
  );

  return {
    localPath: targetDir,
    branch: info.branch || defaultBranch,
    headSha: info.headSha,
    defaultBranch,
    status,
  };
}

export async function pushRepoClone(
  opts: PushRepoCloneOptions,
): Promise<PushRepoResult> {
  if (opts.permission === "read") {
    throw new GitPermissionError(
      "Read-only access: pushing commits is disabled for this repository.",
    );
  }
  if (!(await pathExists(join(opts.targetDir, ".git")))) {
    throw new GitWorkspaceError(
      "Repository is not cloned yet; run repo_sync first.",
    );
  }
  await assertCloneEgressAllowed(opts.cloneUrl, opts.allowPrivate, opts.lookup);

  const info = await currentBranchAndSha(opts.targetDir, {
    cloneUrl: opts.cloneUrl,
    logger: opts.logger,
  });
  const targetBranch = opts.branch?.trim() || info.branch;
  if (!targetBranch || targetBranch === "HEAD") {
    throw new GitWorkspaceError(
      "Repository is in detached HEAD state; create or specify a branch name first.",
    );
  }
  if (!isSafeGitBranch(targetBranch))
    throw new GitWorkspaceError(`Invalid branch name: ${targetBranch}`);

  const originDefault = await resolveOriginDefaultBranch(
    opts.targetDir,
    opts.defaultBranch || "main",
    {
      cloneUrl: opts.cloneUrl,
      ...(opts.defaultBranch ? { hubDefaultBranch: opts.defaultBranch } : {}),
      ...(opts.token !== undefined ? { token: opts.token } : {}),
      ...(opts.username !== undefined ? { username: opts.username } : {}),
      logger: opts.logger,
    },
  );
  const protectedDefaults = new Set(
    [opts.defaultBranch, originDefault].filter((b): b is string => Boolean(b)),
  );
  if (opts.permission === "branch_pr" && protectedDefaults.has(targetBranch)) {
    throw new GitPermissionError(
      `Branches & PRs access: pushing directly to the default branch (${targetBranch}) is not allowed. Push to a feature branch and open a pull request instead.`,
    );
  }

  await runGit(["remote", "set-url", "origin", opts.cloneUrl], {
    cwd: opts.targetDir,
    cloneUrl: opts.cloneUrl,
    logger: opts.logger,
    timeoutMs: 5_000,
  });
  const pushed = await runGit(
    [
      "push",
      "--no-verify",
      "-u",
      ...(opts.force ? ["--force-with-lease"] : []),
      "origin",
      `HEAD:refs/heads/${targetBranch}`,
    ],
    {
      cwd: opts.targetDir,
      cloneUrl: opts.cloneUrl,
      ...(opts.token !== undefined ? { token: opts.token } : {}),
      ...(opts.username !== undefined ? { username: opts.username } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      logger: opts.logger,
    },
  );
  if (pushed.code !== 0) throw gitFail(pushed, "git push failed", 600);
  return {
    branch: targetBranch,
    headSha: info.headSha,
    output: (pushed.stderr || pushed.stdout || "pushed").trim().slice(0, 600),
  };
}

export async function diffRepoClone(
  opts: DiffRepoCloneOptions,
): Promise<DiffRepoResult | null> {
  const { targetDir, logger } = opts;
  if (!(await pathExists(join(targetDir, ".git")))) return null;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const common: GitRunOpts = {
    cwd: targetDir,
    timeoutMs: opts.timeoutMs ?? 10_000,
    ...(opts.signal ? { signal: opts.signal } : {}),
    logger,
  };

  const [{ branch, headSha }, status] = await Promise.all([
    currentBranchAndSha(targetDir, { logger }),
    runGit(["status", "--porcelain", "-uall"], { ...common, timeoutMs: 5_000 }),
  ]);

  const statusLines =
    status.code === 0
      ? status.stdout
          .split("\n")
          .map((l) => l.replace(/\r$/, ""))
          .filter(Boolean)
      : [];
  const untrackedFiles = statusLines
    .filter((l) => l.startsWith("?? "))
    .map((l) => l.slice(3).trim())
    .filter(Boolean)
    .slice(0, 100);

  const diffBase = ["diff", "--no-textconv", "--no-ext-diff", "--no-color"];
  let rawDiff = "";
  if (headSha) {
    const headDiff = await runGit([...diffBase, "HEAD"], common);
    rawDiff = headDiff.code === 0 ? headDiff.stdout : "";
  } else {
    const [staged, unstaged] = await Promise.all([
      runGit([...diffBase, "--cached"], common),
      runGit(diffBase, common),
    ]);
    rawDiff = [
      staged.code === 0 ? staged.stdout : "",
      unstaged.code === 0 ? unstaged.stdout : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  let diff = logger.scrub(rawDiff);
  let truncated = false;
  if (diff.length > maxBytes) {
    const cutAt = diff.lastIndexOf("\n", maxBytes);
    diff = cutAt > 0 ? diff.slice(0, cutAt + 1) : diff.slice(0, maxBytes);
    truncated = true;
  }

  return {
    branch,
    headSha,
    dirty: statusLines.length > 0,
    changedFiles: statusLines.length,
    untrackedFiles,
    diff,
    truncated,
  };
}

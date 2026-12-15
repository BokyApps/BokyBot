import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BotRepoPermission } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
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

const VALID_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

export function isSafeGitBranch(branch: string): boolean {
  if (!branch || branch === "HEAD" || !VALID_BRANCH.test(branch)) return false;
  if (
    branch.includes("..") ||
    branch.includes("//") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock")
  ) {
    return false;
  }
  return true;
}

async function runGit(
  args: readonly string[],
  opts: {
    cwd?: string;
    token?: string;
    username?: string;
    cloneUrl?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    logger: Logger;
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const secret = opts.token;
  const release = secret ? opts.logger.addSecret(secret) : undefined;
  let askpassDir: string | undefined;
  let askpassFile: string | undefined;
  try {
    if (secret !== undefined) {
      askpassDir = mkdtempSync(join(tmpdir(), "boky-git-askpass-"));
      chmodSync(askpassDir, 0o700);
      askpassFile = join(askpassDir, "askpass.sh");
      writeFileSync(
        askpassFile,
        `#!/bin/sh
case "$1" in
  *Username*|*username*) printf '%s\\n' "$BOKY_GIT_USERNAME" ;;
  *) printf '%s\\n' "$BOKY_GIT_TOKEN" ;;
esac
`,
        { mode: 0o700 },
      );
    }

    const protoArgs =
      opts.cloneUrl && !/^https?:\/\//i.test(opts.cloneUrl)
        ? []
        : ["-c", "protocol.file.allow=never"];
    const baseArgs = [
      "git",
      ...protoArgs,
      "-c",
      "credential.helper=",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ];

    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: opts.cwd ?? tmpdir(),
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      ...(askpassFile
        ? {
            GIT_ASKPASS: askpassFile,
            BOKY_GIT_USERNAME: opts.username || "x-access-token",
            BOKY_GIT_TOKEN: secret ?? "",
          }
        : {}),
    };

    const timeout = opts.timeoutMs ?? 60_000;
    const ac = new AbortController();
    const onAbort = () => ac.abort(opts.signal?.reason);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => ac.abort(new Error("git command timed out")),
      timeout,
    );

    try {
      const proc = Bun.spawn(baseArgs, {
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const killOnAbort = () => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
      };
      if (ac.signal.aborted) killOnAbort();
      ac.signal.addEventListener("abort", killOnAbort, { once: true });
      const [stdoutRaw, stderrRaw, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      ac.signal.removeEventListener("abort", killOnAbort);
      const scrub = (s: string) =>
        secret ? scrubValues(opts.logger, s, secret) : s;
      return {
        code,
        stdout: scrub(stdoutRaw),
        stderr: scrub(stderrRaw),
      };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  } finally {
    if (askpassDir) {
      try {
        rmSync(askpassDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
    release?.();
  }
}

async function resolveOriginDefaultBranch(
  targetDir: string,
  fallback: string,
  opts: { cloneUrl: string; logger: Logger; timeoutMs?: number },
): Promise<string> {
  const sym = await runGit(
    ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    {
      cwd: targetDir,
      cloneUrl: opts.cloneUrl,
      logger: opts.logger,
      timeoutMs: 5_000,
    },
  );
  if (sym.code === 0) {
    const ref = sym.stdout.trim();
    const prefix = "refs/remotes/origin/";
    if (ref.startsWith(prefix)) {
      const b = ref.slice(prefix.length).trim();
      if (b) return b;
    }
  }
  return fallback;
}

async function currentBranchAndSha(
  targetDir: string,
  opts: { cloneUrl: string; logger: Logger },
): Promise<{ branch: string; headSha: string }> {
  const [br, sha] = await Promise.all([
    runGit(["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: targetDir,
      cloneUrl: opts.cloneUrl,
      logger: opts.logger,
      timeoutMs: 5_000,
    }),
    runGit(["rev-parse", "--short=12", "HEAD"], {
      cwd: targetDir,
      cloneUrl: opts.cloneUrl,
      logger: opts.logger,
      timeoutMs: 5_000,
    }),
  ]);
  return {
    branch: br.code === 0 ? br.stdout.trim() : "",
    headSha: sha.code === 0 ? sha.stdout.trim() : "",
  };
}

/**
 * Clones a repository into `targetDir` if not yet cloned, or fetches & fast-forwards
 * cleanly when already cloned. Tokens are passed ephemerally via `GIT_ASKPASS` and never
 * written to `.git/config`.
 */
export async function syncRepoClone(
  opts: SyncRepoCloneOptions,
): Promise<SyncRepoResult> {
  const { targetDir, cloneUrl, logger } = opts;
  const gitCommon = {
    cloneUrl,
    ...(opts.token !== undefined ? { token: opts.token } : {}),
    ...(opts.username !== undefined ? { username: opts.username } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    logger,
  };

  let status: SyncRepoResult["status"];
  if (!existsSync(join(targetDir, ".git"))) {
    mkdirSync(dirname(targetDir), { recursive: true, mode: 0o700 });
    const cloned = await runGit(
      ["clone", "--no-recurse-submodules", cloneUrl, targetDir],
      gitCommon,
    );
    if (cloned.code !== 0) {
      throw new GitWorkspaceError(
        (cloned.stderr || cloned.stdout || "git clone failed")
          .trim()
          .slice(0, 500),
      );
    }
    status = "cloned";
  } else {
    await runGit(["remote", "set-url", "origin", cloneUrl], {
      cwd: targetDir,
      cloneUrl,
      logger,
      timeoutMs: 5_000,
    });
    const fetched = await runGit(["fetch", "--prune", "origin"], {
      ...gitCommon,
      cwd: targetDir,
    });
    if (fetched.code !== 0) {
      throw new GitWorkspaceError(
        (fetched.stderr || fetched.stdout || "git fetch failed")
          .trim()
          .slice(0, 500),
      );
    }
    const dirty = await runGit(["status", "--porcelain"], {
      cwd: targetDir,
      cloneUrl,
      logger,
      timeoutMs: 5_000,
    });
    if (dirty.stdout.trim() !== "") {
      status = "dirty";
    } else {
      const before = await currentBranchAndSha(targetDir, { cloneUrl, logger });
      if (before.branch && before.branch !== "HEAD") {
        const ff = await runGit(
          ["merge", "--ff-only", `origin/${before.branch}`],
          { cwd: targetDir, cloneUrl, logger, timeoutMs: 15_000 },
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

  // Keep commit author configured in local repo config (no credentials stored).
  const authorName = opts.gitName?.trim() || opts.username?.trim() || "BokyBot";
  const authorEmail =
    opts.gitEmail?.trim() ||
    `${authorName.replace(/[^A-Za-z0-9._-]/g, "") || "bokybot"}@users.noreply.bokybot.local`;
  await runGit(["config", "user.name", authorName], {
    cwd: targetDir,
    cloneUrl,
    logger,
    timeoutMs: 5_000,
  });
  await runGit(["config", "user.email", authorEmail], {
    cwd: targetDir,
    cloneUrl,
    logger,
    timeoutMs: 5_000,
  });

  const info = await currentBranchAndSha(targetDir, { cloneUrl, logger });
  const defaultBranch = await resolveOriginDefaultBranch(
    targetDir,
    opts.defaultBranch || info.branch || "main",
    { cloneUrl, logger },
  );

  return {
    localPath: targetDir,
    branch: info.branch || defaultBranch,
    headSha: info.headSha,
    defaultBranch,
    status,
  };
}

/**
 * Pushes the local clone HEAD to `origin`, strictly enforcing the repo's 3-tier
 * permission level (`read` vs `branch_pr` vs `write`).
 */
export async function pushRepoClone(
  opts: PushRepoCloneOptions,
): Promise<PushRepoResult> {
  if (opts.permission === "read") {
    throw new GitPermissionError(
      "Read-only access: pushing commits is disabled for this repository.",
    );
  }
  if (!existsSync(join(opts.targetDir, ".git"))) {
    throw new GitWorkspaceError(
      "Repository is not cloned yet; run repo_sync first.",
    );
  }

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
  if (!isSafeGitBranch(targetBranch)) {
    throw new GitWorkspaceError(`Invalid branch name: ${targetBranch}`);
  }

  const originDefault = await resolveOriginDefaultBranch(
    opts.targetDir,
    opts.defaultBranch || "main",
    { cloneUrl: opts.cloneUrl, logger: opts.logger },
  );
  const protectedDefaults = new Set(
    [opts.defaultBranch, originDefault].filter(
      (b): b is string => typeof b === "string" && b.length > 0,
    ),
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

  const pushArgs = [
    "push",
    "-u",
    ...(opts.force ? ["--force-with-lease"] : []),
    "origin",
    `HEAD:refs/heads/${targetBranch}`,
  ];
  const pushed = await runGit(pushArgs, {
    cwd: opts.targetDir,
    cloneUrl: opts.cloneUrl,
    ...(opts.token !== undefined ? { token: opts.token } : {}),
    ...(opts.username !== undefined ? { username: opts.username } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    logger: opts.logger,
  });
  if (pushed.code !== 0) {
    throw new GitWorkspaceError(
      (pushed.stderr || pushed.stdout || "git push failed")
        .trim()
        .slice(0, 600),
    );
  }
  return {
    branch: targetBranch,
    headSha: info.headSha,
    output: (pushed.stderr || pushed.stdout || "pushed").trim().slice(0, 600),
  };
}

/**
 * Read-only inspection of a local Git working tree: returns current branch, HEAD SHA,
 * changed file count, untracked paths, and a unified diff (`--no-ext-diff --no-color`)
 * scrubbed by `opts.logger.scrub` and bounded to `maxBytes`.
 */
export async function diffRepoClone(
  opts: DiffRepoCloneOptions,
): Promise<DiffRepoResult | null> {
  const { targetDir, logger } = opts;
  if (!existsSync(join(targetDir, ".git"))) {
    return null;
  }
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const common = {
    cwd: targetDir,
    timeoutMs: opts.timeoutMs ?? 10_000,
    ...(opts.signal ? { signal: opts.signal } : {}),
    logger,
  };

  const [br, sha, status] = await Promise.all([
    runGit(["rev-parse", "--abbrev-ref", "HEAD"], {
      ...common,
      timeoutMs: 5_000,
    }),
    runGit(["rev-parse", "--short=12", "HEAD"], {
      ...common,
      timeoutMs: 5_000,
    }),
    runGit(["status", "--porcelain", "-uall"], {
      ...common,
      timeoutMs: 5_000,
    }),
  ]);

  const statusLines =
    status.code === 0
      ? status.stdout
          .split("\n")
          .map((line) => line.replace(/\r$/, ""))
          .filter((line) => line.length > 0)
      : [];
  const untrackedFiles = statusLines
    .filter((line) => line.startsWith("?? "))
    .map((line) => line.slice(3).trim())
    .filter((p) => p.length > 0)
    .slice(0, 100);

  const hasHead = sha.code === 0 && sha.stdout.trim().length > 0;
  let rawDiff = "";
  if (hasHead) {
    const headDiff = await runGit(
      ["diff", "--no-ext-diff", "--no-color", "HEAD"],
      common,
    );
    rawDiff = headDiff.code === 0 ? headDiff.stdout : "";
  } else {
    const [staged, unstaged] = await Promise.all([
      runGit(["diff", "--no-ext-diff", "--no-color", "--cached"], common),
      runGit(["diff", "--no-ext-diff", "--no-color"], common),
    ]);
    rawDiff = [
      staged.code === 0 ? staged.stdout : "",
      unstaged.code === 0 ? unstaged.stdout : "",
    ]
      .filter((s) => s.length > 0)
      .join("\n");
  }

  const scrubbed = logger.scrub(rawDiff);
  let diff = scrubbed;
  let truncated = false;
  if (diff.length > maxBytes) {
    const cutAt = diff.lastIndexOf("\n", maxBytes);
    diff = cutAt > 0 ? diff.slice(0, cutAt + 1) : diff.slice(0, maxBytes);
    truncated = true;
  }

  return {
    branch: br.code === 0 ? br.stdout.trim() : "",
    headSha: hasHead ? sha.stdout.trim() : "",
    dirty: statusLines.length > 0,
    changedFiles: statusLines.length,
    untrackedFiles,
    diff,
    truncated,
  };
}

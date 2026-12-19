import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, silentLogger } from "../log.ts";
import {
  diffRepoClone,
  GitPermissionError,
  GitWorkspaceError,
  isSafeGitBranch,
  pushRepoClone,
  syncRepoClone,
} from "./workspace.ts";

function runCmd(args: string[], cwd?: string): string {
  const proc = Bun.spawnSync(args, {
    ...(cwd ? { cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `cmd failed (${args.join(" ")}): ${proc.stderr.toString("utf8")}`,
    );
  }
  return proc.stdout.toString("utf8").trim();
}

describe("git/workspace", () => {
  let root: string;
  let bareDir: string;
  let seedDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "boky-git-ws-test-"));
    bareDir = join(root, "remote.git");
    seedDir = join(root, "seed");
    runCmd(["git", "init", "--bare", "-b", "main", bareDir]);
    runCmd(["git", "clone", bareDir, seedDir]);
    runCmd(["git", "config", "user.name", "Seed"], seedDir);
    runCmd(["git", "config", "user.email", "seed@example.com"], seedDir);
    writeFileSync(join(seedDir, "README.md"), "initial\n");
    runCmd(["git", "add", "README.md"], seedDir);
    runCmd(["git", "commit", "-m", "initial"], seedDir);
    runCmd(["git", "push", "-u", "origin", "main"], seedDir);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("isSafeGitBranch accepts normal branches and rejects traversal or invalid refs", () => {
    expect(isSafeGitBranch("main")).toBe(true);
    expect(isSafeGitBranch("feat/add-git-repos")).toBe(true);
    expect(isSafeGitBranch("release-1.0_rc1")).toBe(true);
    expect(isSafeGitBranch("HEAD")).toBe(false);
    expect(isSafeGitBranch("../escape")).toBe(false);
    expect(isSafeGitBranch("bad..branch")).toBe(false);
    expect(isSafeGitBranch("bad.lock")).toBe(false);
    expect(isSafeGitBranch("-flag")).toBe(false);
  });

  test("syncRepoClone clones cleanly, writes no token to .git/config, and updates/detects dirty trees", async () => {
    const cloneDir = join(root, "bot-ws/repos/remote/o/r");
    const secret = "pat_never_written_to_disk_123";
    const first = await syncRepoClone({
      targetDir: cloneDir,
      cloneUrl: bareDir,
      username: "boky",
      token: secret,
      gitEmail: "boky@example.com",
      defaultBranch: "main",
      logger: silentLogger,
    });
    expect(first.status).toBe("cloned");
    expect(first.branch).toBe("main");
    expect(first.defaultBranch).toBe("main");
    expect(existsSync(join(cloneDir, "README.md"))).toBe(true);

    const gitConfig = readFileSync(join(cloneDir, ".git/config"), "utf8");
    expect(gitConfig).not.toContain(secret);
    expect(runCmd(["git", "config", "user.name"], cloneDir)).toBe("boky");
    expect(runCmd(["git", "config", "user.email"], cloneDir)).toBe(
      "boky@example.com",
    );

    const clean = await syncRepoClone({
      targetDir: cloneDir,
      cloneUrl: bareDir,
      logger: silentLogger,
    });
    expect(clean.status).toBe("clean");

    // Push a new upstream commit
    writeFileSync(join(seedDir, "UPSTREAM.txt"), "v2\n");
    runCmd(["git", "add", "UPSTREAM.txt"], seedDir);
    runCmd(["git", "commit", "-m", "v2"], seedDir);
    runCmd(["git", "push", "origin", "main"], seedDir);

    const updated = await syncRepoClone({
      targetDir: cloneDir,
      cloneUrl: bareDir,
      logger: silentLogger,
    });
    expect(updated.status).toBe("updated");
    expect(readFileSync(join(cloneDir, "UPSTREAM.txt"), "utf8")).toBe("v2\n");

    // Make local clone dirty — sync must preserve local edits and report dirty
    writeFileSync(join(cloneDir, "LOCAL.txt"), "wip\n");
    const dirty = await syncRepoClone({
      targetDir: cloneDir,
      cloneUrl: bareDir,
      logger: silentLogger,
    });
    expect(dirty.status).toBe("dirty");
    expect(readFileSync(join(cloneDir, "LOCAL.txt"), "utf8")).toBe("wip\n");
  });

  test("pushRepoClone enforces read, branch_pr, and write permission tiers", async () => {
    const cloneDir = join(root, "bot-ws/repos/push-test");
    mkdirSync(join(root, "bot-ws/repos"), { recursive: true });
    await syncRepoClone({
      targetDir: cloneDir,
      cloneUrl: bareDir,
      username: "boky",
      defaultBranch: "main",
      logger: silentLogger,
    });

    writeFileSync(join(cloneDir, "change.txt"), "from bot\n");
    runCmd(["git", "add", "change.txt"], cloneDir);
    runCmd(["git", "commit", "-m", "bot commit on main"], cloneDir);

    // 1. Read-only fails immediately
    await expect(
      pushRepoClone({
        targetDir: cloneDir,
        cloneUrl: bareDir,
        permission: "read",
        defaultBranch: "main",
        logger: silentLogger,
      }),
    ).rejects.toThrow(GitPermissionError);

    // 2. branch_pr refuses pushing to default branch (`main`)
    await expect(
      pushRepoClone({
        targetDir: cloneDir,
        cloneUrl: bareDir,
        permission: "branch_pr",
        defaultBranch: "main",
        logger: silentLogger,
      }),
    ).rejects.toThrow(GitPermissionError);

    // 3. branch_pr succeeds on a feature branch
    runCmd(["git", "checkout", "-b", "feat/bot-fix"], cloneDir);
    const prPush = await pushRepoClone({
      targetDir: cloneDir,
      cloneUrl: bareDir,
      permission: "branch_pr",
      defaultBranch: "main",
      logger: silentLogger,
    });
    expect(prPush.branch).toBe("feat/bot-fix");

    // 4. Invalid branch rejected
    await expect(
      pushRepoClone({
        targetDir: cloneDir,
        cloneUrl: bareDir,
        permission: "write",
        branch: "../bad",
        logger: silentLogger,
      }),
    ).rejects.toThrow(GitWorkspaceError);

    // 5. write succeeds on default branch (`main`)
    runCmd(["git", "checkout", "main"], cloneDir);
    const directPush = await pushRepoClone({
      targetDir: cloneDir,
      cloneUrl: bareDir,
      permission: "write",
      defaultBranch: "main",
      logger: silentLogger,
    });
    expect(directPush.branch).toBe("main");
    expect(runCmd(["git", "log", "-1", "--pretty=%s", "main"], seedDir)).toBe(
      "initial",
    );
    runCmd(["git", "pull"], seedDir);
    expect(runCmd(["git", "log", "-1", "--pretty=%s", "main"], seedDir)).toBe(
      "bot commit on main",
    );
  });

  test("diffRepoClone inspects clean and dirty worktrees, scrubs registered secrets, and caps oversized diffs", async () => {
    const missing = await diffRepoClone({
      targetDir: join(root, "not-a-repo"),
      logger: silentLogger,
    });
    expect(missing).toBeNull();

    const clean = await diffRepoClone({
      targetDir: seedDir,
      logger: silentLogger,
    });
    expect(clean).toMatchObject({
      branch: "main",
      dirty: false,
      changedFiles: 0,
      untrackedFiles: [],
      diff: "",
      truncated: false,
    });
    expect(clean?.headSha.length).toBeGreaterThanOrEqual(7);

    const logger = createLogger({ level: "silent" });
    const secretVal = "sk_super_secret_worktree_token_999";
    const release = logger.addSecret(secretVal);
    try {
      writeFileSync(
        join(seedDir, "README.md"),
        `initial\nupdated=${secretVal}\n`,
      );
      writeFileSync(join(seedDir, "NEW_NOTE.txt"), "untracked note\n");

      const dirty = await diffRepoClone({
        targetDir: seedDir,
        logger,
      });
      expect(dirty?.dirty).toBe(true);
      expect(dirty?.changedFiles).toBe(2);
      expect(dirty?.untrackedFiles).toEqual(["NEW_NOTE.txt"]);
      expect(dirty?.diff).toContain("diff --git a/README.md b/README.md");
      expect(dirty?.diff).not.toContain(secretVal);
      expect(dirty?.truncated).toBe(false);

      const capped = await diffRepoClone({
        targetDir: seedDir,
        maxBytes: 40,
        logger,
      });
      expect(capped?.truncated).toBe(true);
      expect((capped?.diff.length ?? 0) <= 40).toBe(true);
    } finally {
      release();
    }
  });

  test("rejects dangerous .git/config directives and ignores tampered local refs/remotes/origin/HEAD", async () => {
    const cloneDir = join(root, "bot-ws/repos/sec-test");
    await syncRepoClone({
      targetDir: cloneDir,
      cloneUrl: bareDir,
      defaultBranch: "main",
      logger: silentLogger,
    });

    // Tamper local refs/remotes/origin/HEAD; pushRepoClone without defaultBranch must still block main via ls-remote
    writeFileSync(
      join(cloneDir, ".git/refs/remotes/origin/HEAD"),
      "ref: refs/remotes/origin/bogus\n",
    );
    writeFileSync(join(cloneDir, "c.txt"), "x\n");
    runCmd(["git", "add", "c.txt"], cloneDir);
    runCmd(["git", "commit", "-m", "on main"], cloneDir);
    await expect(
      pushRepoClone({
        targetDir: cloneDir,
        cloneUrl: bareDir,
        permission: "branch_pr",
        logger: silentLogger,
      }),
    ).rejects.toThrow(GitPermissionError);

    // Poison .git/config with core.sshCommand / filter / diff / alias
    const origConfig = readFileSync(join(cloneDir, ".git/config"), "utf8");
    for (const bad of [
      `${origConfig}\n[core]\n\tsshCommand = touch /tmp/pwn\n`,
      `${origConfig}\n[filter "evil"]\n\tclean = touch /tmp/pwn\n`,
      `${origConfig}\n[diff "evil"]\n\ttextconv = touch /tmp/pwn\n`,
      `${origConfig}\n[alias]\n\tst = !touch /tmp/pwn\n`,
      `${origConfig}\n[remote "origin"]\n\tuploadpack = touch /tmp/pwn\n`,
    ]) {
      writeFileSync(join(cloneDir, ".git/config"), bad);
      await expect(
        diffRepoClone({ targetDir: cloneDir, logger: silentLogger }),
      ).rejects.toThrow(GitWorkspaceError);
    }
  });
});

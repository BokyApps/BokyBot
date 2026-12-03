/**
 * The node's local policy floor (SEC-27, gap G1 / T8.01): defaults, config permissions,
 * the tool/risk refusals, and the elevation check. The wire-level abuse cases (a Hub call
 * refused by the floor, and the denial audited) are in `tests/security/node-hardening.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkPolicy,
  DEFAULT_POLICY,
  elevationDecision,
  isElevated,
  loadNodePolicy,
  POLICY_FILE,
  PolicyError,
} from "./policy.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "boky-policy-"));
  dirs.push(d);
  return d;
}

/** Writes a policy file the loader will accept (owner-only). */
function writePolicy(dir: string, text: string): void {
  const path = join(dir, POLICY_FILE);
  writeFileSync(path, text, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

describe("the node's local policy floor", () => {
  test("with no policy file the safe defaults apply: never elevated, nothing extra denied", () => {
    expect(loadNodePolicy(tempDir())).toEqual({
      elevation: false,
      denyTools: [],
      maxRisk: "destructive",
      maxSandboxMode: "host",
    });
  });

  test("a valid policy.json is read and validated", () => {
    const dir = tempDir();
    writePolicy(
      dir,
      JSON.stringify({
        elevation: true,
        denyTools: ["shell"],
        maxRisk: "read",
        maxSandboxMode: "scoped",
      }),
    );
    expect(loadNodePolicy(dir)).toEqual({
      elevation: true,
      denyTools: ["shell"],
      maxRisk: "read",
      maxSandboxMode: "scoped",
    });
  });

  test("a malformed policy is refused, never guessed at", () => {
    const dir = tempDir();
    writePolicy(dir, "{ not json");
    expect(() => loadNodePolicy(dir)).toThrow(PolicyError);
    writePolicy(dir, JSON.stringify({ maxRisk: "nuke" }));
    expect(() => loadNodePolicy(dir)).toThrow("malformed");
  });

  test("a policy another user can read is refused (a floor that leaks is not one)", () => {
    const dir = tempDir();
    const path = join(dir, POLICY_FILE);
    writeFileSync(path, JSON.stringify({}));
    if (process.platform !== "win32") {
      chmodSync(path, 0o644);
      expect(() => loadNodePolicy(dir)).toThrow("readable by other users");
    }
  });

  test("a denied tool is refused whatever its risk", () => {
    const policy = { ...DEFAULT_POLICY, denyTools: ["shell"] };
    expect(checkPolicy(policy, "shell", "read")).toEqual({
      allow: false,
      reason: "denied_tool",
    });
    expect(checkPolicy(policy, "files_read", "read")).toEqual({ allow: true });
  });

  test("a call above maxRisk is refused, at or below it is allowed", () => {
    const policy = { ...DEFAULT_POLICY, maxRisk: "write" as const };
    expect(checkPolicy(policy, "shell", "exec")).toEqual({
      allow: false,
      reason: "risk_too_high",
    });
    expect(checkPolicy(policy, "files_write", "write")).toEqual({
      allow: true,
    });
    expect(checkPolicy(policy, "files_read", "read")).toEqual({ allow: true });
  });

  test("below a host ceiling only the sandbox runs: every host tool is refused (SB-04)", () => {
    for (const ceiling of ["scoped", "sandboxed"] as const) {
      const policy = { ...DEFAULT_POLICY, maxSandboxMode: ceiling };
      for (const tool of ["shell", "files_read", "coding_cli", "mcp_github"]) {
        expect(checkPolicy(policy, tool, "read")).toEqual({
          allow: false,
          reason: "sandbox_ceiling",
        });
      }
      expect(checkPolicy(policy, "sandbox", "exec")).toEqual({ allow: true });
    }
    // The default is today's reach, so a node without the setting is unchanged.
    expect(DEFAULT_POLICY.maxSandboxMode).toBe("host");
    expect(checkPolicy(DEFAULT_POLICY, "shell", "exec")).toEqual({
      allow: true,
    });
  });

  test("an unknown maxSandboxMode is refused, never read as host", () => {
    const dir = tempDir();
    writePolicy(dir, JSON.stringify({ maxSandboxMode: "container" }));
    expect(() => loadNodePolicy(dir)).toThrow("malformed");
  });

  test("a risk outside the order is refused, never treated as below the ceiling", () => {
    // The schema should make this unreachable; if it ever arrives (a protocol change, a
    // bad cast), indexOf's -1 must not read as "safe" (SEC-27 review).
    const policy = { ...DEFAULT_POLICY, maxRisk: "read" as const };
    expect(checkPolicy(policy, "shell", "orbit" as "read")).toEqual({
      allow: false,
      reason: "risk_too_high",
    });
    expect(checkPolicy(policy, "shell", "" as "read")).toEqual({
      allow: false,
      reason: "risk_too_high",
    });
  });

  test("root is elevated on POSIX, so running elevated needs an explicit opt-in", () => {
    expect(isElevated("linux", 0)).toBe(true);
    expect(isElevated("darwin", 0)).toBe(true);
    expect(isElevated("linux", 1000)).toBe(false);
    // Windows has no check yet; an Administrator run passes this guard (v2).
    expect(isElevated("win32", 0)).toBe(false);
  });

  test("an effective uid of root is elevated even when the real uid is not", () => {
    // A setuid wrapper or a service manager can leave the real uid unprivileged while
    // the process acts as root. Checking getuid() would let that run past the guard.
    if (process.platform === "win32") return;
    const proc = process as {
      getuid?: (() => number) | undefined;
      geteuid?: (() => number) | undefined;
    };
    const { getuid, geteuid } = proc;
    proc.getuid = () => 1000;
    proc.geteuid = () => 0;
    try {
      expect(isElevated()).toBe(true);
    } finally {
      proc.getuid = getuid;
      proc.geteuid = geteuid;
    }
  });

  test("a symlink at policy.json is refused, never followed", () => {
    // The loader checks and reads one opened file (fstat, then read the descriptor), so
    // a link can't point the check at one file and the read at another.
    if (process.platform === "win32") return;
    const dir = tempDir();
    const target = join(dir, "elsewhere.json");
    writeFileSync(target, '{"maxRisk":"destructive"}', { mode: 0o600 });
    symlinkSync(target, join(dir, POLICY_FILE));
    expect(() => loadNodePolicy(dir)).toThrow(PolicyError);
  });

  test("the start-up guard refuses root unless the policy opts in", () => {
    expect(elevationDecision(DEFAULT_POLICY, true)).toBe("refuse");
    expect(
      elevationDecision({ ...DEFAULT_POLICY, elevation: true }, true),
    ).toBe("run");
    expect(elevationDecision(DEFAULT_POLICY, false)).toBe("run");
  });
});

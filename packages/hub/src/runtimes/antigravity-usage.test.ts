import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_USAGE_STALE_FALLBACK_MS,
  ANTIGRAVITY_USAGE_TIMEOUT_MS,
  type AntigravityUsageRun,
  antigravityPlanUsage,
  antigravityWindows,
  cachedAntigravityUsage,
} from "./antigravity-usage.ts";
import { USAGE_READ_DEADLINE_MS } from "./usage.ts";

const WINDOW_NAME = /^[A-Za-z0-9][\w .-]{0,63}$/;

/** Live JSON captured from `antigravity usage --json`. */
const LIVE_USAGE = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.6486694812774658,
              reset_time: "2026-12-13T00:37:03Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.8972779512405396,
              reset_time: "2026-12-08T16:26:19Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.2693134546279907,
              reset_time: "2026-12-13T01:57:19Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

const dirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "boky-agy-usage-test-"));
  dirs.push(dir);
  return dir;
}

async function signedInHome(root: string): Promise<string> {
  const home = join(root, "home");
  const acpDir = join(home, "antigravity-acp");
  await mkdir(acpDir, { recursive: true, mode: 0o700 });
  await writeFile(join(acpDir, "acp_token.json"), '{"token":"opaque"}\n', {
    mode: 0o600,
  });
  return home;
}

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("antigravityWindows", () => {
  test("parses live-format JSON with 5-hour before weekly and omits epoch-0 reset times", () => {
    expect(antigravityWindows(LIVE_USAGE)).toEqual([
      {
        name: "Gemini 5-hour",
        usedPercent: 10,
        resetsAt: Date.parse("2026-12-08T16:26:19Z"),
      },
      {
        name: "Gemini Weekly",
        usedPercent: 35,
        resetsAt: Date.parse("2026-12-13T00:37:03Z"),
      },
      {
        name: "Claude and GPT 5-hour",
        usedPercent: 0,
      },
      {
        name: "Claude and GPT Weekly",
        usedPercent: 73,
        resetsAt: Date.parse("2026-12-13T01:57:19Z"),
      },
    ]);
  });

  test("clamps out-of-range fractions and drops invalid shapes or sentinel timestamps", () => {
    expect(
      antigravityWindows({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    window: "5h",
                    remaining_fraction: -0.4,
                    reset_time: "not-a-date",
                  },
                  {
                    window: "daily",
                    remaining_fraction: 1.5,
                    reset_time: "1970-01-01T12:00:00Z",
                  },
                  {
                    window: "monthly",
                    remaining_fraction: 0.25,
                    reset_time: "2026-12-31T00:00:00Z",
                  },
                  { window: "weekly", remaining_fraction: Number.NaN },
                  { window: "weekly", remaining_fraction: "0.5" },
                ],
              },
            ],
          },
        },
      }),
    ).toEqual([
      { name: "Gemini 5-hour", usedPercent: 100 },
      { name: "Gemini Daily", usedPercent: 0 },
      {
        name: "Gemini Monthly",
        usedPercent: 75,
        resetsAt: Date.parse("2026-12-31T00:00:00Z"),
      },
    ]);

    expect(antigravityWindows({ ...LIVE_USAGE, status: "ERROR" })).toEqual([]);
    expect(
      antigravityWindows({
        status: "SUCCESS",
        command: { name: "other", data: LIVE_USAGE.command.data },
      }),
    ).toEqual([]);
    expect(antigravityWindows(null)).toEqual([]);
    expect(antigravityWindows([LIVE_USAGE])).toEqual([]);
  });

  test("sanitizes weird group/window names, deduplicates collisions, and caps at 8 windows", () => {
    const groups = Array.from({ length: 5 }, (_, i) => ({
      name: `/// <script>${i}</script> & Co.`,
      buckets: [
        { window: "5h", remaining_fraction: 0.5 },
        { window: "weekly", remaining_fraction: 0.2 },
      ],
    }));
    groups.push({
      name: "Dup",
      buckets: [
        { window: "custom/win&1", remaining_fraction: 0.1 },
        { window: "custom/win&1", remaining_fraction: 0.9 },
      ],
    });
    const windows = antigravityWindows({
      status: "SUCCESS",
      command: { name: "usage", data: { groups } },
    });
    expect(windows).toHaveLength(8);
    for (const w of windows) {
      expect(WINDOW_NAME.test(w.name)).toBe(true);
    }

    const deduped = antigravityWindows({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Custom / Group & More",
              buckets: [
                { window: "foo/bar&baz", remaining_fraction: 0.25 },
                { window: "foo/bar&baz", remaining_fraction: 0.9 },
              ],
            },
          ],
        },
      },
    });
    expect(deduped).toEqual([
      { name: "Custom Group More foo bar baz", usedPercent: 75 },
    ]);
  });
});

describe("antigravityPlanUsage", () => {
  test("creates an isolated temp HOME symlinked to verified antigravity-acp, scrubs env, and cleans up temp dirs", async () => {
    const root = await tempDir();
    const home = await signedInHome(root);
    const acpReal = await realpath(join(home, "antigravity-acp"));
    let seenArgv: string[] = [];
    let seenEnv: Record<string, string> = {};
    let seenCwd: string | undefined;
    let seenCliLinkTarget: string | undefined;
    let seenTmpExists = false;

    const run: AntigravityUsageRun = async (argv, env, _timeoutMs, opts) => {
      seenArgv = argv;
      seenEnv = env;
      seenCwd = opts?.cwd;
      const cliLink = join(env.HOME ?? "", ".gemini", "antigravity-cli");
      const linkInfo = await lstat(cliLink);
      expect(linkInfo.isSymbolicLink()).toBe(true);
      await readlink(cliLink);
      seenCliLinkTarget = await realpath(cliLink);
      seenTmpExists = existsSync(env.TMPDIR ?? "");
      return { code: 0, stdout: JSON.stringify(LIVE_USAGE) };
    };

    const windows = await antigravityPlanUsage({
      path: "/srv/hub/runtimes/antigravity/antigravity",
      home,
      env: {
        PATH: "/usr/bin",
        GEMINI_API_KEY: "secret-gemini",
        GOOGLE_API_KEY: "secret-google",
        GOOGLE_CLOUD_PROJECT: "my-proj",
        BROWSER: "/bin/evil",
      },
      run,
    });

    expect(windows).toEqual(antigravityWindows(LIVE_USAGE));
    expect(seenArgv).toEqual([
      "/srv/hub/runtimes/antigravity/antigravity",
      "usage",
      "--json",
    ]);
    expect(seenCwd).toBe(seenEnv.HOME);
    expect(seenCliLinkTarget).toBe(acpReal);
    expect(seenTmpExists).toBe(true);
    expect(seenEnv.TMPDIR).toContain(join(acpReal, "tmp", "u-"));
    expect(seenEnv.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
    expect(seenEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
    expect(seenEnv.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
    expect(seenEnv.GEMINI_API_KEY).toBeUndefined();
    expect(seenEnv.GOOGLE_API_KEY).toBeUndefined();
    expect(seenEnv.GOOGLE_CLOUD_PROJECT).toBeUndefined();
    expect(seenEnv.BROWSER).toBeUndefined();

    // Per-call temp dirs are cleaned up, while the real antigravity-acp dir remains intact.
    expect(existsSync(seenEnv.HOME ?? "")).toBe(false);
    expect(existsSync(seenEnv.TMPDIR ?? "")).toBe(false);
    expect(existsSync(join(home, "antigravity-acp", "acp_token.json"))).toBe(
      true,
    );
  });

  test("returns null without spawning when signed out or sign-in file is empty", async () => {
    const root = await tempDir();
    const home = join(root, "home");
    await mkdir(join(home, "antigravity-acp"), { recursive: true });
    let called = 0;
    const run: AntigravityUsageRun = async () => {
      called++;
      return { code: 0, stdout: JSON.stringify(LIVE_USAGE) };
    };

    expect(
      await antigravityPlanUsage({ path: "/bin/agy", home, env: {}, run }),
    ).toBeNull();
    await writeFile(join(home, "antigravity-acp", "acp_token.json"), "");
    expect(
      await antigravityPlanUsage({ path: "/bin/agy", home, env: {}, run }),
    ).toBeNull();
    expect(called).toBe(0);
  });

  test("refuses symlinked home, antigravity-acp, sign-in file, or tmp dir without spawning", async () => {
    const root = await tempDir();
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(join(elsewhere, "secret"), '{"token":"stolen"}');
    let called = 0;
    const run: AntigravityUsageRun = async () => {
      called++;
      return { code: 0, stdout: JSON.stringify(LIVE_USAGE) };
    };

    // 1. Symlinked home
    const realHome = await signedInHome(root);
    const linkHome = join(root, "link-home");
    await symlink(realHome, linkHome);
    expect(
      await antigravityPlanUsage({
        path: "/bin/agy",
        home: linkHome,
        env: {},
        run,
      }),
    ).toBeNull();

    // 2. Symlinked antigravity-acp directory
    const home2 = join(root, "home2");
    await mkdir(home2);
    await symlink(
      join(realHome, "antigravity-acp"),
      join(home2, "antigravity-acp"),
    );
    expect(
      await antigravityPlanUsage({
        path: "/bin/agy",
        home: home2,
        env: {},
        run,
      }),
    ).toBeNull();

    // 3. Symlinked sign-in file
    const home3 = join(root, "home3");
    await mkdir(join(home3, "antigravity-acp"), { recursive: true });
    await symlink(
      join(elsewhere, "secret"),
      join(home3, "antigravity-acp", "acp_token.json"),
    );
    expect(
      await antigravityPlanUsage({
        path: "/bin/agy",
        home: home3,
        env: {},
        run,
      }),
    ).toBeNull();

    // 4. Symlinked antigravity-acp/tmp directory
    const home4 = await signedInHome(join(root, "sub"));
    await symlink(elsewhere, join(home4, "antigravity-acp", "tmp"));
    expect(
      await antigravityPlanUsage({
        path: "/bin/agy",
        home: home4,
        env: {},
        run,
      }),
    ).toBeNull();

    expect(called).toBe(0);
  });

  test("returns null and cleans up temp dirs on non-zero exit, invalid JSON, bad status, or thrown error", async () => {
    const root = await tempDir();
    const home = await signedInHome(root);
    const capturedHomes: string[] = [];
    const capturedTmps: string[] = [];

    const cases: AntigravityUsageRun[] = [
      async (_argv, env) => {
        capturedHomes.push(env.HOME ?? "");
        capturedTmps.push(env.TMPDIR ?? "");
        return { code: 1, stdout: JSON.stringify(LIVE_USAGE) };
      },
      async (_argv, env) => {
        capturedHomes.push(env.HOME ?? "");
        capturedTmps.push(env.TMPDIR ?? "");
        return { code: 0, stdout: "{not valid json" };
      },
      async (_argv, env) => {
        capturedHomes.push(env.HOME ?? "");
        capturedTmps.push(env.TMPDIR ?? "");
        return { code: 0, stdout: JSON.stringify({ status: "FAILED" }) };
      },
      async (_argv, env) => {
        capturedHomes.push(env.HOME ?? "");
        capturedTmps.push(env.TMPDIR ?? "");
        return null;
      },
      async (_argv, env) => {
        capturedHomes.push(env.HOME ?? "");
        capturedTmps.push(env.TMPDIR ?? "");
        throw new Error("spawn failure");
      },
    ];

    for (const run of cases) {
      expect(
        await antigravityPlanUsage({ path: "/bin/agy", home, env: {}, run }),
      ).toBeNull();
    }
    expect(capturedHomes).toHaveLength(cases.length);
    for (const dir of [...capturedHomes, ...capturedTmps]) {
      expect(dir).not.toBe("");
      expect(existsSync(dir)).toBe(false);
    }
  });

  test("kills a hanging real subprocess at timeout and cleans up temp dirs", async () => {
    const root = await tempDir();
    const home = await signedInHome(root);
    const bin = join(root, "agy-hang");
    const envMarker = join(root, "seen-home");
    await writeFile(
      bin,
      `#!/bin/sh\nprintf '%s' "$HOME" > "${envMarker}"\nsleep 10\n`,
    );
    await chmod(bin, 0o755);

    const started = performance.now();
    const res = await antigravityPlanUsage({
      path: bin,
      home,
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 100,
    });
    expect(res).toBeNull();
    expect(performance.now() - started).toBeLessThan(2_000);
    if (existsSync(envMarker)) {
      const usedHome = await Bun.file(envMarker).text();
      expect(existsSync(usedHome)).toBe(false);
    }
  });

  test("kills a real subprocess whose stdout exceeds the output limit", async () => {
    const root = await tempDir();
    const home = await signedInHome(root);
    const bin = join(root, "agy-flood");
    await writeFile(
      bin,
      "#!/bin/sh\ndd if=/dev/zero bs=1024 count=128 2>/dev/null | tr '\\0' 'a'\n",
    );
    await chmod(bin, 0o755);

    const res = await antigravityPlanUsage({
      path: bin,
      home,
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 2_000,
    });
    expect(res).toBeNull();
  });

  test("timeout stays under USAGE_READ_DEADLINE_MS and falls back to bounded cached usage on timeout only", async () => {
    expect(ANTIGRAVITY_USAGE_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(ANTIGRAVITY_USAGE_TIMEOUT_MS).toBeLessThan(USAGE_READ_DEADLINE_MS);

    const root = await tempDir();
    const home = await signedInHome(root);
    let clock = 1_000_000;

    // 1. Successful read populates the cache for this profile root.
    const fresh = await antigravityPlanUsage({
      path: "/bin/agy",
      home,
      env: {},
      now: () => clock,
      run: async () => ({ code: 0, stdout: JSON.stringify(LIVE_USAGE) }),
    });
    expect(fresh).toEqual(antigravityWindows(LIVE_USAGE));

    // 2. Subsequent timeout (`null`) within TTL returns cached usage instead of failing.
    clock += 60_000;
    const fallback = await antigravityPlanUsage({
      path: "/bin/agy",
      home,
      env: {},
      now: () => clock,
      run: async () => null,
    });
    expect(fallback).toEqual(antigravityWindows(LIVE_USAGE));
    expect(fallback).not.toBe(fresh);

    // 3. Explicit non-zero exit still returns null (never masks real CLI errors).
    const failed = await antigravityPlanUsage({
      path: "/bin/agy",
      home,
      env: {},
      now: () => clock,
      run: async () => ({ code: 1, stdout: "" }),
    });
    expect(failed).toBeNull();

    // 4. Past the stale fallback TTL, a timeout returns null again.
    clock += ANTIGRAVITY_USAGE_STALE_FALLBACK_MS + 1;
    const expired = await antigravityPlanUsage({
      path: "/bin/agy",
      home,
      env: {},
      now: () => clock,
      run: async () => null,
    });
    expect(expired).toBeNull();

    // 5. Repopulate cache, then sign out -> returns null and clears cached usage.
    const refreshed = await antigravityPlanUsage({
      path: "/bin/agy",
      home,
      env: {},
      now: () => clock,
      run: async () => ({ code: 0, stdout: JSON.stringify(LIVE_USAGE) }),
    });
    expect(refreshed).toEqual(antigravityWindows(LIVE_USAGE));
    await rm(join(home, "antigravity-acp", "acp_token.json"));
    expect(
      await antigravityPlanUsage({
        path: "/bin/agy",
        home,
        env: {},
        now: () => clock,
        run: async () => null,
      }),
    ).toBeNull();
  });

  test("stdout overflow kills child cleanly without falling back to stale cache and removes u-* temp dir", async () => {
    const home = await signedInHome(await tempDir());
    const binDir = await tempDir();
    const spamScript = join(binDir, "agy-spam");
    await writeFile(
      spamScript,
      `#!/bin/sh
# Write > 64 KiB to stdout immediately to trigger OUTPUT_LIMIT overflow.
head -c 262144 /dev/zero | tr '\0' 'x'
`,
    );
    await chmod(spamScript, 0o755);

    let clock = 5_000_000;
    const primed = await antigravityPlanUsage({
      path: spamScript,
      home,
      env: {},
      now: () => clock,
      run: async () => ({ code: 0, stdout: JSON.stringify(LIVE_USAGE) }),
    });
    expect(primed).toEqual(antigravityWindows(LIVE_USAGE));
    expect(
      await cachedAntigravityUsage(home, { now: () => clock + 1_000 }),
    ).toEqual(antigravityWindows(LIVE_USAGE));

    // Real subprocess stdout overflow must return null (NOT stale cached windows).
    clock += 1_000;
    const overflowed = await antigravityPlanUsage({
      path: spamScript,
      home,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      now: () => clock,
      timeoutMs: 2_000,
    });
    expect(overflowed).toBeNull();

    // And no leaked u-* dirs remain under antigravity-acp/tmp.
    const tmpRoot = join(home, "antigravity-acp", "tmp");
    const { readdir } = await import("node:fs/promises");
    const remaining = await readdir(tmpRoot).catch(() => []);
    expect(remaining.filter((n) => n.startsWith("u-"))).toEqual([]);
  });
});

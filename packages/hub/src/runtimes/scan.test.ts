import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessView } from "@bokybot/protocol";
import { fakeCodex } from "../../testing/runtimes/fake-codex.ts";
import type { ClaudeAuthMode } from "./claude-code.ts";
import { codexHome } from "./codex.ts";
import { createRuntimeManager, unlockTree } from "./manager.ts";
import {
  type HarnessScanOptions,
  harnessScanner,
  harnessWhich,
  run,
} from "./scan.ts";

const cleanup: string[] = [];
afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await unlockTree(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "df47-"));
  cleanup.push(root);
  const dirs = {
    root,
    bin: join(root, "bin"),
    home: join(root, "home"),
    system: join(root, "system"),
    managed: join(root, "managed"),
    data: join(root, "data"),
  };
  for (const d of [dirs.bin, join(dirs.home, ".local/bin"), dirs.system])
    await mkdir(d, { recursive: true });
  await mkdir(dirs.managed, { recursive: true });
  /** A fake CLI: `body` is a POSIX `case "$1"` arm list; it can only use shell builtins. */
  const fake = async (dir: string, name: string, body: string) => {
    const path = join(dir, name);
    await writeFile(path, `#!/bin/sh\ncase "$1" in\n${body}\nesac\n`);
    await chmod(path, 0o755);
    return path;
  };
  const claude = (version: string, status: string, code = 0) =>
    `--version) echo "${version} (Claude Code)";;
auth) export -p > "${root}/auth-env"; echo '${status}'; exit ${code};;`;
  const scanner = (overrides: Partial<HarnessScanOptions> = {}) =>
    harnessScanner({
      dataDir: dirs.data,
      env: {
        PATH: dirs.bin,
        HOME: dirs.home,
        BOKY_TOKEN: "hub-secret",
        ANTHROPIC_API_KEY: "sk-stray",
      },
      managed: async () => null,
      claudeAuth: (): ClaudeAuthMode => ({ mode: "subscription" }),
      systemDirs: [dirs.system],
      timeoutMs: 2000,
      ...overrides,
    });
  const scan = (overrides: Partial<HarnessScanOptions> = {}) =>
    scanner(overrides).scan();
  const authEnv = () => readFile(join(root, "auth-env"), "utf8");
  return { dirs, fake, claude, scanner, scan, authEnv };
}

const byId = (list: HarnessView[], id: HarnessView["id"]) => {
  const found = list.find((h) => h.id === id);
  if (!found) throw new Error(`no ${id} row`);
  return found;
};
const SIGNED_IN =
  '{"loggedIn":true,"authMethod":"claude.ai","email":"Owner@Example.com"}';
const SIGNED_OUT = '{"loggedIn":false,"authMethod":"none"}';

// The official launcher uses musl on Linux (including glibc hosts), not gnu.
const platform = process.platform === "android" ? "linux" : process.platform;
const cpu = new Map([
  ["x64", "x86_64"],
  ["arm64", "aarch64"],
]).get(process.arch);
const target = new Map([
  ["linux", `${cpu}-unknown-linux-musl`],
  ["darwin", `${cpu}-apple-darwin`],
  ["win32", `${cpu}-pc-windows-msvc`],
]).get(platform);

async function npmCodex() {
  const { dirs } = await setup();
  const nm = join(dirs.root, "install/global/node_modules");
  const pkg = join(nm, "@openai/codex");
  const launcher = join(pkg, "bin/codex.js");
  await mkdir(join(pkg, "bin"), { recursive: true });
  await writeFile(launcher, "#!/usr/bin/env node\n");
  await chmod(launcher, 0o755);
  const link = join(dirs.bin, "codex");
  await symlink(
    "../install/global/node_modules/@openai/codex/bin/codex.js",
    link,
  );
  const native = async (nested: boolean) => {
    const path = join(
      nested ? join(pkg, "node_modules") : nm,
      `@openai/codex-${platform}-${process.arch}`,
      "vendor",
      target ?? "unsupported",
      "bin",
      process.platform === "win32" ? "codex.exe" : "codex",
    );
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "native fixture");
    await chmod(path, 0o755);
    return path;
  };
  const which = (bin = "codex") =>
    harnessWhich(bin, { PATH: dirs.bin, HOME: dirs.home }, []);
  return { dirs, launcher, link, native, which };
}

describe("the Codex npm launcher resolves to the executable the sandbox must read", () => {
  for (const nested of [false, true]) {
    test.skipIf(!cpu || !target)(
      `the ${nested ? "nested" : "sibling"} native package replaces the npm launcher`,
      async () => {
        const h = await npmCodex();
        const binary = await h.native(nested);
        expect(h.which()).toBe(binary);
      },
    );
  }

  test.skipIf(!cpu || !target)(
    "a nested native package takes precedence over a sibling, as in the launcher",
    async () => {
      const h = await npmCodex();
      await h.native(false);
      const nested = await h.native(true);
      expect(h.which()).toBe(nested);
    },
  );

  test("a missing native package leaves the launcher unchanged for the fail-closed probe", async () => {
    const h = await npmCodex();
    expect(h.which()).toBe(h.link);
  });

  test.skipIf(!cpu || !target)(
    "a non-executable file or directory cannot replace the launcher",
    async () => {
      const h = await npmCodex();
      const binary = await h.native(false);
      await chmod(binary, 0o644);
      expect(h.which()).toBe(h.link);
      await rm(binary);
      await mkdir(binary, { mode: 0o755 });
      expect(h.which()).toBe(h.link);
    },
  );

  test.skipIf(!cpu || !target)(
    "other CLI names and launcher-looking paths are left unchanged",
    async () => {
      const h = await npmCodex();
      await h.native(false);
      const other = join(h.dirs.bin, "claude");
      await symlink(h.launcher, other);
      expect(h.which("claude")).toBe(other);
      await rm(h.link);
      const unofficial = join(h.dirs.root, "other/codex/bin/codex.js");
      await mkdir(join(unofficial, ".."), { recursive: true });
      await writeFile(unofficial, "#!/usr/bin/env node\n", { mode: 0o755 });
      await symlink(unofficial, h.link);
      expect(h.which()).toBe(h.link);
    },
  );

  test("a native executable and a native symlink in ~/.local/bin keep their original paths", async () => {
    const h = await npmCodex();
    await rm(h.link);
    await writeFile(h.link, "native fixture", { mode: 0o755 });
    expect(h.which()).toBe(h.link);
    const binary = join(h.dirs.root, "native-codex");
    await writeFile(binary, "native fixture", { mode: 0o755 });
    await rm(h.link);
    const local = join(h.dirs.home, ".local/bin/codex");
    await symlink(binary, local);
    expect(h.which()).toBe(local);
  });
});

test("one row per harness; one found on PATH, ~/.local/bin or a system dir is a system copy with its version, the rest are none", async () => {
  const { dirs, fake, scan } = await setup();
  await fake(dirs.bin, "codex", `--version) echo "codex-cli 0.50.0";;`);
  await fake(
    join(dirs.home, ".local/bin"),
    "opencode",
    `--version) echo 1.2.3;;`,
  );
  await fake(dirs.system, "gemini", `--version) echo 0.11.0;;`);
  const list = await scan();
  expect(list.map((h) => h.id)).toEqual([
    "claude-code",
    "codex",
    "grok",
    "antigravity",
    "opencode",
    "gemini",
    "pi",
    "commandcode",
  ]);
  expect(byId(list, "codex")).toMatchObject({
    found: "system",
    path: join(dirs.bin, "codex"),
    version: "0.50.0",
  });
  expect(byId(list, "opencode")).toMatchObject({
    found: "system",
    path: join(dirs.home, ".local/bin/opencode"),
    version: "1.2.3",
  });
  expect(byId(list, "gemini")).toMatchObject({
    found: "system",
    version: "0.11.0",
  });
  expect(byId(list, "claude-code")).toEqual({
    id: "claude-code",
    found: "none",
    tooOld: false,
    signIn: "unknown",
    adapter: "ready",
    mode: "subscription",
  });
  expect(byId(list, "pi")).toMatchObject({ found: "none" });
  expect(byId(list, "pi").path).toBeUndefined();
});

test("OB-46: an OpenCode installed by its own script, in ~/.opencode/bin and not on the Hub's PATH, is found; another CLI there is not", async () => {
  const { dirs, fake, scan } = await setup();
  const installed = join(dirs.home, ".opencode", "bin");
  await mkdir(installed, { recursive: true });
  await fake(installed, "opencode", `--version) echo 2.2.6;;`);
  await fake(installed, "codex", `--version) echo "codex-cli 0.50.0";;`);
  const list = await scan();
  expect(byId(list, "opencode")).toMatchObject({
    found: "system",
    path: join(installed, "opencode"),
    version: "2.2.6",
  });
  expect(byId(list, "codex")).toMatchObject({ found: "none" });
  // PATH still wins over the installer's folder.
  await fake(dirs.bin, "opencode", `--version) echo 2.3.0;;`);
  expect(byId(await scan(), "opencode")).toMatchObject({
    path: join(dirs.bin, "opencode"),
    version: "2.3.0",
  });
});

test("a Claude Code below the adapter's minimum is flagged too old and never asked about its sign-in", async () => {
  const { dirs, fake, claude, scan, authEnv } = await setup();
  await fake(dirs.bin, "claude", claude("2.1.100", SIGNED_IN));
  expect(byId(await scan(), "claude-code")).toMatchObject({
    found: "system",
    version: "2.1.100",
    tooOld: true,
    signIn: "unknown",
  });
  await expect(authEnv()).rejects.toThrow();
});

test("the DF-33 managed copy wins over one on PATH, and its verified version is used", async () => {
  const { dirs, fake, claude, scan } = await setup();
  await fake(dirs.bin, "claude", claude("2.1.100", SIGNED_IN));
  const managed = await fake(
    dirs.managed,
    "claude",
    claude("9.9.9", SIGNED_IN),
  );
  const seen: string[] = [];
  const row = byId(
    await scan({
      managed: async (id) => {
        seen.push(id);
        return id === "claude-code"
          ? { path: managed, version: "2.1.300" }
          : null;
      },
    }),
    "claude-code",
  );
  expect(row).toMatchObject({
    found: "managed",
    path: managed,
    version: "2.1.300",
    tooOld: false,
    signIn: "signed-in",
  });
  expect(seen.sort()).toEqual([
    "antigravity",
    "claude-code",
    "codex",
    "commandcode",
    "grok",
    "opencode",
  ]);
});

test("a managed check that hangs is cut off at the scan's bound, so the scan answers before the RPC deadline", async () => {
  const { scan } = await setup();
  const started = Date.now();
  const rows = await scan({
    timeoutMs: 200,
    // Honours only the signal it is given, like the manager's `--version` probe.
    managed: (_id, signal) =>
      new Promise((resolve) =>
        signal?.addEventListener("abort", () => resolve(null)),
      ),
  });
  expect(Date.now() - started).toBeLessThan(2000);
  expect(byId(rows, "claude-code").found).toBe("none");
});

test("signed in reports the account and mode, checked in the Hub's own config dir with no Hub or Anthropic secret in the env", async () => {
  const { dirs, fake, claude, scan, authEnv } = await setup();
  await fake(dirs.bin, "claude", claude("2.1.300", SIGNED_IN));
  expect(byId(await scan(), "claude-code")).toEqual({
    id: "claude-code",
    found: "system",
    path: join(dirs.bin, "claude"),
    version: "2.1.300",
    tooOld: false,
    signIn: "signed-in",
    account: "Owner@Example.com",
    mode: "subscription",
    adapter: "ready",
  });
  const env = await authEnv();
  expect(env).toContain(join(dirs.data, "runtimes/claude-code/home"));
  expect(env).toContain("DISABLE_AUTOUPDATER");
  expect(env).not.toContain("hub-secret");
  expect(env).not.toContain("sk-stray");
  expect(env).not.toContain(`HOME='${dirs.home}'`);
});

test("signed out is reported from the CLI's JSON even though it exits non-zero", async () => {
  const { dirs, fake, claude, scan } = await setup();
  await fake(dirs.bin, "claude", claude("2.1.300", SIGNED_OUT, 1));
  const row = byId(await scan(), "claude-code");
  expect(row.signIn).toBe("signed-out");
  expect(row.account).toBeUndefined();
});

test("an account on the deny list (acct2) is reported refused, whatever its case", async () => {
  const { dirs, fake, claude, scan } = await setup();
  await fake(dirs.bin, "claude", claude("2.1.300", SIGNED_IN));
  expect(
    byId(await scan({ denyAccounts: ["owner@example.COM"] }), "claude-code"),
  ).toMatchObject({ signIn: "refused", account: "Owner@Example.com" });
});

test("unparseable status output is unknown, never signed in", async () => {
  const { dirs, fake, claude, scan } = await setup();
  await fake(dirs.bin, "claude", claude("2.1.300", "Logged in as someone"));
  expect(byId(await scan(), "claude-code").signIn).toBe("unknown");
});

test("API-key mode reports whether the vault holds a key without running the CLI's status check", async () => {
  const { dirs, fake, claude, scan, authEnv } = await setup();
  await fake(dirs.bin, "claude", claude("2.1.300", SIGNED_OUT, 1));
  expect(
    byId(
      await scan({
        claudeAuth: () => ({ mode: "api-key", apiKey: "sk-vault" }),
      }),
      "claude-code",
    ),
  ).toMatchObject({ signIn: "signed-in", mode: "api-key" });
  expect(
    byId(
      await scan({ claudeAuth: () => ({ mode: "api-key" }) }),
      "claude-code",
    ),
  ).toMatchObject({ signIn: "signed-out", mode: "api-key" });
  await expect(authEnv()).rejects.toThrow();
});

test("Gemini is coming soon and Pi unsupported, never asked to sign in; OpenCode is ready with no sign-in (OB-12)", async () => {
  const { dirs, fake, scan } = await setup();
  const status = `auth|login) export -p > "${dirs.root}/auth-env"; echo '${SIGNED_IN}';;`;
  for (const name of ["opencode", "gemini", "pi"])
    await fake(dirs.bin, name, `--version) echo 0.1.0;;\n${status}`);
  const list = await scan();
  expect(byId(list, "gemini")).toMatchObject({
    found: "system",
    version: "0.1.0",
    adapter: "coming-soon",
    signIn: "unknown",
    tooOld: false,
  });
  // OB-12: OpenCode's free models need no account, and its CLI is never asked.
  expect(byId(list, "opencode")).toMatchObject({
    found: "system",
    version: "0.1.0",
    adapter: "ready",
    signIn: "signed-in",
  });
  expect(byId(list, "pi")).toMatchObject({
    found: "system",
    adapter: "unsupported",
    signIn: "unknown",
  });
  for (const row of list.filter(
    (h) => h.id !== "claude-code" && h.id !== "codex",
  ))
    expect(row.mode).toBeUndefined();
  await expect(readFile(join(dirs.root, "auth-env"))).rejects.toThrow();
});

test("Command Code is signed in as `commandcode status` says, asked in the account's own home (OB-29)", async () => {
  const { dirs, fake, scan } = await setup();
  await fake(
    dirs.bin,
    "commandcode",
    `--version) echo 1.100.0;;\nstatus) echo "HOME=$HOME" > "${dirs.root}/cc-env"; echo "✔ Authenticated as alex-example";;`,
  );
  expect(byId(await scan(), "commandcode")).toMatchObject({
    found: "system",
    version: "1.100.0",
    tooOld: false,
    adapter: "ready",
    signIn: "signed-in",
  });
  // Never the user's own ~/.commandcode: the account home under the data dir.
  const env = await readFile(join(dirs.root, "cc-env"), "utf8");
  expect(env).toContain("/runtimes/commandcode/home");
  await fake(
    dirs.bin,
    "commandcode",
    `--version) echo 1.100.0;;\nstatus) echo "Not authenticated";;`,
  );
  expect(byId(await scan(), "commandcode").signIn).toBe("signed-out");
  await fake(
    dirs.bin,
    "commandcode",
    `--version) echo 1.100.0;;\nstatus) printf "✔ Authenticated\\n  Provider: Command Code\\n";;`,
  );
  expect(byId(await scan(), "commandcode").signIn).toBe("signed-in");
  await fake(
    dirs.bin,
    "commandcode",
    `--version) echo 1.100.0;;\nstatus) printf "\\nRun cmd login to authenticate.\\n"; exit 1;;`,
  );
  expect(byId(await scan(), "commandcode").signIn).toBe("signed-out");
});

test("Command Code below 1.96.0 is flagged too old with unknown signIn and skips `status`", async () => {
  const { dirs, fake, scan } = await setup();
  const statusRan = join(dirs.root, "cc-old-status");
  await fake(
    dirs.bin,
    "commandcode",
    `--version) echo 1.95.0;;\nstatus) echo ran > "${statusRan}"; echo "✔ Authenticated as alex-example";;`,
  );
  const rows = await scan({
    accounts: (id) =>
      id === "commandcode"
        ? [
            {
              id: "default",
              runtimeId: id,
              label: "",
              ownerUserId: null,
              email: null,
              createdAt: 1,
            },
          ]
        : [],
  });
  expect(byId(rows, "commandcode")).toMatchObject({
    found: "system",
    version: "1.95.0",
    tooOld: true,
    signIn: "unknown",
    adapter: "ready",
    accounts: [
      {
        id: "default",
        ready: false,
        reason: "Too old: update the Hub image or Command Code CLI",
      },
    ],
  });
  await expect(readFile(statusRan, "utf8")).rejects.toThrow();
});

test("a CLI that hangs on --version is killed at the timeout and reported found with no version", async () => {
  const { dirs, fake, scan } = await setup();
  await fake(dirs.bin, "claude", `--version) while :; do :; done;;`);
  const started = performance.now();
  const row = byId(await scan({ timeoutMs: 200 }), "claude-code");
  expect(performance.now() - started).toBeLessThan(3000);
  expect(row).toMatchObject({
    found: "system",
    signIn: "unknown",
    tooOld: false,
  });
  expect(row.version).toBeUndefined();
});

test("a Claude Code found only in ~/.local/bin is both what the scan reports and what the runtime runs (PR-355)", async () => {
  const { dirs, fake, claude, scan } = await setup();
  const path = await fake(
    join(dirs.home, ".local/bin"),
    "claude",
    claude("2.1.29", SIGNED_IN),
  );
  expect(byId(await scan(), "claude-code")).toMatchObject({
    found: "system",
    path,
  });
  const manager = createRuntimeManager({
    dataDir: dirs.data,
    env: { PATH: dirs.bin, HOME: dirs.home },
  });
  try {
    expect(await manager.detect("claude-code")).toEqual({
      status: "system",
      path,
      version: "2.1.29",
    });
  } finally {
    manager.close();
  }
});

describe("DF-36: Codex is a ready brain in the scan", () => {
  const CODEX = `--version) echo "codex-cli 0.164.0";;`;

  test("a Codex below the pinned minimum shows as too old and is never asked to sign in", async () => {
    const { dirs, fake, scan } = await setup();
    await fake(dirs.bin, "codex", `--version) echo "codex-cli 0.50.0";;`);
    const codex = fakeCodex({ account: { type: "chatgpt", email: "o@x.io" } });
    expect(
      byId(await scan({ codexSpawn: codex.spawn }), "codex"),
    ).toMatchObject({
      found: "system",
      version: "0.50.0",
      tooOld: true,
      adapter: "ready",
      signIn: "unknown",
      mode: "subscription",
    });
    expect(codex.spawned).toEqual([]);
  });

  test("signed in with ChatGPT in the Hub's own CODEX_HOME: the email only, and no OpenAI key or Hub secret reaches the check", async () => {
    const { dirs, fake, scan } = await setup();
    await fake(dirs.bin, "codex", CODEX);
    const codex = fakeCodex({
      account: { type: "chatgpt", email: "Owner@Example.com" },
    });
    const row = byId(
      await scan({
        codexSpawn: codex.spawn,
        env: {
          PATH: dirs.bin,
          HOME: dirs.home,
          BOKY_TOKEN: "hub-secret",
          OPENAI_API_KEY: "sk-stray",
        },
      }),
      "codex",
    );
    expect(row).toEqual({
      id: "codex",
      found: "system",
      path: join(dirs.bin, "codex"),
      version: "0.164.0",
      tooOld: false,
      signIn: "signed-in",
      account: "Owner@Example.com",
      adapter: "ready",
      mode: "subscription",
    });
    const [child] = codex.spawned;
    expect(child?.env.CODEX_HOME).toBe(codexHome(dirs.data));
    expect(child?.env.HOME).toBe(codexHome(dirs.data));
    expect(JSON.stringify(child?.env)).not.toContain("sk-stray");
    expect(JSON.stringify(child?.env)).not.toContain("hub-secret");
    expect(codex.killed()).toBe(1);
  });

  test("no login, or an API-key login in Subscription mode, is signed out", async () => {
    const { dirs, fake, scan } = await setup();
    await fake(dirs.bin, "codex", CODEX);
    for (const account of [null, { type: "apiKey" }])
      expect(
        byId(await scan({ codexSpawn: fakeCodex({ account }).spawn }), "codex")
          .signIn,
      ).toBe("signed-out");
  });

  test("an account on the deny list (the work account) is refused", async () => {
    const { dirs, fake, scan } = await setup();
    await fake(dirs.bin, "codex", CODEX);
    const codex = fakeCodex({
      account: { type: "chatgpt", email: "Work@Corp.example" },
    });
    expect(
      byId(
        await scan({
          codexSpawn: codex.spawn,
          denyAccounts: ["work@corp.example"],
        }),
        "codex",
      ),
    ).toMatchObject({ signIn: "refused", account: "Work@Corp.example" });
  });

  test("API-key mode is signed in only when the vault holds the key, and starts no app-server", async () => {
    const { dirs, fake, scan } = await setup();
    await fake(dirs.bin, "codex", CODEX);
    const codex = fakeCodex({ account: null });
    const row = (apiKey?: string) =>
      scan({
        codexSpawn: codex.spawn,
        codexAuth: () => ({ mode: "api-key", ...(apiKey ? { apiKey } : {}) }),
      }).then((l) => byId(l, "codex"));
    expect(await row()).toMatchObject({
      signIn: "signed-out",
      mode: "api-key",
    });
    expect(await row("sk-vault")).toMatchObject({
      signIn: "signed-in",
      mode: "api-key",
    });
    expect(codex.spawned).toEqual([]);
  });

  test("the managed copy wins over a system one", async () => {
    const { dirs, fake, scan } = await setup();
    await fake(dirs.bin, "codex", `--version) echo "codex-cli 0.163.0";;`);
    const managed = await fake(dirs.managed, "codex", CODEX);
    const codex = fakeCodex({ account: { type: "chatgpt", email: "o@x.io" } });
    expect(
      byId(
        await scan({
          codexSpawn: codex.spawn,
          managed: async (id) =>
            id === "codex" ? { path: managed, version: "0.164.0" } : null,
        }),
        "codex",
      ),
    ).toMatchObject({ found: "managed", path: managed, version: "0.164.0" });
    expect(codex.spawned[0]?.argv[0]).toBe(managed);
  });
});

describe("OB-58: the scan is cached briefly, so a picker reopened is not another scan", () => {
  /** One managed probe per managed harness; the count is the number of real scans. */
  const probes = () => {
    const seen = { runs: 0 };
    return {
      seen,
      managed: async () => {
        seen.runs++;
        return null;
      },
    };
  };

  test("a second scan inside the TTL answers from the cache and starts no CLI", async () => {
    const { scanner } = await setup();
    const probe = probes();
    const s = scanner({ managed: probe.managed });
    expect(await s.scan()).toHaveLength(8);
    expect(probe.seen.runs).toBe(6);
    expect(await s.scan()).toHaveLength(8);
    expect(probe.seen.runs).toBe(6);
  });

  test("the TTL ending and invalidate() both make the next scan run again", async () => {
    const { scanner } = await setup();
    const probe = probes();
    const clock = { t: 1000 };
    const s = scanner({
      managed: probe.managed,
      now: () => clock.t,
      ttlMs: 30_000,
    });
    await s.scan();
    await s.scan();
    expect(probe.seen.runs).toBe(6);
    clock.t += 30_001;
    await s.scan();
    expect(probe.seen.runs).toBe(12);
    await s.scan();
    expect(probe.seen.runs).toBe(12);
    s.invalidate();
    await s.scan();
    expect(probe.seen.runs).toBe(18);
  });

  test("two scans started at once share one run", async () => {
    const { scanner } = await setup();
    const probe = probes();
    const s = scanner({ managed: probe.managed });
    const [first, second] = await Promise.all([s.scan(), s.scan()]);
    expect(first).toEqual(second);
    expect(probe.seen.runs).toBe(6);
  });

  test("`fresh: true` rescans while the cache is still warm", async () => {
    const { scanner } = await setup();
    const probe = probes();
    const s = scanner({ managed: probe.managed });
    await s.scan();
    expect(probe.seen.runs).toBe(6);
    await s.scan({ fresh: true });
    expect(probe.seen.runs).toBe(12);
  });

  test("the account status side effect runs on a real scan, not on a cache hit", async () => {
    const { scanner } = await setup();
    let statuses = 0;
    const s = scanner({
      accounts: (id) =>
        id === "claude-code"
          ? [
              {
                id: "default",
                runtimeId: id,
                label: "",
                ownerUserId: null,
                email: null,
                createdAt: 0,
              },
            ]
          : [],
      accountStatus: () => {
        statuses++;
      },
    });
    await s.scan();
    expect(statuses).toBe(1);
    await s.scan();
    expect(statuses).toBe(1);
    s.invalidate();
    await s.scan();
    expect(statuses).toBe(2);
  });
});

test("a cancelled CLI run kills its child instead of leaving it behind", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = run(["sh", "-c", "sleep 30"], {}, 60_000, {
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 50);
  expect(await pending).toBeNull();
  expect(Date.now() - started).toBeLessThan(5000);
});

describe("OB-99: Antigravity CLI scan support", () => {
  test("never offers an agy or antigravity on PATH, even one printing the pinned version (it can't be checked against the pin)", async () => {
    const { dirs, fake, scan } = await setup();
    await fake(dirs.bin, "agy", `--version) echo 1.5.14-123;;`);
    await fake(dirs.bin, "antigravity", `--version) echo 1.5.14;;`);
    await fake(dirs.system, "agy", `--version) echo garbage;;`);
    const row = byId(await scan(), "antigravity");
    expect(row).toMatchObject({ found: "none", tooOld: false });
    expect(row?.path).toBeUndefined();
  });

  test("offers only the verified managed copy, flags one under 1.5.12 as too old, and sees a sign-in file by its presence alone", async () => {
    const { dirs, fake, scan } = await setup();
    // A system copy beside it must never win over, or stand in for, the managed one.
    await fake(dirs.bin, "agy", `--version) echo 1.5.14;;`);
    const managed = await fake(dirs.managed, "agy", `--version) echo 1.5.14;;`);
    const pinned = (version: string) => ({
      managed: async (id: string) =>
        id === "antigravity" ? { path: managed, version } : null,
    });
    expect(byId(await scan(pinned("1.5.11")), "antigravity")).toMatchObject({
      found: "managed",
      version: "1.5.11",
      tooOld: true,
    });
    expect(byId(await scan(pinned("1.5.14")), "antigravity")).toMatchObject({
      found: "managed",
      path: managed,
      version: "1.5.14",
      tooOld: false,
      signIn: "signed-out",
      adapter: "ready",
    });

    const tokenDir = join(
      dirs.data,
      "runtimes/antigravity/home/antigravity-acp",
    );
    await mkdir(tokenDir, { recursive: true });
    await writeFile(
      join(tokenDir, "antigravity-oauth-token"),
      "opaque: the Hub never opens this file",
    );
    expect(byId(await scan(pinned("1.5.14")), "antigravity")).toMatchObject({
      found: "managed",
      signIn: "signed-in",
    });
  });
});

test("allowSwarm option emits allowSwarm: true on RuntimeAccountView only when enabled", async () => {
  const { dirs, fake, claude, scan } = await setup();
  await fake(dirs.bin, "claude", claude("2.1.300", SIGNED_IN));
  const rows = await scan({
    accounts: (id) =>
      id === "claude-code"
        ? [
            {
              id: "default",
              runtimeId: id,
              label: "Personal",
              ownerUserId: null,
              email: null,
              createdAt: 1,
            },
            {
              id: "a-work",
              runtimeId: id,
              label: "Work",
              ownerUserId: null,
              email: null,
              createdAt: 2,
            },
          ]
        : [],
    allowSwarm: (id, accountId) =>
      id === "claude-code" && accountId === "a-work",
  });
  const claudeAccounts = byId(rows, "claude-code").accounts ?? [];
  const personal = claudeAccounts.find((a) => a.id === "default");
  const work = claudeAccounts.find((a) => a.id === "a-work");
  expect(personal).toBeDefined();
  expect(personal).not.toHaveProperty("allowSwarm");
  expect(work?.allowSwarm).toBe(true);
});

test("Linux scan surfaces a clear bubblewrap (bwrap) hint on claude-code accounts when bwrap is missing", async () => {
  const { dirs, fake, claude, scan } = await setup();
  await fake(dirs.bin, "claude", claude("2.1.300", SIGNED_IN));
  const accounts = (id: string) =>
    id === "claude-code"
      ? [
          {
            id: "default",
            runtimeId: "claude-code" as const,
            label: "Personal",
            ownerUserId: null,
            email: null,
            createdAt: 1,
          },
        ]
      : [];

  const missingOnLinux = byId(
    await scan({
      accounts,
      platform: "linux",
      bwrap: async () => undefined,
    }),
    "claude-code",
  );
  expect(missingOnLinux.accounts?.[0]?.ready).toBe(false);
  expect(missingOnLinux.accounts?.[0]?.reason).toContain("bubblewrap (bwrap)");
  expect(missingOnLinux.accounts?.[0]?.reason).toContain(
    "sudo apt install bubblewrap",
  );

  const presentOnLinux = byId(
    await scan({
      accounts,
      platform: "linux",
      bwrap: async () => "/usr/bin/bwrap",
    }),
    "claude-code",
  );
  expect(presentOnLinux.accounts?.[0]?.ready).toBe(true);
  expect(presentOnLinux.accounts?.[0]?.reason).toBeUndefined();

  const missingOnMac = byId(
    await scan({
      accounts,
      platform: "darwin",
      bwrap: async () => undefined,
    }),
    "claude-code",
  );
  expect(missingOnMac.accounts?.[0]?.ready).toBe(true);
  expect(missingOnMac.accounts?.[0]?.reason).toBeUndefined();
});

import { afterEach, describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotId, ConversationId } from "@bokybot/protocol";
import { createAccountHome } from "./account-home.ts";
import { fakeAcpAgent } from "./acp.fake.ts";
import {
  GROK_ASK_ALL,
  GROK_NO_CREDITS,
  type GrokRuntimeOptions,
  grokOutOfCredits,
  grokRuntime,
  trustRulesFolders,
  verifyPooledGrok,
} from "./grok.ts";
import { RuntimeRefused, type SessionSpec } from "./types.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(over: Partial<GrokRuntimeOptions> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "ob11-"));
  dirs.push(dataDir);
  const agent = fakeAcpAgent({});
  const runtime = grokRuntime({
    dataDir,
    env: { PATH: "/usr/bin" },
    detect: async () => ({ status: "system", path: "/opt/grok/bin/grok" }),
    accountExists: (id) => id === "default" || id === "work",
    enabled: () => true,
    ownerOnly: () => true,
    logger: { warn() {} },
    acp: { spawn: agent.spawn, bwrap: async () => "/usr/bin/bwrap" },
    ...over,
  });
  return { dataDir, agent, runtime };
}

const spec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
  botId: "bot_1" as BotId,
  conversationId: "conv_1" as ConversationId,
  cwd: "/srv/bots/grok",
  roots: ["/srv/bots/grok"],
  sandbox: { writableRoots: ["/srv/bots/grok"], deny: [] },
  instructions: "",
  ownerOnly: true,
  mcp: {
    listTools: () => [],
    callTool: async () => ({ content: [] }),
    stdio: () => ({ command: "/hub/boky-mcp", args: [], env: {} }),
    close() {},
  },
  approve: async () => "allow",
  ...over,
});

describe("OB-11: Grok as a brain", () => {
  test("a session starts `grok agent stdio` in bubblewrap with the account's own home, never the user's", async () => {
    const h = await setup();
    // A second account's home exists once the owner adds it (`createAccountHome`).
    await createAccountHome(h.dataDir, "grok", "work");
    await (await h.runtime.openSession(spec({ accountId: "work" }))).close();
    const home = join(h.dataDir, "runtimes/grok/accounts/work/home");
    const [spawned] = h.agent.spawned;
    expect(spawned?.path).toBe("/usr/bin/bwrap");
    const argv = spawned?.args ?? [];
    expect(argv.slice(argv.indexOf("--"))).toEqual([
      "--",
      "/opt/grok/bin/grok",
      "agent",
      "stdio",
    ]);
    expect(spawned?.env).toMatchObject({
      HOME: home,
      GROK_HOME: join(home, ".grok"),
    });
    expect(argv.join(" ")).toContain(`--bind-try ${home} ${home}`);
  });

  test("before every session the account's home asks for every command, edit, write, fetch and MCP call, private to the Hub", async () => {
    const h = await setup();
    const file = join(h.dataDir, "runtimes/grok/home/.claude/settings.json");
    await (await h.runtime.openSession(spec())).close();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(GROK_ASK_ALL);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // Loosened in between (by anything), it is written back before the next session.
    await Bun.write(file, '{"permissions":{"allow":["Bash"]}}');
    await (await h.runtime.openSession(spec())).close();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(GROK_ASK_ALL);
  });

  test("off, not the owner's own unshared bot, an unknown account or no Grok: refused before anything starts", async () => {
    for (const [over, sessionOver, message] of [
      [{ enabled: () => false }, {}, "off on this Hub"],
      [{ ownerOnly: () => false }, {}, "only the Hub owner's own bots"],
      [{}, { ownerOnly: false }, "only the Hub owner's own bots"],
      [{}, { accountId: "other" }, "account not found"],
      [
        { detect: async () => ({ status: "missing" as const }) },
        {},
        "not installed",
      ],
    ] as const) {
      const h = await setup(over);
      const opened = h.runtime.openSession(spec(sessionOver));
      await expect(opened).rejects.toBeInstanceOf(RuntimeRefused);
      await expect(opened).rejects.toThrow(message);
      expect(h.agent.spawned).toEqual([]);
    }
  });

  test("a fresh Hub's picker lists Grok's models before any chat, from `grok models` in the account's home (Sol)", async () => {
    const calls: { argv: string[]; env: Record<string, string> }[] = [];
    const h = await setup({
      listModels: async (argv, env) => {
        calls.push({ argv, env });
        return {
          code: 0,
          stdout:
            "You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.6\n  - Not A Model!\n",
        };
      },
    });
    expect(await h.runtime.models("default")).toEqual([
      { id: "grok-4.7", reasoning: [] },
      { id: "grok-4.6", reasoning: [] },
    ]);
    expect(calls[0]?.argv).toEqual(["/opt/grok/bin/grok", "models"]);
    expect(calls[0]?.env.HOME).toBe(join(h.dataDir, "runtimes/grok/home"));
    expect(h.agent.spawned).toEqual([]);
  });

  test("OB-73: a brain turn on an account out of credits ends with the fixed sentence, never the CLI's text", async () => {
    const cli = JSON.stringify({
      message:
        'Internal error: {\n  "message": "API error (status 402 Payment Required): personal-team-blocked:spending-limit: You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok.",\n  "http_status": 402\n}',
    });
    const agent = fakeAcpAgent({
      turns: [[{ fail: { code: -32603, message: cli } }]],
    });
    const h = await setup({
      acp: { spawn: agent.spawn, bwrap: async () => "/usr/bin/bwrap" },
    });
    const session = await h.runtime.openSession(spec());
    const events: unknown[] = [];
    for await (const event of session.turn(
      { text: "hello" },
      new AbortController().signal,
    ))
      events.push(event);
    expect(events).toEqual([{ type: "error", message: GROK_NO_CREDITS }]);
    // A far-end sentence is data, not a message: none of it reaches the run.
    expect(JSON.stringify(events)).not.toContain("personal-team-blocked");
    expect(JSON.stringify(events)).not.toContain("grok.com/?_s=usage");
    await session.close();
  });

  test("OB-73: another error is still the generic one, so only the 402 gets its own sentence", async () => {
    const agent = fakeAcpAgent({
      turns: [[{ fail: { code: -32603, message: "the model exploded" } }]],
    });
    const h = await setup({
      acp: { spawn: agent.spawn, bwrap: async () => "/usr/bin/bwrap" },
    });
    const session = await h.runtime.openSession(spec());
    const events: unknown[] = [];
    for await (const event of session.turn(
      { text: "hello" },
      new AbortController().signal,
    ))
      events.push(event);
    expect(events).toEqual([
      { type: "error", message: "the agent failed this turn" },
    ]);
    expect(JSON.stringify(events)).not.toContain("the model exploded");
    await session.close();
  });

  test("OB-73: the 402 is recognised in each shape Grok prints, and nothing else is", () => {
    const printMode = JSON.stringify({
      type: "error",
      message:
        'Internal error: {\n  "message": "API error (status 402 Payment Required): personal-team-blocked:spending-limit",\n  "http_status": 402\n}',
      cwd: "/tmp/x",
    });
    expect(grokOutOfCredits(printMode)).toBe(true);
    expect(
      grokOutOfCredits({ message: "API error (status 402 Payment Required)" }),
    ).toBe(true);
    expect(grokOutOfCredits({ data: { http_status: 402 } })).toBe(true);
    expect(grokOutOfCredits("API error (status 429 Too Many Requests)")).toBe(
      false,
    );
    expect(grokOutOfCredits('{"type":"error","message":"500"}')).toBe(false);
    expect(grokOutOfCredits(null, undefined, 402)).toBe(false);
  });
});

describe("OB-98: Grok trusts the rules folders, and only them", () => {
  test("a session's rules folder and every other bot's are trusted in the account's home, and nothing else", async () => {
    const h = await setup();
    const rules = join(h.dataDir, "bots/bot_1/rules/usr_1");
    await mkdir(join(h.dataDir, "bots/bot_2/rules/usr_2"), { recursive: true });
    // Not a rules folder: never trusted.
    await mkdir(join(h.dataDir, "bots/bot_2/workspace"), { recursive: true });
    await mkdir(join(h.dataDir, "bots/bot_2/rules/..bad"), { recursive: true });
    await (await h.runtime.openSession(spec({ cwd: rules }))).close();
    const file = join(
      h.dataDir,
      "runtimes/grok/home/.grok/trusted_folders.toml",
    );
    const toml = await readFile(file, "utf8");
    const trusted = [...toml.matchAll(/^\[folders\.("[^"]+")\]$/gm)].map(
      (m) => JSON.parse(m[1] ?? '""') as string,
    );
    expect(trusted.sort()).toEqual(
      [rules, join(h.dataDir, "bots/bot_2/rules/usr_2")].sort(),
    );
    expect(toml).not.toContain("workspace");
    expect(toml).not.toContain("/srv/bots/grok");
    expect(toml.match(/trusted = true/g)).toHaveLength(2);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  test("the owner's other trust decisions, trusted or not, are kept; only the Hub's rules folders are (re)written (Sol, #565)", async () => {
    const home = await mkdtemp(join(tmpdir(), "ob98-grok-home-"));
    const data = await mkdtemp(join(tmpdir(), "ob98-grok-data-"));
    dirs.push(home, data);
    const rules = join(data, "bots/b/rules/u");
    await mkdir(join(home, ".grok"));
    const file = join(home, ".grok/trusted_folders.toml");
    await writeFile(
      file,
      [
        "# Grok's own note",
        '[folders."/srv/existing"]',
        "trusted = true",
        "decided_at = 5",
        "",
        '[folders."/home/me/untrusted"]',
        "trusted = false",
        "decided_at = 6",
        "",
        `[folders.${JSON.stringify(rules)}]`,
        "trusted = false",
        "decided_at = 7",
        "",
      ].join("\n"),
    );
    await trustRulesFolders(home, data, rules, () => 9000);
    await trustRulesFolders(home, data, rules, () => 9000);
    const toml = await readFile(file, "utf8");
    expect(toml).toContain("# Grok's own note");
    expect(toml).toContain(
      '[folders."/srv/existing"]\ntrusted = true\ndecided_at = 5',
    );
    expect(toml).toContain(
      '[folders."/home/me/untrusted"]\ntrusted = false\ndecided_at = 6',
    );
    expect(toml).toContain(
      `[folders.${JSON.stringify(rules)}]\ntrusted = true\ndecided_at = 9`,
    );
    expect(toml).not.toContain("decided_at = 7");
    expect(toml.split(`[folders.${JSON.stringify(rules)}]`)).toHaveLength(2);
  });

  test("a trust file or .grok folder that is a link is replaced, never written through", async () => {
    const home = await mkdtemp(join(tmpdir(), "ob98-grok-home-"));
    const elsewhere = await mkdtemp(join(tmpdir(), "ob98-grok-else-"));
    const data = await mkdtemp(join(tmpdir(), "ob98-grok-data-"));
    dirs.push(home, elsewhere, data);
    const target = join(elsewhere, "victim.toml");
    await writeFile(target, "untouched");
    await mkdir(join(home, ".grok"));
    await symlink(target, join(home, ".grok/trusted_folders.toml"));
    await trustRulesFolders(home, data, join(data, "bots/b/rules/u"), () => 0);
    expect(await readFile(target, "utf8")).toBe("untouched");
    expect(
      (await lstat(join(home, ".grok/trusted_folders.toml"))).isSymbolicLink(),
    ).toBe(false);
    // Nothing read through the link ends up in the new file either.
    expect(
      await readFile(join(home, ".grok/trusted_folders.toml"), "utf8"),
    ).not.toContain("untouched");
    // The whole `.grok` a link to another folder: replaced by a real one.
    await rm(join(home, ".grok"), { recursive: true });
    await symlink(elsewhere, join(home, ".grok"));
    await trustRulesFolders(home, data, join(data, "bots/b/rules/u"), () => 0);
    expect((await lstat(join(home, ".grok"))).isSymbolicLink()).toBe(false);
    expect(await readFile(target, "utf8")).toBe("untouched");
    expect(
      await Bun.file(join(elsewhere, "trusted_folders.toml")).exists(),
    ).toBe(false);
  });

  test("a named pipe planted as the trust file is replaced, not read, so the next session still opens", async () => {
    const home = await mkdtemp(join(tmpdir(), "ob98-grok-home-"));
    const data = await mkdtemp(join(tmpdir(), "ob98-grok-data-"));
    dirs.push(home, data);
    await mkdir(join(home, ".grok"));
    const fifo = join(home, ".grok/trusted_folders.toml");
    const made = Bun.spawnSync(["mkfifo", fifo]);
    if (made.exitCode !== 0) return; // no mkfifo on this machine
    const rules = join(data, "bots/b/rules/u");
    const done = trustRulesFolders(home, data, rules, () => 0).then(() => "ok");
    const timeout = new Promise((r) => setTimeout(() => r("hung"), 2000));
    expect(await Promise.race([done, timeout])).toBe("ok");
    expect((await lstat(fifo)).isFile()).toBe(true);
    expect(await readFile(fifo, "utf8")).toContain(JSON.stringify(rules));
  });

  test("a home it can't write refuses the session before Grok starts", async () => {
    const h = await setup();
    // `.grok`'s parent is a file, so no trust file can be made.
    const home = join(h.dataDir, "runtimes/grok/home");
    await mkdir(home, { recursive: true });
    await (await h.runtime.openSession(spec())).close();
    await rm(home, { recursive: true });
    await writeFile(home, "not a folder");
    const spawned = h.agent.spawned.length;
    await expect(h.runtime.openSession(spec())).rejects.toThrow();
    expect(h.agent.spawned).toHaveLength(spawned);
  });
});

describe("OB-69d: a pooled Grok account", () => {
  const route = {
    url: "http://127.0.0.1:40123",
    accessKey: "a".repeat(64),
    prefix: "g-abc123def456",
  };
  const setupPooled = (over: Partial<GrokRuntimeOptions> = {}) =>
    setup({
      pool: async () => route,
      ...over,
    });

  test("runs with the proxy's key and base URL, not an OAuth token, and keeps its own home", async () => {
    const h = await setupPooled();
    await (await h.runtime.openSession(spec())).close();
    const spawned = h.agent.spawned[0];
    expect(spawned?.env).toMatchObject({
      HOME: join(h.dataDir, "runtimes/grok/home"),
      GROK_HOME: join(h.dataDir, "runtimes/grok/home/.grok"),
      XAI_API_KEY: route.accessKey,
      GROK_XAI_API_BASE_URL: "http://127.0.0.1:40123/v1",
    });
    // No OAuth login is written into the home or the env: the proxy holds it.
    expect(
      await Bun.file(
        join(h.dataDir, "runtimes/grok/home/.grok/auth.json"),
      ).exists(),
    ).toBe(false);
    expect(JSON.stringify(spawned?.env)).not.toContain("refresh_token");
    expect(JSON.stringify(spawned?.env)).not.toContain("access_token");
  });

  test("a pinned account names its credential in the model, and a later model change keeps the pin", async () => {
    const h = await setupPooled();
    const agent = fakeAcpAgent({ models: ["grok-4.7", "grok-4.6"] });
    const runtime = grokRuntime({
      dataDir: h.dataDir,
      env: { PATH: "/usr/bin" },
      detect: async () => ({ status: "system", path: "/opt/grok/bin/grok" }),
      accountExists: (id) => id === "default",
      enabled: () => true,
      ownerOnly: () => true,
      pool: async () => route,
      logger: { warn() {} },
      acp: { spawn: agent.spawn, bwrap: async () => "/usr/bin/bwrap" },
    });
    const session = await runtime.openSession(spec({ model: "grok-4.7" }));
    await session.close();
    const argv = agent.spawned[0]?.args ?? [];
    const after = argv.slice(argv.indexOf("--"));
    expect(after).toContain("-m");
    expect(after[after.indexOf("-m") + 1]).toBe(`${route.prefix}/grok-4.7`);
    const set = agent.sent("session/set_model");
    expect(set.at(-1)?.params).toMatchObject({
      modelId: `${route.prefix}/grok-4.7`,
    });
  });

  test("the pool's own account sends a plain model and uses the pool home", async () => {
    const h = await setupPooled({
      pool: async (id) =>
        id === "pool"
          ? { url: route.url, accessKey: route.accessKey, prefix: null }
          : null,
    });
    const session = await h.runtime.openSession(
      spec({ accountId: "pool", model: "grok-4.7" }),
    );
    await session.close();
    const argv = h.agent.spawned[0]?.args ?? [];
    const after = argv.slice(argv.indexOf("--"));
    expect(after).not.toContain("-m");
    expect(after).toEqual(["--", "/opt/grok/bin/grok", "agent", "stdio"]);
    expect(h.agent.spawned[0]?.env.HOME).toBe(
      join(h.dataDir, "runtimes/grok/accounts/pool/home"),
    );
  });

  test("a move's verification only ever sends the access key to loopback", async () => {
    const seen: string[] = [];
    const out = await verifyPooledGrok({
      url: "https://proxy.example.com",
      accessKey: "a".repeat(64),
      prefix: "g-abc123def456",
      fetch: async (url) => {
        seen.push(url);
        return Response.json({ data: [] });
      },
    });
    expect(out.ok).toBe(false);
    expect(seen).toEqual([]);
  });

  test("with the pool off the account is refused, never run on a login it no longer holds", async () => {
    const h = await setupPooled({ pool: async () => "unavailable" });
    const opened = h.runtime.openSession(spec());
    await expect(opened).rejects.toBeInstanceOf(RuntimeRefused);
    await expect(opened).rejects.toThrow("pool");
    expect(h.agent.spawned).toEqual([]);
  });

  test("OB-73: an out-of-credits answer through the pool is the same fixed sentence, never the far-end text", async () => {
    const agent = fakeAcpAgent({
      models: ["grok-4.7"],
      turns: [
        [
          {
            fail: {
              code: -32000,
              message:
                'xai request failed: {"http_status":402,"detail":"personal-team-blocked:spending-limit"}',
            },
          },
        ],
      ],
    });
    const runtime = grokRuntime({
      dataDir: await mkdtemp(join(tmpdir(), "ob69d-402-")).then((d) => {
        dirs.push(d);
        return d;
      }),
      env: { PATH: "/usr/bin" },
      detect: async () => ({ status: "system", path: "/opt/grok/bin/grok" }),
      accountExists: (id) => id === "default",
      enabled: () => true,
      ownerOnly: () => true,
      pool: async () => route,
      logger: { warn() {} },
      acp: { spawn: agent.spawn, bwrap: async () => "/usr/bin/bwrap" },
    });
    const session = await runtime.openSession(spec({ model: "grok-4.7" }));
    const events = [];
    for await (const event of session.turn(
      { text: "hi" },
      new AbortController().signal,
    ))
      events.push(event);
    await session.close();
    const error = events.find((e) => e.type === "error");
    expect(error && "message" in error ? error.message : "").toBe(
      GROK_NO_CREDITS,
    );
    expect(JSON.stringify(events)).not.toContain("spending-limit");
  });
});

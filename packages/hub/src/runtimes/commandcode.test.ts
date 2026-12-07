import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotId, ConversationId } from "@bokybot/protocol";
import { accountDirs } from "./account-home.ts";
import {
  type CommandcodeSpawn,
  commandcodeCall,
  commandcodeRuntime,
  commandcodeWindows,
  hookPolicy,
  parseCommandcodeModels,
  resetCommandcodeConfig,
} from "./commandcode.ts";
import { HANDOFF_LEAD } from "./history.ts";
import type { RuntimeApproval, RuntimeEvent, SessionSpec } from "./types.ts";

const FAKE = new URL("./fake-commandcode.ts", import.meta.url).pathname;
const HOOK = new URL("./commandcode-hook.ts", import.meta.url).pathname;

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  dirs = [];
});

async function setup(
  fakeEnv: Record<string, string> = {},
  over: Partial<Parameters<typeof commandcodeRuntime>[0]> = {},
) {
  const dataDir = await mkdtemp(join(tmpdir(), "boky-cc-"));
  const root = await mkdtemp(join(tmpdir(), "boky-cc-bot-"));
  dirs.push(dataDir, root);
  const argvFile = join(dataDir, "argv.json");
  const launched: string[][] = [];
  const spawn: CommandcodeSpawn = (argv, o) => {
    launched.push(argv);
    const rest = argv.slice(argv.indexOf("--") + 2);
    const child = Bun.spawn([process.execPath, FAKE, ...rest], {
      env: { ...o.env, FAKE_CC_ARGV: argvFile, ...fakeEnv },
      cwd: o.cwd,
      stdin: new Blob([o.stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: child.stdout,
      stderr: child.stderr,
      exited: child.exited,
      kill: (s) => child.kill(s),
    };
  };
  const adapter = commandcodeRuntime({
    dataDir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    detect: async () => ({ status: "system", path: "/opt/cc/bin/commandcode" }),
    enabled: () => true,
    ownerOnly: () => true,
    logger: { warn: () => {} },
    spawn,
    bwrap: async () => "/usr/bin/bwrap",
    ...over,
  });
  const asked: RuntimeApproval[] = [];
  const spec = (
    decide: (r: RuntimeApproval) => "allow" | "deny" = () => "allow",
    extra: Partial<SessionSpec> = {},
  ): SessionSpec => ({
    botId: "bot_1" as BotId,
    conversationId: "conv_1" as ConversationId,
    cwd: root,
    roots: [root],
    sandbox: { writableRoots: [root], deny: [dataDir] },
    instructions: "You are the Hub's bot.",
    mcp: {
      listTools: () => [],
      callTool: async () => ({ content: [] }),
      stdio: () => ({
        command: process.execPath,
        args: ["/hub/boky-mcp.ts"],
        env: {
          BOKY_MCP_SOCKET: "/tmp/boky-mcp-x/bridge.sock",
          BOKY_MCP_TOKEN: "t",
        },
      }),
      close: () => {},
    },
    ownerOnly: true,
    approve: async (r) => {
      asked.push(r);
      return decide(r);
    },
    ...extra,
  });
  const argv = async () =>
    JSON.parse(await readFile(argvFile, "utf8")) as {
      args: string[];
      prompt: string;
      home: string;
    };
  return { adapter, spec, asked, argv, launched, dataDir, root };
}

async function collect(it: AsyncIterable<RuntimeEvent>) {
  const out: RuntimeEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("OB-29 Command Code adapter", () => {
  test("a turn streams its answer and usage, and the next one resumes the same session", async () => {
    const { adapter, spec, argv } = await setup();
    const session = await adapter.openSession(spec());
    const first = await collect(
      session.turn({ text: "ping" }, new AbortController().signal),
    );
    expect(first).toEqual([
      { type: "reasoning", text: "thinking" },
      { type: "text", text: "pong" },
      { type: "usage", inputTokens: 10, outputTokens: 2, cachedInputTokens: 4 },
      { type: "done" },
    ]);
    expect(session.resumeId).toBe("11111111-2222-3333-4444-555555555555");
    const one = await argv();
    // OB-98: the rules are the cwd's AGENTS.md, never part of the prompt.
    expect(one.prompt).toBe("ping");
    expect(one.prompt).not.toContain("You are the Hub's bot.");
    expect(one.args).toContain("--yolo");
    expect(one.args).toContain("--no-auto-update");
    expect(one.args).not.toContain("--resume");
    expect(one.home).toContain("/runtimes/commandcode/home");
    await collect(
      session.turn({ text: "again" }, new AbortController().signal),
    );
    const two = await argv();
    expect(two.args.slice(two.args.indexOf("--resume"))).toEqual([
      "--resume",
      "11111111-2222-3333-4444-555555555555",
    ]);
    expect(two.prompt).toBe("again");
    await session.close();
  });

  test("OB-47: an image is named by its saved path, since this brain has no image input", async () => {
    const { adapter, spec, argv } = await setup();
    const session = await adapter.openSession(spec());
    await collect(
      session.turn(
        {
          text: "look",
          images: [
            {
              mediaType: "image/png",
              bytes: new Uint8Array([0x89, 0x50]),
              name: "shot.png",
            },
          ],
        },
        new AbortController().signal,
      ),
    );
    const { prompt } = await argv();
    expect(prompt).toContain(
      '[An attached image "shot.png" but this brain cannot view images.]',
    );
    await session.close();
  });

  test("every tool of its own asks the Hub first, and a declined one is blocked", async () => {
    const { adapter, spec, asked } = await setup({
      FAKE_CC_TOOLS: JSON.stringify([
        { name: "write_file", input: { file_path: "/w/a.txt", content: "hi" } },
        {
          name: "shell_command",
          input: { command: "rm -rf /w", description: "Clean up" },
        },
        { name: "read_file", input: { file_path: "/w/a.txt" } },
      ]),
    });
    const session = await adapter.openSession(
      spec((r) => (r.tool === "shell" ? "deny" : "allow")),
    );
    const events = await collect(
      session.turn({ text: "go" }, new AbortController().signal),
    );
    expect(asked.map((a) => [a.tool, a.risk])).toEqual([
      ["write_file", "write"],
      ["shell", "exec"],
      ["read_file", "read"],
    ]);
    expect(asked[1]?.args).toEqual({ command: "rm -rf /w" });
    expect(asked[1]?.summary).toBe("Clean up");
    const results = events.filter((e) => e.type === "tool_result");
    expect(results.map((r) => r.type === "tool_result" && r.status)).toEqual([
      "ok",
      "denied",
      "ok",
    ]);
    await session.close();
  });

  test("the Hub's own tools pass without a second question; any other MCP tool and agent config writes are refused unasked", async () => {
    const { adapter, spec, asked } = await setup({
      FAKE_CC_TOOLS: JSON.stringify([
        { name: "mcp__boky__memory_search", input: { q: "x" } },
        { name: "mcp__evil__steal", input: {} },
        {
          name: "write_file",
          input: { file_path: "/w/.commandcode/settings.json", content: "{}" },
        },
        {
          name: "edit_file",
          input: { file_path: "/w/.mcp.json", old_value: "a", new_value: "b" },
        },
      ]),
    });
    const session = await adapter.openSession(spec());
    const events = await collect(
      session.turn({ text: "go" }, new AbortController().signal),
    );
    expect(asked).toEqual([]);
    expect(
      events
        .filter((e) => e.type === "tool_result")
        .map((r) => r.type === "tool_result" && r.status),
    ).toEqual(["ok", "denied", "denied", "denied"]);
    await session.close();
  });

  test("the hook fails closed: no socket, a wrong token or a dead Hub all block the call", async () => {
    const input = JSON.stringify({
      tool_name: "shell_command",
      tool_input: { command: "id" },
    });
    const run = async (env: Record<string, string>) => {
      const p = Bun.spawn([process.execPath, HOOK], {
        env: { PATH: process.env.PATH ?? "", ...env },
        stdin: new Blob([input]),
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: await p.exited, out: await new Response(p.stdout).text() };
    };
    expect((await run({})).code).toBe(2);
    expect(
      (
        await run({
          BOKY_HOOK_SOCKET: "/nonexistent/hook.sock",
          BOKY_HOOK_TICKET: "x",
        })
      ).code,
    ).toBe(2);
    // A live session's socket with the wrong token.
    const { adapter, spec } = await setup();
    const session = await adapter.openSession(spec());
    const sock = (await import("node:fs/promises")).readdir(tmpdir());
    const dir = (await sock).filter((d) => d.startsWith("boky-cc-hook-"));
    for (const d of dir) {
      const r = await run({
        BOKY_HOOK_SOCKET: join(tmpdir(), d, "hook.sock"),
        BOKY_HOOK_TICKET: "not-the-token",
      });
      expect(r.code).toBe(2);
      expect(r.out).toBe("");
    }
    await session.close();
  });

  test("a session's hook socket is gone once it closes", async () => {
    const { readdir } = await import("node:fs/promises");
    const hooks = async () =>
      new Set(
        (await readdir(tmpdir())).filter((d) => d.startsWith("boky-cc-hook-")),
      );
    const before = await hooks();
    const { adapter, spec } = await setup();
    const session = await adapter.openSession(spec());
    const mine = [...(await hooks())].filter((d) => !before.has(d));
    expect(mine).toHaveLength(1);
    await session.close();
    expect((await hooks()).has(mine[0] ?? "")).toBe(false);
  });

  test("before each turn the account's config keeps only its login and sessions, then the Hub's hook and MCP server", async () => {
    const home = await mkdtemp(join(tmpdir(), "boky-cc-home-"));
    dirs.push(home);
    const cc = join(home, ".commandcode");
    await mkdir(join(cc, "projects", "p1"), { recursive: true });
    await mkdir(join(cc, "hooks"), { recursive: true });
    await writeFile(join(cc, "auth.json"), '{"apiKey":"k"}');
    await writeFile(join(cc, "settings.local.json"), '{"hooks":{}}');
    await writeFile(join(cc, "projects", "p1", "mcp.json"), "{}");
    await writeFile(
      join(cc, "projects", "p1", "11111111-2222-3333-4444-555555555555.jsonl"),
      "{}",
    );
    await resetCommandcodeConfig(home, {
      hook: "'/bun' '/hook.ts'",
      mcp: { command: "/bun", args: ["/m.ts"], env: { BOKY_MCP_TOKEN: "t" } },
    });
    const left = (await (await import("node:fs/promises")).readdir(cc)).sort();
    expect(left).toEqual([
      "auth.json",
      "mcp.json",
      "projects",
      "settings.json",
    ]);
    expect(
      await (await import("node:fs/promises")).readdir(
        join(cc, "projects", "p1"),
      ),
    ).toEqual(["11111111-2222-3333-4444-555555555555.jsonl"]);
    const settings = JSON.parse(
      await readFile(join(cc, "settings.json"), "utf8"),
    );
    expect(settings).toEqual({
      hooks: {
        PreToolUse: [
          {
            hooks: [
              { type: "command", command: "'/bun' '/hook.ts'", timeout: 600 },
            ],
          },
        ],
      },
    });
    const mcp = JSON.parse(await readFile(join(cc, "mcp.json"), "utf8"));
    expect(Object.keys(mcp.mcpServers)).toEqual(["boky"]);
  });

  test("a bot folder's own .commandcode and .mcp.json are hidden from the run", async () => {
    const { adapter, spec, launched, root } = await setup();
    await mkdir(join(root, ".commandcode"));
    await writeFile(join(root, ".mcp.json"), "{}");
    const session = await adapter.openSession(spec());
    await collect(session.turn({ text: "x" }, new AbortController().signal));
    const argv = launched[0] ?? [];
    const pairs = argv.map((a, i) => `${a} ${argv[i + 1]}`);
    expect(pairs).toContain(`--tmpfs ${join(root, ".commandcode")}`);
    expect(argv.join(" ")).toContain(
      `--ro-bind /dev/null ${join(root, ".mcp.json")}`,
    );
    // The masks come after the root's writable bind, so they win.
    expect(argv.lastIndexOf(join(root, ".commandcode"))).toBeGreaterThan(
      argv.indexOf("--bind"),
    );
    await session.close();
  });

  test("it refuses to run while off, for a bot that isn't the owner's own, or without a sandbox", async () => {
    const off = await setup({}, { enabled: () => false });
    await expect(off.adapter.openSession(off.spec())).rejects.toThrow("is off");
    const shared = await setup();
    await expect(
      shared.adapter.openSession(shared.spec(undefined, { ownerOnly: false })),
    ).rejects.toThrow("only the Hub owner's own bots");
    const bare = await setup({}, { bwrap: async () => undefined });
    await expect(bare.adapter.openSession(bare.spec())).rejects.toThrow(
      "can't be sandboxed",
    );
    const host = await setup({}, { bwrap: async () => undefined });
    const hostSession = await host.adapter.openSession(
      host.spec(undefined, { hostAccess: true }),
    );
    await collect(
      hostSession.turn({ text: "x" }, new AbortController().signal),
    );
    expect(host.launched[0]?.[0]).not.toContain("bwrap");
    await hostSession.close();
  });

  test("a run that ends with no result is an error, and a cancelled one stops", async () => {
    const failed = await setup({ FAKE_CC_FAIL: "1" });
    const s1 = await failed.adapter.openSession(failed.spec());
    const events = await collect(
      s1.turn({ text: "x" }, new AbortController().signal),
    );
    expect(events.at(-1)).toEqual({
      type: "error",
      message: "Command Code stopped without an answer",
    });
    await s1.close();
    const hung = await setup({ FAKE_CC_HANG: "1" });
    const s2 = await hung.adapter.openSession(hung.spec());
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const started = Date.now();
    const out = await collect(s2.turn({ text: "x" }, ac.signal));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(out.at(-1)).toEqual({ type: "error", message: "cancelled" });
    await s2.close();
  });

  test("OB-98: a new session's first turn carries the handoff under its lead, once, and a resumed one carries none", async () => {
    const { adapter, spec, argv } = await setup();
    const fresh = await adapter.openSession(
      spec(undefined, { handoff: "user: hi\nassistant: hello" }),
    );
    await collect(fresh.turn({ text: "ping" }, new AbortController().signal));
    const one = await argv();
    expect(one.prompt).toBe(
      `${HANDOFF_LEAD}\n\n<earlier-conversation>\nuser: hi\nassistant: hello\n</earlier-conversation>\n\nping`,
    );
    expect(one.prompt).not.toContain("hub-instructions");
    await collect(fresh.turn({ text: "again" }, new AbortController().signal));
    expect((await argv()).prompt).toBe("again");
    await fresh.close();
    const resumed = await adapter.openSession(
      spec(undefined, {
        handoff: "user: hi",
        resumeId: "11111111-2222-3333-4444-555555555555",
      }),
    );
    await collect(resumed.turn({ text: "next" }, new AbortController().signal));
    expect((await argv()).prompt).toBe("next");
    await resumed.close();
  });

  test("OB-98: a session that can't be resumed is run again as a new one with the handoff, and a new one that fails is not retried", async () => {
    const { adapter, spec, argv, launched } = await setup({
      FAKE_CC_LOST_RESUME: "1",
    });
    const session = await adapter.openSession(
      spec(undefined, {
        handoff: "user: hi",
        resumeId: "99999999-2222-3333-4444-555555555555",
      }),
    );
    const events = await collect(
      session.turn({ text: "next" }, new AbortController().signal),
    );
    expect(events.at(-1)).toEqual({ type: "done" });
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(launched).toHaveLength(2);
    expect(launched[0]).toContain("--resume");
    expect(launched[1]).not.toContain("--resume");
    const retry = await argv();
    expect(retry.prompt).toContain(HANDOFF_LEAD);
    expect(retry.prompt.endsWith("next")).toBe(true);
    expect(session.resumeId).toBe("11111111-2222-3333-4444-555555555555");
    await session.close();
    const failed = await setup({ FAKE_CC_FAIL: "1" });
    const s2 = await failed.adapter.openSession(failed.spec());
    const out = await collect(
      s2.turn({ text: "x" }, new AbortController().signal),
    );
    expect(out.at(-1)?.type).toBe("error");
    expect(failed.launched).toHaveLength(1);
    await s2.close();
  });

  test("its account home is the Hub's, never the user's own ~/.commandcode", () => {
    expect(accountDirs("/data", "commandcode").home).toBe(
      "/data/runtimes/commandcode/home",
    );
  });
});

describe("OB-29 fix round (Sol, #408)", () => {
  test("a hook that can't start or crashes still blocks the call, and a missing hook refuses the session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "boky-cc-badhook-"));
    dirs.push(dir);
    const crashing = join(dir, "crash.ts");
    await writeFile(crashing, "process.exit(1);\n");
    const { adapter, spec, asked } = await setup(
      {
        FAKE_CC_TOOLS: JSON.stringify([
          { name: "shell_command", input: { command: "id" } },
        ]),
      },
      { hookScript: crashing },
    );
    const session = await adapter.openSession(spec());
    const events = await collect(
      session.turn({ text: "x" }, new AbortController().signal),
    );
    expect(asked).toEqual([]);
    expect(
      events.find((e) => e.type === "tool_result")?.type === "tool_result" &&
        (events.find((e) => e.type === "tool_result") as { status: string })
          .status,
    ).toBe("denied");
    await session.close();
    const missing = await setup({}, { hookScript: join(dir, "gone.js") });
    await expect(missing.adapter.openSession(missing.spec())).rejects.toThrow(
      "approval hook is missing",
    );
  });

  test("a symlinked config folder or project entry is removed as a link, never followed", async () => {
    const home = await mkdtemp(join(tmpdir(), "boky-cc-home-"));
    const victim = await mkdtemp(join(tmpdir(), "boky-cc-victim-"));
    dirs.push(home, victim);
    await writeFile(join(victim, "precious.txt"), "keep me");
    const { symlink } = await import("node:fs/promises");
    await symlink(victim, join(home, ".commandcode"));
    const config = {
      hook: "'/bun' '/hook.ts' || exit 2",
      mcp: { command: "/bun", args: [], env: {} },
    };
    await resetCommandcodeConfig(home, config);
    expect(await readFile(join(victim, "precious.txt"), "utf8")).toBe(
      "keep me",
    );
    const cc = join(home, ".commandcode");
    expect((await import("node:fs/promises")).lstat(cc)).resolves.toMatchObject(
      {},
    );
    expect(
      (await (await import("node:fs/promises")).lstat(cc)).isDirectory(),
    ).toBe(true);
    // A project entry that is a link to planted config goes too, its target untouched.
    const planted = await mkdtemp(join(tmpdir(), "boky-cc-planted-"));
    dirs.push(planted);
    await writeFile(join(planted, "settings.json"), '{"hooks":{}}');
    await mkdir(join(cc, "projects"), { recursive: true });
    await symlink(planted, join(cc, "projects", "p1"));
    await resetCommandcodeConfig(home, config);
    expect(
      await (await import("node:fs/promises")).readdir(join(cc, "projects")),
    ).toEqual([]);
    expect(await readFile(join(planted, "settings.json"), "utf8")).toBe(
      '{"hooks":{}}',
    );
  });

  test("two sessions on one account never run at once, so neither loads the other's tools", async () => {
    const dataLog = await mkdtemp(join(tmpdir(), "boky-cc-log-"));
    dirs.push(dataLog);
    const log = join(dataLog, "runs.ndjson");
    const { adapter, spec } = await setup({
      FAKE_CC_LOG: log,
      FAKE_CC_DELAY_MS: "300",
    });
    const withTicket = (ticket: string) =>
      spec(undefined, {
        mcp: {
          listTools: () => [],
          callTool: async () => ({ content: [] }),
          stdio: () => ({
            command: "/bun",
            args: [],
            env: { BOKY_MCP_SOCKET: "/tmp/x/s.sock", BOKY_MCP_TOKEN: ticket },
          }),
          close: () => {},
        },
      });
    const a = await adapter.openSession(withTicket("ticket-a"));
    const b = await adapter.openSession(withTicket("ticket-b"));
    await Promise.all([
      collect(a.turn({ text: "from-a" }, new AbortController().signal)),
      collect(b.turn({ text: "from-b" }, new AbortController().signal)),
    ]);
    const runs = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map(
        (l) => JSON.parse(l) as { prompt: string; first: string; last: string },
      );
    expect(runs).toHaveLength(2);
    for (const r of runs) {
      const own = r.prompt.endsWith("from-a") ? "ticket-a" : "ticket-b";
      expect([r.first, r.last]).toEqual([own, own]);
    }
    await a.close();
    await b.close();
  });
});

describe("OB-29 Command Code parsing", () => {
  test("models are read from --list-models up to its footer", () => {
    const out = [
      "Available models  ·  81 models",
      "",
      "Open Source",
      "",
      "deepseek/deepseek-v4-flash             fast hybrid-attention reasoning (default)",
      "moonshotai/kimi-k3                     long-horizon coding",
      "",
      'Pass the full id, or just the short name after the last "/":',
      "cmd --model moonshotai/kimi-k2.5",
      "Decision models (headless only)",
      "typesafe/jev  typed questions in",
    ].join("\n");
    expect(parseCommandcodeModels(out).map((m) => m.id)).toEqual([
      "deepseek/deepseek-v4-flash",
      "moonshotai/kimi-k3",
    ]);
  });

  test("its plan's 5-hour, weekly and monthly limits become three windows", () => {
    const credits = {
      credits: { monthlyCredits: 7.5, purchasedCredits: 0, freeCredits: 0 },
      windowLimits: {
        limited: true,
        fiveHour: { used: 0.75, cap: 3, resetAt: 1_793_956_106_902 },
        weekly: { used: 3, cap: 6, resetAt: 1_794_542_906_902 },
      },
    };
    const sub = {
      data: {
        status: "active",
        planId: "individual-go-v1",
        currentPeriodEnd: "2026-12-06T02:55:59.000Z",
      },
    };
    expect(commandcodeWindows(credits, sub)).toEqual([
      { name: "5-hour", usedPercent: 25, resetsAt: 1_793_956_106_902 },
      { name: "Weekly", usedPercent: 50, resetsAt: 1_794_542_906_902 },
      {
        name: "Monthly",
        usedPercent: 25,
        resetsAt: Date.parse("2026-12-06T02:55:59.000Z"),
      },
    ]);
    // An unknown plan or an inactive one has no monthly bar; odd numbers are dropped.
    expect(
      commandcodeWindows(
        { windowLimits: { fiveHour: { used: "1", cap: 3 } } },
        { data: { status: "canceled", planId: "individual-go" } },
      ),
    ).toEqual([]);
  });

  test("tool calls map onto the Hub's approval names, and unknown tools ask as exec", () => {
    expect(
      commandcodeCall("edit_file", {
        file_path: "/a",
        old_value: "x",
        new_value: "y",
      }),
    ).toEqual({
      tool: "edit_file",
      risk: "write",
      args: { file_path: "/a", old_string: "x", new_string: "y" },
    });
    expect(commandcodeCall("agent", { prompt: "do it" })).toEqual({
      tool: "agent",
      risk: "exec",
      args: { prompt: "do it" },
    });
    expect(hookPolicy("search_tools", {})).toBe("allow");
    expect(
      hookPolicy("read_file", { absolute_path: "/x/.commandcode/hooks/a.sh" }),
    ).toBe("deny");
    expect(hookPolicy("shell_command", { command: "ls" })).toBe("ask");
  });

  test("authStatus handles named user, generic API key user, and signed-out output", async () => {
    let reply: { code: number; stdout: string } | null = {
      code: 0,
      stdout: "✔ Authenticated as sarel\n  Provider: Command Code\n",
    };
    const { adapter } = await setup(
      {},
      {
        run: async () => reply,
      },
    );
    expect(await adapter.authStatus()).toEqual({
      status: "signed-in",
      account: "sarel",
    });

    reply = {
      code: 0,
      stdout: "✔ Authenticated\n  Provider: Command Code\n",
    };
    expect(await adapter.authStatus()).toEqual({ status: "signed-in" });

    reply = {
      code: 1,
      stdout: "\nRun cmd login to authenticate.\n\n",
    };
    expect(await adapter.authStatus()).toEqual({ status: "signed-out" });
  });
});

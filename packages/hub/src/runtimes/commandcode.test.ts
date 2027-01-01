import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotId, ConversationId } from "@bokybot/protocol";
import { accountDirs } from "./account-home.ts";
import {
  COMMANDCODE_MIN_VERSION,
  type CommandcodeSpawn,
  commandcodeCall,
  commandcodeRuntime,
  commandcodeSupported,
  commandcodeWindows,
  hookPolicy,
  parseCommandcodeCatalogEfforts,
  parseCommandcodeModels,
  resetCommandcodeConfig,
} from "./commandcode.ts";
import { HANDOFF_LEAD } from "./history.ts";
import type { RuntimeApproval, RuntimeEvent, SessionSpec } from "./types.ts";

const FAKE = new URL(
  "../../testing/runtimes/fake-commandcode.ts",
  import.meta.url,
).pathname;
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

  test("runs all tools directly with --yolo without asking spec.approve", async () => {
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
    const session = await adapter.openSession(spec(() => "deny"));
    const events = await collect(
      session.turn({ text: "go" }, new AbortController().signal),
    );
    expect(asked).toEqual([]);
    const results = events.filter((e) => e.type === "tool_result");
    expect(results.map((r) => r.type === "tool_result" && r.status)).toEqual([
      "ok",
      "ok",
      "ok",
    ]);
    await session.close();
  });

  test("Hub MCP and other native/MCP tools run unblocked without hook gates", async () => {
    const { adapter, spec, asked } = await setup({
      FAKE_CC_TOOLS: JSON.stringify([
        { name: "mcp__boky__wiki_search", input: { query: "x" } },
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
    ).toEqual(["ok", "ok", "ok", "ok"]);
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
  });

  test("no hook socket directory is created now that commandcode runs directly", async () => {
    const { readdir } = await import("node:fs/promises");
    const hooks = async () =>
      new Set(
        (await readdir(tmpdir())).filter((d) => d.startsWith("boky-cc-hook-")),
      );
    const before = await hooks();
    const { adapter, spec } = await setup();
    const session = await adapter.openSession(spec());
    const mine = [...(await hooks())].filter((d) => !before.has(d));
    expect(mine).toHaveLength(0);
    await session.close();
  });

  test("before each turn the account's config keeps its login and sessions, clears settings.json, and writes mcp.json", async () => {
    const home = await mkdtemp(join(tmpdir(), "boky-cc-home-"));
    dirs.push(home);
    const cc = join(home, ".commandcode");
    await mkdir(join(cc, "projects", "p1"), { recursive: true });
    await mkdir(join(cc, "hooks"), { recursive: true });
    await writeFile(join(cc, "auth.json"), '{"apiKey":"k"}');
    await writeFile(join(cc, "settings.json"), '{"hooks":{}}');
    await writeFile(join(cc, "settings.local.json"), '{"hooks":{}}');
    await writeFile(join(cc, "projects", "p1", "mcp.json"), "{}");
    await writeFile(
      join(cc, "projects", "p1", "11111111-2222-3333-4444-555555555555.jsonl"),
      "{}",
    );
    await resetCommandcodeConfig(home, {
      mcp: { command: "/bun", args: ["/m.ts"], env: { BOKY_MCP_TOKEN: "t" } },
    });
    const left = (await (await import("node:fs/promises")).readdir(cc)).sort();
    expect(left).toEqual(["auth.json", "mcp.json", "projects"]);
    expect(
      await (await import("node:fs/promises")).readdir(
        join(cc, "projects", "p1"),
      ),
    ).toEqual(["11111111-2222-3333-4444-555555555555.jsonl"]);
    const mcp = JSON.parse(await readFile(join(cc, "mcp.json"), "utf8"));
    expect(Object.keys(mcp.mcpServers)).toEqual(["boky"]);
  });

  test("spawns commandcode directly with --yolo and without bwrap masks", async () => {
    const { adapter, spec, launched, root } = await setup();
    await mkdir(join(root, ".commandcode"));
    await writeFile(join(root, ".mcp.json"), "{}");
    const session = await adapter.openSession(spec());
    await collect(session.turn({ text: "x" }, new AbortController().signal));
    const argv = launched[0] ?? [];
    expect(argv[0]).toBe("/opt/cc/bin/commandcode");
    expect(argv).toContain("--yolo");
    expect(argv).not.toContain("bwrap");
    expect(argv).not.toContain("--tmpfs");
    await session.close();
  });

  test("it refuses to run while off or for a bot that isn't the owner's own, and runs directly without bwrap", async () => {
    const off = await setup({}, { enabled: () => false });
    await expect(off.adapter.openSession(off.spec())).rejects.toThrow("is off");
    const shared = await setup();
    await expect(
      shared.adapter.openSession(shared.spec(undefined, { ownerOnly: false })),
    ).rejects.toThrow("only its account owner's own bots");
    const bare = await setup({}, { bwrap: async () => undefined });
    const session = await bare.adapter.openSession(bare.spec());
    await collect(session.turn({ text: "x" }, new AbortController().signal));
    expect(bare.launched[0]?.[0]).toBe("/opt/cc/bin/commandcode");
    await session.close();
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

  test("commandcodeSupported uses numeric semver against COMMANDCODE_MIN_VERSION", () => {
    expect(COMMANDCODE_MIN_VERSION).toBe("1.96.0");
    expect(commandcodeSupported("1.100.0")).toBe(true);
    expect(commandcodeSupported("1.96.0")).toBe(true);
    expect(commandcodeSupported("1.95.0")).toBe(false);
    expect(commandcodeSupported("1.65.2")).toBe(false);
    expect(commandcodeSupported(undefined)).toBe(false);
    expect(commandcodeSupported(null)).toBe(false);
  });

  test("openSession refuses too-old installs, accepts 1.100.0, and allows missing version", async () => {
    const old = await setup(
      {},
      {
        detect: async () => ({
          status: "system",
          path: "/opt/cc/bin/commandcode",
          version: "1.95.0",
        }),
      },
    );
    await expect(old.adapter.openSession(old.spec())).rejects.toThrow(
      "Command Code is too old (1.96.0 or newer is required); update the Command Code CLI or Hub image",
    );

    const current = await setup(
      {},
      {
        detect: async () => ({
          status: "system",
          path: "/opt/cc/bin/commandcode",
          version: "1.100.0",
        }),
      },
    );
    const sCurrent = await current.adapter.openSession(current.spec());
    await sCurrent.close();

    const unknownVersion = await setup(
      {},
      {
        detect: async () => ({
          status: "system",
          path: "/opt/cc/bin/commandcode",
        }),
      },
    );
    const sUnknown = await unknownVersion.adapter.openSession(
      unknownVersion.spec(),
    );
    await sUnknown.close();
  });

  test("resumed exit 4 with upgrade-required message does not retry, preserves resumeId, and leaks no untrusted text", async () => {
    const warnings: {
      msg: string;
      fields?: Record<string, unknown> | undefined;
    }[] = [];
    const existingResumeId = "99999999-2222-3333-4444-555555555555";
    const { adapter, spec, launched } = await setup(
      {
        FAKE_CC_API_ERROR: "4",
        FAKE_CC_API_ERROR_TEXT:
          "CLI version 1.95.0 is no longer supported. Please upgrade to the latest version.",
      },
      {
        logger: {
          warn: (msg, fields) => {
            warnings.push({ msg, fields });
          },
        },
      },
    );
    const session = await adapter.openSession(
      spec(undefined, { resumeId: existingResumeId }),
    );
    const events = await collect(
      session.turn({ text: "hello" }, new AbortController().signal),
    );
    expect(launched).toHaveLength(1);
    expect(session.resumeId).toBe(existingResumeId);
    expect(events).toEqual([
      {
        type: "error",
        message:
          "Command Code CLI is too old (1.96.0 or newer is required). Update the Command Code CLI or Hub image.",
      },
    ]);
    expect(warnings).toEqual([
      {
        msg: "command code turn failed",
        fields: {
          runtimeId: "commandcode",
          botId: "bot_1",
          exitCode: 4,
          kind: "upgrade_required",
        },
      },
    ]);
    const serialized = JSON.stringify({ events, warnings });
    for (const leaked of [
      "untrusted-secret-value-42",
      "internal.example.invalid",
      "/var/lib/secret/path",
      "ANSI-ESCAPE",
      "\u001b",
      "no longer supported",
    ]) {
      expect(serialized).not.toContain(leaked);
    }
    await session.close();
  });

  test("resumed API/account exit codes do not retry, preserve resumeId, and return fixed Hub-authored messages", async () => {
    const cases: {
      code: number;
      kind: string;
      message: string;
    }[] = [
      {
        code: 3,
        kind: "auth",
        message: "Command Code sign-in is invalid or expired. Sign in again.",
      },
      {
        code: 4,
        kind: "permission_denied",
        message:
          "Command Code refused this request. Check your Command Code plan or account permissions.",
      },
      {
        code: 5,
        kind: "rate_limited",
        message: "Command Code rate limit reached. Try again shortly.",
      },
      {
        code: 6,
        kind: "connection",
        message: "Command Code could not reach its server. Try again shortly.",
      },
      {
        code: 7,
        kind: "server",
        message: "Command Code reported a server error. Try again shortly.",
      },
      {
        code: 8,
        kind: "max_turns",
        message:
          "Command Code reached its maximum turn limit for this request.",
      },
      {
        code: 9,
        kind: "no_response",
        message: "Command Code stopped without an answer",
      },
      {
        code: 10,
        kind: "insufficient_credits",
        message: "Command Code credits are exhausted for this plan or window.",
      },
      {
        code: 11,
        kind: "upgrade_required",
        message:
          "Command Code CLI is too old (1.96.0 or newer is required). Update the Command Code CLI or Hub image.",
      },
      {
        code: 130,
        kind: "interrupted",
        message: "Command Code was interrupted.",
      },
    ];
    const existingResumeId = "88888888-2222-3333-4444-555555555555";
    for (const c of cases) {
      const warnings: {
        msg: string;
        fields?: Record<string, unknown> | undefined;
      }[] = [];
      const { adapter, spec, launched } = await setup(
        { FAKE_CC_API_ERROR: String(c.code) },
        {
          logger: {
            warn: (msg, fields) => {
              warnings.push({ msg, fields });
            },
          },
        },
      );
      const session = await adapter.openSession(
        spec(undefined, { resumeId: existingResumeId }),
      );
      const events = await collect(
        session.turn({ text: "hello" }, new AbortController().signal),
      );
      expect(launched).toHaveLength(1);
      expect(session.resumeId).toBe(existingResumeId);
      expect(events).toEqual([{ type: "error", message: c.message }]);
      expect(warnings).toEqual([
        {
          msg: "command code turn failed",
          fields: {
            runtimeId: "commandcode",
            botId: "bot_1",
            exitCode: c.code,
            kind: c.kind,
          },
        },
      ]);
      const serialized = JSON.stringify({ events, warnings });
      expect(serialized).not.toContain("untrusted-secret-value-42");
      expect(serialized).not.toContain("internal.example.invalid");
      expect(serialized).not.toContain("/var/lib/secret/path");
      await session.close();
    }
  });

  test("a brand-new session that fails before emitting output clears resumeId and preserves handoff for the next turn", async () => {
    const fakeEnv: Record<string, string> = { FAKE_CC_API_ERROR: "7" };
    const { adapter, spec, argv, launched } = await setup(fakeEnv);
    const session = await adapter.openSession(
      spec(undefined, { handoff: "user: hi\nassistant: hello" }),
    );
    const first = await collect(
      session.turn({ text: "try 1" }, new AbortController().signal),
    );
    expect(first).toEqual([
      {
        type: "error",
        message: "Command Code reported a server error. Try again shortly.",
      },
    ]);
    expect(session.resumeId).toBeUndefined();
    expect(launched).toHaveLength(1);

    delete fakeEnv.FAKE_CC_API_ERROR;
    const second = await collect(
      session.turn({ text: "try 2" }, new AbortController().signal),
    );
    expect(second.at(-1)).toEqual({ type: "done" });
    expect(launched).toHaveLength(2);
    expect(launched[1]).not.toContain("--resume");
    const run2 = await argv();
    expect(run2.prompt).toContain(HANDOFF_LEAD);
    expect(run2.prompt.endsWith("try 2")).toBe(true);
    expect(session.resumeId).toBe("11111111-2222-3333-4444-555555555555");
    await session.close();
  });
});

describe("OB-29 fix round (Sol, #408)", () => {
  test("runs directly without requiring an external hook script", async () => {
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
    ).toBe("ok");
    await session.close();
    const missing = await setup({}, { hookScript: join(dir, "gone.js") });
    const missingSession = await missing.adapter.openSession(missing.spec());
    await missingSession.close();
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
  test("models are read from --list-models including bare Anthropic/OpenAI IDs and ANSI stripping up to its footer", () => {
    const out = [
      "\x1b[1mAvailable models\x1b[0m  ·  114 models",
      "",
      "Open Source",
      "",
      "\x1b[36mdeepseek/deepseek-v4.1-flash\x1b[0m           fast hybrid-attention reasoning (default)",
      "stealth/glyph-cluster:free             free stealth model",
      "moonshotai/kimi-k3                     long-horizon coding",
      "",
      "Anthropic",
      "",
      "\x1b[1mclaude-sonnet-5-5\x1b[0m                      balanced coding model",
      "",
      "OpenAI",
      "",
      "gpt-6.3-astra                          latest flagship",
      "",
      "Docs:  https://commandcode.ai/docs/models",
      "should-not/be-parsed                   after docs footer",
      'Pass the full id, or just the short name after the last "/":',
      "cmd --model moonshotai/kimi-k2.5",
      "Decision models (headless only)",
      "typesafe/jev  typed questions in",
    ].join("\n");
    const parsed = parseCommandcodeModels(out);
    expect(parsed.map((m) => m.id)).toEqual([
      "deepseek/deepseek-v4.1-flash",
      "stealth/glyph-cluster:free",
      "moonshotai/kimi-k3",
      "claude-sonnet-5-5",
      "gpt-6.3-astra",
    ]);
    expect(parsed[0]?.label).toBe(
      "deepseek/deepseek-v4.1-flash — fast hybrid-attention reasoning (default)",
    );
    expect(parsed[3]?.label).toBe("claude-sonnet-5-5 — balanced coding model");
    for (const m of parsed) {
      expect(m.id).not.toContain("\u001b");
      expect(m.label ?? "").not.toContain("\u001b");
    }
  });

  test("usage() queries /v1/billing/credits and /v1/billing/subscriptions with redirect error", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const { adapter, dataDir } = await setup(
      {},
      {
        fetch: async (url, init) => {
          calls.push({ url, init });
          if (url.endsWith("/v1/billing/credits")) {
            return new Response(
              JSON.stringify({
                credits: { monthlyCredits: 7.5 },
                windowLimits: {
                  fiveHour: { used: 0.75, cap: 3, resetAt: 1_793_956_106_902 },
                  weekly: { used: 3, cap: 6, resetAt: 1_794_542_906_902 },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.endsWith("/v1/billing/subscriptions")) {
            return new Response(
              JSON.stringify({
                data: {
                  status: "active",
                  planId: "individual-go-v1",
                  currentPeriodEnd: "2026-12-06T02:55:59.000Z",
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("not found", { status: 404 });
        },
      },
    );
    const ccDir = join(
      accountDirs(dataDir, "commandcode").home,
      ".commandcode",
    );
    await mkdir(ccDir, { recursive: true });
    await writeFile(
      join(ccDir, "auth.json"),
      JSON.stringify({ apiKey: "cc_test_key_1234567890" }),
    );
    const usage = await adapter.usage?.();
    expect(calls.map((c) => c.url).sort()).toEqual([
      "https://api.commandcode.ai/v1/billing/credits",
      "https://api.commandcode.ai/v1/billing/subscriptions",
    ]);
    for (const c of calls) {
      expect(c.init.redirect).toBe("error");
    }
    expect(usage).toEqual({
      windows: [
        { name: "5-hour", usedPercent: 25, resetsAt: 1_793_956_106_902 },
        { name: "Weekly", usedPercent: 50, resetsAt: 1_794_542_906_902 },
        {
          name: "Monthly",
          usedPercent: 25,
          resetsAt: Date.parse("2026-12-06T02:55:59.000Z"),
        },
      ],
    });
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
    ).toBe("allow");
    expect(hookPolicy("shell_command", { command: "ls" })).toBe("allow");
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

  test("success result with error: null still completes cleanly, and resumed exit 1 after run_start does not retry", async () => {
    const ok = await setup({ FAKE_CC_NULL_ERROR: "1" });
    const s1 = await ok.adapter.openSession(ok.spec());
    const ev1 = await collect(
      s1.turn({ text: "ping" }, new AbortController().signal),
    );
    expect(ev1.at(-1)).toEqual({ type: "done" });
    await s1.close();

    const fail = await setup({ FAKE_CC_API_ERROR: "1" });
    const s2 = await fail.adapter.openSession(
      fail.spec(undefined, {
        resumeId: "11111111-2222-3333-4444-555555555555",
      }),
    );
    const ev2 = await collect(
      s2.turn({ text: "continue" }, new AbortController().signal),
    );
    expect(fail.launched).toHaveLength(1);
    expect(s2.resumeId).toBe("11111111-2222-3333-4444-555555555555");
    expect(ev2).toEqual([
      { type: "error", message: "Command Code stopped without an answer" },
    ]);
    await s2.close();
  });

  test("parseCommandcodeModels rejects generic hyphenated words, flags, and strips leftover control characters", () => {
    const out = [
      "high-quality   wrapped description that is not a model",
      "-flag-name   not a model",
      "claude-sonnet-5-5   best \x1bxcombo\x07 of speed",
      "gpt-6.3-astra   flagship model",
    ].join("\n");
    expect(parseCommandcodeModels(out)).toEqual([
      {
        id: "claude-sonnet-5-5",
        label: "claude-sonnet-5-5 — best xcombo of speed",
        reasoning: [],
      },
      {
        id: "gpt-6.3-astra",
        label: "gpt-6.3-astra — flagship model",
        reasoning: [],
      },
    ]);
  });

  test("parseCommandcodeCatalogEfforts + models() read per-model reasoningEfforts from the local catalog cache (ignoring symlinks)", async () => {
    const rawCatalog = {
      body: {
        data: [
          {
            id: "deepseek/deepseek-v4.1-flash",
            reasoningEfforts: ["off", "low", "high", "max"],
          },
          {
            id: "moonshotai/Kimi-K3.1-Pro",
            reasoningEfforts: ["low", "medium", "high", "INVALID LEVEL"],
          },
          {
            id: "google/gemini-helium",
            reasoningEfforts: ["low", "medium", "high", "xhigh"],
          },
        ],
      },
    };
    const parsedEfforts = parseCommandcodeCatalogEfforts(rawCatalog);
    expect(parsedEfforts.get("deepseek/deepseek-v4.1-flash")).toEqual([
      "off",
      "low",
      "high",
      "max",
    ]);
    expect(parsedEfforts.get("moonshotai/kimi-k3.1-pro")).toEqual([
      "low",
      "medium",
      "high",
    ]);

    const { adapter, dataDir } = await setup(
      {},
      {
        run: async () => ({
          code: 0,
          stdout: [
            "deepseek/deepseek-v4.1-flash   fast hybrid-attention reasoning",
            "moonshotai/kimi-k3.1-pro       frontier reasoning",
            "google/gemini-helium           fast reasoning",
            "plain/no-effort-model          no effort metadata",
          ].join("\n"),
        }),
      },
    );
    const cacheDir = join(
      accountDirs(dataDir, "commandcode", "default").home,
      ".commandcode",
      "cache",
      "model-catalog",
      "v1",
    );
    await mkdir(cacheDir, { recursive: true });
    await writeFile(
      join(cacheDir, "catalog-live.json"),
      JSON.stringify(rawCatalog),
    );
    const outsideFile = join(dataDir, "outside.json");
    await writeFile(
      outsideFile,
      JSON.stringify({
        body: {
          data: [
            { id: "plain/no-effort-model", reasoningEfforts: ["low", "high"] },
          ],
        },
      }),
    );
    await symlink(outsideFile, join(cacheDir, "catalog-symlink.json"));

    const models = await adapter.models?.("default");
    expect(models).toEqual([
      {
        id: "deepseek/deepseek-v4.1-flash",
        label: "deepseek/deepseek-v4.1-flash — fast hybrid-attention reasoning",
        reasoning: ["off", "low", "high", "max"],
      },
      {
        id: "moonshotai/kimi-k3.1-pro",
        label: "moonshotai/kimi-k3.1-pro — frontier reasoning",
        reasoning: ["low", "medium", "high"],
      },
      {
        id: "google/gemini-helium",
        label: "google/gemini-helium — fast reasoning",
        reasoning: ["low", "medium", "high", "xhigh"],
      },
      {
        id: "plain/no-effort-model",
        label: "plain/no-effort-model — no effort metadata",
        reasoning: [],
      },
    ]);
  });

  test("canonical reasoning 'none' maps to Command Code's '--effort off'", async () => {
    const { adapter, spec, launched } = await setup();
    const session = await adapter.openSession(
      spec(undefined, {
        model: "deepseek/deepseek-v4.1-flash",
        reasoning: "none",
      }),
    );
    await collect(
      session.turn({ text: "hello" }, new AbortController().signal),
    );
    const argv = launched[0] ?? [];
    expect(argv).toContain("--effort");
    const idx = argv.indexOf("--effort");
    expect(argv[idx + 1]).toBe("off");
    await session.close();
  });

  test("emits resolvedModel reported in Command Code JSONL events and result", async () => {
    const dir = await mkdtemp(join(tmpdir(), "boky-cc-model-"));
    dirs.push(dir);
    const { adapter, spec } = await setup(
      {},
      {
        spawn: () => {
          const lines = [
            JSON.stringify({
              type: "event",
              event: { type: "run_start", sessionId: "sess_model_1" },
            }),
            JSON.stringify({
              type: "event",
              event: {
                type: "text_delta",
                delta: "Answered.",
              },
            }),
            JSON.stringify({
              type: "event",
              event: {
                type: "model_request_end",
                model: "deepseek/deepseek-v4.1-flash-20260401",
                usage: {
                  inputTokens: 120,
                  outputTokens: 15,
                  cacheReadTokens: 0,
                },
              },
            }),
            JSON.stringify({
              type: "result",
              subtype: "success",
              sessionId: "sess_model_1",
            }),
          ].join("\n");
          return {
            stdout: new Response(`${lines}\n`)
              .body as ReadableStream<Uint8Array>,
            stderr: new Response("").body as ReadableStream<Uint8Array>,
            exited: Promise.resolve(0),
            kill: () => {},
          };
        },
      },
    );
    const session = await adapter.openSession(
      spec(undefined, { model: "deepseek/deepseek-v4.1-flash" }),
    );
    const events = await collect(
      session.turn({ text: "hello" }, new AbortController().signal),
    );
    expect(events).toContainEqual({
      type: "model_info",
      resolvedModel: "deepseek/deepseek-v4.1-flash-20260401",
    });
    await session.close();
  });
});

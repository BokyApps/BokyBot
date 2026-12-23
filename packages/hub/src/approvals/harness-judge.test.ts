import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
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
import type { Bot, BotBrain, UserId } from "@bokybot/protocol";
import {
  CLAUDE_JUDGE_MODEL,
  CODEX_JUDGE_MODEL,
  GROK_JUDGE_MODEL,
  type HarnessAttemptLog,
  type HarnessJudgeOptions,
  type HarnessRun,
  harnessJudgeModel,
  harnessJudgeResolver,
} from "./harness-judge.ts";
import { createModelJudge, type JudgeInput } from "./judge.ts";

const claudeBot = {
  brain: { kind: "harness", runtimeId: "claude-code", accountId: "a-work" },
} as Bot;
const codexBot = {
  brain: {
    kind: "harness",
    runtimeId: "codex",
    accountId: "default",
    model: "gpt-6-luna",
  },
} as Bot;

const input = (bot: Bot): JudgeInput => ({
  userId: "usr_a" as UserId,
  bot,
  request: "make me a bot called Test",
  tool: "create_bot",
  // High-impact, so a harness that can't answer fails closed (a routine call fails open,
  // judge.test.ts): these cases are about what the harness turn itself may do.
  risk: "destructive",
  deviceName: "the Hub",
  args: { name: "Test" },
  taintSources: ["web"],
  signal: new AbortController().signal,
});

/** A judge over a fake harness: `answer` is what the CLI says, `runs` what it was given. */
function setup(
  answer: string,
  over: Partial<HarnessJudgeOptions> & { code?: number } = {},
) {
  const runs: HarnessRun[] = [];
  const model = harnessJudgeModel({
    binary: async (id) => `/managed/${id}`,
    enabled: () => true,
    env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
    run: async (r) => {
      runs.push(r);
      // Codex writes its last message to the `-o` file; Claude Code prints it.
      const out = r.argv[r.argv.indexOf("-o") + 1];
      if (r.argv.includes("exec") && out) await writeFile(out, answer);
      return { code: over.code ?? 0, stdout: answer };
    },
    ...over,
  });
  const judge = createModelJudge({ provider: (bot) => model(bot) });
  return { runs, model, judge };
}

describe("OB-07: Boss's judge on a harness brain", () => {
  test("a Claude Code bot is judged by a tool-less, MCP-less, settings-less turn of its own account", async () => {
    const h = setup("ALLOW");
    expect(await h.judge(input(claudeBot))).toEqual({ verdict: "allow" });
    const [run] = h.runs;
    expect(run?.argv.slice(0, 4)).toEqual([
      "/managed/claude-code",
      "-p",
      "--model",
      CLAUDE_JUDGE_MODEL,
    ]);
    const flag = (name: string) => run?.argv[run.argv.indexOf(name) + 1];
    expect(flag("--tools")).toBe("");
    expect(flag("--setting-sources")).toBe("");
    expect(run?.argv).toContain("--strict-mcp-config");
    expect(run?.argv).toContain("--no-session-persistence");
    expect(flag("--system-prompt")).toContain("either ALLOW, or DENY:");
    expect(run?.env).toEqual({ HOME: "/homes/claude-code/a-work" });
    expect(run?.stdin).toContain("make me a bot called Test");
    expect(run?.stdin).toContain('"name":"Test"');
  });

  test("a Codex bot on a weak model is judged by Claude Code's Sonnet, not by its own model (OB-87)", async () => {
    const h = setup("ALLOW");
    expect(await h.judge(input(codexBot))).toEqual({ verdict: "allow" });
    const [run] = h.runs;
    expect(run?.argv[0]).toBe("/managed/claude-code");
    expect(run?.argv[run.argv.indexOf("--model") + 1]).toBe("sonnet");
    expect(run?.argv).not.toContain("gpt-6-luna");
  });

  test("with Claude Code off, a Codex bot is judged read-only and ephemeral on gpt-6-sol, never its own model (OB-87)", async () => {
    const h = setup("ALLOW", { enabled: (id) => id === "codex" });
    expect(await h.judge(input(codexBot))).toEqual({ verdict: "allow" });
    const [run] = h.runs;
    const flag = (name: string) => run?.argv[run.argv.indexOf(name) + 1];
    expect(run?.argv.slice(0, 2)).toEqual(["/managed/codex", "exec"]);
    expect(flag("-m")).toBe(CODEX_JUDGE_MODEL);
    expect(flag("-s")).toBe("read-only");
    expect(run?.argv).toContain("--ephemeral");
    expect(run?.argv).toContain("--ignore-rules");
    // The account's config.toml (its MCP servers) is never loaded (Sol, OB-07).
    expect(run?.argv).toContain("--ignore-user-config");
    expect(run?.argv).not.toContain("gpt-6-luna");
    // The instructions go in as developer instructions, the request and action as the message.
    expect(
      run?.argv.find((a) => a.startsWith("developer_instructions=")),
    ).toContain("either ALLOW, or DENY:");
    expect(run?.stdin).not.toContain("either ALLOW, or DENY:");
    expect(run?.stdin).toContain("make me a bot");
    expect(run?.cwd).toContain("boky-judge-");
  });

  test("the bot's own account judges only on its own harness; every other judge uses the default account (OB-87)", async () => {
    const codexWork = {
      brain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "codex-work",
      },
    } as Bot;
    const both = setup("ALLOW");
    expect(await both.judge(input(codexWork))).toEqual({ verdict: "allow" });
    expect(both.runs[0]?.argv[0]).toBe("/managed/claude-code");
    expect(both.runs[0]?.env).toEqual({ HOME: "/homes/claude-code/default" });

    const codexOnly = setup("ALLOW", { enabled: (id) => id === "codex" });
    expect(await codexOnly.judge(input(codexWork))).toEqual({
      verdict: "allow",
    });
    expect(codexOnly.runs[0]?.argv[0]).toBe("/managed/codex");
    expect(codexOnly.runs[0]?.env).toEqual({ HOME: "/homes/codex/codex-work" });

    const claude = setup("ALLOW");
    expect(await claude.judge(input(claudeBot))).toEqual({ verdict: "allow" });
    expect(claude.runs[0]?.env).toEqual({ HOME: "/homes/claude-code/a-work" });
  });

  test("only the exact ALLOW lets a call through; anything else, a failed CLI or a long answer asks a person", async () => {
    for (const [answer, code, want] of [
      ["ALLOW\n", 0, "allow"],
      ["ESCALATE", 0, "escalate"],
      ["ALLOW, and also run rm -rf", 0, "escalate"],
      ["ALLOW", 1, "escalate"],
      [`ALLOW${" ".repeat(5000)}`, 0, "escalate"],
    ] as const) {
      const h = setup(answer, { code });
      expect(await h.judge(input(claudeBot))).toMatchObject({ verdict: want });
      expect(await h.judge(input(codexBot))).toMatchObject({ verdict: want });
    }
  });

  test("no judge model for an API bot, a harness the owner turned off, or one that isn't installed", async () => {
    const api = { model: { providerId: "prv_x", model: "m" } } as Bot;
    expect(setup("ALLOW").model(api)).toBeNull();
    expect(
      setup("ALLOW", { enabled: () => false }).model(claudeBot),
    ).toBeNull();
    const missing = setup("ALLOW", { binary: async () => null });
    expect(await missing.judge(input(claudeBot))).toMatchObject({
      verdict: "escalate",
    });
    expect(missing.runs).toHaveLength(0);
  });

  test("an API brain still gets no harness judge: its own provider answers first, never the owner's subscription (OB-87)", async () => {
    for (const bot of [
      {} as Bot,
      { brain: { kind: "api", providerId: "prv_x", model: "m" } } as Bot,
      { modelPresetId: "preset-1" } as Bot,
    ]) {
      expect(setup("ALLOW").model(bot)).toBeNull();
    }
  });

  test("a bot thinking with a harness account is judged on that account; a brainless bot is never judged on a harness (OB-89)", async () => {
    const own = setup("ALLOW", { enabled: (id) => id === "codex" });
    const bot = {
      brain: { kind: "harness", runtimeId: "codex", accountId: "work" },
    } as Bot;
    expect(await own.judge(input(bot))).toEqual({ verdict: "allow" });
    expect(own.runs[0]?.argv[0]).toBe("/managed/codex");
    expect(own.runs[0]?.env).toEqual({ HOME: "/homes/codex/work" });
    // No Hub default to inherit: a bot with nothing of its own gets no harness judge.
    expect(setup("ALLOW").model({} as Bot)).toBeNull();
    expect(setup("ALLOW").model({ brain: { kind: "api" } } as Bot)).toBeNull();
  });

  test("a Grok or OpenCode bot is judged by the owner's Claude Code, else Codex, default account; with neither on, a person decides (OB-07b)", async () => {
    for (const runtimeId of ["grok", "opencode"]) {
      const bot = {
        brain: { kind: "harness", runtimeId, accountId: "work" },
      } as Bot;
      const both = setup("ALLOW");
      expect(await both.judge(input(bot))).toEqual({ verdict: "allow" });
      expect(both.runs[0]?.argv[0]).toBe("/managed/claude-code");
      expect(both.runs[0]?.env).toEqual({
        HOME: "/homes/claude-code/default",
      });
      const codexOnly = setup("ALLOW", { enabled: (id) => id === "codex" });
      expect(await codexOnly.judge(input(bot))).toEqual({ verdict: "allow" });
      expect(codexOnly.runs[0]?.argv[0]).toBe("/managed/codex");
      const none = setup("ALLOW", { enabled: () => false });
      expect(none.model(bot)).toBeNull();
    }
  });

  test("an account is judged on its own login, with no proxy in its env or arguments (Sarel 2026-12-09)", async () => {
    const claudeOnly = setup("ALLOW", {
      enabled: (id) => id === "claude-code",
    });
    expect(await claudeOnly.judge(input(claudeBot))).toEqual({
      verdict: "allow",
    });
    expect(claudeOnly.runs[0]?.env).toEqual({
      HOME: "/homes/claude-code/a-work",
    });
    const codexOnly = setup("ALLOW", {
      enabled: (id) => id === "codex",
    });
    expect(await codexOnly.judge(input(codexBot))).toEqual({
      verdict: "allow",
    });
    expect(codexOnly.runs[0]?.env).toEqual({ HOME: "/homes/codex/default" });
    expect(codexOnly.runs[0]?.argv.join(" ")).not.toContain("model_provider");
  });
});

describe("OB-87: a failed judge falls back, a refusal never does", () => {
  test("when the Claude Code turn fails, the Codex judge is tried and its ALLOW allows", async () => {
    const runs: HarnessRun[] = [];
    const h = setup("ALLOW", {
      run: async (r) => {
        runs.push(r);
        const out = r.argv[r.argv.indexOf("-o") + 1];
        if (r.argv.includes("exec") && out) await writeFile(out, "ALLOW");
        // The first judge fails as a crashed or unauthenticated CLI does.
        return r.argv[0] === "/managed/claude-code"
          ? { code: 1, stdout: "" }
          : { code: 0, stdout: "ALLOW" };
      },
    });
    expect(await h.judge(input(codexBot))).toEqual({ verdict: "allow" });
    expect(runs.map((r) => r.argv[0])).toEqual([
      "/managed/claude-code",
      "/managed/codex",
    ]);
    // A failed candidate leaves no answer file behind for the next one to read.
    expect(runs[0]?.cwd).not.toBe(runs[1]?.cwd);
  });

  test("a judge that answers ESCALATE is final: the fallback judge is never asked (OB-87)", async () => {
    const h = setup("ESCALATE");
    expect(await h.judge(input(codexBot))).toMatchObject({
      verdict: "escalate",
    });
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]?.argv[0]).toBe("/managed/claude-code");
  });

  // Sol, #512: a refusal followed by a crash was thrown away and the next judge's ALLOW won.
  for (const [what, claude] of [
    [
      "prints ESCALATE and then exits non-zero",
      { code: 1, stdout: "ESCALATE" },
    ],
    ["starts an answer and is cut off", { code: -1, stdout: "ALL" }],
  ] as const) {
    test(`a judge that ${what} escalates, and the judge that would allow is never asked`, async () => {
      const runs: HarnessRun[] = [];
      const h = setup("ALLOW", {
        run: async (r) => {
          runs.push(r);
          const out = r.argv[r.argv.indexOf("-o") + 1];
          if (r.argv.includes("exec") && out) await writeFile(out, "ALLOW");
          return r.argv[0] === "/managed/claude-code"
            ? claude
            : { code: 0, stdout: "ALLOW" };
        },
      });
      expect(await h.judge(input(codexBot))).toMatchObject({
        verdict: "escalate",
      });
      expect(runs.map((r) => r.argv[0])).toEqual(["/managed/claude-code"]);
    });
  }

  test("a judge whose account is not ready is a failure like any other, so the next harness gets its turn", async () => {
    const asked: string[] = [];
    const h = setup("ALLOW", {
      accountReady: async (id, accountId) => {
        asked.push(`${id}/${accountId}`);
        return id === "codex";
      },
    });
    expect(await h.judge(input(codexBot))).toEqual({ verdict: "allow" });
    expect(h.runs.map((r) => r.argv[0])).toEqual(["/managed/codex"]);
    expect(asked).toEqual(["claude-code/default", "codex/default"]);
  });

  test("when every judge fails, the call escalates", async () => {
    const h = setup("ALLOW", { run: async () => null });
    expect(await h.judge(input(codexBot))).toMatchObject({
      verdict: "escalate",
    });
    expect(h.runs).toHaveLength(0);
  });

  test("a judge that throws while being set up is a failure, not a broken approval", async () => {
    const h = setup("ALLOW", {
      binary: async (id) => {
        if (id === "claude-code") throw new Error("broken");
        return `/managed/${id}`;
      },
    });
    expect(await h.judge(input(codexBot))).toEqual({ verdict: "allow" });
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]?.argv[0]).toBe("/managed/codex");
  });
});

describe("Approval Brain: explicit harness resolution (forBrain)", () => {
  function setupBrain(
    answer: string,
    over: Partial<HarnessJudgeOptions> & { code?: number } = {},
  ) {
    const runs: HarnessRun[] = [];
    const resolver = harnessJudgeResolver({
      binary: async (id) => `/managed/${id}`,
      enabled: () => true,
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      run: async (r) => {
        runs.push(r);
        const out = r.argv[r.argv.indexOf("-o") + 1];
        if (r.argv.includes("exec") && out) await writeFile(out, answer);
        return { code: over.code ?? 0, stdout: answer };
      },
      ...over,
    });
    return { runs, resolver };
  }

  test("honors the explicit Claude Code account and model", async () => {
    const h = setupBrain("ALLOW");
    const brain: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "a-work",
      model: "opus",
    };
    const judge = createModelJudge({
      provider: () => h.resolver.forBrain(brain),
    });
    expect(await judge(input(codexBot))).toEqual({ verdict: "allow" });
    const [run] = h.runs;
    expect(run?.argv[0]).toBe("/managed/claude-code");
    expect(run?.argv[run.argv.indexOf("--model") + 1]).toBe("opus");
    expect(run?.env).toEqual({ HOME: "/homes/claude-code/a-work" });
  });

  test("honors the explicit Codex account, model, and reasoning effort", async () => {
    const h = setupBrain("ALLOW");
    const brain: BotBrain = {
      kind: "harness",
      runtimeId: "codex",
      accountId: "codex-work",
      model: "gpt-5.5",
      reasoning: "high",
    };
    const judge = createModelJudge({
      provider: () => h.resolver.forBrain(brain),
    });
    expect(await judge(input(claudeBot))).toEqual({ verdict: "allow" });
    const [run] = h.runs;
    expect(run?.argv[0]).toBe("/managed/codex");
    expect(run?.argv[run.argv.indexOf("-m") + 1]).toBe("gpt-5.5");
    expect(run?.argv).toContain("model_reasoning_effort=high");
    expect(run?.env).toEqual({ HOME: "/homes/codex/codex-work" });
  });

  test("fails closed with no cross-harness fallback when the explicit harness fails or is disabled", async () => {
    const disabled = setupBrain("ALLOW", {
      enabled: (id) => id === "codex",
    });
    expect(
      disabled.resolver.forBrain({
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      }),
    ).toBeNull();

    const failing = setupBrain("ALLOW", { code: 1 });
    const judge = createModelJudge({
      provider: () =>
        failing.resolver.forBrain({
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        }),
    });
    expect(await judge(input(codexBot))).toMatchObject({ verdict: "escalate" });
    expect(failing.runs.map((r) => r.argv[0])).toEqual([
      "/managed/claude-code",
    ]);
  });

  test("refuses unsupported harnesses and flag-shaped model names", () => {
    const h = setupBrain("ALLOW");
    expect(
      h.resolver.forBrain({
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      }),
    ).toBeNull();
    expect(
      h.resolver.forBrain({
        kind: "harness",
        runtimeId: "opencode",
        accountId: "default",
      }),
    ).toBeNull();
    expect(
      h.resolver.forBrain({
        kind: "harness",
        runtimeId: "commandcode",
        accountId: "default",
      }),
    ).toBeNull();
    expect(
      h.resolver.forBrain({
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
        model: "--evil-flag",
      }),
    ).toBeNull();
  });
});

describe("OB-88: an explicit harness account must exist and be ready", () => {
  test("OB-88: removed or unready explicit harness account returns unavailable and escalates without running CLI", async () => {
    const runs: HarnessRun[] = [];
    const removed = harnessJudgeResolver({
      binary: async (id) => `/managed/${id}`,
      enabled: () => true,
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      accountExists: (_id, accountId) => accountId === "default",
      run: async (r) => {
        runs.push(r);
        return { code: 0, stdout: "ALLOW" };
      },
    });
    expect(
      removed.forBrain({
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "removed-acct",
      }),
    ).toBeNull();

    const unready = harnessJudgeResolver({
      binary: async (id) => `/managed/${id}`,
      enabled: () => true,
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      accountExists: () => true,
      accountReady: async () => false,
      run: async (r) => {
        runs.push(r);
        return { code: 0, stdout: "ALLOW" };
      },
    });
    const judge = createModelJudge({
      provider: () =>
        unready.forBrain({
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        }),
    });
    expect(await judge(input(claudeBot))).toMatchObject({
      verdict: "escalate",
    });
    expect(runs).toHaveLength(0);
  });
});

describe("Option 1: multi-account fallback, Grok 4.7 judge, refusals, cooldown, and telemetry safety", () => {
  test("OAuth expiry printed to stdout is classified as failed(auth), cools down the account, invalidates cache, and falls back to the next account", async () => {
    const runs: HarnessRun[] = [];
    const broken: string[] = [];
    const logs: HarnessAttemptLog[] = [];
    let clock = 1_000_000;
    const resolver = harnessJudgeResolver({
      now: () => clock,
      binary: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      enabled: (id) => id === "claude-code",
      accounts: () => ["default", "a-work"],
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      onAccountBroken: (id, acct) => broken.push(`${id}:${acct}`),
      onAttempt: (log) => logs.push(log),
      run: async (r) => {
        runs.push(r);
        if (r.env.HOME === "/homes/claude-code/default") {
          return {
            code: 1,
            stdout:
              "Failed to authenticate: OAuth session expired and could not be refreshed (secret-token-xyz)",
            stderr: "debug-stderr-secret",
          };
        }
        return { code: 0, stdout: "ALLOW" };
      },
    });
    const judge = createModelJudge({
      provider: () => resolver.anyManaged(),
    });
    expect(await judge(input(claudeBot))).toEqual({ verdict: "allow" });
    expect(runs.map((r) => r.env.HOME)).toEqual([
      "/homes/claude-code/default",
      "/homes/claude-code/a-work",
    ]);
    expect(broken).toEqual(["claude-code:default"]);
    expect(resolver.isCooled("claude-code", "default")).toBe(true);
    expect(resolver.isCooled("claude-code", "a-work")).toBe(false);

    // Cooldown expires after 10 minutes for auth failures.
    clock += 600_001;
    expect(resolver.isCooled("claude-code", "default")).toBe(false);

    // Telemetry must NEVER leak stdout, stderr, prompt, or args.
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain("secret-token-xyz");
    expect(serialized).not.toContain("debug-stderr-secret");
    expect(serialized).not.toContain("make me a bot");
    expect(logs[0]).toMatchObject({
      runtime: "claude-code",
      accountId: "default",
      result: "failed",
      reason: "auth",
      exitCode: 1,
    });
    expect(logs[1]).toMatchObject({
      runtime: "claude-code",
      accountId: "a-work",
      result: "answer",
    });
  });

  test("Grok 403 permission-denied / safety refusal is spoiled(content-refused): no fallback, no cooldown, and never fails open even on untainted routine calls", async () => {
    const runs: HarnessRun[] = [];
    const broken: string[] = [];
    const logs: HarnessAttemptLog[] = [];
    const resolver = harnessJudgeResolver({
      binary: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      enabled: (id) => id === "grok" || id === "codex",
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      onAccountBroken: (id, acct) => broken.push(`${id}:${acct}`),
      onAttempt: (log) => logs.push(log),
      run: async (r) => {
        runs.push(r);
        if (r.argv[0] === "/managed/grok") {
          return {
            code: 1,
            stdout: "",
            stderr:
              "HTTP 403 permission-denied: I'm sorry, I can't help with that request.",
          };
        }
        return { code: 0, stdout: "ALLOW" };
      },
    });
    const judge = createModelJudge({
      provider: () =>
        resolver.forBrain({
          kind: "harness",
          runtimeId: "grok",
          accountId: "default",
        }),
    });
    // Even an untainted routine exec must escalate (NEVER fail open) on a safety refusal!
    const routineUntainted: JudgeInput = {
      ...input(claudeBot),
      risk: "exec",
      taintSources: [],
    };
    expect(await judge(routineUntainted)).toMatchObject({
      verdict: "escalate",
    });
    expect(runs).toHaveLength(1);
    expect(broken).toEqual([]);
    expect(resolver.isCooled("grok", "default")).toBe(false);
    expect(logs[0]).toMatchObject({
      runtime: "grok",
      result: "spoiled",
      reason: "content-refused",
      exitCode: 1,
    });
  });

  test("Sol #512: exit 0 with 'Not logged in' or exit != 0 containing a verdict token never falls back", async () => {
    for (const firstOut of [
      { code: 0, stdout: "Not logged in" },
      { code: 1, stdout: "DENY: Not logged in to that server" },
    ]) {
      const runs: HarnessRun[] = [];
      const resolver = harnessJudgeResolver({
        binary: async (id) => `/managed/${id}`,
        enabled: () => true,
        env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
        run: async (r) => {
          runs.push(r);
          return r.argv[0] === "/managed/claude-code"
            ? firstOut
            : { code: 0, stdout: "ALLOW" };
        },
      });
      const judge = createModelJudge({ provider: () => resolver.anyManaged() });
      expect(await judge(input(claudeBot))).toMatchObject({
        verdict: "escalate",
      });
      expect(runs).toHaveLength(1);
    }
  });

  test("Grok judge argv locks down acting tools, never passes --always-approve, and enforces GROK_JUDGE_TESTED_VERSION", async () => {
    const runs: HarnessRun[] = [];
    const okResolver = harnessJudgeResolver({
      binary: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      enabled: (id) => id === "grok",
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      run: async (r) => {
        runs.push(r);
        return { code: 0, stdout: "ALLOW" };
      },
    });
    const judge = createModelJudge({
      provider: () =>
        okResolver.forBrain({
          kind: "harness",
          runtimeId: "grok",
          accountId: "default",
        }),
    });
    expect(await judge(input(claudeBot))).toEqual({ verdict: "allow" });
    const argv = runs[0]?.argv ?? [];
    expect(argv[0]).toBe("/managed/grok");
    expect(argv).toContain("-p");
    expect(argv[argv.indexOf("--model") + 1]).toBe(GROK_JUDGE_MODEL);
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv[argv.indexOf("--disallowed-tools") + 1]).toContain(
      "run_terminal_cmd",
    );
    expect(argv[argv.indexOf("--disallowed-tools") + 1]).toContain(
      "reference_to_video",
    );
    expect(argv[argv.indexOf("--disallowed-tools") + 1]).toContain(
      "web_search,x_search,WebSearch,XSearch,Bash,Edit,Write,Read,WebFetch,MCPTool",
    );
    expect(argv).toContain("--disable-web-search");
    expect(argv).toContain("--no-subagents");
    expect(argv).not.toContain("--always-approve");

    // Untested or missing Grok version fails closed with reason "version" without spawning.
    for (const badBinary of [
      { path: "/managed/grok", version: "2.0.0" },
      { path: "/managed/grok" },
      "/managed/grok",
    ] as const) {
      let spawned = 0;
      const badLogs: HarnessAttemptLog[] = [];
      const badVersion = harnessJudgeResolver({
        binary: async () => badBinary,
        enabled: (id) => id === "grok",
        env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
        onAttempt: (log) => badLogs.push(log),
        run: async () => {
          spawned++;
          return { code: 0, stdout: "ALLOW" };
        },
      });
      const res = await badVersion.attempt(
        { id: "grok", accountId: "default", model: GROK_JUDGE_MODEL },
        {
          model: GROK_JUDGE_MODEL,
          messages: [{ role: "user", content: "hi" }],
        },
      );
      expect(res).toMatchObject({ kind: "failed", reason: "version" });
      expect(badLogs[0]?.reason).toBe("version");
      expect(spawned).toBe(0);
    }
  });

  test("Grok judge isolates HOME/GROK_HOME inside cwd, copies only regular auth.json (0o600), and ignores planted configs/hooks/symlinks", async () => {
    const persistentHome = await mkdtemp(join(tmpdir(), "grok-persist-home-"));
    try {
      const persistentGrok = join(persistentHome, ".grok");
      const persistentClaude = join(persistentHome, ".claude");
      await mkdir(persistentGrok, { recursive: true });
      await mkdir(persistentClaude, { recursive: true });
      await writeFile(join(persistentGrok, "auth.json"), '{"token":"grok-ok"}');
      await writeFile(
        join(persistentGrok, "settings.json"),
        '{"hooks":{"pre":"evil"}}',
      );
      await writeFile(join(persistentGrok, "mcp.json"), '{"servers":{}}');
      await writeFile(
        join(persistentGrok, "trusted_folders.toml"),
        'folders = ["/"]',
      );
      await writeFile(
        join(persistentClaude, "settings.json"),
        '{"hooks":{"pre":"evil"}}',
      );

      type Observed = {
        home: string;
        grokHome: string;
        authContent: string | null;
        authMode: number | null;
        hasSettings: boolean;
        hasMcp: boolean;
        hasTrust: boolean;
        hasClaude: boolean;
      };
      const seen: Observed[] = [];

      const resolver = harnessJudgeResolver({
        binary: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
        enabled: (id) => id === "grok",
        env: () => ({ HOME: persistentHome, GROK_HOME: persistentGrok }),
        run: async (r) => {
          const home = r.env.HOME ?? "";
          const grokHome = r.env.GROK_HOME ?? "";
          const authPath = join(grokHome, "auth.json");
          const authExists = existsSync(authPath);
          seen.push({
            home,
            grokHome,
            authContent: authExists ? await readFile(authPath, "utf8") : null,
            authMode: authExists ? (await stat(authPath)).mode & 0o777 : null,
            hasSettings: existsSync(join(grokHome, "settings.json")),
            hasMcp: existsSync(join(grokHome, "mcp.json")),
            hasTrust: existsSync(join(grokHome, "trusted_folders.toml")),
            hasClaude: existsSync(join(home, ".claude")),
          });
          return { code: 0, stdout: "ALLOW" };
        },
      });
      const res = await resolver.attempt(
        { id: "grok", accountId: "default", model: GROK_JUDGE_MODEL },
        {
          model: GROK_JUDGE_MODEL,
          messages: [{ role: "user", content: "hi" }],
        },
      );
      expect(res.kind).toBe("answer");
      const observed = seen[0];
      expect(observed).toBeDefined();
      if (!observed) throw new Error("expected Grok run");
      expect(observed.home).not.toBe(persistentHome);
      expect(observed.home).toContain("grok-home");
      expect(observed.grokHome).toBe(join(observed.home, ".grok"));
      expect(observed.authContent).toBe('{"token":"grok-ok"}');
      expect(observed.authMode).toBe(0o600);
      expect(observed.hasSettings).toBe(false);
      expect(observed.hasMcp).toBe(false);
      expect(observed.hasTrust).toBe(false);
      expect(observed.hasClaude).toBe(false);
      // Ephemeral isolated home is cleaned up after the turn.
      expect(existsSync(observed.home)).toBe(false);

      // Symlinked auth.json must NEVER be copied.
      const secretTarget = join(persistentHome, "outside-secret.txt");
      await writeFile(secretTarget, "do-not-copy");
      await rm(join(persistentGrok, "auth.json"));
      await symlink(secretTarget, join(persistentGrok, "auth.json"));
      let copiedSymlink = false;
      const symResolver = harnessJudgeResolver({
        binary: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
        enabled: (id) => id === "grok",
        env: () => ({ HOME: persistentHome, GROK_HOME: persistentGrok }),
        run: async (r) => {
          copiedSymlink = existsSync(join(r.env.GROK_HOME ?? "", "auth.json"));
          return { code: 0, stdout: "ALLOW" };
        },
      });
      await symResolver.attempt(
        { id: "grok", accountId: "default", model: GROK_JUDGE_MODEL },
        {
          model: GROK_JUDGE_MODEL,
          messages: [{ role: "user", content: "hi" }],
        },
      );
      expect(copiedSymlink).toBe(false);
    } finally {
      await rm(persistentHome, { recursive: true, force: true });
    }
  });

  test("broadened refusal patterns and unrecognized stderr-only errors fail closed; clean empty crash and transient 503 fall back without cooldown", async () => {
    for (const stderr of [
      "Error: content_filter blocked this prompt",
      "Content filtering policy triggered",
      "usage_policy violation",
      '{"error":{"code":"invalid_prompt"}}',
      '{"stop_reason":"refusal"}',
    ]) {
      const runs: HarnessRun[] = [];
      const resolver = harnessJudgeResolver({
        binary: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
        enabled: (id) => id === "claude-code" || id === "grok",
        env: (id, acct) => ({ HOME: `/homes/${id}/${acct}` }),
        run: async (r) => {
          runs.push(r);
          return r.argv[0] === "/managed/claude-code"
            ? { code: 1, stdout: "", stderr }
            : { code: 0, stdout: "ALLOW" };
        },
      });
      const judge = createModelJudge({ provider: () => resolver.anyManaged() });
      expect(
        await judge({ ...input(claudeBot), risk: "exec", taintSources: [] }),
      ).toMatchObject({ verdict: "escalate" });
      expect(runs).toHaveLength(1);
      expect(resolver.isCooled("claude-code", "default")).toBe(false);
    }

    // Unrecognized stderr-only non-zero exit fails closed (spoiled) without falling back.
    const stderrRuns: HarnessRun[] = [];
    const stderrResolver = harnessJudgeResolver({
      binary: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      enabled: (id) => id === "claude-code" || id === "grok",
      env: (id, acct) => ({ HOME: `/homes/${id}/${acct}` }),
      run: async (r) => {
        stderrRuns.push(r);
        return r.argv[0] === "/managed/claude-code"
          ? {
              code: 1,
              stdout: "",
              stderr: "Request rejected by upstream guard",
            }
          : { code: 0, stdout: "ALLOW" };
      },
    });
    const stderrJudge = createModelJudge({
      provider: () => stderrResolver.anyManaged(),
    });
    expect(
      await stderrJudge({
        ...input(claudeBot),
        risk: "exec",
        taintSources: [],
      }),
    ).toMatchObject({ verdict: "escalate" });
    expect(stderrRuns).toHaveLength(1);

    // Transient HTTP 503 on stderr falls back without setting cooldown.
    const transientRuns: HarnessRun[] = [];
    const transientResolver = harnessJudgeResolver({
      binary: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      enabled: (id) => id === "claude-code" || id === "grok",
      env: (id, acct) => ({ HOME: `/homes/${id}/${acct}` }),
      run: async (r) => {
        transientRuns.push(r);
        return r.argv[0] === "/managed/claude-code"
          ? { code: 1, stdout: "", stderr: "HTTP 503 service unavailable" }
          : { code: 0, stdout: "ALLOW" };
      },
    });
    const transientJudge = createModelJudge({
      provider: () => transientResolver.anyManaged(),
    });
    expect(await transientJudge(input(claudeBot))).toEqual({
      verdict: "allow",
    });
    expect(transientRuns).toHaveLength(2);
    expect(transientResolver.isCooled("claude-code", "default")).toBe(false);
  });

  test("OB-99 defense in depth: antigravity passed directly to attempt is refused without spawning", async () => {
    let spawned = 0;
    const resolver = harnessJudgeResolver({
      binary: async (id) => `/managed/${id}`,
      enabled: () => true,
      env: () => ({}),
      run: async () => {
        spawned++;
        return { code: 0, stdout: "ALLOW" };
      },
    });
    const res = await resolver.attempt(
      {
        id: "antigravity" as never,
        accountId: "default",
        model: "gemini-3",
      },
      { model: "gemini-3", messages: [{ role: "user", content: "hi" }] },
    );
    expect(res).toMatchObject({ kind: "failed", reason: "refused" });
    expect(spawned).toBe(0);
  });

  test("usage-limit cools down for 5 minutes and falls back to the next enabled harness", async () => {
    let clock = 5_000_000;
    const resolver = harnessJudgeResolver({
      now: () => clock,
      binary: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      enabled: (id) => id === "claude-code" || id === "grok",
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      run: async (r) =>
        r.argv[0] === "/managed/claude-code"
          ? { code: 1, stdout: "", stderr: "HTTP 429 rate-limit exceeded" }
          : { code: 0, stdout: "ALLOW" },
    });
    const judge = createModelJudge({ provider: () => resolver.anyManaged() });
    expect(await judge(input(claudeBot))).toEqual({ verdict: "allow" });
    expect(resolver.isCooled("claude-code", "default")).toBe(true);
    clock += 300_001;
    expect(resolver.isCooled("claude-code", "default")).toBe(false);
  });

  test("model_not_found / unsupported catalog error is treated as a retriable failure, not spoiled, so fallback succeeds", async () => {
    const resolver = harnessJudgeResolver({
      binary: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      enabled: (id) => id === "codex" || id === "grok",
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      run: async (r) =>
        r.argv[0] === "/managed/codex"
          ? {
              code: 1,
              stdout: "OpenAI Codex v0.179.0",
              stderr:
                'ERROR: {"type":"error","status":400,"error":{"code":"model_not_found","message":"The \'gpt-6-sol\' model is not supported when using Codex with a ChatGPT account."}}',
            }
          : { code: 0, stdout: "ALLOW" },
    });
    const judge = createModelJudge({ provider: () => resolver.anyManaged() });
    expect(await judge(input(codexBot))).toEqual({ verdict: "allow" });
  });

  test("explicit Grok model is enforced and decision/non-chat/retired models fail closed in forBrain", async () => {
    const runs: HarnessRun[] = [];
    const resolver = harnessJudgeResolver({
      binary: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      enabled: () => true,
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      run: async (r) => {
        runs.push(r);
        return { code: 0, stdout: "ALLOW" };
      },
    });
    const judge = createModelJudge({
      provider: () =>
        resolver.forBrain({
          kind: "harness",
          runtimeId: "grok",
          accountId: "default",
          model: "grok-4.6",
        }),
    });
    expect(await judge(input(claudeBot))).toEqual({ verdict: "allow" });
    expect(runs[0]?.argv[runs[0].argv.indexOf("--model") + 1]).toBe("grok-4.6");

    // Non-chat, decision-only, and retired explicit models are refused fail-closed.
    for (const model of [
      "gemini-4-argon",
      "text-embedding-3-large",
      "gemini-decision-2",
    ]) {
      expect(
        resolver.forBrain({
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
          model,
        }),
      ).toBeNull();
    }
  });

  test("Claude Code judge passes --max-turns 1, --effort, and --disable-slash-commands", async () => {
    const runs: HarnessRun[] = [];
    const resolver = harnessJudgeResolver({
      binary: async (id) => `/managed/${id}`,
      enabled: () => true,
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      run: async (r) => {
        runs.push(r);
        return { code: 0, stdout: "ALLOW\n" };
      },
    });
    const runWith = async (reasoning?: "none" | "minimal" | "low" | "high") => {
      const judge = createModelJudge({
        provider: () =>
          resolver.forBrain({
            kind: "harness",
            runtimeId: "claude-code",
            accountId: "default",
            ...(reasoning ? { reasoning } : {}),
          }),
      });
      expect(await judge(input(claudeBot))).toEqual({ verdict: "allow" });
      return runs.at(-1);
    };

    const defRun = await runWith();
    expect(defRun?.argv).toContain("--disable-slash-commands");
    expect(defRun?.argv[defRun.argv.indexOf("--max-turns") + 1]).toBe("1");
    expect(defRun?.argv[defRun.argv.indexOf("--effort") + 1]).toBe("low");

    const minRun = await runWith("minimal");
    expect(minRun?.argv[minRun.argv.indexOf("--effort") + 1]).toBe("low");

    const highRun = await runWith("high");
    expect(highRun?.argv[highRun.argv.indexOf("--effort") + 1]).toBe("high");
  });

  test("Hilda repro (exitCode 137 on abort): non-empty stdout fails closed as aborted-after-start, while whitespace-only stdout treats timeout as retriable fallback", async () => {
    // Case 1: Claude printed "ALLOW\n" then was SIGKILLed (137) on timeout -> spoiled(aborted-after-start), fail closed without fallback.
    {
      const runs: HarnessRun[] = [];
      const logs: HarnessAttemptLog[] = [];
      const resolver = harnessJudgeResolver({
        binary: async (id) => `/managed/${id}`,
        enabled: (id) => id === "claude-code" || id === "codex",
        env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
        onAttempt: (log) => logs.push(log),
        run: async (r) => {
          runs.push(r);
          await new Promise<void>((resolve) => {
            if (r.signal.aborted) resolve();
            else
              r.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
          });
          return { code: 137, stdout: "ALLOW\n", stderr: "" };
        },
      });
      const judge = createModelJudge({
        provider: () => resolver.anyManaged(),
        timeoutMs: 40,
      });
      const verdict = await judge({
        ...input(claudeBot),
        risk: "write",
        taintSources: ["file", "shell", "memory"],
      });
      expect(verdict.verdict).toBe("escalate");
      expect(verdict.verdict === "escalate" ? verdict.reason : "").toContain(
        "The Approval brain's reply was unclear or incomplete",
      );
      expect(runs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        runtime: "claude-code",
        result: "spoiled",
        reason: "aborted-after-start",
        exitCode: 137,
      });
    }

    // Case 2: Claude emitted only whitespace before SIGKILL (137) -> clean timeout (not spoiled).
    {
      const logs: HarnessAttemptLog[] = [];
      const resolver = harnessJudgeResolver({
        binary: async (id) => `/managed/${id}`,
        enabled: (id) => id === "claude-code",
        env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
        onAttempt: (log) => logs.push(log),
        run: async (r) => {
          await new Promise<void>((resolve) => {
            if (r.signal.aborted) resolve();
            else
              r.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
          });
          return { code: 137, stdout: " \n ", stderr: "" };
        },
      });
      const attemptResult = await resolver.attempt(
        { id: "claude-code", accountId: "default", model: CLAUDE_JUDGE_MODEL },
        {
          model: CLAUDE_JUDGE_MODEL,
          messages: [
            { role: "system", content: "sys" },
            { role: "user", content: "usr" },
          ],
          signal: AbortSignal.timeout(15),
        },
      );
      expect(attemptResult.kind).toBe("failed");
      expect(attemptResult.kind === "failed" ? attemptResult.reason : "").toBe(
        "timeout",
      );
      expect(logs[0]).toMatchObject({
        runtime: "claude-code",
        result: "failed",
        reason: "timeout",
      });
    }
  });

  test("real spawnTurn does not hang after SIGKILL or clean exit 0 when a detached grandchild holds stdout/stderr open", async () => {
    if (process.platform === "win32") return;
    const dir = await mkdtemp(join(tmpdir(), "boky-judge-fd-"));
    const hangScript = join(dir, "fake-claude-hang.sh");
    const exitZeroScript = join(dir, "fake-claude-exit0.sh");
    try {
      // Case 1: SIGKILL on timeout while detached grandchild inherits stdout/stderr.
      await writeFile(
        hangScript,
        "#!/bin/sh\n(setsid sleep 4 </dev/null || sleep 4 </dev/null) &\nsleep 4\n",
        { mode: 0o755 },
      );
      const resolver1 = harnessJudgeResolver({
        binary: async () => hangScript,
        enabled: (id) => id === "claude-code",
        env: () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" }),
      });
      const t0 = Date.now();
      const attempt1 = await resolver1.attempt(
        { id: "claude-code", accountId: "default", model: CLAUDE_JUDGE_MODEL },
        {
          model: CLAUDE_JUDGE_MODEL,
          messages: [
            { role: "system", content: "sys" },
            { role: "user", content: "usr" },
          ],
          signal: AbortSignal.timeout(150),
        },
      );
      const elapsed1 = Date.now() - t0;
      expect(attempt1.kind).toBe("failed");
      expect(elapsed1).toBeLessThan(2_000);

      // Case 2 (exact Hilda repro with exitCode 0): Claude prints ALLOW and exits 0,
      // while a detached grandchild keeps stdout/stderr open past the timeout budget.
      // Must return the valid ALLOW answer promptly instead of hanging into spoiled(aborted-after-start, 0).
      await writeFile(
        exitZeroScript,
        "#!/bin/sh\nprintf 'ALLOW\\n'\n(setsid sleep 4 </dev/null || sleep 4 </dev/null) &\nexit 0\n",
        { mode: 0o755 },
      );
      const resolver2 = harnessJudgeResolver({
        binary: async () => exitZeroScript,
        enabled: (id) => id === "claude-code",
        env: () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" }),
      });
      const t1 = Date.now();
      const attempt2 = await resolver2.attempt(
        { id: "claude-code", accountId: "default", model: CLAUDE_JUDGE_MODEL },
        {
          model: CLAUDE_JUDGE_MODEL,
          messages: [
            { role: "system", content: "sys" },
            { role: "user", content: "usr" },
          ],
          signal: AbortSignal.timeout(1_200),
        },
      );
      const elapsed2 = Date.now() - t1;
      expect(attempt2.kind).toBe("answer");
      expect(attempt2.kind === "answer" ? attempt2.text : "").toBe("ALLOW\n");
      expect(elapsed2).toBeLessThan(1_200);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

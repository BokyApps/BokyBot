import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import type { Bot, BotBrain, UserId } from "@bokybot/protocol";
import {
  CLAUDE_JUDGE_MODEL,
  CODEX_JUDGE_MODEL,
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
  risk: "write",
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

describe("OB-07: Smart's judge on a harness brain", () => {
  test("a Claude Code bot is judged by a tool-less, MCP-less, settings-less turn of its own account", async () => {
    const h = setup("ALLOW");
    expect(await h.judge(input(claudeBot))).toBe("allow");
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
    expect(flag("--system-prompt")).toContain("ALLOW or ESCALATE");
    expect(run?.env).toEqual({ HOME: "/homes/claude-code/a-work" });
    expect(run?.stdin).toContain("make me a bot called Test");
    expect(run?.stdin).toContain('"name":"Test"');
  });

  test("a Codex bot on a weak model is judged by Claude Code's Sonnet, not by its own model (OB-87)", async () => {
    const h = setup("ALLOW");
    expect(await h.judge(input(codexBot))).toBe("allow");
    const [run] = h.runs;
    expect(run?.argv[0]).toBe("/managed/claude-code");
    expect(run?.argv[run.argv.indexOf("--model") + 1]).toBe("sonnet");
    expect(run?.argv).not.toContain("gpt-6-luna");
  });

  test("with Claude Code off, a Codex bot is judged read-only and ephemeral on gpt-6-sol, never its own model (OB-87)", async () => {
    const h = setup("ALLOW", { enabled: (id) => id === "codex" });
    expect(await h.judge(input(codexBot))).toBe("allow");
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
    ).toContain("ALLOW or ESCALATE");
    expect(run?.stdin).not.toContain("ALLOW or ESCALATE");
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
    expect(await both.judge(input(codexWork))).toBe("allow");
    expect(both.runs[0]?.argv[0]).toBe("/managed/claude-code");
    expect(both.runs[0]?.env).toEqual({ HOME: "/homes/claude-code/default" });

    const codexOnly = setup("ALLOW", { enabled: (id) => id === "codex" });
    expect(await codexOnly.judge(input(codexWork))).toBe("allow");
    expect(codexOnly.runs[0]?.argv[0]).toBe("/managed/codex");
    expect(codexOnly.runs[0]?.env).toEqual({ HOME: "/homes/codex/codex-work" });

    const claude = setup("ALLOW");
    expect(await claude.judge(input(claudeBot))).toBe("allow");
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
      expect(await h.judge(input(claudeBot))).toBe(want);
      expect(await h.judge(input(codexBot))).toBe(want);
    }
  });

  test("no judge model for an API bot, a harness the owner turned off, or one that isn't installed", async () => {
    const api = { model: { providerId: "prv_x", model: "m" } } as Bot;
    expect(setup("ALLOW").model(api)).toBeNull();
    expect(
      setup("ALLOW", { enabled: () => false }).model(claudeBot),
    ).toBeNull();
    const missing = setup("ALLOW", { binary: async () => null });
    expect(await missing.judge(input(claudeBot))).toBe("escalate");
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
    expect(await own.judge(input(bot))).toBe("allow");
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
      expect(await both.judge(input(bot))).toBe("allow");
      expect(both.runs[0]?.argv[0]).toBe("/managed/claude-code");
      expect(both.runs[0]?.env).toEqual({
        HOME: "/homes/claude-code/default",
      });
      const codexOnly = setup("ALLOW", { enabled: (id) => id === "codex" });
      expect(await codexOnly.judge(input(bot))).toBe("allow");
      expect(codexOnly.runs[0]?.argv[0]).toBe("/managed/codex");
      const none = setup("ALLOW", { enabled: () => false });
      expect(none.model(bot)).toBeNull();
    }
  });

  test("a pooled account is judged through the pool, as its bots run; with the pool down a person decides (Sarel 2026-11-07)", async () => {
    const route = {
      url: "http://127.0.0.1:8317",
      accessKey: "pool-key-0123456789",
      prefix: null,
    };
    const asked: string[] = [];
    const pool = async (id: string, accountId: string) => {
      asked.push(`${id}/${accountId}`);
      return route;
    };
    const claudeOnly = setup("ALLOW", {
      pool,
      enabled: (id) => id === "claude-code",
    });
    expect(await claudeOnly.judge(input(claudeBot))).toBe("allow");
    expect(claudeOnly.runs[0]?.env).toMatchObject({
      HOME: "/homes/claude-code/a-work",
      ANTHROPIC_BASE_URL: route.url,
      ANTHROPIC_AUTH_TOKEN: route.accessKey,
    });
    const codexOnly = setup("ALLOW", {
      pool,
      enabled: (id) => id === "codex",
    });
    expect(await codexOnly.judge(input(codexBot))).toBe("allow");
    const codex = codexOnly.runs[0];
    expect(codex?.env.BOKY_POOL_API_KEY).toBe(route.accessKey);
    expect(codex?.argv).toContain('model_provider="cliproxy"');
    expect(codex?.argv).toContain(
      'model_providers.cliproxy.base_url="http://127.0.0.1:8317/v1"',
    );
    // The key is never an argument a process listing would show.
    expect(codex?.argv.join(" ")).not.toContain(route.accessKey);
    expect(asked).toEqual(["claude-code/a-work", "codex/default"]);

    // Its own login, not pooled: run as before, with no pool settings.
    const own = setup("ALLOW", {
      pool: async () => null,
      enabled: (id) => id === "codex",
    });
    await own.judge(input(codexBot));
    expect(own.runs[0]?.argv.join(" ")).not.toContain("cliproxy");
    expect(own.runs[0]?.env.BOKY_POOL_API_KEY).toBeUndefined();

    // Pooled, but the pool isn't running: no run, and a person decides.
    const down = setup("ALLOW", {
      pool: async () => "unavailable",
      enabled: (id) => id === "claude-code",
    });
    expect(await down.judge(input(claudeBot))).toBe("escalate");
    expect(down.runs).toEqual([]);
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
    expect(await h.judge(input(codexBot))).toBe("allow");
    expect(runs.map((r) => r.argv[0])).toEqual([
      "/managed/claude-code",
      "/managed/codex",
    ]);
    // A failed candidate leaves no answer file behind for the next one to read.
    expect(runs[0]?.cwd).not.toBe(runs[1]?.cwd);
  });

  test("a judge that answers ESCALATE is final: the fallback judge is never asked (OB-87)", async () => {
    const h = setup("ESCALATE");
    expect(await h.judge(input(codexBot))).toBe("escalate");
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
      expect(await h.judge(input(codexBot))).toBe("escalate");
      expect(runs.map((r) => r.argv[0])).toEqual(["/managed/claude-code"]);
    });
  }

  test("a judge whose pool is down is a failure like any other, so the next harness gets its turn", async () => {
    const asked: string[] = [];
    const h = setup("ALLOW", {
      pool: async (id, accountId) => {
        asked.push(`${id}/${accountId}`);
        return "unavailable";
      },
    });
    expect(await h.judge(input(codexBot))).toBe("escalate");
    expect(h.runs).toHaveLength(0);
    expect(asked).toEqual(["claude-code/default", "codex/default"]);
  });

  test("when every judge fails, the call escalates", async () => {
    const h = setup("ALLOW", { run: async () => null });
    expect(await h.judge(input(codexBot))).toBe("escalate");
    expect(h.runs).toHaveLength(0);
  });

  test("a judge that throws while being set up is a failure, not a broken approval", async () => {
    const h = setup("ALLOW", {
      binary: async (id) => {
        if (id === "claude-code") throw new Error("broken");
        return `/managed/${id}`;
      },
    });
    expect(await h.judge(input(codexBot))).toBe("allow");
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
    expect(await judge(input(codexBot))).toBe("allow");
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
    expect(await judge(input(claudeBot))).toBe("allow");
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
    expect(await judge(input(codexBot))).toBe("escalate");
    expect(failing.runs.map((r) => r.argv[0])).toEqual([
      "/managed/claude-code",
    ]);
  });

  test("refuses unsupported harnesses and flag-shaped model names", () => {
    const h = setupBrain("ALLOW");
    expect(
      h.resolver.forBrain({
        kind: "harness",
        runtimeId: "grok",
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

describe("OB-88: pooled harness judge honours account pinning", () => {
  const modelList = (ids: readonly string[]) => async () =>
    new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const CLAUDE_IDS = (p: string) => [
    `${p}/claude-opus-5-5`,
    `${p}/claude-sonnet-5-5`,
    `${p}/claude-haiku-5-5`,
  ];

  test("pins Claude Code model and ANTHROPIC_DEFAULT_* env vars to the chosen pooled account prefix", async () => {
    const runs: HarnessRun[] = [];
    const resolver = harnessJudgeResolver({
      binary: async (id) => `/managed/${id}`,
      enabled: () => true,
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      pool: async () => ({
        url: "http://127.0.0.1:8317",
        accessKey: "pool-key-0123456789",
        prefix: "c-work",
      }),
      poolFetch: modelList(CLAUDE_IDS("c-work")),
      run: async (r) => {
        runs.push(r);
        return { code: 0, stdout: "ALLOW" };
      },
    });
    const judge = createModelJudge({
      provider: () =>
        resolver.forBrain({
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "a-work",
        }),
    });
    expect(await judge(input(codexBot))).toBe("allow");
    const [run] = runs;
    expect(run?.argv[run.argv.indexOf("--model") + 1]).toBe(
      "c-work/claude-sonnet-5-5",
    );
    expect(run?.env).toMatchObject({
      HOME: "/homes/claude-code/a-work",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:8317",
      ANTHROPIC_AUTH_TOKEN: "pool-key-0123456789",
      ANTHROPIC_DEFAULT_MODEL: "c-work/claude-sonnet-5-5",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "c-work/claude-opus-5-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "c-work/claude-sonnet-5-5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "c-work/claude-haiku-5-5",
      ANTHROPIC_SMALL_FAST_MODEL: "c-work/claude-haiku-5-5",
    });
  });

  test("pins Codex -m to the chosen pooled account prefix and strips foreign prefixes", async () => {
    const runs: HarnessRun[] = [];
    const resolver = harnessJudgeResolver({
      binary: async (id) => `/managed/${id}`,
      enabled: () => true,
      env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
      pool: async () => ({
        url: "http://127.0.0.1:8317",
        accessKey: "pool-key-0123456789",
        prefix: "x-work",
      }),
      poolFetch: modelList(["x-work/gpt-6-sol", "x-work/gpt-5.5"]),
      run: async (r) => {
        runs.push(r);
        const out = r.argv[r.argv.indexOf("-o") + 1];
        if (out) await writeFile(out, "ALLOW");
        return { code: 0, stdout: "" };
      },
    });
    const judge = createModelJudge({
      provider: () =>
        resolver.forBrain({
          kind: "harness",
          runtimeId: "codex",
          accountId: "a-work",
          model: "x-other/gpt-5.5",
        }),
    });
    expect(await judge(input(claudeBot))).toBe("allow");
    const [run] = runs;
    expect(run?.argv[run.argv.indexOf("-m") + 1]).toBe("x-work/gpt-5.5");
  });

  test("fails closed (unavailable → escalate) without launching the CLI when the pooled pin cannot be verified", async () => {
    const cases: Array<
      [
        "claude-code" | "codex",
        (url: string, init: RequestInit) => Promise<Response>,
      ]
    > = [
      ["claude-code", async () => new Response("down", { status: 503 })],
      [
        "claude-code",
        modelList(["c-other/claude-opus-5-5", "c-other/claude-sonnet-5-5"]),
      ],
      ["codex", async () => new Response("down", { status: 503 })],
      ["codex", modelList(["x-other/gpt-6-sol"])],
    ];
    for (const [runtimeId, poolFetch] of cases) {
      const runs: HarnessRun[] = [];
      const resolver = harnessJudgeResolver({
        binary: async (id) => `/managed/${id}`,
        enabled: () => true,
        env: (id, accountId) => ({ HOME: `/homes/${id}/${accountId}` }),
        pool: async () => ({
          url: "http://127.0.0.1:8317",
          accessKey: "pool-key-0123456789",
          prefix: runtimeId === "claude-code" ? "c-work" : "x-work",
        }),
        poolFetch,
        run: async (r) => {
          runs.push(r);
          return { code: 0, stdout: "ALLOW" };
        },
      });
      const judge = createModelJudge({
        provider: () =>
          resolver.forBrain({
            kind: "harness",
            runtimeId,
            accountId: "a-work",
          }),
      });
      expect(await judge(input(claudeBot))).toBe("escalate");
      expect(runs).toHaveLength(0);
    }
  });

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
    expect(await judge(input(claudeBot))).toBe("escalate");
    expect(runs).toHaveLength(0);
  });
});

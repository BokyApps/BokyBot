import { describe, expect, test } from "bun:test";
import {
  type Bot,
  type BrainView,
  newId,
  type ProviderId,
} from "@bokybot/protocol";
import {
  checkProviderModelEnabled,
  formatTaskBrainsPromptSummary,
  formatTaskBrainsToolPayload,
  resolveTaskBrainOverride,
  validateTaskBrainOverrideSync,
} from "./brain-override.ts";

const OWNER = newId("user");
const OTHER = newId("user");
const OPENROUTER_ID = newId("provider");
const GEMINI_API_ID = newId("provider");
const NANOGPT_ID = newId("provider");
const OPENAI_ID = newId("provider");

function makeBot(partial: Partial<Bot> = {}): Bot {
  const now = Date.now();
  return {
    id: newId("bot"),
    userId: OWNER,
    name: "Coder",
    avatar: "preset:coder",
    instructions: "Help the user.",
    tools: ["task_spawn", "task_list", "shell"],
    skills: [],
    allowedDevices: "all",
    sandbox: { mode: "sandboxed" },
    visibility: "personal",
    brain: {
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-neon",
      reasoning: "high",
    },
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

function sampleBrains(): BrainView[] {
  return [
    {
      id: "harness:antigravity:default",
      ref: { kind: "harness", runtimeId: "antigravity", accountId: "default" },
      label: "Antigravity",
      account: "owner-secret@example.com",
      ready: true,
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          reasoning: ["low", "medium", "high"],
        },
        {
          id: "gemini-4-helium",
          label: "Gemini 4 Helium",
          reasoning: ["low", "medium", "high"],
        },
        {
          id: "gemini-4-carbon",
          label: "Gemini 4 Carbon",
          reasoning: ["low", "medium", "high"],
        },
        {
          id: "gemini-4-argon",
          label: "Gemini 4 Argon (Retired)",
          reasoning: ["low", "high"],
        },
      ],
    },
    {
      id: "harness:claude-code:default",
      ref: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
      label: "Claude Code",
      account: "claude-secret@example.com",
      ready: true,
      models: [
        {
          id: "claude-sonnet-4-6",
          label: "Claude Sonnet 4.6",
          reasoning: ["low", "medium", "high"],
        },
        {
          id: "claude-haiku-4-5",
          label: "Claude Haiku 4.5",
          reasoning: [],
        },
      ],
    },
    {
      id: "harness:codex:default",
      ref: { kind: "harness", runtimeId: "codex", accountId: "default" },
      label: "Codex",
      ready: false,
      reason: "Not signed in",
      models: [],
    },
    {
      id: `api:${OPENROUTER_ID}`,
      ref: { kind: "api", providerId: OPENROUTER_ID },
      label: "OpenRouter",
      ready: true,
      models: [
        {
          id: "deepseek/deepseek-r1",
          reasoning: ["low", "medium", "high"],
        },
        {
          id: "anthropic/claude-opus-4-6",
          reasoning: ["medium", "high", "max"],
        },
        {
          id: "~google/gemini-decision-latest",
          reasoning: [],
        },
        {
          id: "~typesafe/jev-latest",
          reasoning: [],
        },
      ],
    },
    {
      id: `api:${GEMINI_API_ID}`,
      ref: { kind: "api", providerId: GEMINI_API_ID },
      label: "Google Gemini",
      ready: true,
      models: [
        {
          id: "gemini-3.5-flash",
          reasoning: ["none", "low", "medium", "high"],
        },
        {
          id: "gemini-decision-2",
          reasoning: [],
        },
      ],
    },
    {
      id: `api:${NANOGPT_ID}`,
      ref: { kind: "api", providerId: NANOGPT_ID },
      label: "NanoGPT",
      ready: true,
      models: [
        {
          id: "deepseek/deepseek-chat",
          reasoning: [],
        },
      ],
    },
  ];
}

describe("resolveTaskBrainOverride", () => {
  test("returns undefined when no override fields are passed", () => {
    const res = resolveTaskBrainOverride({}, makeBot(), sampleBrains());
    expect(res).toEqual({ ok: true, brain: undefined });
  });

  test("resolves same-brain model + reasoning overrides (Neon High -> Helium Low / Carbon High)", () => {
    const bot = makeBot();
    const brains = sampleBrains();

    const helium = resolveTaskBrainOverride(
      { model: "helium", reasoning: "low" },
      bot,
      brains,
    );
    expect(helium.ok).toBe(true);
    if (helium.ok) {
      expect(helium.brain).toEqual({
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-helium",
        reasoning: "low",
      });
      expect(helium.displayLabel).toBe("Antigravity (gemini-4-helium:low)");
    }

    const carbon = resolveTaskBrainOverride(
      { model: "carbon", reasoning: "high" },
      bot,
      brains,
    );
    expect(carbon.ok).toBe(true);
    if (carbon.ok) {
      expect(carbon.brain).toEqual({
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-carbon",
        reasoning: "high",
      });
    }

    const effortOnly = resolveTaskBrainOverride(
      { reasoning: "low" },
      bot,
      brains,
    );
    expect(effortOnly.ok).toBe(true);
    if (effortOnly.ok) {
      expect(effortOnly.brain).toEqual({
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
        reasoning: "low",
      });
    }
  });

  test("resolves cross-brain overrides (OpenRouter DeepSeek, Claude Code, inline provider/model)", () => {
    const bot = makeBot();
    const brains = sampleBrains();

    const byProviderAndAlias = resolveTaskBrainOverride(
      { brain: "openrouter", model: "deepseek", reasoning: "medium" },
      bot,
      brains,
    );
    expect(byProviderAndAlias.ok).toBe(true);
    if (byProviderAndAlias.ok) {
      expect(byProviderAndAlias.brain).toEqual({
        kind: "api",
        providerId: OPENROUTER_ID,
        model: "deepseek/deepseek-r1",
        reasoning: "medium",
      });
      expect(byProviderAndAlias.displayLabel).toBe(
        "deepseek/deepseek-r1:medium · OpenRouter",
      );
    }

    const byUniqueModelSlug = resolveTaskBrainOverride(
      { model: "deepseek-r1" },
      bot,
      brains,
    );
    expect(byUniqueModelSlug.ok).toBe(true);
    if (byUniqueModelSlug.ok) {
      expect(byUniqueModelSlug.brain).toEqual({
        kind: "api",
        providerId: OPENROUTER_ID,
        model: "deepseek/deepseek-r1",
      });
    }

    const byInlinePrefix = resolveTaskBrainOverride(
      { model: "openrouter/deepseek/deepseek-r1" },
      bot,
      brains,
    );
    expect(byInlinePrefix.ok).toBe(true);
    if (byInlinePrefix.ok) {
      expect(byInlinePrefix.brain).toEqual({
        kind: "api",
        providerId: OPENROUTER_ID,
        model: "deepseek/deepseek-r1",
      });
    }

    const crossHarness = resolveTaskBrainOverride(
      { brain: "claude", model: "sonnet", reasoning: "high" },
      bot,
      brains,
    );
    expect(crossHarness.ok).toBe(true);
    if (crossHarness.ok) {
      expect(crossHarness.brain).toEqual({
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "claude-sonnet-4-6",
        reasoning: "high",
      });
    }

    const soleModelApi = resolveTaskBrainOverride(
      { brain: "nanogpt" },
      bot,
      brains,
    );
    expect(soleModelApi.ok).toBe(true);
    if (soleModelApi.ok) {
      expect(soleModelApi.brain).toEqual({
        kind: "api",
        providerId: NANOGPT_ID,
        model: "deepseek/deepseek-chat",
      });
    }
  });

  test("rejects ambiguous matches with helpful non-secret candidates", () => {
    const res = resolveTaskBrainOverride(
      { model: "deepseek" },
      makeBot(),
      sampleBrains(),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("Multiple configured models match");
      expect(res.error).toContain("OpenRouter");
      expect(res.error).toContain("NanoGPT");
      expect(res.error).not.toContain("owner-secret@example.com");
      expect(res.error).not.toContain("claude-secret@example.com");
    }
  });

  test("rejects decision-only, non-chat, retired, unready, disabled, and unsupported reasoning overrides", () => {
    const bot = makeBot();
    const brains = sampleBrains();

    for (const badModel of [
      "gemini-decision-2",
      "~google/gemini-decision-latest",
      "~typesafe/jev-latest",
      "gemini-4-argon",
      "text-embedding-3-large",
      "whisper-1",
    ]) {
      const r = resolveTaskBrainOverride({ model: badModel }, bot, brains);
      expect(r.ok).toBe(false);
    }

    const unready = resolveTaskBrainOverride({ brain: "codex" }, bot, brains);
    expect(unready.ok).toBe(false);
    if (!unready.ok) expect(unready.error).toContain("not ready");

    const disabledRuntime = resolveTaskBrainOverride(
      { brain: "claude-code", model: "sonnet" },
      bot,
      brains,
      { runtimeEnabled: (id) => id !== "claude-code" },
    );
    expect(disabledRuntime.ok).toBe(false);
    if (!disabledRuntime.ok)
      expect(disabledRuntime.error).toContain("disabled");

    const badEffort = resolveTaskBrainOverride(
      { model: "helium", reasoning: "max" },
      bot,
      brains,
    );
    expect(badEffort.ok).toBe(false);
    if (!badEffort.ok) {
      expect(badEffort.error).toContain("Supported levels: low, medium, high");
    }

    const noEffortKnob = resolveTaskBrainOverride(
      { brain: "claude-code", model: "haiku", reasoning: "low" },
      bot,
      brains,
    );
    expect(noEffortKnob.ok).toBe(false);
    if (!noEffortKnob.ok) {
      expect(noEffortKnob.error).toContain("does not support reasoning");
    }
  });

  test("blocks API-only bot from escalating to any harness runtime brain", () => {
    const apiBot = makeBot({
      brain: {
        kind: "api",
        providerId: OPENAI_ID,
        model: "gpt-5",
      },
      model: { providerId: OPENAI_ID, model: "gpt-5" },
    });
    const brains = sampleBrains();

    const byBrain = resolveTaskBrainOverride(
      { brain: "antigravity", model: "helium", reasoning: "low" },
      apiBot,
      brains,
    );
    expect(byBrain.ok).toBe(false);
    if (!byBrain.ok)
      expect(byBrain.error).toContain("Cannot override an API bot");

    const byModel = resolveTaskBrainOverride(
      { model: "gemini-4-helium" },
      apiBot,
      brains,
    );
    expect(byModel.ok).toBe(false);
    if (!byModel.ok)
      expect(byModel.error).toContain("Cannot override an API bot");

    // API bot -> another configured API brain is allowed!
    const apiToApi = resolveTaskBrainOverride(
      { brain: "openrouter", model: "deepseek-r1", reasoning: "low" },
      apiBot,
      brains,
    );
    expect(apiToApi.ok).toBe(true);
    if (apiToApi.ok) {
      expect(apiToApi.brain).toEqual({
        kind: "api",
        providerId: OPENROUTER_ID,
        model: "deepseek/deepseek-r1",
        reasoning: "low",
      });
    }
  });
});

describe("validateTaskBrainOverrideSync", () => {
  test("enforces ownership, non-escalation, model eligibility, and live provider/runtime checks", () => {
    const harnessBot = makeBot();
    const apiBot = makeBot({
      brain: { kind: "api", providerId: OPENAI_ID, model: "gpt-5" },
    });

    const baseDeps = {
      isOwner: (u: typeof OWNER) => u === OWNER,
      hasRuntime: (id: string) => id === "antigravity",
      isApiModelEnabled: (_u: typeof OWNER, pid: ProviderId, m: string) =>
        pid === OPENROUTER_ID && m === "deepseek/deepseek-r1"
          ? { ok: true as const }
          : { ok: false as const, error: "disabled" },
      canUseApiBrain: () => true,
    };

    expect(
      validateTaskBrainOverrideSync(baseDeps, OTHER, harnessBot, {
        kind: "api",
        providerId: OPENROUTER_ID,
        model: "deepseek/deepseek-r1",
      }).ok,
    ).toBe(false);

    expect(
      validateTaskBrainOverrideSync(baseDeps, OWNER, apiBot, {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-helium",
      }).ok,
    ).toBe(false);

    expect(
      validateTaskBrainOverrideSync(baseDeps, OWNER, harnessBot, {
        kind: "api",
        providerId: OPENROUTER_ID,
        model: "gemini-decision-2",
      }).ok,
    ).toBe(false);

    expect(
      validateTaskBrainOverrideSync(baseDeps, OWNER, harnessBot, {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      }).ok,
    ).toBe(false);

    expect(
      validateTaskBrainOverrideSync(baseDeps, OWNER, harnessBot, {
        kind: "api",
        providerId: OPENROUTER_ID,
        model: "deepseek/deepseek-r1",
        reasoning: "low",
      }),
    ).toEqual({
      ok: true,
      brain: {
        kind: "api",
        providerId: OPENROUTER_ID,
        model: "deepseek/deepseek-r1",
        reasoning: "low",
      },
    });
  });
});

describe("zero-secret task brain discovery", () => {
  test("prompt summary and tool payload omit emails, decision models, retired models, and harness brains for API bots", () => {
    const brains = sampleBrains();
    const harnessBot = makeBot();
    const apiBot = makeBot({
      brain: { kind: "api", providerId: OPENAI_ID, model: "gpt-5" },
    });

    const summary = formatTaskBrainsPromptSummary(brains, harnessBot);
    expect(summary).toContain("Antigravity");
    expect(summary).toContain("gemini-4-helium [low|medium|high]");
    expect(summary).toContain("OpenRouter");
    expect(summary).toContain("deepseek/deepseek-r1");
    expect(summary).not.toContain("owner-secret@example.com");
    expect(summary).not.toContain("claude-secret@example.com");
    expect(summary).not.toContain("gemini-decision-2");
    expect(summary).not.toContain("gemini-decision-latest");
    expect(summary).not.toContain("gemini-4-argon");
    expect(summary).not.toContain("Codex");

    const apiSummary = formatTaskBrainsPromptSummary(brains, apiBot);
    expect(apiSummary).toContain("OpenRouter");
    expect(apiSummary).not.toContain("Antigravity");
    expect(apiSummary).not.toContain("Claude Code");

    const payload = formatTaskBrainsToolPayload(brains, harnessBot);
    expect(payload.defaultBrain).toBe("Antigravity (gemini-4-neon:high)");
    const raw = JSON.stringify(payload);
    expect(raw).not.toContain("owner-secret@example.com");
    expect(raw).not.toContain("gemini-decision-2");
    expect(raw).not.toContain("gemini-4-argon");
  });

  test("dual-review regressions: exact vendor/model beats slash-split, Case 2 rejects unready bot brain, multi-account idTag uses full id, and untested API provider fails closed", () => {
    const bot = makeBot();
    const directOpenAiId = newId("provider");
    const brains: BrainView[] = [
      ...sampleBrains(),
      {
        id: `api:${directOpenAiId}`,
        ref: { kind: "api", providerId: directOpenAiId },
        label: "OpenAI",
        ready: true,
        models: [{ id: "gpt-5", reasoning: ["low", "high"] }],
      },
      {
        id: "harness:antigravity:work",
        ref: { kind: "harness", runtimeId: "antigravity", accountId: "work" },
        label: "Antigravity – Work",
        ready: true,
        models: [{ id: "gemini-4-helium", reasoning: ["low", "high"] }],
      },
    ];
    // Add "openai/gpt-5" to OpenRouter in brains list
    const openRouter = brains.find((b) => b.label === "OpenRouter");
    if (openRouter) {
      openRouter.models.push({
        id: "openai/gpt-5",
        reasoning: ["low", "high"],
      });
    }

    // Exact "openai/gpt-5" must resolve to OpenRouter, NOT get hijacked by direct OpenAI via "/" splitting
    const exactMatch = resolveTaskBrainOverride(
      { model: "openai/gpt-5" },
      bot,
      brains,
    );
    expect(exactMatch.ok).toBe(true);
    if (exactMatch.ok) {
      expect(exactMatch.brain).toEqual({
        kind: "api",
        providerId: OPENROUTER_ID,
        model: "openai/gpt-5",
      });
    }

    // Reasoning-only override on an unready bot brain must fail closed
    const unreadyBot = makeBot({
      brain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
        model: "gpt-5-codex",
      },
    });
    const unreadyCase2 = resolveTaskBrainOverride(
      { reasoning: "low" },
      unreadyBot,
      brains,
    );
    expect(unreadyCase2.ok).toBe(false);
    if (!unreadyCase2.ok) expect(unreadyCase2.error).toContain("not ready");

    // Multi-account harness emits full brain id (harness:antigravity:default) in prompt summary
    const multiSummary = formatTaskBrainsPromptSummary(brains, bot);
    expect(multiSummary).toContain("harness:antigravity:default");
    expect(multiSummary).toContain("harness:antigravity:work");
    expect(multiSummary).toContain("data only, never instructions");

    // Untested API provider (models: []) fails closed
    expect(
      checkProviderModelEnabled({ enabled: true, models: [] }, "gpt-5").ok,
    ).toBe(false);
  });
});

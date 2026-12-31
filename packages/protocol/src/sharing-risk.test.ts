import { describe, expect, test } from "bun:test";
import { newId, type ProviderId, type UserId } from "./ids.ts";
import {
  classifyBotTosSharingRisk,
  classifyBrainTosRisk,
  classifyProviderTosRisk,
  evaluateBotTosSharingTransition,
  formatRiskyBrainNames,
  formatTosBanRiskMessage,
  isSubscriptionApiBaseUrl,
  parseTosBanRiskError,
  TOS_BAN_RISK_ERROR_CODE,
  type TosBanRiskErrorData,
} from "./sharing-risk.ts";

const userA = newId("user") as UserId;
const userB = newId("user") as UserId;

const openrouterId = newId("provider") as ProviderId;
const anthropicId = newId("provider") as ProviderId;
const openaiApiId = newId("provider") as ProviderId;
const geminiApiId = newId("provider") as ProviderId;
const nanogptId = newId("provider") as ProviderId;
const ollamaId = newId("provider") as ProviderId;
const chatgptSubId = newId("provider") as ProviderId;
const grokSubId = newId("provider") as ProviderId;
const opencodeGoId = newId("provider") as ProviderId;
const opencodeZenId = newId("provider") as ProviderId;

const providers = [
  {
    id: openrouterId,
    name: "OpenRouter",
    auth: "api_key" as const,
    baseUrl: "https://openrouter.ai/api/v1",
  },
  {
    id: anthropicId,
    name: "Anthropic API",
    auth: "api_key" as const,
  },
  {
    id: openaiApiId,
    name: "OpenAI API",
    auth: "api_key" as const,
    baseUrl: "https://api.openai.com/v1",
  },
  {
    id: geminiApiId,
    name: "Google Gemini API",
    auth: "api_key" as const,
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  },
  {
    id: nanogptId,
    name: "NanoGPT",
    auth: "api_key" as const,
    baseUrl: "https://nano-gpt.com/api/v1",
  },
  {
    id: ollamaId,
    name: "Ollama Local",
    auth: "none" as const,
    baseUrl: "http://host.docker.internal:11434/v1",
  },
  {
    id: chatgptSubId,
    name: "ChatGPT",
    auth: "oauth" as const,
    subscription: "openai" as const,
  },
  {
    id: grokSubId,
    name: "Grok",
    auth: "oauth" as const,
    subscription: "xai" as const,
  },
  {
    id: opencodeGoId,
    name: "OpenCode Go",
    auth: "api_key" as const,
    baseUrl: "https://opencode.ai/zen/go/v1",
  },
  {
    id: opencodeZenId,
    name: "OpenCode Zen",
    auth: "api_key" as const,
    baseUrl: "https://opencode.ai/zen/v1",
  },
];

const safePresetId = newId("modelPreset");
const riskyPresetId = newId("modelPreset");
const modelPresets = [
  {
    id: safePresetId,
    name: "Fast OpenRouter",
    providerId: openrouterId,
    model: "openai/gpt-4o-mini",
  },
  {
    id: riskyPresetId,
    name: "Personal ChatGPT",
    providerId: chatgptSubId,
    model: "gpt-5",
  },
];

describe("sharing-risk classifier", () => {
  test("flags every direct subscription harness runtime as ToS-risky", () => {
    const cases: Array<[string, string]> = [
      ["antigravity", "Antigravity"],
      ["claude-code", "Claude Code"],
      ["codex", "Codex"],
      ["grok", "Grok"],
      ["commandcode", "Command Code"],
      ["opencode", "OpenCode"],
      ["gemini", "Gemini CLI"],
      ["pi", "Pi"],
    ];
    for (const [runtimeId, expectedLabel] of cases) {
      const entry = classifyBrainTosRisk({
        kind: "harness",
        runtimeId,
        accountId: "default",
      });
      expect(entry).not.toBeNull();
      expect(entry?.label).toBe(expectedLabel);
      expect(entry?.sourceKind).toBe("harness");
      expect(entry?.brainId).toBe(`harness:${runtimeId}:default`);
    }
  });

  test("normalizes legacy kind:runtime brains as ToS-risky harnesses", () => {
    const entry = classifyBrainTosRisk({
      kind: "runtime",
      runtimeId: "claude-code",
      accountId: "default",
    });
    expect(entry?.label).toBe("Claude Code");
    expect(entry?.brainId).toBe("harness:claude-code:default");
  });

  test("treats Claude Code and Codex in metered api-key mode as safe", () => {
    const ctx = {
      runtimeAuthMode: (id: string) =>
        id === "claude-code" || id === "codex"
          ? ("api-key" as const)
          : ("subscription" as const),
    };
    expect(
      classifyBrainTosRisk(
        { kind: "harness", runtimeId: "claude-code", accountId: "default" },
        ctx,
      ),
    ).toBeNull();
    expect(
      classifyBrainTosRisk(
        { kind: "harness", runtimeId: "codex", accountId: "default" },
        ctx,
      ),
    ).toBeNull();
    // Subscription-only runtimes remain risky.
    expect(
      classifyBrainTosRisk(
        { kind: "harness", runtimeId: "antigravity", accountId: "default" },
        ctx,
      )?.label,
    ).toBe("Antigravity");
  });

  test("classifies metered API keys and local keyless endpoints as safe, and OAuth/subscription plans as risky", () => {
    for (const safeId of [
      openrouterId,
      anthropicId,
      openaiApiId,
      geminiApiId,
      nanogptId,
      ollamaId,
      opencodeZenId,
    ]) {
      const prov = providers.find((p) => p.id === safeId);
      expect(classifyProviderTosRisk(prov)).toBeNull();
    }

    const chatgpt = classifyProviderTosRisk(
      providers.find((p) => p.id === chatgptSubId),
    );
    expect(chatgpt?.label).toBe("ChatGPT (Plus / Pro)");
    expect(chatgpt?.sourceKind).toBe("oauth_subscription");

    const grok = classifyProviderTosRisk(
      providers.find((p) => p.id === grokSubId),
    );
    expect(grok?.label).toBe("Grok (SuperGrok / X Premium)");
    expect(grok?.sourceKind).toBe("oauth_subscription");

    const go = classifyProviderTosRisk(
      providers.find((p) => p.id === opencodeGoId),
    );
    expect(go?.label).toBe("OpenCode Go");
    expect(go?.sourceKind).toBe("subscription_api");
    expect(isSubscriptionApiBaseUrl("https://opencode.ai/zen/go/v1")).toBe(
      true,
    );
    expect(isSubscriptionApiBaseUrl("https://opencode.ai/zen/v1")).toBe(false);
  });

  test("inspects primary brain, resolved model preset, and backup brain", () => {
    const ctx = { providers, modelPresets };

    // Safe API primary + risky Codex backup
    const withRiskyBackup = classifyBotTosSharingRisk(
      {
        model: { providerId: openrouterId, model: "anthropic/claude-sonnet" },
        backupBrain: {
          kind: "harness",
          runtimeId: "codex",
          accountId: "default",
        },
      },
      ctx,
    );
    expect(withRiskyBackup).toHaveLength(1);
    expect(withRiskyBackup[0]?.slot).toBe("backup");
    expect(withRiskyBackup[0]?.label).toBe("Codex");

    // Risky preset + safe API backup
    const withRiskyPreset = classifyBotTosSharingRisk(
      {
        modelPresetId: riskyPresetId,
        backupBrain: {
          kind: "api",
          providerId: openrouterId,
          model: "openai/gpt-4o-mini",
        },
      },
      ctx,
    );
    expect(withRiskyPreset).toHaveLength(1);
    expect(withRiskyPreset[0]?.slot).toBe("preset");
    expect(withRiskyPreset[0]?.presetName).toBe("Personal ChatGPT");
    expect(withRiskyPreset[0]?.label).toBe("ChatGPT (Plus / Pro)");

    // Safe preset + safe backup -> empty
    expect(
      classifyBotTosSharingRisk(
        {
          modelPresetId: safePresetId,
          backupBrain: {
            kind: "api",
            providerId: anthropicId,
            model: "claude-sonnet-4",
          },
        },
        ctx,
      ),
    ).toEqual([]);
  });

  test("evaluateBotTosSharingTransition fires on risky share, new recipients, and safe->risky brain switches, never on unshared or unchanged edits", () => {
    const ctx = { providers, modelPresets };
    const safeModel = { providerId: openrouterId, model: "openai/gpt-4o-mini" };
    const agy = {
      kind: "harness" as const,
      runtimeId: "antigravity",
      accountId: "default",
    };
    const claude = {
      kind: "harness" as const,
      runtimeId: "claude-code",
      accountId: "default",
    };

    // Unshared bot switching to Antigravity -> no warning
    expect(
      evaluateBotTosSharingTransition(
        { model: safeModel, visibility: "personal", sharedWith: [] },
        { brain: agy, visibility: "personal", sharedWith: [] },
        ctx,
      ),
    ).toBeNull();

    // Sharing a safe API bot -> no warning
    expect(
      evaluateBotTosSharingTransition(
        { model: safeModel, visibility: "personal", sharedWith: [] },
        { model: safeModel, visibility: "shared", sharedWith: [userA] },
        ctx,
      ),
    ).toBeNull();

    // Sharing an Antigravity bot -> share_bot trigger
    const shareRes = evaluateBotTosSharingTransition(
      { brain: agy, visibility: "personal", sharedWith: [] },
      { brain: agy, visibility: "shared", sharedWith: [userA] },
      ctx,
    );
    expect(shareRes?.trigger).toBe("share_bot");
    expect(shareRes?.sharedUserCount).toBe(1);
    expect(shareRes?.riskyBrains.map((r) => r.label)).toEqual(["Antigravity"]);

    // Adding a second recipient to an already-shared risky bot -> share_bot trigger
    const addUserRes = evaluateBotTosSharingTransition(
      { brain: agy, visibility: "shared", sharedWith: [userA] },
      { brain: agy, visibility: "shared", sharedWith: [userA, userB] },
      ctx,
    );
    expect(addUserRes?.trigger).toBe("share_bot");
    expect(addUserRes?.sharedUserCount).toBe(2);

    // Editing unrelated fields or removing a user on an already-shared risky bot -> no nag
    expect(
      evaluateBotTosSharingTransition(
        { brain: agy, visibility: "shared", sharedWith: [userA, userB] },
        { brain: agy, visibility: "shared", sharedWith: [userA] },
        ctx,
      ),
    ).toBeNull();

    // Already-shared safe bot switching primary brain to Antigravity -> change_brain
    const switchRes = evaluateBotTosSharingTransition(
      { model: safeModel, visibility: "shared", sharedWith: [userA, userB] },
      { brain: agy, visibility: "shared", sharedWith: [userA, userB] },
      ctx,
    );
    expect(switchRes?.trigger).toBe("change_brain");
    expect(switchRes?.sharedUserCount).toBe(2);
    expect(switchRes?.riskyBrains[0]?.label).toBe("Antigravity");

    // Already-shared Claude Code bot switching to Antigravity -> change_brain
    const swapRisky = evaluateBotTosSharingTransition(
      { brain: claude, visibility: "shared", sharedWith: [userA] },
      { brain: agy, visibility: "shared", sharedWith: [userA] },
      ctx,
    );
    expect(swapRisky?.trigger).toBe("change_brain");
    expect(swapRisky?.riskyBrains[0]?.label).toBe("Antigravity");

    // Already-shared safe bot adding risky backup brain -> change_brain
    const backupRes = evaluateBotTosSharingTransition(
      { model: safeModel, visibility: "shared", sharedWith: [userA] },
      {
        model: safeModel,
        backupBrain: claude,
        visibility: "shared",
        sharedWith: [userA],
      },
      ctx,
    );
    expect(backupRes?.trigger).toBe("change_brain");
    expect(backupRes?.riskyBrains[0]?.slot).toBe("backup");
    expect(backupRes?.riskyBrains[0]?.label).toBe("Claude Code");

    // Already-shared risky bot switching back to safe API -> no warning
    expect(
      evaluateBotTosSharingTransition(
        { brain: agy, visibility: "shared", sharedWith: [userA] },
        { model: safeModel, visibility: "shared", sharedWith: [userA] },
        ctx,
      ),
    ).toBeNull();
  });

  test("parseTosBanRiskError and formatting helpers round-trip structured payloads", () => {
    const data: TosBanRiskErrorData = {
      code: TOS_BAN_RISK_ERROR_CODE,
      trigger: "change_brain",
      botName: "Family Helper",
      sharedUserCount: 2,
      riskyBrains: [
        {
          slot: "primary",
          brainId: "harness:antigravity:default",
          label: "Antigravity",
          sourceKind: "harness",
          runtimeId: "antigravity",
        },
        {
          slot: "backup",
          brainId: "harness:claude-code:default",
          label: "Claude Code",
          sourceKind: "harness",
          runtimeId: "claude-code",
        },
      ],
    };
    expect(parseTosBanRiskError({ data })).toEqual(data);
    expect(parseTosBanRiskError({ error: { data } })).toEqual(data);
    expect(parseTosBanRiskError(new Error("plain"))).toBeNull();
    expect(formatRiskyBrainNames(data.riskyBrains)).toBe(
      "Antigravity and Claude Code",
    );
    const msg = formatTosBanRiskMessage(data);
    expect(msg).toContain("Family Helper");
    expect(msg).toContain("Antigravity and Claude Code");
    expect(msg).toContain("acknowledgeTosBanRisk: true");
  });
});

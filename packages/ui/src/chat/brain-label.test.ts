import { describe, expect, test } from "bun:test";
import type { Bot, ProviderView, Run } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  brainLabel,
  formatModelWithEffort,
  providerSource,
  runModelInfo,
} from "./brain-label.ts";

/**
 * RF-16: the brain line's unit edges that the rendered tests in
 * `chat-header-source.test.tsx` and `chat-view.test.tsx` do not pin directly.
 */
describe("OB-67 what the header calls a provider", () => {
  test("a sign-in provider is named by its subscription, whatever its own label says", () => {
    expect(
      providerSource({
        id: f.provider.id,
        name: "OpenAI",
        subscription: "openai",
      }),
    ).toBe("ChatGPT sub");
    expect(
      providerSource({ id: f.provider.id, name: "xAI", subscription: "xai" }),
    ).toBe("SuperGrok sub");
  });

  test("a label that already says API (in any case) keeps it once", () => {
    expect(providerSource({ id: f.provider.id, name: "xAI API" })).toBe(
      "xAI API",
    );
    expect(providerSource({ id: f.provider.id, name: "My Api Hub" })).toBe(
      "My Api Hub",
    );
  });

  test("a plain label is said to be the API it is", () => {
    expect(providerSource({ id: f.provider.id, name: "DeepSeek" })).toBe(
      "DeepSeek API",
    );
  });
});

describe("OB-57 the brain line says nothing rather than guessing", () => {
  test("no bot means no line, whatever a run says", () => {
    expect(brainLabel(f.run, undefined, {})).toBeUndefined();
  });

  test("a named-model bot shows nothing before any run: only a run says which model it became", () => {
    const preset = {
      ...f.boss,
      model: undefined,
      modelPresetId: "mp_mock000001" as typeof f.boss.modelPresetId,
      brain: undefined,
    };
    expect(brainLabel(undefined, preset, {})).toBeUndefined();
  });

  test("a bot with no brain of its own shows nothing (OB-89: no Hub default)", () => {
    const bare = {
      ...f.boss,
      model: undefined,
      modelPresetId: undefined,
      brain: undefined,
    };
    expect(brainLabel(undefined, bare, {})).toBeUndefined();
  });
});

describe("upstream model transparency & failover parity", () => {
  const openrouter: ProviderView = {
    ...f.provider,
    id: "prv_openrouter1" as ProviderView["id"],
    name: "OpenRouter",
    mine: true,
    hasKey: true,
  };
  const harnessBot: Bot = {
    ...f.boss,
    brain: {
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-neon",
      reasoning: "high",
    },
  };

  test("formatModelWithEffort does not duplicate an effort suffix already present on the model ID", () => {
    expect(formatModelWithEffort("gemini-4-neon-high", "high")).toBe(
      "gemini-4-neon-high",
    );
    expect(formatModelWithEffort("claude-opus-5-6", "max")).toBe(
      "claude-opus-5-6:max",
    );
  });

  test("chat header reflects harness resolvedModel and switches cleanly to a Backup Brain on failover", () => {
    const agyRun: Run = {
      ...f.run,
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
        reasoning: "high",
      },
      reasoningEffort: "high",
      resolvedModel: "gemini-4-neon-high",
    };
    expect(brainLabel(agyRun, harnessBot)).toBe(
      "gemini-4-neon-high · Antigravity sub",
    );

    const apiFailoverRun: Run = {
      ...f.run,
      brain: {
        kind: "api",
        providerId: openrouter.id,
        model: "openrouter/auto",
      },
      model: { providerId: openrouter.id, model: "openrouter/auto" },
      resolvedModel: "anthropic/claude-sonnet-5-6",
      reasoningEffort: "medium",
    };
    expect(
      brainLabel(apiFailoverRun, harnessBot, { providers: [openrouter] }),
    ).toBe("anthropic/claude-sonnet-5-6:medium · OpenRouter API");

    const harnessFailoverRun: Run = {
      ...f.run,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "opus",
        reasoning: "max",
      },
      reasoningEffort: "max",
      resolvedModel: "claude-opus-5-6-20260401",
    };
    expect(brainLabel(harnessFailoverRun, harnessBot)).toBe(
      "claude-opus-5-6-20260401:max · Claude sub",
    );
  });

  test("runModelInfo formats alias resolutions, Antigravity effort suffixes, and mismatches", () => {
    const autoRun: Run = {
      ...f.run,
      brain: {
        kind: "api",
        providerId: openrouter.id,
        model: "openrouter/auto",
      },
      model: { providerId: openrouter.id, model: "openrouter/auto" },
      resolvedModel: "anthropic/claude-sonnet-5-6",
    };
    expect(runModelInfo(autoRun, { providers: [openrouter] })).toMatchObject({
      mismatch: false,
      summary:
        "anthropic/claude-sonnet-5-6 (via openrouter/auto) · OpenRouter API",
    });

    const swappedRun: Run = {
      ...f.run,
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
        reasoning: "high",
      },
      reasoningEffort: "high",
      resolvedModel: "gemini-helium",
      modelMismatch: true,
    };
    expect(runModelInfo(swappedRun)).toMatchObject({
      mismatch: true,
      mismatchLabel: "Requested gemini-4-neon · Answered gemini-helium",
      summary: "Antigravity · gemini-helium:high · Antigravity sub",
    });
  });
});

import { describe, expect, test } from "bun:test";
import { memoryStorage, seedTenant } from "../storage/testing.ts";
import {
  DEFAULT_FALLBACK_WINDOW_TOKENS,
  DEFAULT_IDLE_MIN_TOKENS,
  DEFAULT_IDLE_MINUTES,
  isAntigravityBot,
  MIN_IDLE_FLOOR_TOKENS,
  resolveContextPolicy,
  resolveContextPolicyForBot,
} from "./context-policy.ts";

describe("context-policy", () => {
  test("Antigravity runs natively with Hub autocompact disabled; Gemini API keeps handoff_rotate", () => {
    const agy = resolveContextPolicy({
      runtimeId: "antigravity",
      model: "gemini-pro-orchestrator-neon",
    });
    expect(agy.windowTokens).toBe(512_000);
    expect(agy.thresholdTokens).toBe(409_600);
    expect(agy.strategy).toBe("native_compact");
    expect(agy.autoCompactEnabled).toBe(false);
    expect(agy.idleEnabled).toBe(false);
    expect(agy.idleMinutes).toBe(DEFAULT_IDLE_MINUTES);
    expect(agy.idleMinTokens).toBe(DEFAULT_IDLE_MIN_TOKENS);

    const apiNeon = resolveContextPolicy({
      providerKind: "gemini",
      model: "gemini-4-neon",
    });
    expect(apiNeon.windowTokens).toBe(1_000_000);
    expect(apiNeon.thresholdTokens).toBe(500_000);
    expect(apiNeon.strategy).toBe("handoff_rotate");
    expect(apiNeon.autoCompactEnabled).toBe(true);
    expect(apiNeon.idleEnabled).toBe(true);
  });

  test("Gemini 2.5 / 3 / 4 Pro and Flash API use 30% / 300k cap while Antigravity stays native", () => {
    for (const model of [
      "gemini-2.5-pro",
      "gemini-3-flash",
      "gemini-4-pro",
      "gemini-2.5-flash",
    ]) {
      const api = resolveContextPolicy({ providerKind: "gemini", model });
      expect(api.windowTokens).toBe(1_000_000);
      expect(api.thresholdTokens).toBe(300_000);
      expect(api.strategy).toBe("handoff_rotate");

      const agy = resolveContextPolicy({ runtimeId: "antigravity", model });
      expect(agy.strategy).toBe("native_compact");
      expect(agy.autoCompactEnabled).toBe(false);
      expect(agy.idleEnabled).toBe(false);
    }
  });

  test("Claude 1M vs 200k models", () => {
    for (const model of [
      "claude-opus-4-6",
      "claude-opus-4",
      "claude-sonnet-5",
      "claude-fable-5-1",
      "claude-sonnet-4-6[1m]",
      "claude-opus-4-7",
    ]) {
      const p = resolveContextPolicy({ runtimeId: "claude-code", model });
      expect(p.windowTokens).toBe(1_000_000);
      expect(p.thresholdTokens).toBe(400_000);
      expect(p.strategy).toBe("handoff_rotate");
    }

    for (const model of [
      "claude-sonnet-4-6",
      "claude-opus-4-5",
      "claude-3-5-sonnet-20241022",
      "claude-haiku-5-5",
    ]) {
      const p = resolveContextPolicy({ providerKind: "anthropic", model });
      expect(p.windowTokens).toBe(200_000);
      expect(p.thresholdTokens).toBe(170_000);
      expect(p.strategy).toBe("handoff_rotate");
    }
  });

  test("GPT-5.4 / Codex caps at 272k pricing cliff with 90% trigger", () => {
    const codex = resolveContextPolicy({
      runtimeId: "codex",
      model: "gpt-5.4",
    });
    expect(codex.windowTokens).toBe(272_000);
    expect(codex.thresholdTokens).toBe(244_800);
    expect(codex.strategy).toBe("handoff_rotate");

    const largeConfigured = resolveContextPolicy({
      providerKind: "openai-compatible",
      model: "gpt-5.4-codex",
      configuredContextTokens: 400_000,
    });
    expect(largeConfigured.windowTokens).toBe(272_000);
    expect(largeConfigured.thresholdTokens).toBe(244_800);
  });

  test("Grok 256k default and 500k model variants", () => {
    const grokDefault = resolveContextPolicy({
      runtimeId: "grok",
      model: "grok-code-fast-1",
    });
    expect(grokDefault.windowTokens).toBe(256_000);
    expect(grokDefault.thresholdTokens).toBe(Math.round(0.85 * 256_000));

    const grok500k = resolveContextPolicy({
      runtimeId: "grok",
      model: "grok-code-500k",
    });
    expect(grok500k.windowTokens).toBe(500_000);
    expect(grok500k.thresholdTokens).toBe(425_000);
  });

  test("unknown model uses configured contextTokens or 200k fallback at 80%", () => {
    const fallback = resolveContextPolicy({ model: "custom-model" });
    expect(fallback.windowTokens).toBe(DEFAULT_FALLBACK_WINDOW_TOKENS);
    expect(fallback.thresholdTokens).toBe(160_000);
    expect(fallback.strategy).toBe("handoff_rotate");

    const configured = resolveContextPolicy({
      model: "custom-model",
      configuredContextTokens: 128_000,
    });
    expect(configured.windowTokens).toBe(128_000);
    expect(configured.thresholdTokens).toBe(102_400);
  });

  test("clamps idleMinTokens floor to >= 100k when idle compaction is enabled", () => {
    const clamped = resolveContextPolicy({
      model: "custom-model",
      overrides: { idleEnabled: true, idleMinTokens: 25_000, idleMinutes: 48 },
    });
    expect(clamped.idleMinTokens).toBe(MIN_IDLE_FLOOR_TOKENS);
    expect(clamped.idleMinutes).toBe(48);

    const disabled = resolveContextPolicy({
      model: "custom-model",
      overrides: { idleEnabled: false, idleMinTokens: 25_000 },
    });
    expect(disabled.idleMinTokens).toBe(25_000);
  });

  test("resolveContextPolicyForBot inspects harness and API brains from storage", () => {
    const storage = memoryStorage();
    const { user, bot } = seedTenant(storage, "alice", "owner");
    const harnessBot = storage.bots.update(user.id, bot.id, {
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-pro-orchestrator-neon",
      },
    });
    expect(harnessBot).not.toBeNull();
    if (!harnessBot) return;
    const p = resolveContextPolicyForBot(storage, user.id, harnessBot);
    expect(isAntigravityBot(harnessBot)).toBe(true);
    expect(p.strategy).toBe("native_compact");
    expect(p.autoCompactEnabled).toBe(false);
    expect(p.idleEnabled).toBe(false);
    storage.db.close();
  });
});

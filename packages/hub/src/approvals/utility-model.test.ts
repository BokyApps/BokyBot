import { describe, expect, test } from "bun:test";
import type { Provider, ProviderId, UserId } from "@bokybot/protocol";
import {
  isSlowOrReasoningModel,
  pickFastUtilityModel,
} from "./utility-model.ts";

const provider = (over: Partial<Provider> = {}): Provider => ({
  id: "prv_1" as ProviderId,
  userId: "usr_a" as UserId,
  scope: "user",
  kind: "openai-compatible",
  name: "DeepSeek",
  auth: "api_key",
  models: ["deepseek-reasoner", "deepseek-chat"],
  enabled: true,
  createdAt: 1,
  ...over,
});

describe("utility model routing", () => {
  test("identifies slow/reasoning models vs fast utility models", () => {
    for (const slow of [
      "deepseek-reasoner",
      "deepseek/deepseek-r1",
      "o1",
      "o3-mini",
      "claude-opus-4-7",
      "claude-sonnet-4-6",
      "gpt-5",
      "gpt-6-luna",
      "gemini-2.5-pro",
      "grok-4.7",
    ]) {
      expect(isSlowOrReasoningModel(slow)).toBe(true);
    }
    for (const fast of [
      "deepseek-chat",
      "claude-haiku-5-5",
      "gpt-4.1-mini",
      "gpt-4.1-nano",
      "gpt-4o-mini",
      "gemini-2.5-flash",
      "grok-3-mini",
    ]) {
      expect(isSlowOrReasoningModel(fast)).toBe(false);
    }
  });

  test("picks fast non-reasoning model from the same configured provider, respecting modelFilter", () => {
    expect(pickFastUtilityModel(provider(), "deepseek-reasoner")).toBe(
      "deepseek-chat",
    );
    expect(
      pickFastUtilityModel(
        provider({ models: ["claude-opus-4-7", "claude-haiku-4-5"] }),
        "claude-opus-4-7",
      ),
    ).toBe("claude-haiku-4-5");
    expect(
      pickFastUtilityModel(
        provider({ models: ["o3", "gpt-4.1-mini", "gpt-5"] }),
        "o3",
      ),
    ).toBe("gpt-4.1-mini");
    expect(
      pickFastUtilityModel(
        provider({
          models: [
            "deepseek/deepseek-r1",
            "deepseek/deepseek-chat",
            "openai/gpt-4o-mini",
          ],
        }),
        "deepseek/deepseek-r1",
      ),
    ).toBe("deepseek/deepseek-chat");

    // Already fast -> returns null (no unnecessary switch).
    expect(pickFastUtilityModel(provider(), "deepseek-chat")).toBeNull();

    // Respects modelFilter and never invents unlisted/disabled models.
    expect(
      pickFastUtilityModel(
        provider({
          modelFilter: { mode: "all_except", ids: ["deepseek-chat"] },
        }),
        "deepseek-reasoner",
      ),
    ).toBeNull();
    expect(
      pickFastUtilityModel(
        provider({ models: ["deepseek-reasoner"] }),
        "deepseek-reasoner",
      ),
    ).toBeNull();
    expect(
      pickFastUtilityModel(provider({ enabled: false }), "deepseek-reasoner"),
    ).toBeNull();
  });
});

import { describe, expect, test } from "bun:test";
import {
  BrainModel,
  formatModelPricingAria,
  formatModelPricingCompact,
  formatTokenPriceUsd,
  isFreePricing,
  ModelPricing,
  ProviderPricing,
  ProviderTestResult,
  ProviderView,
} from "./index.ts";

describe("ModelPricing schema & formatters", () => {
  test("validates valid per-1M-token USD pricing and rejects malformed or negative rates", () => {
    expect(
      ModelPricing.parse({ input: 0.3, output: 1.2, cached: 0.006 }),
    ).toEqual({ input: 0.3, output: 1.2, cached: 0.006 });
    expect(ModelPricing.parse({ input: 0, output: 0 })).toEqual({
      input: 0,
      output: 0,
    });
    expect(ModelPricing.safeParse({ input: -1, output: 1 }).success).toBe(
      false,
    );
    expect(ModelPricing.safeParse({ input: 1, output: -0.01 }).success).toBe(
      false,
    );
    expect(
      ModelPricing.safeParse({ input: 1, output: 2, cached: -0.1 }).success,
    ).toBe(false);
    expect(
      ModelPricing.safeParse({ input: Number.NaN, output: 1 }).success,
    ).toBe(false);
    expect(
      ModelPricing.safeParse({ input: 1, output: Number.POSITIVE_INFINITY })
        .success,
    ).toBe(false);
    expect(
      ModelPricing.safeParse({ input: 1_000_001, output: 1 }).success,
    ).toBe(false);
  });

  test("ProviderPricing, ProviderView, ProviderTestResult, and BrainModel accept optional pricing", () => {
    const pricing = {
      "moonshotai/kimi-k3.2-flash": { input: 0.3, output: 1.2, cached: 0.006 },
      "prime-intellect/intellect-4:free": { input: 0, output: 0 },
    };
    expect(ProviderPricing.parse(pricing)).toEqual(pricing);
    expect(
      BrainModel.parse({
        id: "moonshotai/kimi-k3.2-flash",
        reasoning: ["low", "high"],
        pricing: { input: 0.3, output: 1.2, cached: 0.006 },
      }).pricing,
    ).toEqual({ input: 0.3, output: 1.2, cached: 0.006 });
    expect(
      ProviderTestResult.parse({
        ok: true,
        models: ["moonshotai/kimi-k3.2-flash"],
        pricing,
      }).pricing,
    ).toEqual(pricing);
    expect(
      ProviderView.parse({
        id: "prv_0123456789ab",
        scope: "user",
        kind: "openai-compatible",
        name: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
        auth: "api_key",
        models: ["moonshotai/kimi-k3.2-flash"],
        enabled: true,
        createdAt: 1,
        mine: true,
        hasKey: true,
        pricing,
      }).pricing,
    ).toEqual(pricing);
  });

  test("formatTokenPriceUsd renders human-friendly decimals without float dust", () => {
    expect(formatTokenPriceUsd(0)).toBe("$0");
    expect(formatTokenPriceUsd(15)).toBe("$15");
    expect(formatTokenPriceUsd(3)).toBe("$3");
    expect(formatTokenPriceUsd(2.5)).toBe("$2.50");
    expect(formatTokenPriceUsd(0.15)).toBe("$0.15");
    expect(formatTokenPriceUsd(0.3)).toBe("$0.30");
    expect(formatTokenPriceUsd(1.2)).toBe("$1.20");
    expect(formatTokenPriceUsd(0.025)).toBe("$0.025");
    expect(formatTokenPriceUsd(0.006)).toBe("$0.006");
    expect(formatTokenPriceUsd(0.0375)).toBe("$0.0375");
    expect(formatTokenPriceUsd(0.34650000000000003)).toBe("$0.3465");
    expect(formatTokenPriceUsd(0.00005)).toBe("$0.00005");
    expect(formatTokenPriceUsd(0.0000001)).toBe("<$0.0001");
    expect(formatTokenPriceUsd(-1)).toBe("");
    expect(formatTokenPriceUsd(Number.NaN)).toBe("");
  });

  test("isFreePricing, formatModelPricingCompact, and formatModelPricingAria", () => {
    expect(isFreePricing({ input: 0, output: 0 })).toBe(true);
    expect(isFreePricing({ input: 0, output: 0, cached: 0 })).toBe(true);
    expect(isFreePricing({ input: 0, output: 0.1 })).toBe(false);
    expect(isFreePricing({ input: 0.1, output: 0 })).toBe(false);

    expect(formatModelPricingCompact({ input: 0, output: 0 })).toBe("Free");
    expect(
      formatModelPricingCompact({ input: 0.3, output: 1.2, cached: 0.006 }),
    ).toBe("In $0.30 · Out $1.20 · Cache $0.006 /1M");
    expect(formatModelPricingCompact({ input: 0.15, output: 2.5 })).toBe(
      "In $0.15 · Out $2.50 /1M",
    );
    expect(formatModelPricingCompact({ input: 15, output: 75 })).toBe(
      "In $15 · Out $75 /1M",
    );

    expect(formatModelPricingAria({ input: 0, output: 0 })).toBe(
      "Free (no per-token charge)",
    );
    expect(
      formatModelPricingAria({ input: 0.3, output: 1.2, cached: 0.006 }),
    ).toBe(
      "Token cost per 1M tokens: Input $0.30, Output $1.20, Cached input $0.006",
    );
    expect(formatModelPricingAria({ input: 0.15, output: 2.5 })).toBe(
      "Token cost per 1M tokens: Input $0.15, Output $2.50",
    );
  });
});

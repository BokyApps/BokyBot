import { describe, expect, test } from "bun:test";
import { parsePriceTable } from "../agent/prices.ts";
import {
  extractCatalogPricing,
  fallbackPricing,
  isNanoGptUrl,
  isOpenCodeGoUrl,
  isOpenCodeZenUrl,
  isSubscriptionApiProvider,
  isVercelAiGatewayUrl,
  publishesPricing,
} from "./pricing.ts";

describe("provider pricing host detection", () => {
  test("recognizes OpenRouter, NanoGPT, OpenCode Zen, and subscription boundaries", () => {
    expect(isNanoGptUrl("https://nano-gpt.com/api/v1")).toBe(true);
    expect(isNanoGptUrl("https://api.nano-gpt.com/v1")).toBe(true);
    expect(isNanoGptUrl("https://evil-nano-gpt.com/v1")).toBe(false);

    expect(isOpenCodeZenUrl("https://opencode.ai/zen/v1")).toBe(true);
    expect(isOpenCodeZenUrl("https://opencode.ai/zen/go/v1")).toBe(false);
    expect(isOpenCodeGoUrl("https://opencode.ai/zen/go/v1")).toBe(true);

    expect(
      publishesPricing({
        kind: "openai-compatible",
        auth: "api_key",
        baseUrl: "https://openrouter.ai/api/v1",
      }),
    ).toBe(true);
    expect(
      publishesPricing({
        kind: "openai-compatible",
        auth: "api_key",
        baseUrl: "https://nano-gpt.com/api/v1",
      }),
    ).toBe(true);
    expect(
      publishesPricing({
        kind: "openai-compatible",
        auth: "api_key",
        baseUrl: "https://opencode.ai/zen/v1",
      }),
    ).toBe(true);
    expect(
      publishesPricing({
        kind: "openai-compatible",
        auth: "api_key",
        baseUrl: "https://opencode.ai/zen/go/v1",
      }),
    ).toBe(false);
    expect(
      isSubscriptionApiProvider({
        kind: "openai-compatible",
        auth: "oauth",
        subscription: "openai",
        baseUrl: "https://chatgpt.com/backend-api/codex",
      }),
    ).toBe(true);
    expect(
      isSubscriptionApiProvider({
        kind: "openai-compatible",
        auth: "api_key",
        baseUrl: "https://opencode.ai/zen/go/v1",
      }),
    ).toBe(true);
  });
});

describe("Vercel AI Gateway", () => {
  const gateway = {
    kind: "openai-compatible",
    auth: "api_key",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
  };

  test("only its own host counts, and its live catalog is read for prices", () => {
    expect(isVercelAiGatewayUrl(gateway.baseUrl)).toBe(true);
    expect(isVercelAiGatewayUrl("https://eu.ai-gateway.vercel.sh/v1")).toBe(
      true,
    );
    for (const other of [
      "https://evil-ai-gateway.vercel.sh/v1",
      "https://ai-gateway.vercel.sh.evil.example/v1",
      "https://vercel.sh/v1",
      "not a url",
      undefined,
    ]) {
      expect(isVercelAiGatewayUrl(other)).toBe(false);
    }
    expect(publishesPricing(gateway)).toBe(true);
  });

  test("per-token input, output and cache prices become USD per 1M tokens", () => {
    const parsed = extractCatalogPricing(
      [
        {
          id: "anthropic/claude-sonnet-4",
          pricing: {
            input: "0.000003",
            output: "0.000015",
            input_cache_read: "0.0000003",
            input_cache_write: "0.00000375",
          },
        },
        {
          id: "openai/numbers",
          pricing: { input: 0.000001, output: 0.000002 },
        },
        { id: "bad/negative", pricing: { input: "-1", output: "0.1" } },
        { id: "bad/no-output", pricing: { input: "0.000001" } },
        { id: "none" },
      ],
      gateway,
    );
    expect(parsed.get("anthropic/claude-sonnet-4")).toEqual({
      input: 3,
      output: 15,
      cached: 0.3,
      cacheWrite: 3.75,
    });
    expect(parsed.get("openai/numbers")).toEqual({ input: 1, output: 2 });
    for (const id of ["bad/negative", "bad/no-output", "none"]) {
      expect(parsed.has(id)).toBe(false);
    }
  });
});

describe("extractCatalogPricing", () => {
  test("parses OpenRouter per-token strings, cached reads, :free, and rejects negative/malformed/non-token rows", () => {
    const provider = {
      kind: "openai-compatible",
      auth: "api_key",
      baseUrl: "https://openrouter.ai/api/v1",
    };
    const parsed = extractCatalogPricing(
      [
        {
          id: "moonshotai/kimi-k3.2-flash",
          pricing: {
            prompt: "0.0000003",
            completion: "0.0000012",
            input_cache_read: "0.000000006",
          },
        },
        {
          id: "anthropic/claude-opus-5.6",
          pricing: {
            prompt: "0.000004",
            completion: "0.00002",
            input_cache_read: "0.0000002",
          },
        },
        {
          id: "prime-intellect/intellect-4:free",
          pricing: { prompt: "0", completion: "0" },
        },
        {
          id: "google/lyria-4",
          pricing: { prompt: "0", completion: "0", request: "0.1" },
        },
        {
          id: "openrouter/auto",
          pricing: { prompt: "-1", completion: "-1" },
        },
        {
          id: "bad/cache-only",
          pricing: {
            prompt: "0.000001",
            completion: "0.000002",
            input_cache_read: "-0.5",
          },
        },
        {
          id: "bad/nan",
          pricing: { prompt: "NaN", completion: "0.000002" },
        },
        {
          id: "bad/infinity",
          pricing: { prompt: "Infinity", completion: "0.000002" },
        },
        {
          id: "bad/missing-completion",
          pricing: { prompt: "0.000001" },
        },
      ],
      provider,
    );

    expect(parsed.get("moonshotai/kimi-k3.2-flash")).toEqual({
      input: 0.3,
      output: 1.2,
      cached: 0.006,
    });
    expect(parsed.get("anthropic/claude-opus-5.6")).toEqual({
      input: 4,
      output: 20,
      cached: 0.2,
    });
    expect(parsed.get("prime-intellect/intellect-4:free")).toEqual({
      input: 0,
      output: 0,
    });
    // Per-request billed model with 0/0 tokens must not be mislabeled Free.
    expect(parsed.has("google/lyria-4")).toBe(false);
    // Negative router pricing must be omitted.
    expect(parsed.has("openrouter/auto")).toBe(false);
    // Invalid cached value is omitted while keeping valid input/output.
    expect(parsed.get("bad/cache-only")).toEqual({ input: 1, output: 2 });
    expect(parsed.has("bad/nan")).toBe(false);
    expect(parsed.has("bad/infinity")).toBe(false);
    expect(parsed.has("bad/missing-completion")).toBe(false);
  });

  test("parses NanoGPT detailed pricing with per-1M prompt/completion and per-1k cached reads", () => {
    const provider = {
      kind: "openai-compatible",
      auth: "api_key",
      baseUrl: "https://nano-gpt.com/api/v1",
    };
    const parsed = extractCatalogPricing(
      [
        {
          id: "particle-ai/particle-1",
          pricing: {
            prompt: 0.25,
            completion: 1,
            cacheReadInputPer1kTokens: 0.00003,
            currency: "USD",
            unit: "per_million_tokens",
          },
        },
        {
          id: "prism-ml/ternary-bonsai-2-27b",
          pricing: {
            prompt: 0.075,
            completion: 0.5,
            cacheReadInputPer1kTokens: 0.0000375,
            currency: "USD",
            unit: "per_million_tokens",
          },
        },
        {
          id: "hemmingway/hemmingway-1.5",
          pricing: {
            prompt: 0.72,
            completion: 2.7,
            currency: "USD",
            unit: "per_million_tokens",
          },
        },
        {
          id: "nano-gpt-help",
          pricing: {
            prompt: 0,
            completion: 0,
            currency: "USD",
            unit: "per_million_tokens",
          },
        },
        {
          id: "non-usd-model",
          pricing: {
            prompt: 1,
            completion: 2,
            currency: "EUR",
            unit: "per_million_tokens",
          },
        },
        {
          id: "unknown-unit-model",
          pricing: {
            prompt: 1,
            completion: 2,
            currency: "USD",
            unit: "per_character",
          },
        },
      ],
      provider,
    );

    expect(parsed.get("particle-ai/particle-1")).toEqual({
      input: 0.25,
      output: 1,
      cached: 0.03,
    });
    expect(parsed.get("prism-ml/ternary-bonsai-2-27b")).toEqual({
      input: 0.075,
      output: 0.5,
      cached: 0.0375,
    });
    expect(parsed.get("hemmingway/hemmingway-1.5")).toEqual({
      input: 0.72,
      output: 2.7,
    });
    expect(parsed.get("nano-gpt-help")).toEqual({ input: 0, output: 0 });
    expect(parsed.has("non-usd-model")).toBe(false);
    expect(parsed.has("unknown-unit-model")).toBe(false);
  });

  test("parses OpenCode Zen pay-as-you-go cost.text and omits OpenCode Go / OAuth subscriptions", () => {
    const models = [
      {
        id: "claude-opus-4-6",
        cost: {
          text: {
            input: { price: 5, cache: { read: 0.5, write: 6.25 } },
            output: { price: 25 },
          },
        },
      },
      {
        id: "big-pickle",
        cost: {
          text: {
            input: { price: 0, cache: { read: 0 } },
            output: { price: 0 },
          },
        },
      },
    ];
    const zen = extractCatalogPricing(models, {
      kind: "openai-compatible",
      auth: "api_key",
      baseUrl: "https://opencode.ai/zen/v1",
    });
    expect(zen.get("claude-opus-4-6")).toEqual({
      input: 5,
      output: 25,
      cached: 0.5,
    });
    expect(zen.get("big-pickle")).toEqual({ input: 0, output: 0, cached: 0 });

    const go = extractCatalogPricing(models, {
      kind: "openai-compatible",
      auth: "api_key",
      baseUrl: "https://opencode.ai/zen/go/v1",
    });
    expect(go.size).toBe(0);

    const oauth = extractCatalogPricing(models, {
      kind: "openai-compatible",
      auth: "oauth",
      subscription: "openai",
      baseUrl: "https://chatgpt.com/backend-api/codex",
    });
    expect(oauth.size).toBe(0);
  });

  test("custom gateways require explicit unit for numeric pricing and accept OpenRouter string pricing", () => {
    const custom = {
      kind: "openai-compatible",
      auth: "api_key",
      baseUrl: "https://gateway.example/v1",
    };
    const parsed = extractCatalogPricing(
      [
        {
          id: "ambiguous-numeric",
          pricing: { prompt: 0.5, completion: 1.5 },
        },
        {
          id: "explicit-1k",
          pricing: {
            prompt: 0.001,
            completion: 0.002,
            cached_input: 0.0002,
            unit: "per_1k_tokens",
          },
        },
        {
          id: "openrouter-string-style",
          pricing: {
            prompt: "0.0000005",
            completion: "0.0000015",
            input_cache_read: "0.00000005",
          },
        },
      ],
      custom,
    );
    expect(parsed.has("ambiguous-numeric")).toBe(false);
    expect(parsed.get("explicit-1k")).toEqual({
      input: 1,
      output: 2,
      cached: 0.2,
    });
    expect(parsed.get("openrouter-string-style")).toEqual({
      input: 0.5,
      output: 1.5,
      cached: 0.05,
    });
  });

  test("fallbackPricing uses operator PriceTable and Decisions API prices only, never guessing general models", () => {
    const table = parsePriceTable(
      JSON.stringify({
        "my-custom-model": { input: 1.5, output: 6, cachedInput: 0.15 },
        "no-cache-discount": { input: 2, output: 8 },
      }),
    );
    const api = {
      kind: "openai-compatible",
      auth: "api_key",
      baseUrl: "https://api.example/v1",
    };
    expect(fallbackPricing(api, "my-custom-model", table)).toEqual({
      input: 1.5,
      output: 6,
      cached: 0.15,
    });
    expect(fallbackPricing(api, "no-cache-discount", table)).toEqual({
      input: 2,
      output: 8,
    });
    expect(fallbackPricing(api, "gemini-decision-2", table)).toEqual({
      input: 0.1,
      output: 0,
      cached: 0.01,
    });
    expect(fallbackPricing(api, "unknown-general-llm", table)).toBeUndefined();
    expect(
      fallbackPricing(
        { kind: "openai-compatible", auth: "oauth", subscription: "openai" },
        "my-custom-model",
        table,
      ),
    ).toBeUndefined();
  });
});

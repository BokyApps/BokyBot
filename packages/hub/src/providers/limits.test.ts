import { describe, expect, test } from "bun:test";
import {
  CHAT_CONTEXT_SOFT_CAP,
  CONSERVATIVE_UNKNOWN_CONTEXT_TOKENS,
  computeTurnBudget,
  estimateToolSchemaTokens,
  extractCatalogLimits,
  extractCatalogModelLimits,
  fitRequestMaxOutputTokens,
  isContextOverflowError,
  knownFamilyLimits,
  MIN_REQUEST_OUTPUT_TOKENS,
  resolveModelLimits,
  TASK_CONTEXT_SOFT_CAP,
} from "./limits.ts";

describe("provider model token limits", () => {
  test("extracts NanoGPT / OpenRouter / Vercel / Gemini catalog fields", () => {
    expect(
      extractCatalogModelLimits({
        id: "openuncensored/deepseek-v4.1-flash-1214-uncensored",
        context_length: 1_048_576,
        max_output_tokens: 131_072,
      }),
    ).toEqual({
      contextTokens: 1_048_576,
      maxOutputTokens: 64_000,
      source: "catalog",
    });

    expect(
      extractCatalogModelLimits({
        id: "anthropic/claude-opus-5",
        context_length: 200_000,
        top_provider: {
          context_length: 200_000,
          max_completion_tokens: 32_000,
        },
      }),
    ).toEqual({
      contextTokens: 200_000,
      maxOutputTokens: 32_000,
      source: "catalog",
    });

    expect(
      extractCatalogModelLimits({
        id: "vercel/model",
        limit: { context: 128_000, input: 100_000, output: 16_384 },
      }),
    ).toEqual({
      contextTokens: 128_000,
      maxInputTokens: 100_000,
      maxOutputTokens: 16_384,
      source: "catalog",
    });

    expect(
      extractCatalogModelLimits({
        id: "models/gemini-4-neon",
        input_token_limit: 1_000_000,
        output_token_limit: 65_536,
      }),
    ).toEqual({
      contextTokens: 1_000_000,
      maxOutputTokens: 64_000,
      source: "catalog",
    });
  });

  test("extractCatalogLimits indexes entries by id and slug", () => {
    const map = extractCatalogLimits([
      { id: "m1", context_length: 128_000, max_output_tokens: 16_384 },
      { slug: "codex-1", context_window: 200_000, max_tokens: 32_000 },
      { id: "tiny", context_length: 512 },
    ]);
    expect(map.get("m1")?.contextTokens).toBe(128_000);
    expect(map.get("codex-1")?.contextTokens).toBe(200_000);
    expect(map.has("tiny")).toBe(false);
  });

  test("knownFamilyLimits recognizes modern families and keeps unknown models conservative", () => {
    expect(
      knownFamilyLimits("deepseek/deepseek-v4.1-flash")?.contextTokens,
    ).toBe(128_000);
    expect(knownFamilyLimits("claude-sonnet-5-6")?.contextTokens).toBe(200_000);
    expect(knownFamilyLimits("z-ai/glm-5.4-abliterated")?.contextTokens).toBe(
      128_000,
    );
    expect(resolveModelLimits("my-local-7b-q4").contextTokens).toBe(
      CONSERVATIVE_UNKNOWN_CONTEXT_TOKENS,
    );
  });

  test("computeTurnBudget reserves output headroom, tool schemas, and respects soft caps", () => {
    const tools = [
      {
        name: "web_search",
        description: "Search the web.",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
        },
      },
    ];
    const toolTokens = estimateToolSchemaTokens(tools);
    expect(toolTokens).toBeGreaterThan(20);

    const million = resolveModelLimits("m", {
      contextTokens: 1_000_000,
      maxOutputTokens: 64_000,
      source: "catalog",
    });
    const chatBudget = computeTurnBudget({
      limits: million,
      tools,
      softCap: CHAT_CONTEXT_SOFT_CAP,
    });
    const taskBudget = computeTurnBudget({
      limits: million,
      tools,
      softCap: TASK_CONTEXT_SOFT_CAP,
    });
    expect(chatBudget.messageBudgetTokens).toBe(
      CHAT_CONTEXT_SOFT_CAP - toolTokens,
    );
    expect(taskBudget.messageBudgetTokens).toBe(
      TASK_CONTEXT_SOFT_CAP - toolTokens,
    );

    const small = resolveModelLimits("local-32k");
    const smallBudget = computeTurnBudget({ limits: small, tools });
    expect(smallBudget.outputReserveTokens).toBe(16_000);
    expect(smallBudget.messageBudgetTokens).toBe(32_000 - 16_000 - toolTokens);
  });

  test("fitRequestMaxOutputTokens shrinks cleanly when near window ceiling", () => {
    const limits = resolveModelLimits("deepseek/deepseek-v4.1-flash");
    const plenty = fitRequestMaxOutputTokens({
      limits,
      measuredPrefixTokens: 10_000,
      unmeasuredEstimatedTokens: 2_000,
    });
    expect(plenty).toBe(16_384);

    const tight = fitRequestMaxOutputTokens({
      limits,
      measuredPrefixTokens: 120_000,
      unmeasuredEstimatedTokens: 2_000,
    });
    expect(tight).toBeLessThan(16_384);
    expect(tight).toBeGreaterThanOrEqual(MIN_REQUEST_OUTPUT_TOKENS);
  });

  test("isContextOverflowError detects standard provider overflow signals", () => {
    expect(isContextOverflowError("too_large", "anything")).toBe(true);
    expect(
      isContextOverflowError("http_error", "HTTP 413 payload too large"),
    ).toBe(true);
    expect(
      isContextOverflowError(
        "provider_error",
        "This model's maximum context length is 128000 tokens",
      ),
    ).toBe(true);
    expect(isContextOverflowError("rate_limited", "HTTP 429")).toBe(false);
  });
});

import { describe, expect, test } from "bun:test";
import {
  computerUseCostUsd,
  computerUsePriceOf,
  formatMoney,
  moneyOf,
  parsePriceTable,
  priceOf,
} from "./prices.ts";

describe("DA-07 the model price table", () => {
  test("an operator's JSON table is read, and an omitted cached rate falls back to input", () => {
    const table = parsePriceTable(
      JSON.stringify({
        "gpt-x": { input: 3, output: 15 },
        "claude-y": { input: 3, output: 15, cachedInput: 0.3 },
      }),
    );
    expect(priceOf(table, "gpt-x")).toEqual({
      input: 3,
      output: 15,
      cachedInput: 3,
    });
    expect(priceOf(table, "claude-y")).toEqual({
      input: 3,
      output: 15,
      cachedInput: 0.3,
    });
  });

  test("a model the table does not name has no price, so nothing is guessed", () => {
    const table = parsePriceTable(
      JSON.stringify({ "gpt-x": { input: 3, output: 15 } }),
    );
    expect(priceOf(table, "some-other-model")).toBeUndefined();
  });

  test("malformed JSON and a negative or non-numeric rate are refused, naming the field", () => {
    expect(() => parsePriceTable("{not json")).toThrow("JSON");
    expect(() =>
      parsePriceTable(JSON.stringify({ m: { input: -1, output: 1 } })),
    ).toThrow("m.input");
    expect(() =>
      parsePriceTable(JSON.stringify({ m: { input: 1, output: "free" } })),
    ).toThrow("m.output");
  });

  test("money bills input, output and cached input at their rates per million tokens", () => {
    const price = { input: 3, output: 15, cachedInput: 0.3 };
    expect(
      moneyOf({ inputTokens: 1000, outputTokens: 500 }, price).total,
    ).toBeCloseTo(0.0105, 10);
    // Cached tokens are a subset of the input: 800 fresh at 3, 200 cached at 0.3.
    expect(
      moneyOf(
        { inputTokens: 1000, outputTokens: 500, cachedInputTokens: 200 },
        price,
      ).total,
    ).toBeCloseTo(0.00996, 10);
  });

  test("a cached count above the input count is capped, so bad usage cannot over-bill", () => {
    const price = { input: 3, output: 15, cachedInput: 0.3 };
    expect(
      moneyOf(
        { inputTokens: 100, outputTokens: 0, cachedInputTokens: 999 },
        price,
      ).total,
    ).toBeCloseTo(100 * 0.3e-6, 12);
  });

  test("a dollar figure keeps cents readable and trims noise", () => {
    expect(formatMoney(0)).toBe("$0");
    expect(formatMoney(0.5)).toBe("$0.5");
    expect(formatMoney(0.0105)).toBe("$0.0105");
    expect(formatMoney(0.000042)).toBe("$0.000042");
  });

  test("Computer Use model pricing resolves Gemini Decision 2 and TypeSafe Jev without billing main-brain moneyOf", () => {
    for (const id of [
      "gemini-decision-2",
      "models/gemini-decision-2",
      "google/gemini-decision-2",
      "~google/gemini-decision-latest",
      "typesafe/jev-1.16",
      "~typesafe/jev-latest",
      "jev-latest",
    ]) {
      expect(computerUsePriceOf(id)).toBeDefined();
    }
    const cost = computerUseCostUsd({
      model: "models/gemini-decision-2",
      inputTokens: 1_000,
      outputTokens: 20,
      cachedInputTokens: 200,
    });
    expect(cost).toBeGreaterThan(0);

    // Explicit provider-reported costUsd wins when present.
    expect(
      computerUseCostUsd({
        model: "typesafe/jev-1.16",
        inputTokens: 1_000,
        outputTokens: 20,
        costUsd: 0.00077,
      }),
    ).toBe(0.00077);

    // Nested `usage.computerUse` is NEVER billed by main-brain `moneyOf`.
    const mainBrainPrice = { input: 15, output: 75, cachedInput: 1.5 };
    const mainOnly = moneyOf(
      { inputTokens: 1_000, outputTokens: 500 },
      mainBrainPrice,
    );
    const withNestedCu = moneyOf(
      {
        inputTokens: 1_000,
        outputTokens: 500,
        computerUse: {
          model: "models/gemini-decision-2",
          calls: 4,
          inputTokens: 8_000,
          outputTokens: 120,
          costUsd: 0.0027,
        },
      },
      mainBrainPrice,
    );
    expect(withNestedCu).toEqual(mainOnly);
  });

  test("prefers exact provider-reported costUsd when present (including $0 for free models)", () => {
    const price = { input: 3, output: 15, cachedInput: 0.3 };
    expect(
      moneyOf({ inputTokens: 1000, outputTokens: 500, costUsd: 0.0042 }, price)
        .total,
    ).toBeCloseTo(0.0042, 10);
    expect(
      moneyOf({ inputTokens: 1000, outputTokens: 500, costUsd: 0 }, price)
        .total,
    ).toBe(0);
    expect(
      moneyOf({ inputTokens: 1000, outputTokens: 500, costUsd: 0.0123 }).total,
    ).toBeCloseTo(0.0123, 10);
  });

  test("accounts for cacheWriteInputTokens using cacheWrite rate when supplied and never double-subtracts", () => {
    const table = parsePriceTable(
      JSON.stringify({
        "claude-sonnet": {
          input: 3,
          output: 15,
          cachedInput: 0.3,
          cacheWrite: 3.75,
        },
      }),
    );
    const price = priceOf(table, "claude-sonnet");
    expect(price).toEqual({
      input: 3,
      output: 15,
      cachedInput: 0.3,
      cacheWrite: 3.75,
    });
    // Total input = 1000: 500 fresh (@ 3), 200 cached (@ 0.3), 300 cacheWrite (@ 3.75), 500 output (@ 15).
    const res = moneyOf(
      {
        inputTokens: 1000,
        outputTokens: 500,
        cachedInputTokens: 200,
        cacheWriteInputTokens: 300,
      },
      price,
    );
    expect(res.input).toBeCloseTo(500 * 3e-6, 12);
    expect(res.cached).toBeCloseTo(200 * 0.3e-6, 12);
    expect(res.cacheWrite).toBeCloseTo(300 * 3.75e-6, 12);
    expect(res.output).toBeCloseTo(500 * 15e-6, 12);
    expect(res.total).toBeCloseTo(
      (500 * 3 + 200 * 0.3 + 300 * 3.75 + 500 * 15) * 1e-6,
      12,
    );
  });
});

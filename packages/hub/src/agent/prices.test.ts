import { describe, expect, test } from "bun:test";
import { formatMoney, moneyOf, parsePriceTable, priceOf } from "./prices.ts";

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
  });
});

/**
 * What a model costs, in money (DA-07).
 *
 * DA-06 counts tokens because that is what a provider reports; money needs a price per
 * model, and prices differ by provider and drift. So the table is data, not code: the
 * operator supplies it (`BOKY_MODEL_PRICES`, `config.ts`), and a model it does not name is
 * reported in tokens only — a price the Hub guessed would be worse than none.
 *
 * Rates are US dollars per **million** tokens, the way providers quote them:
 *
 * - `input` — a fresh input token;
 * - `output` — an output token;
 * - `cachedInput` — an input token the provider served from its prompt cache. Cached input
 *   is a *subset* of `inputTokens` (the OpenAI convention), so the money helper bills the
 *   cached part at the cached rate and the rest at the input rate. Omitted: no discount,
 *   i.e. the input rate.
 */

import type { Usage } from "@bokybot/protocol";
import { z } from "zod";

export interface ModelPrice {
  /** US dollars per million fresh input tokens. */
  input: number;
  /** US dollars per million output tokens. */
  output: number;
  /** US dollars per million cached input tokens. Defaults to `input`. */
  cachedInput: number;
}

/** Prices by model name, as the operator wrote them. */
export type PriceTable = Readonly<Record<string, ModelPrice>>;

const MAX_RATE = 1_000_000;

const rate = z.number().nonnegative().max(MAX_RATE);

const PriceSchema = z.object({
  input: rate,
  output: rate,
  cachedInput: rate.optional(),
});

const TableSchema = z.record(z.string().min(1).max(200), PriceSchema);

/**
 * Validates and normalizes an already-parsed price table object (used by DB runtime
 * settings as well as `parsePriceTable`). Throws with the field that is wrong, never the
 * value. An omitted `cachedInput` becomes the input rate.
 */
export function parsePriceTableValue(json: unknown): PriceTable {
  const parsed = TableSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues.map((i) => i.path.join(".")).join(", ") ||
        "must be an object mapping model names to rates",
    );
  }
  const table: Record<string, ModelPrice> = {};
  for (const [model, p] of Object.entries(parsed.data)) {
    // Zod's exactOptionalPropertyTypes leaves cachedInput absent when omitted.
    const cachedInput = p.cachedInput ?? p.input;
    table[model] = { input: p.input, output: p.output, cachedInput };
  }
  return table;
}

/**
 * Reads the operator's price table. Throws with the field that is wrong, never the value
 * (it is not a secret, but the house rule is the same). An omitted `cachedInput` becomes the
 * input rate: an unlisted cache discount is no discount, not a guess.
 */
export function parsePriceTable(raw: string): PriceTable {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("is not valid JSON");
  }
  return parsePriceTableValue(json);
}

/** The price for a model, or undefined: a model the table does not name reports tokens only. */
export function priceOf(
  table: PriceTable,
  model: string,
): ModelPrice | undefined {
  return table[model];
}

/** A run's usage as money, each component and their sum, in US dollars. */
export interface RunMoney {
  input: number;
  output: number;
  cached: number;
  total: number;
}

/**
 * Priced usage. Missing, negative or fractional token counts are zero, as in `costOf`; a
 * cached count above the input count is capped at it, so a bad `usage` cannot bill more
 * cached tokens than there were input tokens.
 */
export function moneyOf(usage: Usage | undefined, price: ModelPrice): RunMoney {
  const input = count(usage?.inputTokens);
  const output = count(usage?.outputTokens);
  const cached = Math.min(count(usage?.cachedInputTokens), input);
  const perToken = 1 / 1_000_000;
  const inputCost = (input - cached) * price.input * perToken;
  const cachedCost = cached * price.cachedInput * perToken;
  const outputCost = output * price.output * perToken;
  return {
    input: inputCost,
    output: outputCost,
    cached: cachedCost,
    total: inputCost + cachedCost + outputCost,
  };
}

/** Tokens in one usage record. A negative or fractional figure is not one: zero. */
function count(value: number | undefined): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : 0;
}

/**
 * A dollar figure short enough for a trace note: four decimal places, trailing zeros
 * trimmed, so `0.0012` stays exact and `0.5` does not read as `0.5000`.
 */
export function formatMoney(usd: number): string {
  if (!(usd > 0)) return "$0";
  const fixed = usd.toFixed(4);
  const trimmed = fixed.includes(".")
    ? fixed.replace(/0+$/, "").replace(/\.$/, "")
    : fixed;
  return `$${trimmed}`;
}

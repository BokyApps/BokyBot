/** Operator-supplied per-model pricing in USD per million tokens (DA-07). */
import type { Usage } from "@bokybot/protocol";
import { z } from "zod";

export interface ModelPrice {
  input: number;
  output: number;
  cachedInput: number;
  cacheWrite?: number;
}

export type PriceTable = Readonly<Record<string, ModelPrice>>;

const rate = z.number().nonnegative().max(1_000_000);
const TableSchema = z.record(
  z.string().min(1).max(200),
  z.object({
    input: rate,
    output: rate,
    cachedInput: rate.optional(),
    cacheWrite: rate.optional(),
  }),
);
const TRAILING_ZEROS_RE = /0+$/;
const TRAILING_DOT_RE = /\.$/;
const PER_TOKEN = 1 / 1_000_000;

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
    table[model] = {
      input: p.input,
      output: p.output,
      cachedInput: p.cachedInput ?? p.input,
      ...(p.cacheWrite !== undefined ? { cacheWrite: p.cacheWrite } : {}),
    };
  }
  return table;
}

export function parsePriceTable(raw: string): PriceTable {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("is not valid JSON");
  }
  return parsePriceTableValue(json);
}

export const priceOf = (
  table: PriceTable,
  model: string,
): ModelPrice | undefined => table[model];

const GEMINI_DECISION_PRICE: ModelPrice = {
  input: 0.1,
  output: 0,
  cachedInput: 0.01,
};

const TYPESAFE_JEV_PRICE: ModelPrice = {
  input: 0.2,
  output: 0.8,
  cachedInput: 0.02,
};

/** Built-in per-million-token USD pricing for Computer Use / Decisions API models. */
export const COMPUTER_USE_MODEL_PRICES: PriceTable = {
  "gemini-decision-2": GEMINI_DECISION_PRICE,
  "models/gemini-decision-2": GEMINI_DECISION_PRICE,
  "google/gemini-decision-2": GEMINI_DECISION_PRICE,
  "~google/gemini-decision-2": GEMINI_DECISION_PRICE,
  "gemini-decision-latest": GEMINI_DECISION_PRICE,
  "models/gemini-decision-latest": GEMINI_DECISION_PRICE,
  "google/gemini-decision-latest": GEMINI_DECISION_PRICE,
  "~google/gemini-decision-latest": GEMINI_DECISION_PRICE,
  "typesafe/jev-1.16": TYPESAFE_JEV_PRICE,
  "~typesafe/jev-1.16": TYPESAFE_JEV_PRICE,
  "typesafe/jev-latest": TYPESAFE_JEV_PRICE,
  "~typesafe/jev-latest": TYPESAFE_JEV_PRICE,
  "jev-1.16": TYPESAFE_JEV_PRICE,
  "jev-latest": TYPESAFE_JEV_PRICE,
};

/**
 * Looks up a Computer Use model price from an optional operator price table first,
 * falling back to built-in Decisions API model pricing (`gemini-decision-*`, `jev-*`).
 */
export function computerUsePriceOf(
  model: string,
  table?: PriceTable,
): ModelPrice | undefined {
  const id = model.trim();
  if (!id) return undefined;
  if (table?.[id]) return table[id];
  const lower = id.toLowerCase();
  if (COMPUTER_USE_MODEL_PRICES[lower]) return COMPUTER_USE_MODEL_PRICES[lower];
  const stripped = lower
    .replace(/^~/, "")
    .replace(/^(?:models|google|typesafe)\//, "");
  if (table?.[stripped]) return table[stripped];
  if (COMPUTER_USE_MODEL_PRICES[stripped]) {
    return COMPUTER_USE_MODEL_PRICES[stripped];
  }
  if (/^gemini-decision-[a-z0-9._-]+$/.test(stripped)) {
    return GEMINI_DECISION_PRICE;
  }
  if (/^jev-[a-z0-9._-]+$/.test(stripped)) {
    return TYPESAFE_JEV_PRICE;
  }
  return undefined;
}

/**
 * Resolves USD cost for a Computer Use usage record: prefers an explicit provider-reported
 * `costUsd` when present, otherwise computes cost from token counts via `computerUsePriceOf`.
 */
export function computerUseCostUsd(
  usage:
    | {
        model: string;
        inputTokens: number;
        outputTokens: number;
        cachedInputTokens?: number | undefined;
        costUsd?: number | undefined;
      }
    | undefined,
  table?: PriceTable,
): number | undefined {
  if (!usage) return undefined;
  if (
    typeof usage.costUsd === "number" &&
    Number.isFinite(usage.costUsd) &&
    usage.costUsd >= 0
  ) {
    return usage.costUsd;
  }
  const price = computerUsePriceOf(usage.model, table);
  if (!price) return undefined;
  return moneyOf(
    {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(usage.cachedInputTokens !== undefined
        ? { cachedInputTokens: usage.cachedInputTokens }
        : {}),
    },
    price,
  ).total;
}

export interface RunMoney {
  input: number;
  output: number;
  cached: number;
  cacheWrite?: number;
  total: number;
}

const positiveInt = (v: number | undefined): number =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0;

const exactCostUsd = (usage: Usage | undefined): number | undefined =>
  typeof usage?.costUsd === "number" &&
  Number.isFinite(usage.costUsd) &&
  usage.costUsd >= 0
    ? usage.costUsd
    : undefined;

export function moneyOf(
  usage: Usage | undefined,
  price?: ModelPrice,
): RunMoney {
  const exact = exactCostUsd(usage);
  if (exact !== undefined) {
    return { input: 0, output: 0, cached: 0, total: exact };
  }
  if (!price) {
    return { input: 0, output: 0, cached: 0, total: 0 };
  }
  const input = positiveInt(usage?.inputTokens);
  const output = positiveInt(usage?.outputTokens);
  const cached = Math.min(positiveInt(usage?.cachedInputTokens), input);
  const cacheWrite = Math.min(
    positiveInt(usage?.cacheWriteInputTokens),
    input - cached,
  );
  const fresh = input - cached - cacheWrite;
  const cachedCost = cached * price.cachedInput * PER_TOKEN;
  const outputCost = output * price.output * PER_TOKEN;
  if (price.cacheWrite !== undefined) {
    const inputCost = fresh * price.input * PER_TOKEN;
    const cacheWriteCost = cacheWrite * price.cacheWrite * PER_TOKEN;
    return {
      input: inputCost,
      output: outputCost,
      cached: cachedCost,
      ...(cacheWriteCost > 0 ? { cacheWrite: cacheWriteCost } : {}),
      total: inputCost + cacheWriteCost + cachedCost + outputCost,
    };
  }
  const inputCost = (fresh + cacheWrite) * price.input * PER_TOKEN;
  return {
    input: inputCost,
    output: outputCost,
    cached: cachedCost,
    total: inputCost + cachedCost + outputCost,
  };
}

export function formatMoney(usd: number): string {
  if (!(usd > 0)) return "$0";
  const decimals = usd < 0.0001 ? 6 : 4;
  const fixed = usd.toFixed(decimals);
  const trimmed = fixed.includes(".")
    ? fixed.replace(TRAILING_ZEROS_RE, "").replace(TRAILING_DOT_RE, "")
    : fixed;
  return `$${trimmed}`;
}

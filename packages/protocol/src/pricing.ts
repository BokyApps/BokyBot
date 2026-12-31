import { z } from "zod";

const MAX_RATE_USD_PER_MILLION = 1_000_000;
const TRAILING_ZEROS_RE = /0+$/;
const TRAILING_DOT_RE = /\.$/;

const TokenPriceRate = z
  .number()
  .finite()
  .nonnegative()
  .max(MAX_RATE_USD_PER_MILLION);

/**
 * Per-model token pricing normalized to USD per 1 million tokens.
 * Present only when genuinely known from a provider's live catalog (or operator table).
 * Explicit `0` for both `input` and `output` means the model is free; unknown pricing is omitted.
 */
export const ModelPricing = z.object({
  input: TokenPriceRate,
  output: TokenPriceRate,
  cached: TokenPriceRate.optional(),
  /** Writing to the prompt cache, where the provider bills it apart from input. */
  cacheWrite: TokenPriceRate.optional(),
});
export type ModelPricing = z.infer<typeof ModelPricing>;

/** Returns true iff the provider explicitly reported zero token cost. */
export function isFreePricing(pricing: ModelPricing): boolean {
  return (
    pricing.input === 0 &&
    pricing.output === 0 &&
    (pricing.cached === undefined || pricing.cached === 0) &&
    (pricing.cacheWrite === undefined || pricing.cacheWrite === 0)
  );
}

/**
 * Formats a per-1M-token USD rate with human-friendly decimals:
 * `$0`, `$15`, `$2.50`, `$0.15`, `$0.025`, `$0.006`, `$0.0005`.
 */
export function formatTokenPriceUsd(usdPerMillion: number): string {
  if (!Number.isFinite(usdPerMillion) || usdPerMillion < 0) return "";
  if (usdPerMillion === 0) return "$0";
  if (usdPerMillion < 0.0001) {
    const tiny = usdPerMillion
      .toFixed(6)
      .replace(TRAILING_ZEROS_RE, "")
      .replace(TRAILING_DOT_RE, "");
    return Number(tiny) === 0 ? "<$0.0001" : `$${tiny}`;
  }
  const fixed = usdPerMillion.toFixed(4);
  const trimmed = fixed
    .replace(TRAILING_ZEROS_RE, "")
    .replace(TRAILING_DOT_RE, "");
  const dot = trimmed.indexOf(".");
  if (dot === -1) return `$${trimmed}`;
  const fracLen = trimmed.length - dot - 1;
  if (fracLen === 1) return `$${trimmed}0`;
  return `$${trimmed}`;
}

/**
 * Compact per-1M-token indicator for selectors and badges, e.g.:
 * `Free` or `In $0.30 · Out $1.20 · Cache $0.006 /1M` (omitting `Cache` when unavailable).
 */
export function formatModelPricingCompact(pricing: ModelPricing): string {
  if (isFreePricing(pricing)) return "Free";
  const parts = [
    `In ${formatTokenPriceUsd(pricing.input)}`,
    `Out ${formatTokenPriceUsd(pricing.output)}`,
  ];
  if (pricing.cached !== undefined) {
    parts.push(`Cache ${formatTokenPriceUsd(pricing.cached)}`);
  }
  if (pricing.cacheWrite !== undefined) {
    parts.push(`Cache write ${formatTokenPriceUsd(pricing.cacheWrite)}`);
  }
  return `${parts.join(" · ")} /1M`;
}

/** Accessible full description for tooltips and screen readers. */
export function formatModelPricingAria(pricing: ModelPricing): string {
  if (isFreePricing(pricing)) return "Free (no per-token charge)";
  const parts = [
    `Input ${formatTokenPriceUsd(pricing.input)}`,
    `Output ${formatTokenPriceUsd(pricing.output)}`,
  ];
  if (pricing.cached !== undefined) {
    parts.push(`Cached input ${formatTokenPriceUsd(pricing.cached)}`);
  }
  if (pricing.cacheWrite !== undefined) {
    parts.push(`Cache write ${formatTokenPriceUsd(pricing.cacheWrite)}`);
  }
  return `Token cost per 1M tokens: ${parts.join(", ")}`;
}

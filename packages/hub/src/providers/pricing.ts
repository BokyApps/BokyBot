// Per-model token pricing discovery and normalization (USD per 1M tokens).
import type { ModelPricing } from "@bokybot/protocol";
import {
  computerUsePriceOf,
  type ModelPrice,
  type PriceTable,
  priceOf,
} from "../agent/prices.ts";
import { isOpenRouterUrl, VERCEL_AI_GATEWAY_HOST_RE } from "./reasoning.ts";

export interface PricingProvider {
  kind: string;
  auth?: string | undefined;
  subscription?: string | undefined;
  baseUrl?: string | undefined;
}

const MAX_RATE_USD_PER_MILLION = 1_000_000;
const NANOGPT_HOST_RE = /(^|\.)nano-gpt\.com$/i;
const OPENCODE_HOST_RE = /(^|\.)opencode\.ai$/i;
const OPENCODE_GO_PATH_RE = /\/zen\/go(\/|$)/i;
const OPENCODE_ZEN_PATH_RE = /\/zen\/v1(\/|$)/i;

const NON_TOKEN_CHARGE_KEYS = [
  "request",
  "image",
  "image_output",
  "audio",
  "audio_output",
  "video_request",
  "cached_request",
  "muriel_request",
] as const;

const CACHE_READ_KEYS = [
  "input_cache_read",
  "cache_read",
  "cached_input",
  "cachedInput",
] as const;

const CACHE_WRITE_KEYS = ["input_cache_write", "cache_write"] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function parseUrl(baseUrl: string | undefined): URL | undefined {
  if (!baseUrl) return undefined;
  try {
    return new URL(baseUrl);
  } catch {
    return undefined;
  }
}

export function isNanoGptUrl(baseUrl: string | undefined): boolean {
  const u = parseUrl(baseUrl);
  return u !== undefined && NANOGPT_HOST_RE.test(u.hostname);
}

export function isVercelAiGatewayUrl(baseUrl: string | undefined): boolean {
  const u = parseUrl(baseUrl);
  return u !== undefined && VERCEL_AI_GATEWAY_HOST_RE.test(u.hostname);
}

export function isOpenCodeGoUrl(baseUrl: string | undefined): boolean {
  const u = parseUrl(baseUrl);
  return (
    u !== undefined &&
    OPENCODE_HOST_RE.test(u.hostname) &&
    OPENCODE_GO_PATH_RE.test(u.pathname)
  );
}

export function isOpenCodeZenUrl(baseUrl: string | undefined): boolean {
  const u = parseUrl(baseUrl);
  return (
    u !== undefined &&
    OPENCODE_HOST_RE.test(u.hostname) &&
    OPENCODE_ZEN_PATH_RE.test(u.pathname) &&
    !OPENCODE_GO_PATH_RE.test(u.pathname)
  );
}

/**
 * Subscription-billed providers (OAuth subscriptions like ChatGPT/Grok or monthly-plan
 * gateways like OpenCode Go) must never display per-token API pricing badges.
 */
export function isSubscriptionApiProvider(provider: PricingProvider): boolean {
  return (
    provider.auth === "oauth" ||
    provider.subscription !== undefined ||
    isOpenCodeGoUrl(provider.baseUrl)
  );
}

/**
 * Providers whose `/models` endpoint publishes live per-model token pricing and should
 * refresh automatically on cache miss (including already-configured accounts).
 */
export function publishesPricing(provider: PricingProvider): boolean {
  return (
    provider.kind === "openai-compatible" &&
    !isSubscriptionApiProvider(provider) &&
    (isOpenRouterUrl(provider.baseUrl) ||
      isNanoGptUrl(provider.baseUrl) ||
      isVercelAiGatewayUrl(provider.baseUrl) ||
      isOpenCodeZenUrl(provider.baseUrl))
  );
}

function parseNonNegNumber(raw: unknown): number | undefined {
  let value: number;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    value = Number(trimmed);
  } else {
    return undefined;
  }
  if (!Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function normalizeRate(raw: unknown, multiplier: number): number | undefined {
  const parsed = parseNonNegNumber(raw);
  if (parsed === undefined) return undefined;
  const scaled = parsed * multiplier;
  if (!Number.isFinite(scaled) || scaled < 0) return undefined;
  const clean = scaled === 0 ? 0 : Number(scaled.toPrecision(10));
  if (
    !Number.isFinite(clean) ||
    clean < 0 ||
    clean > MAX_RATE_USD_PER_MILLION
  ) {
    return undefined;
  }
  return clean;
}

function multiplierForPricingObject(
  pricing: Record<string, unknown>,
  provider: PricingProvider,
): number | undefined {
  if (pricing.unit !== undefined) {
    if (typeof pricing.unit !== "string") return undefined;
    switch (pricing.unit.trim().toLowerCase()) {
      case "per_million_tokens":
      case "per_1m_tokens":
      case "per_1m":
      case "usd_per_million_tokens":
        return 1;
      case "per_thousand_tokens":
      case "per_1k_tokens":
      case "per_1k":
        return 1_000;
      case "per_token":
      case "usd_per_token":
        return 1_000_000;
      default:
        return undefined;
    }
  }
  if (isNanoGptUrl(provider.baseUrl)) return 1;
  if (isOpenRouterUrl(provider.baseUrl)) return 1_000_000;
  if (isVercelAiGatewayUrl(provider.baseUrl)) return 1_000_000;
  // OpenRouter-compatible gateways serialize per-token USD rates as strings ("0.0000003").
  if (
    typeof pricing.prompt === "string" &&
    typeof pricing.completion === "string"
  ) {
    return 1_000_000;
  }
  return undefined;
}

function hasPositiveNonTokenCharge(pricing: Record<string, unknown>): boolean {
  for (const key of NON_TOKEN_CHARGE_KEYS) {
    const val = parseNonNegNumber(pricing[key]);
    if (val !== undefined && val > 0) return true;
  }
  return false;
}

function parsePricingObject(
  pricing: Record<string, unknown>,
  provider: PricingProvider,
): ModelPricing | undefined {
  if (pricing.currency !== undefined) {
    if (
      typeof pricing.currency !== "string" ||
      pricing.currency.trim().toUpperCase() !== "USD"
    ) {
      return undefined;
    }
  }
  const multiplier = multiplierForPricingObject(pricing, provider);
  if (multiplier === undefined) return undefined;

  // Vercel AI Gateway names its rates `input`/`output`; the others follow OpenRouter.
  const vercel = isVercelAiGatewayUrl(provider.baseUrl);
  const input = normalizeRate(
    vercel ? (pricing.input ?? pricing.prompt) : pricing.prompt,
    multiplier,
  );
  const output = normalizeRate(
    vercel ? (pricing.output ?? pricing.completion) : pricing.completion,
    multiplier,
  );
  if (input === undefined || output === undefined) return undefined;

  // Never mislabel per-request or media-billed models (prompt=0, completion=0, request=0.1) as Free.
  if (input === 0 && output === 0 && hasPositiveNonTokenCharge(pricing)) {
    return undefined;
  }

  let cached: number | undefined;
  if (pricing.cacheReadInputPer1kTokens !== undefined) {
    cached = normalizeRate(pricing.cacheReadInputPer1kTokens, 1_000);
  } else {
    for (const key of CACHE_READ_KEYS) {
      if (pricing[key] !== undefined) {
        cached = normalizeRate(pricing[key], multiplier);
        break;
      }
    }
  }

  const writeKey = CACHE_WRITE_KEYS.find((key) => pricing[key] !== undefined);
  const cacheWrite = writeKey
    ? normalizeRate(pricing[writeKey], multiplier)
    : undefined;

  return {
    input,
    output,
    ...(cached !== undefined ? { cached } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

function parseOpenCodeCostObject(
  cost: Record<string, unknown>,
): ModelPricing | undefined {
  const text = cost.text;
  if (!isRecord(text) || !isRecord(text.input) || !isRecord(text.output)) {
    return undefined;
  }
  const input = normalizeRate(text.input.price, 1);
  const output = normalizeRate(text.output.price, 1);
  if (input === undefined || output === undefined) return undefined;
  const cached = isRecord(text.input.cache)
    ? normalizeRate(text.input.cache.read, 1)
    : undefined;
  return cached !== undefined ? { input, output, cached } : { input, output };
}

/**
 * Extracts normalized per-1M-token USD pricing from a live `/models` `data` array.
 * Supports OpenRouter (`pricing.prompt`/`completion`/`input_cache_read` per token),
 * NanoGPT `?detailed=true` (`pricing` per 1M + `cacheReadInputPer1kTokens` per 1k),
 * Vercel AI Gateway (`pricing.input`/`output`/`input_cache_read`/`input_cache_write` per token),
 * OpenCode Zen (`cost.text.{input,output}` per 1M), and compatible OpenAI gateways.
 * Fails closed per model: malformed, negative, NaN, or unknown-unit entries are omitted.
 */
export function extractCatalogPricing(
  data: unknown,
  provider: PricingProvider,
): Map<string, ModelPricing> {
  const out = new Map<string, ModelPricing>();
  if (isSubscriptionApiProvider(provider) || !Array.isArray(data)) return out;
  for (const item of data) {
    if (!isRecord(item) || typeof item.id !== "string") continue;
    const id = item.id.trim();
    if (!id) continue;
    let parsed: ModelPricing | undefined;
    if (isRecord(item.pricing)) {
      parsed = parsePricingObject(item.pricing, provider);
    } else if (isRecord(item.cost)) {
      parsed = parseOpenCodeCostObject(item.cost);
    }
    if (parsed) out.set(id, parsed);
  }
  return out;
}

function toModelPricing(price: ModelPrice): ModelPricing {
  return {
    input: price.input,
    output: price.output,
    ...(price.cachedInput !== price.input ? { cached: price.cachedInput } : {}),
    ...(price.cacheWrite !== undefined ? { cacheWrite: price.cacheWrite } : {}),
  };
}

/**
 * Resolves known fallback pricing for an API provider model from the operator's configured
 * `PriceTable` or built-in Computer Use / Decisions API pricing. Never guesses general models.
 */
export function fallbackPricing(
  provider: PricingProvider,
  model: string,
  table?: PriceTable,
): ModelPricing | undefined {
  if (isSubscriptionApiProvider(provider)) return undefined;
  if (table) {
    const operatorPrice = priceOf(table, model);
    if (operatorPrice) return toModelPricing(operatorPrice);
  }
  const decisionPrice = computerUsePriceOf(model);
  if (decisionPrice) return toModelPricing(decisionPrice);
  return undefined;
}

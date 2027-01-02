/**
 * Vercel AI Gateway Token Pass helpers and verified featured-model filter.
 *
 * Vercel's `/v1/models` catalog does not currently tag Token Pass featured models
 * (checked against `https://ai-gateway.vercel.sh/v1/models` and official docs), so
 * `filterVercelTokenPassModels` checks for dynamic API tags/fields first and falls
 * back to the documented Token Pass featured model allowlist.
 */

export const VERCEL_AI_GATEWAY_HOST_RE = /(^|\.)ai-gateway\.vercel\.sh$/i;

/**
 * Verified Vercel Token Pass featured open-weight model IDs (canonical, standard speed).
 * Source: https://vercel.com/docs/ai-gateway/token-pass/models-and-routing
 */
export const VERCEL_TOKEN_PASS_MODELS: readonly string[] = [
  "amazon/ergo-1.0",
  "deepseek/deepseek-v4.1-flash",
  "deepseek/deepseek-v4.1-flash-1017",
  "deepseek/deepseek-v4.1-flash-1214",
  "moonshotai/kimi-k3",
  "moonshotai/kimi-k3.1-pro",
  "zai/glm-5.3",
  "zai/glm-5.3-flash",
  "zai/glm-5.4",
];

export const VERCEL_TOKEN_PASS_MODEL_SET: ReadonlySet<string> = new Set(
  VERCEL_TOKEN_PASS_MODELS,
);

/** True when a provider base URL targets Vercel AI Gateway (`ai-gateway.vercel.sh`). */
export function isVercelAiGatewayUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  const parsed = URL.parse(baseUrl);
  return parsed !== null && VERCEL_AI_GATEWAY_HOST_RE.test(parsed.hostname);
}

/** True when a provider is configured as Vercel AI Gateway in Token Pass subscription mode. */
export function isVercelTokenPassProvider(provider: {
  baseUrl?: string | undefined;
  tokenPass?: boolean | undefined;
}): boolean {
  return provider.tokenPass === true && isVercelAiGatewayUrl(provider.baseUrl);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasTokenPassMarker(entry: Record<string, unknown>): boolean {
  if (entry.token_pass === true || entry.tokenPass === true) {
    return true;
  }
  if (Array.isArray(entry.tags)) {
    const tagged = entry.tags.some(
      (tag) =>
        typeof tag === "string" &&
        (tag.toLowerCase() === "token-pass" ||
          tag.toLowerCase() === "token_pass"),
    );
    if (tagged) return true;
  }
  if (Array.isArray(entry.providers)) {
    const hasProvider = entry.providers.some(
      (p) =>
        typeof p === "string" &&
        (p.toLowerCase() === "token-pass" || p.toLowerCase() === "token_pass"),
    );
    if (hasProvider) return true;
  }
  return false;
}

/**
 * Filters a Vercel AI Gateway model list to Token Pass featured models.
 *
 * Prefers dynamic markers on raw `/v1/models` entries whenever Vercel exposes them,
 * falling back to `VERCEL_TOKEN_PASS_MODEL_SET` when the catalog omits Token Pass tags.
 */
export function filterVercelTokenPassModels(
  models: readonly string[],
  rawCatalog?: readonly unknown[],
): string[] {
  if (Array.isArray(rawCatalog) && rawCatalog.length > 0) {
    const dynamicIds = new Set<string>();
    for (const item of rawCatalog) {
      if (!isRecord(item) || typeof item.id !== "string") continue;
      if (hasTokenPassMarker(item)) {
        dynamicIds.add(item.id.trim());
      }
    }
    if (dynamicIds.size > 0) {
      return models.filter((id) => dynamicIds.has(id));
    }
  }
  return models.filter((id) => VERCEL_TOKEN_PASS_MODEL_SET.has(id));
}

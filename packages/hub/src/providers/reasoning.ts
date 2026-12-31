// DF-21: per-model reasoning effort discovery, vendored fallback, and clamping.
import {
  type ModelReasoning,
  REASONING_EFFORTS,
  ReasoningEffort,
} from "@bokybot/protocol";
import vendored from "./reasoning-models.json" with { type: "json" };

type ReasoningProvider = { kind: string; baseUrl?: string | undefined };
type Table = Record<
  string,
  { models: Record<string, { reasoning_options: unknown }> }
>;

const rank = (e: ReasoningEffort) => REASONING_EFFORTS.indexOf(e);
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

function reasoningOf(
  efforts: unknown,
  fallbackDefault: unknown,
): ModelReasoning | undefined {
  if (!Array.isArray(efforts)) return undefined;
  const levels = [
    ...new Set(
      efforts.flatMap((e) => {
        const parsed = ReasoningEffort.safeParse(e);
        return parsed.success ? [parsed.data] : [];
      }),
    ),
  ].sort((a, b) => rank(a) - rank(b));
  if (levels.length === 0) return undefined;
  const d = ReasoningEffort.safeParse(fallbackDefault);
  return d.success && levels.includes(d.data)
    ? { levels, default: d.data }
    : { levels };
}

export function codexReasoning(models: unknown): Map<string, ModelReasoning> {
  const out = new Map<string, ModelReasoning>();
  if (!Array.isArray(models)) return out;
  for (const m of models) {
    if (!isObject(m) || typeof m.slug !== "string") continue;
    const levels = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels.map((l) =>
          isObject(l) ? l.effort : undefined,
        )
      : undefined;
    const r = reasoningOf(levels, m.default_reasoning_level);
    if (r) out.set(m.slug, r);
  }
  return out;
}

export function openRouterReasoning(
  data: unknown,
): Map<string, ModelReasoning> {
  const out = new Map<string, ModelReasoning>();
  if (!Array.isArray(data)) return out;
  for (const m of data) {
    if (!isObject(m) || typeof m.id !== "string" || !isObject(m.reasoning))
      continue;
    const r = reasoningOf(
      m.reasoning.supported_efforts,
      m.reasoning.default_effort,
    );
    if (r) out.set(m.id, r);
  }
  return out;
}

function hostOf(provider: ReasoningProvider): string | undefined {
  try {
    return new URL(provider.baseUrl ?? "").hostname;
  } catch {
    return undefined;
  }
}

const OPENROUTER_HOST_RE = /(^|\.)openrouter\.ai$/i;
export const VERCEL_AI_GATEWAY_HOST_RE = /(^|\.)ai-gateway\.vercel\.sh$/i;

export function isOpenRouterUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const u = new URL(baseUrl);
    return (
      OPENROUTER_HOST_RE.test(u.hostname) ||
      u.pathname.toLowerCase().includes("/openrouter")
    );
  } catch {
    return false;
  }
}

export function publishesReasoning(provider: ReasoningProvider): boolean {
  const host = hostOf(provider);
  return (
    provider.kind === "openai-compatible" &&
    (host === "chatgpt.com" || isOpenRouterUrl(provider.baseUrl))
  );
}

const STANDARD: readonly ReasoningEffort[] = ["low", "medium", "high"];
const EXTENDED: readonly ReasoningEffort[] = [...STANDARD, "xhigh"];
const CLAUDE_MAX: readonly ReasoningEffort[] = [...EXTENDED, "max"];

const FAMILY_RULES: Readonly<
  Record<string, readonly [RegExp, readonly ReasoningEffort[]][]>
> = {
  anthropic: [
    [/^claude-(opus|sonnet|haiku|fable|mythos)-[5-9](?:[-.]|$)/, CLAUDE_MAX],
    [/^claude-opus-4-[7-9](?:[-.]|$)/, CLAUDE_MAX],
    [/^claude-(opus-4-6|sonnet-4-6)(?:[-.]|$)/, [...STANDARD, "max"]],
    [/^claude-opus-4-5(?:[-.]|$)/, STANDARD],
  ],
  openai: [
    [/^gpt-5\.1-codex-max(-|$)/, EXTENDED],
    [/^gpt-5(\.1)?-codex(-|$)/, STANDARD],
    [/^gpt-5\.[2-6]-codex(-|$)/, EXTENDED],
    [/^gpt-5\.[2-6]-pro(-|$)/, ["medium", "high", "xhigh"]],
    [/^gpt-5\.[2-6](-|$)/, ["none", ...EXTENDED]],
    [/^gpt-5\.1(-|$)/, ["none", ...STANDARD]],
    [/^gpt-5(-mini|-nano)?(-\d{4}-\d{2}-\d{2})?$/, ["minimal", ...STANDARD]],
    [/^(o1|o3(-mini)?|o4-mini)(-\d{4}-\d{2}-\d{2})?$/, STANDARD],
    [/^gpt-([6-9]|\d{2,})(\.\d+)?(-|$)/, STANDARD],
  ],
  xai: [
    [/^grok-3-mini(-|$)/, ["low", "high"]],
    [/^grok-4\.[67](-|$)/, EXTENDED],
    [/^grok-4\.5(-|$)/, STANDARD],
  ],
};

function resolveTable(
  provider: ReasoningProvider,
  model: string,
): [string, string] | undefined {
  if (provider.kind === "anthropic") return ["anthropic", model];
  if (provider.kind !== "openai-compatible") return undefined;
  const host = hostOf(provider);
  if (
    isOpenRouterUrl(provider.baseUrl) ||
    VERCEL_AI_GATEWAY_HOST_RE.test(host ?? "")
  ) {
    if (model.startsWith("anthropic/")) {
      return [
        "anthropic",
        model
          .slice(10)
          .replace(/:[a-z0-9_-]+$/i, "")
          .replace(/(\d)\.(\d)/g, "$1-$2"),
      ];
    }
    if (model.startsWith("openai/")) return ["openai", model.slice(7)];
    if (model.startsWith("x-ai/")) return ["xai", model.slice(5)];
    if (model.startsWith("xai/")) return ["xai", model.slice(4)];
    return undefined;
  }
  if (host === "api.openai.com" || host === "chatgpt.com")
    return ["openai", model];
  if (host === "api.x.ai") return ["xai", model];
  return undefined;
}

export function fallbackReasoning(
  provider: ReasoningProvider,
  model: string,
): ModelReasoning | undefined {
  const resolved = resolveTable(provider, model);
  if (!resolved) return undefined;
  const [table, normalized] = resolved;
  const entry = (vendored as Table)[table]?.models[normalized];
  if (isObject(entry?.reasoning_options)) {
    const r = reasoningOf(
      entry.reasoning_options.efforts,
      entry.reasoning_options.default,
    );
    if (r) return r;
  }
  const match = FAMILY_RULES[table]?.find(([re]) => re.test(normalized));
  return match ? { levels: [...match[1]] } : undefined;
}

const VENDOR_TABLES: readonly [string, RegExp][] = [
  ["anthropic", /^anthropic\//i],
  ["openai", /^openai\//i],
  ["xai", /^(?:x-ai|xai)\//i],
];

/**
 * Looks up a model's known default reasoning effort from the vendored
 * `reasoning-models.json` table (normalizing vendor prefixes, `:suffix` tags,
 * and Claude `4.6` -> `4-6` dot notation). Returns `undefined` when unknown.
 */
export function knownDefaultReasoningEffort(
  model: string | undefined,
): ReasoningEffort | undefined {
  if (!model) return undefined;
  const cleaned = model
    .trim()
    .toLowerCase()
    .replace(/^~/, "")
    .replace(/^models\//, "")
    .replace(/:[a-z0-9_-]+$/i, "");
  if (!cleaned) return undefined;

  const tables = vendored as Table;
  const lookup = (
    tableName: string,
    key: string,
  ): ReasoningEffort | undefined => {
    const entry = tables[tableName]?.models[key];
    if (!isObject(entry?.reasoning_options)) return undefined;
    const parsed = reasoningOf(
      entry.reasoning_options.efforts,
      entry.reasoning_options.default,
    );
    return parsed?.default;
  };

  for (const [tableName, prefixRe] of VENDOR_TABLES) {
    if (prefixRe.test(cleaned)) {
      const stripped = cleaned.replace(prefixRe, "");
      const key =
        tableName === "anthropic"
          ? stripped.replace(/(\d)\.(\d)/g, "$1-$2")
          : stripped;
      return lookup(tableName, key);
    }
  }

  for (const tableName of Object.keys(tables)) {
    const direct = lookup(tableName, cleaned);
    if (direct !== undefined) return direct;
    if (tableName === "anthropic") {
      const dashed = lookup(tableName, cleaned.replace(/(\d)\.(\d)/g, "$1-$2"));
      if (dashed !== undefined) return dashed;
    }
  }
  return undefined;
}

export interface ClampEffortOptions {
  /** When false, never clamp upward above the requested effort. Default: true. */
  allowUpgrade?: boolean | undefined;
}

export function clampEffort(
  effort: ReasoningEffort | null | undefined,
  reasoning: ModelReasoning | undefined,
  options?: ClampEffortOptions,
): ReasoningEffort | undefined {
  if (!reasoning) return undefined;
  if (effort == null) return reasoning.default;
  const targetRank = rank(effort);
  if (targetRank < 0) return reasoning.default;
  const allowUpgrade = options?.allowUpgrade !== false;
  let best: ReasoningEffort | undefined;
  let bestRank = -1;
  for (const level of reasoning.levels) {
    const levelRank = rank(level);
    if (levelRank < 0) continue;
    if (!allowUpgrade && levelRank > targetRank) continue;
    if (
      best === undefined ||
      Math.abs(levelRank - targetRank) < Math.abs(bestRank - targetRank)
    ) {
      best = level;
      bestRank = levelRank;
    }
  }
  return best;
}

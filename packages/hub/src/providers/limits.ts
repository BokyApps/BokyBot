/**
 * Dynamic per-model context window & output token budget planning.
 *
 * Parses live `/models` catalog metadata (OpenRouter, NanoGPT `?detailed=true`,
 * Vercel AI Gateway, OpenCode Zen, Anthropic, Google Gemini) with conservative
 * known-family fallbacks and safe defaults for unknown/local models.
 */
import type { LlmToolDef } from "./types.ts";

export interface ModelTokenLimits {
  readonly contextTokens: number;
  readonly maxInputTokens?: number | undefined;
  readonly maxOutputTokens: number;
  readonly source: "catalog" | "known_family" | "default";
}

export const CONSERVATIVE_UNKNOWN_CONTEXT_TOKENS = 32_000;
export const DEFAULT_OUTPUT_TOKENS = 16_384;
export const MAX_REQUEST_OUTPUT_TOKENS = 64_000;
export const MIN_REQUEST_OUTPUT_TOKENS = 1_024;
export const MIN_OUTPUT_RESERVE_TOKENS = 16_000;
export const OUTPUT_RESERVE_RATIO = 0.15;
export const WINDOW_HEADROOM_RATIO = 0.01;
export const UNMEASURED_ESTIMATE_MARGIN = 0.15;

export const CHAT_CONTEXT_SOFT_CAP = 160_000;
export const TASK_CONTEXT_SOFT_CAP = 200_000;

export const DEFAULT_UNKNOWN_MODEL_LIMITS: Readonly<ModelTokenLimits> = {
  contextTokens: CONSERVATIVE_UNKNOWN_CONTEXT_TOKENS,
  maxOutputTokens: 8_192,
  source: "default",
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function positiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

/**
 * Extracts per-model context & output limits from a single `/models` catalog entry.
 */
export function extractCatalogModelLimits(
  entry: unknown,
): ModelTokenLimits | undefined {
  if (!isRecord(entry)) return undefined;
  const topProvider = isRecord(entry.top_provider)
    ? entry.top_provider
    : undefined;
  const limitObj = isRecord(entry.limit) ? entry.limit : undefined;

  const contextTokens =
    positiveInt(topProvider?.context_length) ??
    positiveInt(entry.context_length) ??
    positiveInt(entry.contextLength) ??
    positiveInt(entry.context_window) ??
    positiveInt(limitObj?.context) ??
    positiveInt(entry.input_token_limit);

  if (!contextTokens || contextTokens < 4_096) {
    return undefined;
  }

  const maxInputTokens =
    positiveInt(limitObj?.input) ?? positiveInt(entry.max_input_tokens);

  const rawOutput =
    positiveInt(topProvider?.max_completion_tokens) ??
    positiveInt(entry.max_completion_tokens) ??
    positiveInt(entry.max_output_tokens) ??
    positiveInt(entry.maxOutputTokens) ??
    positiveInt(limitObj?.output) ??
    positiveInt(entry.output_token_limit) ??
    positiveInt(entry.max_tokens);

  const maxOutputTokens = Math.min(
    MAX_REQUEST_OUTPUT_TOKENS,
    rawOutput && rawOutput <= contextTokens
      ? rawOutput
      : Math.min(DEFAULT_OUTPUT_TOKENS, Math.floor(contextTokens * 0.25)),
  );

  return {
    contextTokens,
    ...(maxInputTokens ? { maxInputTokens } : {}),
    maxOutputTokens,
    source: "catalog",
  };
}

/** Extracts a map of `modelId -> ModelTokenLimits` from a `/models` array. */
export function extractCatalogLimits(
  models: unknown,
): Map<string, ModelTokenLimits> {
  const out = new Map<string, ModelTokenLimits>();
  if (!Array.isArray(models)) return out;
  for (const entry of models) {
    if (!isRecord(entry)) continue;
    const id =
      typeof entry.id === "string"
        ? entry.id.trim()
        : typeof entry.slug === "string"
          ? entry.slug.trim()
          : "";
    if (!id) continue;
    const limits = extractCatalogModelLimits(entry);
    if (limits) out.set(id, limits);
  }
  return out;
}

const KNOWN_FAMILY_PATTERNS: ReadonlyArray<{
  readonly re: RegExp;
  readonly contextTokens: number;
  readonly maxOutputTokens: number;
}> = [
  // Anthropic Claude 3.5 / 4 / 5 family
  {
    re: /(^|[/:_-])claude-(?:opus|sonnet|haiku|fable|mythos)-[345]/i,
    contextTokens: 200_000,
    maxOutputTokens: 32_768,
  },
  // Google Gemini 2 / 3 / 4 family
  {
    re: /(^|[/:_-])gemini-(?:2|3|4|flash|pro)/i,
    contextTokens: 256_000,
    maxOutputTokens: 32_768,
  },
  // OpenAI GPT-5+ / GPT-4.1 / o1 / o3 / o4
  {
    re: /(^|[/:_-])(?:gpt-(?:[5-9]|4\.1)|o[134](?:[-.]|$))/i,
    contextTokens: 200_000,
    maxOutputTokens: 32_768,
  },
  // OpenAI GPT-4o
  {
    re: /(^|[/:_-])gpt-4o/i,
    contextTokens: 128_000,
    maxOutputTokens: 16_384,
  },
  // DeepSeek V3 / V4 / R1 / Chat / Reasoner
  {
    re: /(^|[/:_-])deepseek[-_/]?(?:v[34]|r1|chat|reasoner)/i,
    contextTokens: 128_000,
    maxOutputTokens: 16_384,
  },
  // Kimi K2 / K3
  {
    re: /(^|[/:_-])kimi[-_]?k[23]/i,
    contextTokens: 128_000,
    maxOutputTokens: 16_384,
  },
  // GLM-4 / GLM-5
  {
    re: /(^|[/:_-])glm-[45]/i,
    contextTokens: 128_000,
    maxOutputTokens: 16_384,
  },
  // Qwen 2.5 / Qwen 3
  {
    re: /(^|[/:_-])qwen[-_]?[23]/i,
    contextTokens: 128_000,
    maxOutputTokens: 16_384,
  },
  // Grok 3 / Grok 4
  {
    re: /(^|[/:_-])grok-[34]/i,
    contextTokens: 128_000,
    maxOutputTokens: 16_384,
  },
];

/** Conservative known-family fallback when a provider's `/models` omits token limits. */
export function knownFamilyLimits(model: string): ModelTokenLimits | undefined {
  for (const entry of KNOWN_FAMILY_PATTERNS) {
    if (entry.re.test(model)) {
      return {
        contextTokens: entry.contextTokens,
        maxOutputTokens: entry.maxOutputTokens,
        source: "known_family",
      };
    }
  }
  return undefined;
}

/** Resolves effective token limits with priority: live catalog -> known family -> conservative 32K default. */
export function resolveModelLimits(
  model: string,
  catalogLimits?: ModelTokenLimits,
): ModelTokenLimits {
  return (
    catalogLimits ?? knownFamilyLimits(model) ?? DEFAULT_UNKNOWN_MODEL_LIMITS
  );
}

/** Estimates token overhead of serialized tool schemas at ~3.5 chars/token (dense JSON Schema). */
export function estimateToolSchemaTokens(
  tools: readonly LlmToolDef[] | undefined,
): number {
  if (!tools || tools.length === 0) return 0;
  let chars = 0;
  for (const tool of tools) {
    chars +=
      tool.name.length +
      tool.description.length +
      JSON.stringify(tool.parameters).length +
      24;
  }
  return Math.ceil(chars / 3.5);
}

export interface ComputedTurnBudget {
  readonly effectiveWindowTokens: number;
  readonly usableInputTokens: number;
  readonly toolSchemaTokens: number;
  readonly messageBudgetTokens: number;
  readonly outputReserveTokens: number;
}

/**
 * Computes usable message budget after reserving output headroom and tool schemas.
 * Caps the active context budget at `softCap` for model focus and cost discipline.
 */
export function computeTurnBudget(params: {
  readonly limits: ModelTokenLimits;
  readonly tools?: readonly LlmToolDef[] | undefined;
  readonly softCap?: number | undefined;
}): ComputedTurnBudget {
  const rawWindow = params.limits.maxInputTokens
    ? Math.min(params.limits.maxInputTokens, params.limits.contextTokens)
    : params.limits.contextTokens;

  const minReserve =
    rawWindow >= 2 * MIN_OUTPUT_RESERVE_TOKENS
      ? MIN_OUTPUT_RESERVE_TOKENS
      : Math.floor(rawWindow * OUTPUT_RESERVE_RATIO);

  const outputReserveTokens = Math.max(
    minReserve,
    Math.min(
      params.limits.maxOutputTokens,
      Math.floor(rawWindow * OUTPUT_RESERVE_RATIO),
    ),
  );

  const uncappedInput = Math.max(2_048, rawWindow - outputReserveTokens);
  const effectiveWindowTokens =
    params.softCap !== undefined
      ? Math.min(uncappedInput, params.softCap)
      : uncappedInput;

  const toolSchemaTokens = estimateToolSchemaTokens(params.tools);
  const messageBudgetTokens = Math.max(
    1_536,
    effectiveWindowTokens - toolSchemaTokens,
  );

  return {
    effectiveWindowTokens,
    usableInputTokens: uncappedInput,
    toolSchemaTokens,
    messageBudgetTokens,
    outputReserveTokens,
  };
}

/**
 * Dynamically fits `maxTokens` for an outbound request so strict providers never
 * reject `input_tokens + max_tokens > context_window`.
 */
export function fitRequestMaxOutputTokens(params: {
  readonly limits: ModelTokenLimits;
  readonly measuredPrefixTokens: number;
  readonly unmeasuredEstimatedTokens: number;
  readonly desiredOutputTokens?: number | undefined;
}): number {
  const desired = Math.min(
    params.desiredOutputTokens ?? params.limits.maxOutputTokens,
    params.limits.maxOutputTokens,
    MAX_REQUEST_OUTPUT_TOKENS,
  );
  const safeWindow = Math.floor(
    params.limits.contextTokens * (1 - WINDOW_HEADROOM_RATIO),
  );
  const projectedInput =
    params.measuredPrefixTokens +
    Math.ceil(
      params.unmeasuredEstimatedTokens * (1 + UNMEASURED_ESTIMATE_MARGIN),
    );
  const remainingRoom = safeWindow - projectedInput;
  return Math.min(desired, Math.max(MIN_REQUEST_OUTPUT_TOKENS, remainingRoom));
}

export const CONTEXT_OVERFLOW_MSG_RE =
  /(?:context[_ ]length[_ ]exceeded|maximum context length|prompt is too long|too many tokens|exceeds? (?:the )?(?:max(?:imum)? )?(?:number of )?(?:context |input )?tokens?|exceeds? (?:the )?(?:max(?:imum)? )?context|input (?:is too long|token count)|token limit|request[_ ]too[_ ]large|request too large|\bHTTP 413\b)/i;

/** Returns true when a provider error indicates prompt/context overflow eligible for shrink-retry. */
export function isContextOverflowError(
  code: string | undefined,
  message: string | undefined,
): boolean {
  if (code === "too_large") return true;
  return message !== undefined && CONTEXT_OVERFLOW_MSG_RE.test(message);
}

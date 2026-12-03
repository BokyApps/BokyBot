/**
 * DF-21: which reasoning efforts a model takes. A provider that publishes them per model (the
 * ChatGPT Codex backend's `/models`, OpenRouter's `/api/v1/models`) is read live; any other
 * falls back to the vendored table, then to the model families below. An unknown model has
 * no knob, and a saved effort it doesn't take is clamped, never sent as is.
 * Vendored OpenAI entries checked against the model docs on 2026-10-25:
 * https://developers.openai.com/api/docs/models/gpt-6-luna
 * https://developers.openai.com/api/docs/guides/reasoning
 * https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs
 * https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
 * https://platform.claude.com/docs/en/build-with-claude/effort
 * https://docs.x.ai/developers/model-capabilities/text/reasoning
 */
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

/** Known efforts only, deduplicated, lowest first; a default it doesn't list is dropped. */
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

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

/**
 * The Codex backend's `{ models: [{ slug, supported_reasoning_levels: [{ effort }],
 * default_reasoning_level }] }`, keyed by slug.
 */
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

/** OpenRouter's `{ data: [{ id, reasoning: { supported_efforts, default_effort } }] }`. */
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

/** Whether the provider's own model list carries each model's efforts (read live). */
export function publishesReasoning(provider: ReasoningProvider): boolean {
  const host = hostOf(provider);
  return (
    provider.kind === "openai-compatible" &&
    (host === "chatgpt.com" || host === "openrouter.ai")
  );
}

const STANDARD: readonly ReasoningEffort[] = ["low", "medium", "high"];
const EXTENDED: readonly ReasoningEffort[] = [...STANDARD, "xhigh"];

/** The model families, for an id the vendored table doesn't name (a dated snapshot, say). */
function family(
  table: string,
  model: string,
): readonly ReasoningEffort[] | undefined {
  if (table === "anthropic") {
    // DF-11: every Claude 5 model takes effort up to max; thinking can't be disabled.
    if (/^claude-(opus|sonnet|haiku|fable|mythos)-5(-|$)/.test(model))
      return [...EXTENDED, "max"];
    if (/^claude-opus-4-[78](-|$)/.test(model)) return [...EXTENDED, "max"];
    if (/^claude-(opus-4-6|sonnet-4-6)(-|$)/.test(model))
      return [...STANDARD, "max"];
    if (/^claude-opus-4-5(-|$)/.test(model)) return STANDARD;
    return undefined;
  }
  if (table === "openai") {
    if (/^gpt-5\.1-codex-max(-|$)/.test(model)) return EXTENDED;
    if (/^gpt-5(\.1)?-codex(-|$)/.test(model)) return STANDARD;
    if (/^gpt-5\.[2-6]-codex(-|$)/.test(model)) return EXTENDED;
    if (/^gpt-5\.[2-6]-pro(-|$)/.test(model))
      return ["medium", "high", "xhigh"];
    if (/^gpt-5\.[2-6](-|$)/.test(model)) return ["none", ...EXTENDED];
    if (/^gpt-5\.1(-|$)/.test(model)) return ["none", ...STANDARD];
    if (/^gpt-5(-mini|-nano)?(-\d{4}-\d{2}-\d{2})?$/.test(model))
      return ["minimal", ...STANDARD];
    if (/^(o1|o3(-mini)?|o4-mini)(-\d{4}-\d{2}-\d{2})?$/.test(model))
      return STANDARD;
    // DF-11: a newer GPT generation gets the levels every reasoning GPT takes, until its
    // provider lists the real ones (the Codex backend does, live).
    if (/^gpt-([6-9]|\d{2,})(\.\d+)?(-|$)/.test(model)) return STANDARD;
    return undefined;
  }
  if (table === "xai") {
    if (/^grok-3-mini(-|$)/.test(model)) return ["low", "high"];
    if (/^grok-4\.[67](-|$)/.test(model)) return EXTENDED;
    if (/^grok-4\.5(-|$)/.test(model)) return STANDARD;
  }
  return undefined;
}

/** The vendored table, then the families. Unknown endpoints and models have no knob. */
export function fallbackReasoning(
  provider: ReasoningProvider,
  model: string,
): ModelReasoning | undefined {
  let table: string;
  if (provider.kind === "anthropic") table = "anthropic";
  else if (provider.kind !== "openai-compatible") return undefined;
  else {
    const host = hostOf(provider);
    if (host === "openrouter.ai") {
      if (model.startsWith("openai/"))
        [table, model] = ["openai", model.slice(7)];
      else if (model.startsWith("x-ai/"))
        [table, model] = ["xai", model.slice(5)];
      else return undefined;
    } else if (host === "api.openai.com" || host === "chatgpt.com") {
      table = "openai";
    } else if (host === "api.x.ai") {
      table = "xai";
    } else {
      return undefined;
    }
  }
  const entry = (vendored as Table)[table]?.models[model];
  if (isObject(entry?.reasoning_options)) {
    const r = reasoningOf(
      entry.reasoning_options.efforts,
      entry.reasoning_options.default,
    );
    if (r) return r;
  }
  const levels = family(table, model);
  return levels ? { levels: [...levels] } : undefined;
}

/**
 * The effort to send (OpenClaw-style): the saved one where the model takes it, else the
 * nearest it takes by rank, the lower on a tie. Nothing saved uses the published model
 * default, if known; no knob sends nothing. The saved preference is never rewritten.
 */
export function clampEffort(
  effort: ReasoningEffort | null | undefined,
  reasoning: ModelReasoning | undefined,
): ReasoningEffort | undefined {
  if (!reasoning) return undefined;
  if (effort == null) return reasoning.default;
  let best: ReasoningEffort | undefined;
  for (const level of reasoning.levels) {
    if (
      best === undefined ||
      Math.abs(rank(level) - rank(effort)) < Math.abs(rank(best) - rank(effort))
    )
      best = level;
  }
  return best;
}

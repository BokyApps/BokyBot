/**
 * M-06: the operator picks Hindsight's extraction LLM, and the Hub may only *recommend*
 * a small, non-reasoning model — never refuse one (Sarel, 2026-10-12; decisions.md).
 * Hindsight bills and waits on that model for every retained exchange, so a reasoning
 * model is a cost and latency smell, not a security boundary: this returns advice and a
 * warning sentence for the operator, and the caller logs it without blocking.
 *
 * Heuristics are deliberately narrow. A model not matched here is treated as fine, so a
 * new naming scheme costs a missed recommendation, never a refused setting.
 */
const REASONING_HINTS: readonly RegExp[] = [
  /(^|[/_.-])o[1-4](-|$)/i, // OpenAI o1/o3/o4-mini reasoning families
  /(^|[/_.-])gpt-5/i, // GPT-5 family (gpt-5, gpt-5-mini, gpt-5-nano): all take reasoning_effort
  /(^|[/_.-])r1(-|$)/i, // DeepSeek-R1-style
  /reason/i,
  /think/i,
  /qwq/i,
  /magistral/i,
];

/** Whether `model` looks like a reasoning model (a recommendation, never a refusal). */
export function extractionModelLooksReasoning(model: string): boolean {
  return REASONING_HINTS.some((re) => re.test(model.trim()));
}

export interface ExtractionModelAdvice {
  /** False means "works, but a cheaper model is recommended" — not "refused". */
  recommended: boolean;
  /** One sentence for the operator's log or the settings screen. */
  message: string;
}

/**
 * The operator-facing advice for an extraction model name. The model is the operator's
 * choice and any value is accepted; this only advises.
 */
export function extractionModelAdvice(model: string): ExtractionModelAdvice {
  if (extractionModelLooksReasoning(model)) {
    return {
      recommended: false,
      message: `Hindsight's extraction model is configured as "${model}" (HINDSIGHT_LLM_MODEL); that name looks like a reasoning model, and a small, non-reasoning model is recommended for fact extraction (it is used as set, M-06).`,
    };
  }
  return {
    recommended: true,
    message: `Hindsight's extraction model is configured as "${model}" (HINDSIGHT_LLM_MODEL), its own model, not the bot's; a small, non-reasoning model is recommended.`,
  };
}

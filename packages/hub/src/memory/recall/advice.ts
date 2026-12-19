/** M-06: non-blocking recommendation against reasoning models for Hindsight extraction. */
const REASONING_HINTS: readonly RegExp[] = [
  /(^|[/_.-])o[1-4](-|$)/i,
  /(^|[/_.-])gpt-5/i,
  /(^|[/_.-])r1(-|$)/i,
  /reason/i,
  /think/i,
  /qwq/i,
  /magistral/i,
];

export const extractionModelLooksReasoning = (model: string): boolean =>
  REASONING_HINTS.some((re) => re.test(model.trim()));

export interface ExtractionModelAdvice {
  recommended: boolean;
  message: string;
}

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

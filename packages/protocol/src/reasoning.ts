import { z } from "zod";

/**
 * DF-21: the canonical effort levels, lowest to highest, named as the providers name them
 * (OpenAI `none`…`xhigh`, Anthropic up to `max`). The order is the clamp's rank.
 */
export const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

/** D-09's `off` is still read, as `none` (DF-21): older clients and stored rows sent it. */
export const ReasoningEffort = z
  .enum([...REASONING_EFFORTS, "off"])
  .transform((v) => (v === "off" ? "none" : v));
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;

/**
 * DF-21: what one model takes. `levels` are exactly the efforts the provider supports for it,
 * lowest first; `default` is the one it runs at when none is sent, where the provider says.
 * A model with no entry has no effort knob.
 */
export const ModelReasoning = z.object({
  levels: z.array(ReasoningEffort).min(1).max(REASONING_EFFORTS.length),
  default: ReasoningEffort.optional(),
});
export type ModelReasoning = z.infer<typeof ModelReasoning>;

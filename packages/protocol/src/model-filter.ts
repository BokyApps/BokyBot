import { z } from "zod";
import { hasControlChars, LIMITS } from "./common.ts";
import { OPENROUTER_DECISION_MODELS } from "./computer-use.ts";

export const ModelFilter = z.object({
  mode: z.enum(["all_except", "only"]),
  ids: z
    .array(
      z
        .string()
        .min(1)
        .max(LIMITS.name)
        .refine((s) => !hasControlChars(s)),
    )
    .max(1024),
});
export type ModelFilter = z.infer<typeof ModelFilter>;

export function modelEnabled(model: string, filter?: ModelFilter): boolean {
  return (
    !filter ||
    (filter.mode === "only"
      ? filter.ids.includes(model)
      : !filter.ids.includes(model))
  );
}

export function enabledModels(
  models: readonly string[],
  filter?: ModelFilter,
): string[] {
  return models.filter((model) => modelEnabled(model, filter));
}

const CURATED_CHAT_PATTERNS: readonly RegExp[] = [
  /claude-(?:opus|sonnet)-4/i,
  /claude-haiku-4/i,
  /claude-(?:3\.5|3-5|3\.7|3-7)-(?:sonnet|haiku)/i,
  /\bgpt-5(?:$|[.-])/i,
  /\bgpt-4\.1(?:$|[.-])/i,
  /\bgpt-4o(?:$|[.-])/i,
  /\bo(?:3|4-mini)(?:$|[.-])/i,
  /gemini-2\.5-pro/i,
  /gemini-2\.5-flash/i,
  /\bgrok-[34](?:$|[.-])/i,
  /deepseek[-/](?:r1|v3|chat|reasoner)/i,
  /\bqwen[-_]?3(?:$|[.-])/i,
  /\bllama[-_]?4(?:$|[.-])/i,
];

const NON_CHAT_MODEL =
  /\b(?:embed|embeddings|embedding|tts|whisper|dall-e|imagen|moderation|rerank|realtime|audio|transcribe|speech|sora|veo)\b/i;

export function defaultModelFilter(
  models: readonly string[],
  inUse: readonly string[] = [],
): ModelFilter {
  if (models.length <= 30) return { mode: "all_except", ids: [] };
  const distinct = [...new Set(models)];
  const chat = distinct.filter((m) => !NON_CHAT_MODEL.test(m));
  const pool = chat.length > 0 ? chat : distinct;
  const curated: string[] = [];
  const seen = new Set<string>(inUse);
  for (const pat of CURATED_CHAT_PATTERNS) {
    let familyCount = 0;
    for (const m of pool) {
      if (seen.has(m) || !pat.test(m)) continue;
      curated.push(m);
      seen.add(m);
      familyCount++;
      if (familyCount >= 2 || curated.length >= 12) break;
    }
    if (curated.length >= 12) break;
  }
  const decisionModels = OPENROUTER_DECISION_MODELS.filter((m) =>
    distinct.includes(m),
  );
  const chosen =
    curated.length > 0
      ? curated
      : pool.filter((m) => !seen.has(m)).slice(0, 10);
  return {
    mode: "only",
    ids: [...new Set([...inUse, ...chosen, ...decisionModels])],
  };
}

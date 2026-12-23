import { z } from "zod";
import { hasControlChars, LIMITS } from "./common.ts";
import {
  isGoogleGeminiDecisionModel,
  isOpenRouterDecisionModel,
  OPENROUTER_DECISION_MODELS,
} from "./computer-use.ts";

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
  /claude-(?:opus|sonnet)-[45]/i,
  /claude-haiku-[45]/i,
  /claude-(?:3\.5|3-5|3\.7|3-7)-(?:sonnet|haiku)/i,
  /\bgpt-5(?:$|[.-])/i,
  /\bgpt-4\.1(?:$|[.-])/i,
  /\bgpt-4o(?:$|[.-])/i,
  /\bo(?:3|4-mini)(?:$|[.-])/i,
  /gemini-flash(?:-lite)?-latest$/i,
  /gemini-pro-latest$/i,
  /gemini-3\.[5-9]-flash(?:-lite)?$/i,
  /gemini-3(?:\.\d+)?-pro(?:$|-preview$)/i,
  /gemini-4-(?:neon|helium|carbon|hydrogen)$/i,
  /\bgrok-[34](?:$|[.-])/i,
  /deepseek[-/](?:r1|v3|chat|reasoner)/i,
  /\bqwen[-_]?3(?:$|[.-])/i,
  /\bllama[-_]?4(?:$|[.-])/i,
];

const LEGACY_GEMINI_CHAT_PATTERNS: readonly RegExp[] = [
  /gemini-2\.5-pro/i,
  /gemini-2\.5-flash/i,
];

const NON_CHAT_MODEL =
  /(?:^|[/._-])(?:embed|embeddings|embedding|tts|whisper|dall-e|imagen|moderation|rerank|realtime|audio|transcribe|speech|sora|veo|image|live|lyria|robotics|aqa|deep-research|antigravity|computer-use|decision|nano-banana|genie)(?:$|[/._-])/i;

const RETIRED_APPROVAL_MODEL = /(?:^|[/._-])gemini-4-argon(?:$|[/._-])/i;

export function isChatModel(model: string): boolean {
  return !NON_CHAT_MODEL.test(model);
}

export function isRetiredApprovalModel(model: string): boolean {
  return RETIRED_APPROVAL_MODEL.test(model.trim());
}

/**
 * Returns a plain-English rejection reason when a model must not be used for the
 * Approval brain (decision-only, non-chat, or retired models), or `null` when eligible.
 */
export function approvalModelRejectionReason(model: string): string | null {
  const trimmed = model.trim();
  if (isOpenRouterDecisionModel(trimmed)) {
    return "approval brain: OpenRouter Decision models use /api/v1/decisions and belong in the Computer Use brain slot";
  }
  if (isGoogleGeminiDecisionModel(trimmed)) {
    return "approval brain: Gemini Decision models do not support chat completions and belong in the Computer Use brain slot";
  }
  if (!isChatModel(trimmed)) {
    return "approval brain: only chat models can be used as the Approval brain";
  }
  if (isRetiredApprovalModel(trimmed)) {
    return "approval brain: retired models cannot be used as the Approval brain";
  }
  return null;
}

export function isApprovalChatModel(model: string): boolean {
  return approvalModelRejectionReason(model) === null;
}

/**
 * Returns a plain-English rejection reason when a model must not be used for a
 * background task chat/agent override (decision-only, non-chat, or retired models),
 * or `null` when eligible.
 */
export function taskBrainModelRejectionReason(model: string): string | null {
  const trimmed = model.trim();
  if (!trimmed) {
    return "model cannot be empty";
  }
  if (isOpenRouterDecisionModel(trimmed)) {
    return "decision-only OpenRouter models use /api/v1/decisions and cannot run agent tasks";
  }
  if (isGoogleGeminiDecisionModel(trimmed)) {
    return "decision-only Gemini models do not support chat completions and cannot run agent tasks";
  }
  if (!isChatModel(trimmed)) {
    return "only conversational chat models can run background tasks";
  }
  if (isRetiredApprovalModel(trimmed)) {
    return "retired models cannot run background tasks";
  }
  return null;
}

export function isTaskChatModel(model: string): boolean {
  return taskBrainModelRejectionReason(model) === null;
}

export function curatedChatModels(
  models: readonly string[],
  exclude: ReadonlySet<string> = new Set(),
): string[] {
  const distinct = [...new Set(models)];
  const chat = distinct.filter(isChatModel);
  const pool = chat.length > 0 ? chat : distinct;
  const curated: string[] = [];
  const seen = new Set<string>(exclude);
  const addMatching = (patterns: readonly RegExp[]) => {
    for (const pat of patterns) {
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
  };
  addMatching(CURATED_CHAT_PATTERNS);
  if (curated.length < 12 && !curated.some((m) => /gemini-/i.test(m))) {
    addMatching(LEGACY_GEMINI_CHAT_PATTERNS);
  }
  return curated;
}

export function defaultModelFilter(
  models: readonly string[],
  inUse: readonly string[] = [],
): ModelFilter {
  if (models.length <= 30) return { mode: "all_except", ids: [] };
  const distinct = [...new Set(models)];
  const chat = distinct.filter(isChatModel);
  const pool = chat.length > 0 ? chat : distinct;
  const seen = new Set<string>(inUse);
  const curated = curatedChatModels(pool, seen);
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

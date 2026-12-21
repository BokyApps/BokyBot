/**
 * Fast non-reasoning utility model routing for auxiliary calls (Approval Judge & Skill-Learner).
 * Prefers a fast non-reasoning utility tier on the SAME configured provider when the bot's
 * primary API model is a slow or reasoning model, never inventing unconfigured providers/models.
 */
import {
  type Bot,
  type BotId,
  type ModelRef,
  modelEnabled,
  type Provider,
  type UserId,
} from "@bokybot/protocol";
import type { ResolvedModel } from "../agent/loop.ts";
import vendoredReasoning from "../providers/reasoning-models.json" with {
  type: "json",
};
import type { Storage } from "../storage/index.ts";

const VENDORED_REASONING_MODELS = new Set<string>(
  Object.values(vendoredReasoning).flatMap((entry) =>
    Object.keys(entry.models).map((m) => m.toLowerCase()),
  ),
);

const ALWAYS_REASONING_RE =
  /(?:reasoner|thinking|(?<![a-z])r1(?![a-z0-9])|qwq|(?<![a-z0-9])o[134](?:-|$))/i;

const FAST_MODEL_RE =
  /(?:^|[/-])(?:haiku|flash(?:-lite)?|mini|nano|fast|chat|lite|small|instant)(?:$|[/-]|\d)/i;

const SLOW_OR_REASONING_RE =
  /(?:claude-(?:opus|fable|mythos)|claude-sonnet|gpt-6|gpt-5(?:\.\d+)?(?:$|-(?:pro|codex|luna|sol|astra))|gemini-[\d.]+-pro|grok-4(?:\.\d+)?$)/i;

/** Ordered preference of fast non-reasoning utility model families. */
const FAST_UTILITY_FAMILIES: readonly RegExp[] = [
  /(?:^|\/)deepseek-chat(?:$|-)/i,
  /claude.*haiku/i,
  /gpt-4\.1-mini/i,
  /gpt-4\.1-nano/i,
  /gpt-4o-mini/i,
  /gpt-5-mini/i,
  /gpt-5-nano/i,
  /gemini.*flash-lite/i,
  /gemini.*flash/i,
  /grok.*(?:fast|mini)/i,
];

function stripVendorPrefix(model: string): string {
  const slash = model.lastIndexOf("/");
  return slash === -1 ? model : model.slice(slash + 1);
}

function vendorPrefix(model: string): string | null {
  const slash = model.indexOf("/");
  return slash === -1 ? null : model.slice(0, slash).toLowerCase();
}

/** True when `model` is a known reasoning or heavy flagship model worth offloading for utility calls. */
export function isSlowOrReasoningModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  if (!lower) return false;
  const base = stripVendorPrefix(lower);
  if (ALWAYS_REASONING_RE.test(base)) return true;
  if (FAST_MODEL_RE.test(base)) return false;
  if (VENDORED_REASONING_MODELS.has(base)) return true;
  return SLOW_OR_REASONING_RE.test(base);
}

function enabledModelsOf(provider: Provider): string[] {
  const enabled = provider.models.filter(
    (m) => m && modelEnabled(m, provider.modelFilter),
  );
  if (enabled.length > 0) return enabled;
  if (provider.modelFilter?.mode === "only") return provider.modelFilter.ids;
  return [];
}

/**
 * Picks a fast non-reasoning utility model from `provider`'s already-configured enabled models
 * when `currentModel` is a slow or reasoning model. Returns `null` if `currentModel` is already
 * fast or if no distinct fast utility model is configured on the same provider.
 */
export function pickFastUtilityModel(
  provider: Provider,
  currentModel: string,
): string | null {
  if (!provider.enabled || !isSlowOrReasoningModel(currentModel)) return null;
  const pool = enabledModelsOf(provider).filter(
    (m) => m.toLowerCase() !== currentModel.toLowerCase(),
  );
  if (pool.length === 0) return null;

  const currentVendor = vendorPrefix(currentModel);
  const candidates = (list: readonly string[]): string | null => {
    for (const family of FAST_UTILITY_FAMILIES) {
      const hit = list.find(
        (m) => family.test(m) && !isSlowOrReasoningModel(m),
      );
      if (hit) return hit;
    }
    return null;
  };

  if (currentVendor !== null) {
    const sameVendor = pool.filter((m) => vendorPrefix(m) === currentVendor);
    const hit = candidates(sameVendor);
    if (hit) return hit;
  }
  return candidates(pool);
}

/** Resolves the bot's configured API `ModelRef` (preset, direct model, or API brain), if any. */
export function botApiModelRef(
  storage: Pick<Storage, "modelPresets">,
  userId: UserId,
  bot: Bot,
): ModelRef | null {
  if (bot.modelPresetId) {
    const preset = storage.modelPresets.getUsable(userId, bot.modelPresetId);
    return preset
      ? { providerId: preset.providerId, model: preset.model }
      : null;
  }
  if (bot.model) return bot.model;
  if (bot.brain?.kind === "api" && bot.brain.providerId && bot.brain.model) {
    return { providerId: bot.brain.providerId, model: bot.brain.model };
  }
  return null;
}

/**
 * Utility-tier model resolver for auxiliary background tasks (e.g. Skill-Learner):
 * prefers a fast non-reasoning model on the same configured provider when the bot's primary
 * API model is slow/reasoning, falling back cleanly to `modelFor(bot, userId)`.
 */
export function resolveUtilityModelForBot(deps: {
  storage: Pick<Storage, "providers" | "modelPresets">;
  modelFor: (bot: Bot, userId: UserId) => ResolvedModel | null;
  resolveRef?: (
    userId: UserId,
    ref: ModelRef,
    botId: BotId,
  ) => ResolvedModel | null;
}): (bot: Bot, userId: UserId) => ResolvedModel | null {
  return (bot, userId) => {
    if (deps.resolveRef && bot.userId === userId) {
      const ref = botApiModelRef(deps.storage, userId, bot);
      if (ref) {
        const provider = deps.storage.providers.getUsable(
          userId,
          ref.providerId,
        );
        const fast = provider
          ? pickFastUtilityModel(provider, ref.model)
          : null;
        if (fast) {
          const resolved = deps.resolveRef(
            userId,
            { providerId: ref.providerId, model: fast },
            bot.id,
          );
          if (resolved) return resolved;
        }
      }
    }
    return deps.modelFor(bot, userId);
  };
}

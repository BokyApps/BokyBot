/**
 * OB-57/OB-67: the header's brain line, extracted from `ChatView.tsx` (RF-16). A model's
 * source is named only when the lookup can prove it; unknown is absent, never a guess.
 */
import type {
  Bot,
  BotBrain,
  HarnessId,
  ProviderView,
  Run,
} from "@bokybot/protocol";
import { HARNESS_NAMES, HARNESS_SUBSCRIPTIONS } from "../brains/BrainCards.tsx";
import { brainOfBot } from "../brains/BrainPicker";

/**
 * OB-67: the parts of a provider the header reads to name a model's source. The name is
 * the owner's own label ("DeepSeek"); `subscription` marks a sign-in provider.
 */
export type BrainSourceProvider = Pick<
  ProviderView,
  "id" | "name" | "subscription"
>;

/** OB-67: what the header needs to know where a brain's tokens come from. */
export interface BrainLabelLookup {
  /** The providers this client can see, as `provider.list` returns them. */
  providers?: readonly BrainSourceProvider[] | undefined;
}

/** OB-67: the subscription names a sign-in provider goes by, short enough for the header. */
const SUBSCRIPTION_SOURCES: Record<
  NonNullable<ProviderView["subscription"]>,
  string
> = {
  openai: "ChatGPT sub",
  xai: "SuperGrok sub",
};

/**
 * OB-67: what the header calls a provider. A sign-in provider names its subscription
 * ("ChatGPT sub", "SuperGrok sub"); a direct API provider keeps the owner's label and says
 * it is an API ("DeepSeek" → "DeepSeek API"), unless the label already says so ("xAI API").
 */
export function providerSource(provider: BrainSourceProvider): string {
  if (provider.subscription) return SUBSCRIPTION_SOURCES[provider.subscription];
  return /\bapi\b/i.test(provider.name)
    ? provider.name
    : `${provider.name} API`;
}

/**
 * OB-67: where the brain's tokens come from: a harness's subscription from its runtime id,
 * or the provider named by the run that answered (a fallback included) or the API brain.
 * Unknown is absent, never a guess: a harness that may sit on a sub or a key, or a provider
 * this client cannot see, gets no suffix.
 */
function brainSource(
  brain: BotBrain | null,
  run: Run | undefined,
  providers: readonly BrainSourceProvider[] | undefined,
): string | undefined {
  if (brain && brain.kind !== "api")
    return HARNESS_SUBSCRIPTIONS[brain.runtimeId as HarnessId];
  const providerId = run?.model?.providerId ?? brain?.providerId;
  if (!providerId) return undefined;
  const provider = providers?.find((p) => p.id === providerId);
  return provider ? providerSource(provider) : undefined;
}

/**
 * OB-57 (Sarel 2026-11-13: "replaced with the actual brain details, eg. gpt-6-luna:high"):
 * the header's brain line, `model:effort`, or the model alone when no effort is set.
 *
 * The bot's own brain (OB-89: there is no Hub default to fall back to). A harness without a
 * model is named by the harness (its own default model is the CLI's). For an API brain the
 * newest run's word wins (DF-12): a fallback model or a level the model didn't take is what
 * actually answered, and a run that sent no level ran at the provider's default, so none is
 * claimed. Harness runs don't report a level, so a harness shows the one it was given.
 *
 * OB-67 (Sarel 2026-11-13: "if using a sub, list the sub. If straight API, then the
 * provider."): a ` · source` follows when the lookup can name it; otherwise the line is
 * exactly model:effort, because a guess is worse than saying nothing.
 */
export function brainLabel(
  run: Run | undefined,
  bot: Bot | undefined,
  lookup: BrainLabelLookup = {},
): string | undefined {
  if (!bot) return undefined;
  // Sol, #470: in a group chat the newest run may be another bot's; its model and level
  // are not this bot's.
  if (run && run.botId !== bot.id) run = undefined;
  // A named model preset resolves on the Hub; only a run says which model it became.
  const brain = brainOfBot(bot);
  const harness = brain && brain.kind !== "api" ? brain : undefined;
  const model = harness
    ? (harness.model ??
      HARNESS_NAMES[harness.runtimeId as HarnessId] ??
      harness.runtimeId)
    : (run?.model?.model ?? brain?.model);
  if (model === undefined) return undefined;
  const effort = harness
    ? harness.reasoning
    : run
      ? run.reasoningEffort
      : brain?.reasoning;
  const source = brainSource(brain, run, lookup.providers);
  const label = effort ? `${model}:${effort}` : model;
  return source ? `${label} · ${source}` : label;
}

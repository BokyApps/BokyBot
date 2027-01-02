/**
 * OB-57/OB-67: the header's brain line and run model transparency summaries, extracted from
 * `ChatView.tsx` (RF-16). A model's source is named only when the lookup can prove it;
 * unknown is absent, never a guess.
 */
import {
  type Bot,
  type BotBrain,
  type HarnessId,
  isVercelTokenPassProvider,
  type ProviderView,
  type Run,
} from "@bokybot/protocol";
import { HARNESS_NAMES, HARNESS_SUBSCRIPTIONS } from "../brains/BrainCards.tsx";
import { brainOfBot } from "../brains/BrainPicker";

/**
 * OB-67: the parts of a provider the header reads to name a model's source. The name is
 * the owner's own label ("DeepSeek"); `subscription` marks a sign-in provider.
 */
export type BrainSourceProvider = Pick<
  ProviderView,
  "id" | "name" | "subscription" | "baseUrl" | "tokenPass"
>;

/** OB-67: what the header needs to know where a brain's tokens come from. */
export interface BrainLabelLookup {
  /** The providers this client can see, as `provider.list` returns them. */
  providers?: readonly BrainSourceProvider[] | undefined;
}

/** Structured answering-model metadata for a run (used by TracePanel, MessageRow, and header). */
export interface RunModelInfo {
  readonly brainName?: string | undefined;
  readonly source?: string | undefined;
  readonly requestedModel?: string | undefined;
  readonly resolvedModel?: string | undefined;
  readonly effort?: string | undefined;
  readonly mismatch: boolean;
  /** Compact single-line summary for TracePanel's header. */
  readonly summary: string;
  /** Prominent mismatch description when upstream substituted a different model. */
  readonly mismatchLabel?: string | undefined;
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
  if (isVercelTokenPassProvider(provider)) return "Vercel Token Pass";
  return /\bapi\b/i.test(provider.name)
    ? provider.name
    : `${provider.name} API`;
}

/** Formats `model:effort` without duplicating the suffix when the model ID already ends in it. */
export function formatModelWithEffort(
  model: string,
  effort: string | undefined,
): string {
  if (!effort) return model;
  const lowerModel = model.toLowerCase();
  const lowerEffort = effort.toLowerCase();
  if (
    lowerModel.endsWith(`-${lowerEffort}`) ||
    lowerModel.endsWith(`:${lowerEffort}`)
  ) {
    return model;
  }
  return `${model}:${effort}`;
}

function normalizeRunBrain(brain: BotBrain): BotBrain {
  if (brain.kind !== "runtime") return brain;
  const { kind: _kind, ...rest } = brain;
  return { kind: "harness", ...rest };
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
 * Builds transparent answering-model metadata for a single Run (API or harness, including
 * Backup Brain failover and upstream alias/mismatch resolution).
 */
export function runModelInfo(
  run: Run | undefined,
  lookup: BrainLabelLookup = {},
): RunModelInfo | undefined {
  if (!run) return undefined;
  const answeringBrain = run.brain ? normalizeRunBrain(run.brain) : undefined;
  const harness =
    answeringBrain && answeringBrain.kind !== "api"
      ? answeringBrain
      : undefined;
  const requestedModel = answeringBrain?.model ?? run.model?.model;
  const resolvedModel = run.resolvedModel;
  const effort =
    run.reasoningEffort ?? (harness ? harness.reasoning : undefined);
  const brainName = harness
    ? (HARNESS_NAMES[harness.runtimeId as HarnessId] ?? harness.runtimeId)
    : undefined;
  const source = harness
    ? HARNESS_SUBSCRIPTIONS[harness.runtimeId as HarnessId]
    : brainSource(answeringBrain ?? null, run, lookup.providers);
  const primaryModel = resolvedModel ?? requestedModel ?? brainName;
  if (!primaryModel) return undefined;

  const mismatch = run.modelMismatch === true;
  const formattedModel = formatModelWithEffort(primaryModel, effort);
  const isOnlyEffortSuffix =
    Boolean(requestedModel && resolvedModel && effort) &&
    resolvedModel?.toLowerCase() ===
      `${requestedModel?.toLowerCase()}-${effort?.toLowerCase()}`;
  const aliasSuffix =
    !mismatch &&
    requestedModel &&
    resolvedModel &&
    resolvedModel.toLowerCase() !== requestedModel.toLowerCase() &&
    !isOnlyEffortSuffix
      ? ` (via ${requestedModel})`
      : "";
  const modelPart = `${formattedModel}${aliasSuffix}`;
  const summaryParts = [
    brainName && brainName !== primaryModel ? brainName : undefined,
    modelPart,
    source,
  ].filter(Boolean);
  const mismatchLabel = mismatch
    ? `Requested ${requestedModel ?? "unknown"} · Answered ${resolvedModel ?? "unknown"}`
    : undefined;

  return {
    ...(brainName ? { brainName } : {}),
    ...(source ? { source } : {}),
    ...(requestedModel ? { requestedModel } : {}),
    ...(resolvedModel ? { resolvedModel } : {}),
    ...(effort ? { effort } : {}),
    mismatch,
    summary: summaryParts.join(" · "),
    ...(mismatchLabel ? { mismatchLabel } : {}),
  };
}

/**
 * OB-57 (Sarel 2026-11-13: "replaced with the actual brain details, eg. gpt-6-luna:high"):
 * the header's brain line, `model:effort`, or the model alone when no effort is set.
 *
 * When a run stamps its answering `brain` (all modern API & harness runs, including Backup
 * Brain failover), the newest run's actual answering brain, upstream resolved model, and
 * effective reasoning effort win. Legacy pre-transparency runs without `run.brain` preserve
 * the prior behavior for harness bots while honoring `run.model` / `run.resolvedModel` on
 * API runs.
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

  if (run?.brain) {
    const answering = normalizeRunBrain(run.brain);
    if (answering.kind !== "api") {
      const model =
        run.resolvedModel ??
        answering.model ??
        HARNESS_NAMES[answering.runtimeId as HarnessId] ??
        answering.runtimeId;
      const effort = run.reasoningEffort ?? answering.reasoning;
      const source = HARNESS_SUBSCRIPTIONS[answering.runtimeId as HarnessId];
      const label = formatModelWithEffort(model, effort);
      return source ? `${label} · ${source}` : label;
    }
    const model = run.resolvedModel ?? run.model?.model ?? answering.model;
    if (model === undefined) return undefined;
    const effort = run.reasoningEffort;
    const source = brainSource(answering, run, lookup.providers);
    const label = formatModelWithEffort(model, effort);
    return source ? `${label} · ${source}` : label;
  }

  // A named model preset resolves on the Hub; only a run says which model it became.
  const brain = brainOfBot(bot);
  const harness = brain && brain.kind !== "api" ? brain : undefined;
  const model = harness
    ? (harness.model ??
      HARNESS_NAMES[harness.runtimeId as HarnessId] ??
      harness.runtimeId)
    : (run?.resolvedModel ?? run?.model?.model ?? brain?.model);
  if (model === undefined) return undefined;
  const effort = harness
    ? harness.reasoning
    : run
      ? run.reasoningEffort
      : brain?.reasoning;
  const source = brainSource(brain, run, lookup.providers);
  const label = formatModelWithEffort(model, effort);
  return source ? `${label} · ${source}` : label;
}

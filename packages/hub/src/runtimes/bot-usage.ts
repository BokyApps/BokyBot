import {
  type Bot,
  BotBrain,
  type BotId,
  defineTool,
  type ModelPricing,
  normalizeBrain,
  type ProviderId,
  type Usage,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import {
  computerUseCostUsd,
  type ModelPrice,
  moneyOf,
  type PriceTable,
  priceOf,
} from "../agent/prices.ts";
import { type BrainAccess, brainAccess } from "../providers/brain-access.ts";
import { brainBudgetOf } from "../providers/brain-spend.ts";
import { isSubscriptionApiProvider } from "../providers/pricing.ts";
import {
  type BotUsageQueries,
  type BotUsageRunRow,
  type BotUsageTaskRow,
  botUsageQueries,
} from "../storage/bot-usage.ts";
import type { Storage } from "../storage/index.ts";
import { type HubTool, stripInvisible, toolError } from "../tools/types.ts";

const MS_PER_DAY = 86_400_000;
const MAX_DAYS = 3650;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;
const MAX_MODEL_ROWS = 15;
const MAX_CHILD_TASK_ROWS = 10;
const MAX_OTHER_MATCHES = 5;
const MAX_TITLE_CHARS = 120;
const MAX_LABEL_CHARS = 120;
const MAX_OUTPUT_CHARS = 16_000;
const MAX_TRAVERSAL_DEPTH = 8;
const MAX_CHILD_TASKS = 200;
const MAX_CHILD_RUNS = 500;
const BATCH_CHUNK_SIZE = 400;

export interface RuntimeUsageToolsOptions {
  scrub?: (text: string) => string;
  now?: () => number;
  prices?: PriceTable;
  pricingOf?: (
    userId: UserId,
    providerId: ProviderId,
    model: string,
  ) => ModelPricing | undefined;
  restrictExternal?: boolean;
}

type UsageStorage = Pick<Storage, "db"> &
  Partial<
    Pick<Storage, "providers" | "brainShares" | "modelPresets" | "rooms">
  >;

type PricingStatus =
  | "metered"
  | "partial"
  | "unpriced_or_subscription"
  | "no_usage";

interface AuxiliaryBucket {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  pricedCalls: number;
}

interface UsageAccumulator {
  runCount: number;
  runsWithUsage: number;
  pricedRunCount: number;
  unpricedRunCount: number;
  inFlightRunCount: number;
  inputTokens: number;
  freshInputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number;
  lastRunAt: number;
  computerUse?: AuxiliaryBucket | undefined;
  approvalJudge?: AuxiliaryBucket | undefined;
  watchdog?: AuxiliaryBucket | undefined;
}

interface UsageMetrics {
  runCount: number;
  runsWithUsage: number;
  pricedRunCount: number;
  unpricedRunCount: number;
  inFlightRunCount?: number;
  pricingStatus: PricingStatus;
  costUsd: number | null;
  inputTokens: number;
  freshInputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens?: number;
  outputTokens: number;
  reasoningTokens?: number;
  totalTokens: number;
  cacheHitRatePct: number;
  auxiliary?: {
    computerUse?: {
      calls: number;
      inputTokens: number;
      outputTokens: number;
      costUsd: number | null;
    };
    approvalJudge?: {
      calls: number;
      inputTokens: number;
      outputTokens: number;
      costUsd: number | null;
    };
    watchdog?: {
      calls: number;
      inputTokens: number;
      outputTokens: number;
      costUsd: number | null;
    };
  };
}

interface ModelBreakdownEntry {
  brain: string;
  model: string;
  runCount: number;
  pricedRunCount: number;
  unpricedRunCount: number;
  pricingStatus: PricingStatus;
  costUsd: number | null;
  inputTokens: number;
  freshInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRatePct: number;
}

interface SharedBrainBudgetView {
  brainName: string;
  dailyLimitUsd: number | null;
  dailySpentUsd: number;
  dailyRemainingUsd: number | null;
  monthlyLimitUsd: number | null;
  monthlySpentUsd: number;
  monthlyRemainingUsd: number | null;
  resetsNote: string;
}

interface ParsedRunBrain {
  kind: "api" | "harness" | "unknown";
  providerId?: ProviderId;
  runtimeId?: string;
  requestedModel?: string;
  effectiveModel: string;
}

function emptyAccumulator(): UsageAccumulator {
  return {
    runCount: 0,
    runsWithUsage: 0,
    pricedRunCount: 0,
    unpricedRunCount: 0,
    inFlightRunCount: 0,
    inputTokens: 0,
    freshInputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    lastRunAt: 0,
  };
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function roundPct(value: number): number {
  return Math.round(value * 10) / 10;
}

function cleanText(
  raw: string,
  maxChars: number,
  scrub: (text: string) => string,
): string {
  const cleaned = stripInvisible(scrub(raw)).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

function nonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : 0;
}

function validCost(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseRunUsage(raw: string | null): Usage | null {
  const rec = parseJsonRecord(raw);
  if (!rec) return null;
  const inputTokens = nonNegInt(rec.inputTokens);
  const outputTokens = nonNegInt(rec.outputTokens);
  const cachedInputTokens = nonNegInt(rec.cachedInputTokens);
  const cacheWriteInputTokens = nonNegInt(rec.cacheWriteInputTokens);
  const reasoningTokens = nonNegInt(rec.reasoningTokens);
  const costUsd = validCost(rec.costUsd);
  const cu =
    rec.computerUse &&
    typeof rec.computerUse === "object" &&
    !Array.isArray(rec.computerUse)
      ? (rec.computerUse as Usage["computerUse"])
      : undefined;
  const judge =
    rec.approvalJudge &&
    typeof rec.approvalJudge === "object" &&
    !Array.isArray(rec.approvalJudge)
      ? (rec.approvalJudge as Usage["approvalJudge"])
      : undefined;
  const watchdog =
    rec.watchdog &&
    typeof rec.watchdog === "object" &&
    !Array.isArray(rec.watchdog)
      ? (rec.watchdog as Usage["watchdog"])
      : undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
    ...(cacheWriteInputTokens > 0 ? { cacheWriteInputTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(cu ? { computerUse: cu } : {}),
    ...(judge ? { approvalJudge: judge } : {}),
    ...(watchdog ? { watchdog } : {}),
  };
}

function parseRunBrain(row: BotUsageRunRow): ParsedRunBrain {
  const brain = parseJsonRecord(row.brain);
  const legacyModel = parseJsonRecord(row.model);
  const resolved =
    typeof row.resolved_model === "string" && row.resolved_model.trim() !== ""
      ? row.resolved_model.trim()
      : undefined;

  if (brain) {
    const kind = brain.kind;
    if (kind === "harness" || kind === "runtime") {
      const runtimeId =
        typeof brain.runtimeId === "string" ? brain.runtimeId : undefined;
      const requested =
        typeof brain.model === "string" && brain.model.trim() !== ""
          ? brain.model.trim()
          : undefined;
      return {
        kind: "harness",
        ...(runtimeId ? { runtimeId } : {}),
        ...(requested ? { requestedModel: requested } : {}),
        effectiveModel: resolved ?? requested ?? "unknown",
      };
    }
    if (kind === "api") {
      const providerId =
        typeof brain.providerId === "string"
          ? (brain.providerId as ProviderId)
          : typeof legacyModel?.providerId === "string"
            ? (legacyModel.providerId as ProviderId)
            : undefined;
      const requested =
        typeof brain.model === "string" && brain.model.trim() !== ""
          ? brain.model.trim()
          : typeof legacyModel?.model === "string" &&
              legacyModel.model.trim() !== ""
            ? legacyModel.model.trim()
            : undefined;
      return {
        kind: "api",
        ...(providerId ? { providerId } : {}),
        ...(requested ? { requestedModel: requested } : {}),
        effectiveModel: resolved ?? requested ?? "unknown",
      };
    }
  }

  if (legacyModel) {
    const providerId =
      typeof legacyModel.providerId === "string"
        ? (legacyModel.providerId as ProviderId)
        : undefined;
    const requested =
      typeof legacyModel.model === "string" && legacyModel.model.trim() !== ""
        ? legacyModel.model.trim()
        : undefined;
    return {
      kind: "api",
      ...(providerId ? { providerId } : {}),
      ...(requested ? { requestedModel: requested } : {}),
      effectiveModel: resolved ?? requested ?? "unknown",
    };
  }

  return {
    kind: "unknown",
    effectiveModel: resolved ?? "unknown",
  };
}

function toModelPrice(pricing: ModelPricing): ModelPrice {
  return {
    input: pricing.input,
    output: pricing.output,
    cachedInput: pricing.cached ?? pricing.input,
    ...(pricing.cacheWrite !== undefined
      ? { cacheWrite: pricing.cacheWrite }
      : {}),
  };
}

function isInFlightStatus(status: string): boolean {
  return (
    status === "queued" ||
    status === "running" ||
    status === "awaiting_approval"
  );
}

function addAuxBucket(
  current: AuxiliaryBucket | undefined,
  calls: number,
  inputTokens: number,
  outputTokens: number,
  costUsd: number | undefined,
): AuxiliaryBucket | undefined {
  if (calls <= 0 && inputTokens <= 0 && outputTokens <= 0) return current;
  const bucket = current ?? {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    pricedCalls: 0,
  };
  bucket.calls += calls;
  bucket.inputTokens += inputTokens;
  bucket.outputTokens += outputTokens;
  if (costUsd !== undefined) {
    bucket.costUsd += costUsd;
    bucket.pricedCalls += Math.max(1, calls);
  }
  return bucket;
}

function finalizeMetrics(acc: UsageAccumulator): UsageMetrics {
  const totalTokens = acc.inputTokens + acc.outputTokens;
  const cacheHitRatePct =
    acc.inputTokens > 0
      ? roundPct((acc.cachedInputTokens / acc.inputTokens) * 100)
      : 0;
  let pricingStatus: PricingStatus;
  if (acc.pricedRunCount > 0 && acc.unpricedRunCount === 0) {
    pricingStatus = "metered";
  } else if (acc.pricedRunCount > 0 && acc.unpricedRunCount > 0) {
    pricingStatus = "partial";
  } else if (acc.unpricedRunCount > 0) {
    pricingStatus = "unpriced_or_subscription";
  } else {
    pricingStatus = "no_usage";
  }

  const formatAux = (b: AuxiliaryBucket | undefined) =>
    b
      ? {
          calls: b.calls,
          inputTokens: b.inputTokens,
          outputTokens: b.outputTokens,
          costUsd: b.pricedCalls > 0 ? roundUsd(b.costUsd) : null,
        }
      : undefined;

  const computerUse = formatAux(acc.computerUse);
  const approvalJudge = formatAux(acc.approvalJudge);
  const watchdog = formatAux(acc.watchdog);
  const hasAux = Boolean(computerUse || approvalJudge || watchdog);

  return {
    runCount: acc.runCount,
    runsWithUsage: acc.runsWithUsage,
    pricedRunCount: acc.pricedRunCount,
    unpricedRunCount: acc.unpricedRunCount,
    ...(acc.inFlightRunCount > 0
      ? { inFlightRunCount: acc.inFlightRunCount }
      : {}),
    pricingStatus,
    costUsd: acc.pricedRunCount > 0 ? roundUsd(acc.costUsd) : null,
    inputTokens: acc.inputTokens,
    freshInputTokens: acc.freshInputTokens,
    cachedInputTokens: acc.cachedInputTokens,
    ...(acc.cacheWriteInputTokens > 0
      ? { cacheWriteInputTokens: acc.cacheWriteInputTokens }
      : {}),
    outputTokens: acc.outputTokens,
    ...(acc.reasoningTokens > 0
      ? { reasoningTokens: acc.reasoningTokens }
      : {}),
    totalTokens,
    cacheHitRatePct,
    ...(hasAux
      ? {
          auxiliary: {
            ...(computerUse ? { computerUse } : {}),
            ...(approvalJudge ? { approvalJudge } : {}),
            ...(watchdog ? { watchdog } : {}),
          },
        }
      : {}),
  };
}

function compareBySpend(
  a: { costUsd: number | null; totalTokens: number; lastRunAt?: number },
  b: { costUsd: number | null; totalTokens: number; lastRunAt?: number },
): number {
  const aCost = a.costUsd ?? -1;
  const bCost = b.costUsd ?? -1;
  if (bCost !== aCost) return bCost - aCost;
  if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
  return (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0);
}

function createRunAggregator(
  storage: UsageStorage,
  userId: UserId,
  opts: RuntimeUsageToolsOptions,
  scrub: (text: string) => string,
) {
  const accessCache = new Map<ProviderId, BrainAccess | null>();

  const getAccess = (providerId: ProviderId): BrainAccess | null => {
    const cached = accessCache.get(providerId);
    if (cached !== undefined) return cached;
    const resolved = storage.providers
      ? brainAccess(
          {
            providers: storage.providers,
            ...(storage.brainShares
              ? { brainShares: storage.brainShares }
              : {}),
          },
          userId,
          providerId,
        )
      : null;
    accessCache.set(providerId, resolved);
    return resolved;
  };

  const resolveApiRunCostUsd = (
    parsedBrain: ParsedRunBrain,
    usage: Usage,
  ): number | undefined => {
    const exact = validCost(usage.costUsd);
    if (exact !== undefined) return exact;
    if (parsedBrain.kind !== "api" || !parsedBrain.providerId) return undefined;
    const access = getAccess(parsedBrain.providerId);
    if (!access || isSubscriptionApiProvider(access.provider)) return undefined;

    const candidates = [
      parsedBrain.effectiveModel,
      ...(parsedBrain.requestedModel &&
      parsedBrain.requestedModel !== parsedBrain.effectiveModel
        ? [parsedBrain.requestedModel]
        : []),
    ];
    for (const model of candidates) {
      if (model === "unknown") continue;
      const live = opts.pricingOf?.(userId, parsedBrain.providerId, model);
      if (live) {
        return moneyOf(usage, toModelPrice(live)).total;
      }
      if (opts.prices) {
        const op = priceOf(opts.prices, model);
        if (op) {
          return moneyOf(usage, op).total;
        }
      }
    }
    return undefined;
  };

  const brainLabelOf = (parsedBrain: ParsedRunBrain): string => {
    if (parsedBrain.kind === "harness") {
      return cleanText(
        parsedBrain.runtimeId ? `harness:${parsedBrain.runtimeId}` : "harness",
        MAX_LABEL_CHARS,
        scrub,
      );
    }
    if (parsedBrain.kind === "api") {
      if (parsedBrain.providerId) {
        const access = getAccess(parsedBrain.providerId);
        if (access) {
          return cleanText(access.provider.name, MAX_LABEL_CHARS, scrub);
        }
      }
      return "api";
    }
    return "unknown";
  };

  const addRun = (
    acc: UsageAccumulator,
    row: BotUsageRunRow,
    byModel?: Map<
      string,
      { brain: string; model: string; acc: UsageAccumulator }
    >,
  ): void => {
    acc.runCount += 1;
    if (row.started_at > acc.lastRunAt) acc.lastRunAt = row.started_at;
    if (isInFlightStatus(row.status)) acc.inFlightRunCount += 1;

    const usage = parseRunUsage(row.usage);
    const parsedBrain = parseRunBrain(row);
    const modelLabel = cleanText(
      parsedBrain.effectiveModel,
      MAX_LABEL_CHARS,
      scrub,
    );
    const brainLabel = brainLabelOf(parsedBrain);

    let modelBucket: UsageAccumulator | undefined;
    if (byModel) {
      const key = `${brainLabel}\0${modelLabel}`;
      let entry = byModel.get(key);
      if (!entry) {
        entry = {
          brain: brainLabel,
          model: modelLabel,
          acc: emptyAccumulator(),
        };
        byModel.set(key, entry);
      }
      modelBucket = entry.acc;
      modelBucket.runCount += 1;
      if (row.started_at > modelBucket.lastRunAt) {
        modelBucket.lastRunAt = row.started_at;
      }
      if (isInFlightStatus(row.status)) modelBucket.inFlightRunCount += 1;
    }

    if (!usage) return;

    const input = nonNegInt(usage.inputTokens);
    const output = nonNegInt(usage.outputTokens);
    const cached = Math.min(nonNegInt(usage.cachedInputTokens), input);
    const cacheWrite = Math.min(
      nonNegInt(usage.cacheWriteInputTokens),
      input - cached,
    );
    const fresh = input - cached - cacheWrite;
    const reasoning = nonNegInt(usage.reasoningTokens);
    const costUsd = resolveApiRunCostUsd(parsedBrain, usage);
    const hasTokens = input + output > 0;
    const hasUsage = hasTokens || costUsd !== undefined;

    const applyTo = (target: UsageAccumulator): void => {
      if (hasUsage) target.runsWithUsage += 1;
      target.inputTokens += input;
      target.freshInputTokens += fresh;
      target.cachedInputTokens += cached;
      target.cacheWriteInputTokens += cacheWrite;
      target.outputTokens += output;
      target.reasoningTokens += reasoning;
      if (costUsd !== undefined) {
        target.pricedRunCount += 1;
        target.costUsd += costUsd;
      } else if (hasTokens) {
        target.unpricedRunCount += 1;
      }

      if (usage.computerUse) {
        const cuCost = computerUseCostUsd(usage.computerUse, opts.prices);
        target.computerUse = addAuxBucket(
          target.computerUse,
          nonNegInt(usage.computerUse.calls),
          nonNegInt(usage.computerUse.inputTokens),
          nonNegInt(usage.computerUse.outputTokens),
          cuCost,
        );
      }
      if (usage.approvalJudge) {
        target.approvalJudge = addAuxBucket(
          target.approvalJudge,
          nonNegInt(usage.approvalJudge.calls),
          nonNegInt(usage.approvalJudge.inputTokens),
          nonNegInt(usage.approvalJudge.outputTokens),
          validCost(usage.approvalJudge.costUsd),
        );
      }
      if (usage.watchdog) {
        target.watchdog = addAuxBucket(
          target.watchdog,
          nonNegInt(usage.watchdog.calls),
          nonNegInt(usage.watchdog.inputTokens),
          nonNegInt(usage.watchdog.outputTokens),
          validCost(usage.watchdog.costUsd),
        );
      }
    };

    applyTo(acc);
    if (modelBucket) applyTo(modelBucket);
  };

  const finalizeByModel = (
    byModel: Map<
      string,
      { brain: string; model: string; acc: UsageAccumulator }
    >,
  ): ModelBreakdownEntry[] => {
    const entries: ModelBreakdownEntry[] = [];
    for (const item of byModel.values()) {
      if (item.acc.runsWithUsage === 0) continue;
      const m = finalizeMetrics(item.acc);
      entries.push({
        brain: item.brain,
        model: item.model,
        runCount: m.runCount,
        pricedRunCount: m.pricedRunCount,
        unpricedRunCount: m.unpricedRunCount,
        pricingStatus: m.pricingStatus,
        costUsd: m.costUsd,
        inputTokens: m.inputTokens,
        freshInputTokens: m.freshInputTokens,
        cachedInputTokens: m.cachedInputTokens,
        outputTokens: m.outputTokens,
        totalTokens: m.totalTokens,
        cacheHitRatePct: m.cacheHitRatePct,
      });
    }
    entries.sort(compareBySpend);
    return entries.slice(0, MAX_MODEL_ROWS);
  };

  return { addRun, finalizeByModel, getAccess };
}

function parseTaskBrainOverrideProviderId(
  raw: string | null,
): ProviderId | undefined {
  if (!raw) return undefined;
  try {
    const parsed = BotBrain.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    const normalized = normalizeBrain(parsed.data);
    return normalized.kind === "api" ? normalized.providerId : undefined;
  } catch {
    return undefined;
  }
}

function activeApiProviderIdOf(
  storage: UsageStorage,
  userId: UserId,
  bot: Bot,
  taskBrainOverride?: string | null,
): ProviderId | undefined {
  const overrideProvider = parseTaskBrainOverrideProviderId(
    taskBrainOverride ?? null,
  );
  if (overrideProvider) return overrideProvider;
  if (bot.brain) {
    const normalized = normalizeBrain(bot.brain);
    if (normalized.kind === "api" && normalized.providerId) {
      return normalized.providerId;
    }
  }
  if (bot.modelPresetId && storage.modelPresets) {
    const preset = storage.modelPresets.getUsable(userId, bot.modelPresetId);
    if (preset?.providerId) return preset.providerId;
  }
  return bot.model?.providerId;
}

function resolveSharedBrainBudget(
  storage: UsageStorage,
  userId: UserId,
  bot: Bot,
  nowMs: number,
  scrub: (text: string) => string,
  taskBrainOverride?: string | null,
): SharedBrainBudgetView | undefined {
  if (!storage.brainShares || !storage.providers) return undefined;
  const providerId = activeApiProviderIdOf(
    storage,
    userId,
    bot,
    taskBrainOverride,
  );
  if (!providerId) return undefined;
  const access = brainAccess(
    { providers: storage.providers, brainShares: storage.brainShares },
    userId,
    providerId,
  );
  if (!access?.share) return undefined;
  const budget = brainBudgetOf(
    { brainShares: storage.brainShares },
    userId,
    access.share,
    nowMs,
  );
  return {
    brainName: cleanText(access.provider.name, MAX_LABEL_CHARS, scrub),
    dailyLimitUsd: budget.dailyLimitUsd,
    dailySpentUsd: roundUsd(budget.dailySpentUsd),
    dailyRemainingUsd:
      budget.dailyRemainingUsd !== null
        ? roundUsd(budget.dailyRemainingUsd)
        : null,
    monthlyLimitUsd: budget.monthlyLimitUsd,
    monthlySpentUsd: roundUsd(budget.monthlySpentUsd),
    monthlyRemainingUsd:
      budget.monthlyRemainingUsd !== null
        ? roundUsd(budget.monthlyRemainingUsd)
        : null,
    resetsNote:
      "Daily caps reset at 00:00 UTC; monthly caps reset on the 1st of the month UTC.",
  };
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

interface TaskTreeRuns {
  directRuns: BotUsageRunRow[];
  childTasks: BotUsageTaskRow[];
  childRuns: BotUsageRunRow[];
  runsByConversation: Map<string, BotUsageRunRow[]>;
}

function collectTaskTreeRuns(
  queries: BotUsageQueries,
  userId: UserId,
  botId: BotId,
  rootTask: BotUsageTaskRow,
): TaskTreeRuns {
  // 1. Bounded BFS across descendant tasks owned by (userId, botId) via source_conversation_id.
  const seenTaskIds = new Set<string>([rootTask.id]);
  const seenConvIds = new Set<string>([rootTask.conversation_id]);
  const childTasks: BotUsageTaskRow[] = [];
  let frontierConvs: string[] = [rootTask.conversation_id];

  for (
    let depth = 0;
    depth < MAX_TRAVERSAL_DEPTH &&
    frontierConvs.length > 0 &&
    childTasks.length < MAX_CHILD_TASKS;
    depth++
  ) {
    const nextConvs: string[] = [];
    for (const chunk of chunked(frontierConvs, BATCH_CHUNK_SIZE)) {
      const children = queries.listChildTasksForConversations(
        userId,
        botId,
        chunk,
      );
      for (const child of children) {
        if (seenTaskIds.has(child.id)) continue;
        seenTaskIds.add(child.id);
        childTasks.push(child);
        if (!seenConvIds.has(child.conversation_id)) {
          seenConvIds.add(child.conversation_id);
          nextConvs.push(child.conversation_id);
        }
        if (childTasks.length >= MAX_CHILD_TASKS) break;
      }
      if (childTasks.length >= MAX_CHILD_TASKS) break;
    }
    frontierConvs = nextConvs;
  }

  // 2. Collect runs for root conversation and all descendant task conversations.
  const directRuns = queries.listRunsForConversation(
    userId,
    botId,
    rootTask.conversation_id as never,
  );
  const directRunIds = new Set<string>(directRuns.map((r) => r.id));
  const seenRunIds = new Set<string>(directRunIds);
  const childRuns: BotUsageRunRow[] = [];
  const runsByConversation = new Map<string, BotUsageRunRow[]>();
  runsByConversation.set(rootTask.conversation_id, directRuns);

  const childConvIds = childTasks.map((t) => t.conversation_id);
  for (const chunk of chunked(childConvIds, BATCH_CHUNK_SIZE)) {
    const rows = queries.listRunsForConversations(userId, botId, chunk);
    for (const row of rows) {
      if (seenRunIds.has(row.id)) continue;
      seenRunIds.add(row.id);
      childRuns.push(row);
      const list = runsByConversation.get(row.conversation_id);
      if (list) list.push(row);
      else runsByConversation.set(row.conversation_id, [row]);
    }
  }

  // 3. Bounded BFS across same-bot descendant runs linked by parent_run_id.
  let frontierRuns: string[] = [...seenRunIds];
  for (
    let depth = 0;
    depth < MAX_TRAVERSAL_DEPTH &&
    frontierRuns.length > 0 &&
    childRuns.length < MAX_CHILD_RUNS;
    depth++
  ) {
    const nextRuns: string[] = [];
    for (const chunk of chunked(frontierRuns, BATCH_CHUNK_SIZE)) {
      const descendants = queries.listChildRunsByParents(userId, botId, chunk);
      for (const row of descendants) {
        if (seenRunIds.has(row.id)) continue;
        seenRunIds.add(row.id);
        childRuns.push(row);
        nextRuns.push(row.id);
        const list = runsByConversation.get(row.conversation_id);
        if (list) list.push(row);
        else runsByConversation.set(row.conversation_id, [row]);
        if (childRuns.length >= MAX_CHILD_RUNS) break;
      }
      if (childRuns.length >= MAX_CHILD_RUNS) break;
    }
    frontierRuns = nextRuns;
  }

  return { directRuns, childTasks, childRuns, runsByConversation };
}

function serializeWithCap(
  payload: Record<string, unknown>,
  trimOrder: readonly string[],
): { output: string; truncated: boolean } {
  let raw = JSON.stringify(payload);
  if (raw.length <= MAX_OUTPUT_CHARS) {
    return { output: raw, truncated: false };
  }
  const trimmed: Record<string, unknown> = { ...payload };
  for (const key of trimOrder) {
    if (Array.isArray(trimmed[key])) {
      trimmed[key] = [...(trimmed[key] as unknown[])];
    }
  }
  let progressed = true;
  while (raw.length > MAX_OUTPUT_CHARS && progressed) {
    progressed = false;
    for (const key of trimOrder) {
      const arr = trimmed[key];
      if (Array.isArray(arr) && arr.length > 0) {
        arr.pop();
        progressed = true;
        raw = JSON.stringify(trimmed);
        if (raw.length <= MAX_OUTPUT_CHARS) break;
      }
    }
  }
  return { output: raw, truncated: true };
}

/**
 * On-demand, read-only, strictly self-scoped Hub tool (`usage_summary`) letting a bot
 * inspect its own token usage, cache hit rate, honest metered USD cost, task child-spend
 * rollups, and (on shared API brains) the acting user's own remaining spend-cap allowance.
 */
export function runtimeUsageTools(
  storage: UsageStorage,
  opts: RuntimeUsageToolsOptions = {},
): HubTool[] {
  const now = opts.now ?? Date.now;
  const scrub = opts.scrub ?? ((s: string) => s);
  const queries = botUsageQueries(storage.db);

  return [
    {
      def: defineTool({
        name: "usage_summary",
        description:
          "Inspect your own token usage, cache hit rate, and honest metered USD cost for the current chat (default), a specific background task (by taskId or title query, including rolled-up child task/subagent spend), or a bot-wide summary across chats and tasks (optional days window or all-time, plus your own remaining shared-brain spend cap when running on a shared API brain). Strictly scoped to the current user and this bot.",
        params: z.object({
          scope: z
            .enum(["current_chat", "task", "summary", "chats"])
            .optional(),
          taskId: z.string().min(1).max(120).optional(),
          query: z.string().min(1).max(120).optional(),
          days: z.number().int().min(1).max(MAX_DAYS).optional(),
          limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
        }),
        targetable: false,
        risk: "read",
      }),
      source: "hub",
      taints: false,
      async run(args, ctx) {
        if (
          ctx.roomRun === true ||
          (ctx.runId !== undefined &&
            storage.rooms?.turnByRunId(ctx.runId) != null)
        ) {
          return toolError(
            "forbidden",
            "usage_summary is not available in multi-user rooms",
          );
        }
        if (opts.restrictExternal === true || ctx.externalApp === true) {
          return toolError(
            "forbidden",
            "usage_summary is not available in external app chats",
          );
        }

        const rawScope =
          typeof args.scope === "string" ? args.scope : "current_chat";
        const scope = rawScope === "chats" ? "summary" : rawScope;
        const nowMs = now();
        const agg = createRunAggregator(storage, ctx.userId, opts, scrub);
        const botName = cleanText(ctx.bot.name, MAX_LABEL_CHARS, scrub);

        if (scope === "current_chat") {
          if (!ctx.conversationId) {
            return toolError(
              "invalid_state",
              "usage_summary needs an active conversation for current_chat scope",
            );
          }
          const conv = queries.getConversationForBot(
            ctx.userId,
            ctx.bot.id,
            ctx.conversationId,
          );
          const task = queries.getTaskByConversationForBot(
            ctx.userId,
            ctx.bot.id,
            ctx.conversationId,
          );
          const directRuns = queries.listRunsForConversation(
            ctx.userId,
            ctx.bot.id,
            ctx.conversationId,
          );
          const acc = emptyAccumulator();
          const byModel = new Map<
            string,
            { brain: string; model: string; acc: UsageAccumulator }
          >();
          for (const row of directRuns) {
            agg.addRun(acc, row, byModel);
          }

          let childTasksRollup:
            | {
                childTaskCount: number;
                childUsage: UsageMetrics;
                totalIncludingChildren: UsageMetrics;
              }
            | undefined;
          if (task) {
            const tree = collectTaskTreeRuns(
              queries,
              ctx.userId,
              ctx.bot.id,
              task,
            );
            if (tree.childRuns.length > 0 || tree.childTasks.length > 0) {
              const childAcc = emptyAccumulator();
              const totalAcc = emptyAccumulator();
              for (const r of tree.directRuns) agg.addRun(totalAcc, r);
              for (const r of tree.childRuns) {
                agg.addRun(childAcc, r);
                agg.addRun(totalAcc, r);
              }
              childTasksRollup = {
                childTaskCount: tree.childTasks.length,
                childUsage: finalizeMetrics(childAcc),
                totalIncludingChildren: finalizeMetrics(totalAcc),
              };
            }
          }

          const sharedBrainBudget = resolveSharedBrainBudget(
            storage,
            ctx.userId,
            ctx.bot,
            nowMs,
            scrub,
            task?.brain_override,
          );

          const payload: Record<string, unknown> = {
            scope: "current_chat",
            bot: { id: ctx.bot.id, name: botName },
            conversation: {
              id: ctx.conversationId,
              title: conv
                ? cleanText(conv.title, MAX_TITLE_CHARS, scrub)
                : task
                  ? cleanText(task.title, MAX_TITLE_CHARS, scrub)
                  : "Current chat",
              isTask: task !== null,
              ...(task
                ? {
                    taskId: task.id,
                    taskState: task.state,
                    ...(task.outcome ? { taskOutcome: task.outcome } : {}),
                  }
                : {}),
            },
            usage: finalizeMetrics(acc),
            byModel: agg.finalizeByModel(byModel),
            ...(childTasksRollup ? { childTasksRollup } : {}),
            ...(sharedBrainBudget ? { sharedBrainBudget } : {}),
          };
          const serialized = serializeWithCap(payload, ["byModel"]);
          return { status: "ok", ...serialized };
        }

        if (scope === "task") {
          const taskIdArg =
            typeof args.taskId === "string" ? args.taskId.trim() : "";
          const queryArg =
            typeof args.query === "string" ? args.query.trim() : "";

          let matchedTask: BotUsageTaskRow | null = null;
          let otherMatches: BotUsageTaskRow[] = [];

          if (taskIdArg) {
            matchedTask = queries.getTaskByIdForBot(
              ctx.userId,
              ctx.bot.id,
              taskIdArg,
            );
          } else if (queryArg) {
            const hits = queries.searchTasksByTitleForBot(
              ctx.userId,
              ctx.bot.id,
              queryArg.toLowerCase(),
              MAX_OTHER_MATCHES + 1,
            );
            matchedTask = hits[0] ?? null;
            otherMatches = hits.slice(1, MAX_OTHER_MATCHES + 1);
          } else if (ctx.conversationId) {
            matchedTask = queries.getTaskByConversationForBot(
              ctx.userId,
              ctx.bot.id,
              ctx.conversationId,
            );
            if (!matchedTask) {
              return toolError(
                "invalid_args",
                "Pass taskId or query (task title substring) to inspect a background task, or use scope 'summary' to see top tasks.",
              );
            }
          } else {
            return toolError(
              "invalid_args",
              "Pass taskId or query (task title substring) to inspect a background task.",
            );
          }

          if (!matchedTask) {
            return {
              status: "ok",
              truncated: false,
              output: JSON.stringify({
                scope: "task",
                bot: { id: ctx.bot.id, name: botName },
                found: false,
                message: "No matching task found for this bot.",
              }),
            };
          }

          const tree = collectTaskTreeRuns(
            queries,
            ctx.userId,
            ctx.bot.id,
            matchedTask,
          );
          const directAcc = emptyAccumulator();
          const childAcc = emptyAccumulator();
          const totalAcc = emptyAccumulator();
          const byModel = new Map<
            string,
            { brain: string; model: string; acc: UsageAccumulator }
          >();

          for (const r of tree.directRuns) {
            agg.addRun(directAcc, r);
            agg.addRun(totalAcc, r, byModel);
          }
          for (const r of tree.childRuns) {
            agg.addRun(childAcc, r);
            agg.addRun(totalAcc, r, byModel);
          }

          const childTaskSummaries = tree.childTasks
            .map((child) => {
              const cAcc = emptyAccumulator();
              for (const r of tree.runsByConversation.get(
                child.conversation_id,
              ) ?? []) {
                agg.addRun(cAcc, r);
              }
              const m = finalizeMetrics(cAcc);
              return {
                taskId: child.id,
                title: cleanText(child.title, MAX_TITLE_CHARS, scrub),
                state: child.state,
                runCount: m.runCount,
                totalTokens: m.totalTokens,
                cachedInputTokens: m.cachedInputTokens,
                cacheHitRatePct: m.cacheHitRatePct,
                costUsd: m.costUsd,
                pricingStatus: m.pricingStatus,
              };
            })
            .sort(compareBySpend)
            .slice(0, MAX_CHILD_TASK_ROWS);

          const sharedBrainBudget = resolveSharedBrainBudget(
            storage,
            ctx.userId,
            ctx.bot,
            nowMs,
            scrub,
            matchedTask.brain_override,
          );

          const payload: Record<string, unknown> = {
            scope: "task",
            bot: { id: ctx.bot.id, name: botName },
            found: true,
            task: {
              taskId: matchedTask.id,
              conversationId: matchedTask.conversation_id,
              title: cleanText(matchedTask.title, MAX_TITLE_CHARS, scrub),
              state: matchedTask.state,
              ...(matchedTask.outcome ? { outcome: matchedTask.outcome } : {}),
              createdAt: new Date(matchedTask.created_at).toISOString(),
              updatedAt: new Date(matchedTask.updated_at).toISOString(),
              ...(matchedTask.settled_at !== null
                ? { settledAt: new Date(matchedTask.settled_at).toISOString() }
                : {}),
            },
            usage: finalizeMetrics(totalAcc),
            directUsage: finalizeMetrics(directAcc),
            childTaskCount: tree.childTasks.length,
            ...(tree.childRuns.length > 0 || tree.childTasks.length > 0
              ? {
                  childUsage: finalizeMetrics(childAcc),
                  childTasks: childTaskSummaries,
                }
              : {}),
            byModel: agg.finalizeByModel(byModel),
            ...(otherMatches.length > 0
              ? {
                  otherMatches: otherMatches.map((t) => ({
                    taskId: t.id,
                    title: cleanText(t.title, MAX_TITLE_CHARS, scrub),
                    state: t.state,
                    updatedAt: new Date(t.updated_at).toISOString(),
                  })),
                }
              : {}),
            ...(sharedBrainBudget ? { sharedBrainBudget } : {}),
          };
          const serialized = serializeWithCap(payload, [
            "otherMatches",
            "childTasks",
            "byModel",
          ]);
          return { status: "ok", ...serialized };
        }

        // scope === "summary" (or alias "chats")
        const days = typeof args.days === "number" ? args.days : undefined;
        const limit =
          typeof args.limit === "number" ? args.limit : DEFAULT_LIMIT;
        const sinceMs =
          days !== undefined ? nowMs - days * MS_PER_DAY : undefined;

        const totalsAcc = emptyAccumulator();
        const byModel = new Map<
          string,
          { brain: string; model: string; acc: UsageAccumulator }
        >();
        const byConv = new Map<string, UsageAccumulator>();

        for (const row of queries.iterateBotRuns(
          ctx.userId,
          ctx.bot.id,
          sinceMs,
        )) {
          agg.addRun(totalsAcc, row, byModel);
          let convAcc = byConv.get(row.conversation_id);
          if (!convAcc) {
            convAcc = emptyAccumulator();
            byConv.set(row.conversation_id, convAcc);
          }
          agg.addRun(convAcc, row);
        }

        const allConvIds = [...byConv.keys()];
        const tasksByConv = new Map<string, BotUsageTaskRow>();
        for (const chunk of chunked(allConvIds, BATCH_CHUNK_SIZE)) {
          for (const task of queries.listTasksByConversations(
            ctx.userId,
            ctx.bot.id,
            chunk,
          )) {
            tasksByConv.set(task.conversation_id, task);
          }
        }

        const chatEntries: Array<{
          conversationId: string;
          acc: UsageAccumulator;
          metrics: UsageMetrics;
        }> = [];
        const taskEntries: Array<{
          task: BotUsageTaskRow;
          acc: UsageAccumulator;
          metrics: UsageMetrics;
        }> = [];

        for (const [conversationId, convAcc] of byConv) {
          const metrics = finalizeMetrics(convAcc);
          const task = tasksByConv.get(conversationId);
          if (task) {
            taskEntries.push({ task, acc: convAcc, metrics });
          } else {
            chatEntries.push({ conversationId, acc: convAcc, metrics });
          }
        }

        chatEntries.sort((a, b) =>
          compareBySpend(
            {
              costUsd: a.metrics.costUsd,
              totalTokens: a.metrics.totalTokens,
              lastRunAt: a.acc.lastRunAt,
            },
            {
              costUsd: b.metrics.costUsd,
              totalTokens: b.metrics.totalTokens,
              lastRunAt: b.acc.lastRunAt,
            },
          ),
        );
        taskEntries.sort((a, b) =>
          compareBySpend(
            {
              costUsd: a.metrics.costUsd,
              totalTokens: a.metrics.totalTokens,
              lastRunAt: a.acc.lastRunAt,
            },
            {
              costUsd: b.metrics.costUsd,
              totalTokens: b.metrics.totalTokens,
              lastRunAt: b.acc.lastRunAt,
            },
          ),
        );

        const topChatSlice = chatEntries.slice(0, limit);
        const topTaskSlice = taskEntries.slice(0, limit);

        const convTitleById = new Map<string, string>();
        if (topChatSlice.length > 0) {
          for (const conv of queries.listConversationsByIds(
            ctx.userId,
            ctx.bot.id,
            topChatSlice.map((c) => c.conversationId),
          )) {
            convTitleById.set(conv.id, conv.title);
          }
        }

        const topChats = topChatSlice.map((item) => ({
          conversationId: item.conversationId,
          title: cleanText(
            convTitleById.get(item.conversationId) ?? "Chat",
            MAX_TITLE_CHARS,
            scrub,
          ),
          runCount: item.metrics.runCount,
          totalTokens: item.metrics.totalTokens,
          cachedInputTokens: item.metrics.cachedInputTokens,
          cacheHitRatePct: item.metrics.cacheHitRatePct,
          costUsd: item.metrics.costUsd,
          pricingStatus: item.metrics.pricingStatus,
          ...(item.acc.lastRunAt > 0
            ? { lastRunAt: new Date(item.acc.lastRunAt).toISOString() }
            : {}),
        }));

        const topTasks = topTaskSlice.map((item) => ({
          taskId: item.task.id,
          conversationId: item.task.conversation_id,
          title: cleanText(item.task.title, MAX_TITLE_CHARS, scrub),
          state: item.task.state,
          runCount: item.metrics.runCount,
          totalTokens: item.metrics.totalTokens,
          cachedInputTokens: item.metrics.cachedInputTokens,
          cacheHitRatePct: item.metrics.cacheHitRatePct,
          costUsd: item.metrics.costUsd,
          pricingStatus: item.metrics.pricingStatus,
          ...(item.acc.lastRunAt > 0
            ? { lastRunAt: new Date(item.acc.lastRunAt).toISOString() }
            : {}),
        }));

        const sharedBrainBudget = resolveSharedBrainBudget(
          storage,
          ctx.userId,
          ctx.bot,
          nowMs,
          scrub,
        );

        const payload: Record<string, unknown> = {
          scope: "summary",
          bot: { id: ctx.bot.id, name: botName },
          window: {
            days: days ?? null,
            since:
              sinceMs !== undefined ? new Date(sinceMs).toISOString() : null,
            until: new Date(nowMs).toISOString(),
          },
          conversationCount: chatEntries.length,
          taskCount: taskEntries.length,
          totals: finalizeMetrics(totalsAcc),
          byModel: agg.finalizeByModel(byModel),
          topChats,
          topTasks,
          ...(sharedBrainBudget ? { sharedBrainBudget } : {}),
        };
        const serialized = serializeWithCap(payload, [
          "topChats",
          "topTasks",
          "byModel",
        ]);
        return { status: "ok", ...serialized };
      },
    },
  ];
}

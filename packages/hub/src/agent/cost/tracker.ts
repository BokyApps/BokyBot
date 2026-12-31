/** Per-run and per-conversation token & dollar cost accounting (DA-06, DA-07). */

import {
  type ConversationId,
  newId,
  type RunId,
  type Usage,
  type UserId,
} from "@bokybot/protocol";
import type { Logger } from "../../log.ts";
import type { Storage } from "../../storage/index.ts";
import type { EventStream } from "../../stream/index.ts";
import { budgetExhausted, type CostMoney, costNote, costOf } from "../cost.ts";
import { errorName } from "../dispatch/util.ts";
import {
  computerUseCostUsd,
  moneyOf,
  type PriceTable,
  priceOf,
} from "../prices.ts";

export interface ChildSpendUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  reasoningTokens: number;
  costUsd: number;
  hasCostUsd: boolean;
  hasUnpriced: boolean;
}

export interface SpendHandle {
  parent: () => number;
  parentUsage?: () => Usage;
  children: number;
  childUsage?: ChildSpendUsage;
}

const emptyChildSpendUsage = (): ChildSpendUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  reasoningTokens: 0,
  costUsd: 0,
  hasCostUsd: false,
  hasUnpriced: false,
});

export interface PricedSession {
  model: string;
  session: Usage;
}

export interface CostAccountingOptions {
  storage: Pick<Storage, "runs" | "traceSteps">;
  stream: Pick<EventStream, "commit">;
  logger: Logger;
  now: () => number;
  sessionBudget: number;
  prices: PriceTable | undefined;
}

export interface ExtraUsage {
  cacheWriteInputTokens?: number | undefined;
  reasoningTokens?: number | undefined;
  costUsd?: number | undefined;
}

export interface BudgetRefusal {
  code: string;
  message: string;
}

/** Compares a shared brain's caps with prior spend plus everything this run has spent. */
export interface BrainSpendGuard {
  check(): BudgetRefusal | null;
}

export interface RunCostTracker {
  readonly usage: Usage;
  readonly spend: SpendHandle;
  addUsage(
    inputTokens: number,
    outputTokens: number,
    cachedInputTokens?: number,
    extra?: ExtraUsage,
  ): void;
  recordChildUsage(childUsage: Usage | undefined): void;
  sessionUsage(): Usage;
  sessionTokens(): number;
  pricedFor(model: string): PricedSession;
  /** Holds this run to the caps of a brain someone else shares with the user. */
  limitTo(brain: BrainSpendGuard | undefined): void;
  /** Why the next model call must not start: a used-up token budget or shared-brain cap. */
  checkBudget(): BudgetRefusal | null;
}

export interface CostAccounting {
  readonly sessionBudget: number;
  costMoney(
    priced: PricedSession | undefined,
    usage: Usage,
    spent: number,
  ): CostMoney | undefined;
  noteCost(
    userId: UserId,
    runId: RunId,
    usage: Usage,
    spent: number,
    priced?: PricedSession,
  ): void;
  createRunTracker(
    userId: UserId,
    conversationId: ConversationId,
    inheritedSpend?: SpendHandle,
  ): RunCostTracker;
}

export function createCostAccounting(
  options: CostAccountingOptions,
): CostAccounting {
  const { storage, stream, logger, now, sessionBudget, prices } = options;

  const isValidCost = (v: number | undefined): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0;

  function costMoney(
    priced: PricedSession | undefined,
    usage: Usage,
    spent: number,
  ): CostMoney | undefined {
    const price = priced && prices ? priceOf(prices, priced.model) : undefined;
    const hasExactRun = isValidCost(usage.costUsd);
    const hasExactSession = isValidCost(priced?.session.costUsd);
    if (!price && !hasExactRun && !hasExactSession) return undefined;
    const run = moneyOf(usage, price);
    const session = priced ? moneyOf(priced.session, price) : run;
    const rate = spent > 0 ? session.total / spent : undefined;
    return {
      run,
      session,
      ...(sessionBudget > 0 && rate !== undefined
        ? { budget: rate * sessionBudget }
        : {}),
    };
  }

  function noteCost(
    userId: UserId,
    runId: RunId,
    usage: Usage,
    spent: number,
    priced?: PricedSession,
  ): void {
    try {
      const run = storage.runs.get(userId, runId);
      if (!run) return;
      const index = storage.traceSteps.listForRun(userId, runId).at(-1)?.index;
      const cuCost =
        usage.computerUse && usage.computerUse.calls > 0
          ? computerUseCostUsd(usage.computerUse, prices)
          : undefined;
      const cuForNote =
        usage.computerUse && usage.computerUse.calls > 0
          ? {
              ...usage.computerUse,
              ...(cuCost !== undefined ? { costUsd: cuCost } : {}),
            }
          : undefined;
      stream.commit((emit) => {
        const step = storage.traceSteps.put(userId, {
          id: newId("traceStep"),
          index: (index ?? -1) + 1,
          kind: "note",
          level: "info",
          text: costNote(
            costOf(usage),
            spent,
            sessionBudget,
            costMoney(priced, usage, spent),
            cuForNote,
          ),
          runId,
          conversationId: run.conversationId,
          startedAt: now(),
          endedAt: now(),
        });
        emit(userId, { type: "trace.step", data: { step } });
      });
    } catch (e) {
      logger.error("could not record what a run cost", {
        runId,
        error: errorName(e),
      });
    }
  }

  function createRunTracker(
    userId: UserId,
    conversationId: ConversationId,
    inheritedSpend?: SpendHandle,
  ): RunCostTracker {
    const usage: Usage = { inputTokens: 0, outputTokens: 0 };
    const earlier = storage.runs.summarizeConversationUsage(
      userId,
      conversationId,
    );
    const earlierTokens = earlier.inputTokens + earlier.outputTokens;
    const delegated = inheritedSpend !== undefined;

    let runHasUnpriced = false;
    let brainGuard: BrainSpendGuard | undefined;
    const spend: SpendHandle = inheritedSpend ?? {
      parent: () => sessionTokens(),
      parentUsage: () => sessionUsage(),
      children: 0,
      childUsage: emptyChildSpendUsage(),
    };

    const sessionUsage = (): Usage => {
      if (delegated && spend.parentUsage) {
        const base = spend.parentUsage();
        const cached =
          (base.cachedInputTokens ?? 0) + (usage.cachedInputTokens ?? 0);
        const cacheWrite =
          (base.cacheWriteInputTokens ?? 0) +
          (usage.cacheWriteInputTokens ?? 0);
        const reasoning =
          (base.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0);
        const baseTokens = base.inputTokens + base.outputTokens;
        const currentTokens = usage.inputTokens + usage.outputTokens;
        const baseUnpriced = baseTokens > 0 && !isValidCost(base.costUsd);
        const currentUnpriced =
          runHasUnpriced || (currentTokens > 0 && !isValidCost(usage.costUsd));
        const allExact =
          !baseUnpriced &&
          !currentUnpriced &&
          (isValidCost(base.costUsd) || isValidCost(usage.costUsd));
        const costUsd = (base.costUsd ?? 0) + (usage.costUsd ?? 0);
        return {
          inputTokens: base.inputTokens + usage.inputTokens,
          outputTokens: base.outputTokens + usage.outputTokens,
          ...(cached > 0 ? { cachedInputTokens: cached } : {}),
          ...(cacheWrite > 0 ? { cacheWriteInputTokens: cacheWrite } : {}),
          ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
          ...(allExact ? { costUsd } : {}),
        };
      }
      const cu = spend.childUsage;
      const childInput = cu?.inputTokens ?? 0;
      const childOutput = cu?.outputTokens ?? 0;
      const cached =
        earlier.cachedInputTokens +
        (usage.cachedInputTokens ?? 0) +
        (cu?.cachedInputTokens ?? 0);
      const cacheWrite =
        earlier.cacheWriteInputTokens +
        (usage.cacheWriteInputTokens ?? 0) +
        (cu?.cacheWriteInputTokens ?? 0);
      const reasoning =
        earlier.reasoningTokens +
        (usage.reasoningTokens ?? 0) +
        (cu?.reasoningTokens ?? 0);
      const currentTokens = usage.inputTokens + usage.outputTokens;
      const currentUnpriced =
        runHasUnpriced || (currentTokens > 0 && !isValidCost(usage.costUsd));
      const childUnpriced =
        (cu?.hasUnpriced ?? false) || spend.children > childInput + childOutput;
      const allExact =
        !earlier.hasUnpriced &&
        !currentUnpriced &&
        !childUnpriced &&
        (earlier.hasCostUsd ||
          isValidCost(usage.costUsd) ||
          (cu?.hasCostUsd ?? false));
      const costUsd =
        earlier.costUsd + (usage.costUsd ?? 0) + (cu?.costUsd ?? 0);
      return {
        inputTokens: earlier.inputTokens + usage.inputTokens + childInput,
        outputTokens: earlier.outputTokens + usage.outputTokens + childOutput,
        ...(cached > 0 ? { cachedInputTokens: cached } : {}),
        ...(cacheWrite > 0 ? { cacheWriteInputTokens: cacheWrite } : {}),
        ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
        ...(allExact ? { costUsd } : {}),
      };
    };
    const sessionTokens = (): number =>
      delegated
        ? spend.parent() + costOf(usage).total
        : earlierTokens + costOf(usage).total + spend.children;

    return {
      usage,
      spend,
      addUsage(inputTokens, outputTokens, cachedInputTokens, extra) {
        usage.inputTokens += inputTokens;
        usage.outputTokens += outputTokens;
        if (cachedInputTokens) {
          usage.cachedInputTokens =
            (usage.cachedInputTokens ?? 0) + cachedInputTokens;
        }
        if (extra?.cacheWriteInputTokens) {
          usage.cacheWriteInputTokens =
            (usage.cacheWriteInputTokens ?? 0) + extra.cacheWriteInputTokens;
        }
        if (extra?.reasoningTokens) {
          usage.reasoningTokens =
            (usage.reasoningTokens ?? 0) + extra.reasoningTokens;
        }
        if (isValidCost(extra?.costUsd)) {
          if (!runHasUnpriced) {
            usage.costUsd = (usage.costUsd ?? 0) + extra.costUsd;
          }
        } else if (inputTokens > 0 || outputTokens > 0) {
          runHasUnpriced = true;
          delete usage.costUsd;
        }
      },
      recordChildUsage(childUsage) {
        if (!childUsage) return;
        const c = costOf(childUsage);
        spend.children += c.total;
        if (!spend.childUsage) {
          spend.childUsage = emptyChildSpendUsage();
        }
        const cu = spend.childUsage;
        cu.inputTokens += c.inputTokens;
        cu.outputTokens += c.outputTokens;
        cu.cachedInputTokens += childUsage.cachedInputTokens ?? 0;
        cu.cacheWriteInputTokens += childUsage.cacheWriteInputTokens ?? 0;
        cu.reasoningTokens += childUsage.reasoningTokens ?? 0;
        if (isValidCost(childUsage.costUsd)) {
          cu.costUsd += childUsage.costUsd;
          cu.hasCostUsd = true;
        } else if (c.total > 0) {
          cu.hasUnpriced = true;
        }
      },
      sessionUsage,
      sessionTokens,
      pricedFor: (model) => ({ model, session: sessionUsage() }),
      limitTo(brain) {
        brainGuard = brain;
      },
      checkBudget: () =>
        sessionBudget > 0 && sessionTokens() >= sessionBudget
          ? budgetExhausted(sessionBudget)
          : (brainGuard?.check() ?? null),
    };
  }

  return { sessionBudget, costMoney, noteCost, createRunTracker };
}

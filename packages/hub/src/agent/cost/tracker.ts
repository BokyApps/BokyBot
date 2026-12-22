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
import {
  budgetExhausted,
  COST_RUNS,
  type CostMoney,
  costNote,
  costOf,
} from "../cost.ts";
import { errorName } from "../dispatch/util.ts";
import {
  computerUseCostUsd,
  moneyOf,
  type PriceTable,
  priceOf,
} from "../prices.ts";

export interface SpendHandle {
  parent: () => number;
  children: number;
}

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

export interface RunCostTracker {
  readonly usage: Usage;
  readonly spend: SpendHandle;
  addUsage(
    inputTokens: number,
    outputTokens: number,
    cachedInputTokens?: number,
  ): void;
  recordChildUsage(childUsage: Usage | undefined): void;
  sessionUsage(): Usage;
  sessionTokens(): number;
  pricedFor(model: string): PricedSession;
  checkBudget(): { code: string; message: string } | null;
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

  function costMoney(
    priced: PricedSession | undefined,
    usage: Usage,
    spent: number,
  ): CostMoney | undefined {
    const price = priced && prices ? priceOf(prices, priced.model) : undefined;
    if (!price || !priced) return undefined;
    const session = moneyOf(priced.session, price);
    const rate = spent > 0 ? session.total / spent : undefined;
    return {
      run: moneyOf(usage, price),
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
    const earlier = storage.runs
      .list(userId, { conversationId, limit: COST_RUNS })
      .reduce(
        (acc, r) => {
          const c = costOf(r.usage);
          acc.inputTokens += c.inputTokens;
          acc.outputTokens += c.outputTokens;
          acc.cachedInputTokens += r.usage?.cachedInputTokens ?? 0;
          return acc;
        },
        { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      );
    const earlierTokens = earlier.inputTokens + earlier.outputTokens;
    const delegated = inheritedSpend !== undefined;
    const spend: SpendHandle = inheritedSpend ?? {
      parent: () => sessionTokens(),
      children: 0,
    };

    const sessionUsage = (): Usage => {
      const cached = earlier.cachedInputTokens + (usage.cachedInputTokens ?? 0);
      return {
        inputTokens: earlier.inputTokens + usage.inputTokens,
        outputTokens: earlier.outputTokens + usage.outputTokens,
        ...(cached > 0 ? { cachedInputTokens: cached } : {}),
      };
    };
    const sessionTokens = (): number =>
      delegated
        ? spend.parent() + costOf(usage).total
        : earlierTokens + costOf(usage).total + spend.children;

    return {
      usage,
      spend,
      addUsage(inputTokens, outputTokens, cachedInputTokens) {
        usage.inputTokens += inputTokens;
        usage.outputTokens += outputTokens;
        if (cachedInputTokens) {
          usage.cachedInputTokens =
            (usage.cachedInputTokens ?? 0) + cachedInputTokens;
        }
      },
      recordChildUsage(childUsage) {
        spend.children += costOf(childUsage).total;
      },
      sessionUsage,
      sessionTokens,
      pricedFor: (model) => ({ model, session: sessionUsage() }),
      checkBudget: () =>
        sessionBudget > 0 && sessionTokens() >= sessionBudget
          ? budgetExhausted(sessionBudget)
          : null,
    };
  }

  return { sessionBudget, costMoney, noteCost, createRunTracker };
}

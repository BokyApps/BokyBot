/**
 * RF-11: per-run and per-conversation cost & token budget accounting (DA-06, DA-07).
 *
 * Extracted from `packages/hub/src/agent/loop.ts` so session totals, delegated spend
 * sharing (H-41 review 1), approximate dollar pricing, budget enforcement and the
 * closing cost trace note live in one focused, unit-testable module.
 */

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
import { moneyOf, type PriceTable, priceOf } from "../prices.ts";

/**
 * H-41 review 1: shared spend handle between a parent run and its delegated children so
 * both count against the same DA-06 conversation budget.
 */
export interface SpendHandle {
  parent: () => number;
  children: number;
}

/** DA-07: a run's model paired with its conversation's token breakdown for pricing. */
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

/** Live token & budget tracker for a single run (and any delegated children it starts). */
export interface RunCostTracker {
  /** Live token usage accumulated by this run's model turns. */
  readonly usage: Usage;
  /** Shared spend handle passed to delegated child runs (H-41 review 1). */
  readonly spend: SpendHandle;
  /** Adds one model turn's token counts to this run's live usage. */
  addUsage(
    inputTokens: number,
    outputTokens: number,
    cachedInputTokens?: number,
  ): void;
  /** Folds a finished delegated child's spend into the parent's shared total. */
  recordChildUsage(childUsage: Usage | undefined): void;
  /**
   * DA-07: the conversation's tokens, this run included, for pricing in the note. It does
   * not fold in delegated/subagent spend (that is tracked as one token total); the note's
   * money is the run and the runs of this conversation, always marked approximate.
   */
  sessionUsage(): Usage;
  /**
   * Tokens this conversation has spent, this run included. A delegated run adds its own
   * usage to its parent's live total; a top-level run adds what its children have spent.
   */
  sessionTokens(): number;
  /** DA-07: this run's model and its conversation's tokens, for pricing the cost note. */
  pricedFor(model: string): PricedSession;
  /**
   * DA-06: returns the budget-exhausted error when the conversation has reached its token
   * budget, or `null` when under budget or no budget is configured.
   */
  checkBudget(): { code: string; message: string } | null;
}

export interface CostAccounting {
  readonly sessionBudget: number;
  /**
   * DA-07: prices a run's usage and its conversation's, at the run's model. `session` is the
   * conversation's tokens priced at that model (earlier runs may have used another, and a
   * run does not record which, so the reader sees `~`); the budget is priced at the same
   * blended rate when the conversation has spent anything to derive one from.
   */
  costMoney(
    priced: PricedSession | undefined,
    usage: Usage,
    spent: number,
  ): CostMoney | undefined;
  /**
   * DA-06: the note that closes a run's trace — what the run spent, and what its
   * conversation has spent over `COST_RUNS` runs (`spent`, the run's own running total).
   * Written before the run is finished, so a client replaying the log sees it ahead of
   * `run.finished`.
   */
  noteCost(
    userId: UserId,
    runId: RunId,
    usage: Usage,
    spent: number,
    priced?: PricedSession,
  ): void;
  /** Starts tracking live usage and conversation totals for one run. */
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
    // DA-06: what this conversation spent in its earlier runs, taken once. This run's own
    // usage starts at zero and grows, so the two together are the session's total. DA-07
    // keeps the input/output split too, so the total can be priced.
    const earlier = storage.runs
      .list(userId, { conversationId, limit: COST_RUNS })
      .reduce(
        (acc, r) => {
          const c = costOf(r.usage);
          return {
            inputTokens: acc.inputTokens + c.inputTokens,
            outputTokens: acc.outputTokens + c.outputTokens,
            cachedInputTokens:
              acc.cachedInputTokens + (r.usage?.cachedInputTokens ?? 0),
          };
        },
        { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      );
    const earlierTokens = earlier.inputTokens + earlier.outputTokens;
    const delegated = inheritedSpend !== undefined;

    const spend: SpendHandle = inheritedSpend ?? {
      parent: (): number => sessionTokens(),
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
      pricedFor(model) {
        return { model, session: sessionUsage() };
      },
      checkBudget() {
        if (sessionBudget > 0 && sessionTokens() >= sessionBudget) {
          return budgetExhausted(sessionBudget);
        }
        return null;
      },
    };
  }

  return {
    sessionBudget,
    costMoney,
    noteCost,
    createRunTracker,
  };
}

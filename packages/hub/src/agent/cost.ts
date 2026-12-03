/**
 * What a session costs (DA-06).
 *
 * Tokens are the base, because that is what a provider reports; money is added on top when
 * the operator prices the model (DA-07, `prices.ts`), and a model with no price reports
 * tokens only. A "session" is a conversation, so the figure adds up a conversation's runs,
 * not just the one being answered.
 *
 * Three numbers, all in one place so the loop has nothing to do but add:
 *
 * - **per run**: what this run spent (already stored on the `Run`, H-05);
 * - **per session**: what the conversation spent before it, plus this run's live usage,
 *   which is what a budget is checked against before every model turn;
 * - **the budget**: an operator's cap on a conversation, off unless set.
 */

import type { Usage } from "@bokybot/protocol";
import { formatMoney, type RunMoney } from "./prices.ts";

/** Runs of one conversation the session total and its note count. */
export const COST_RUNS = 1000;

/**
 * DA-07: what a priced run said in money, for its note. `session` is the conversation
 * priced at *this* run's model — its earlier runs may have used another model, and a run
 * does not record which, so the note marks it approximate (`~`). `budget` is the dollar
 * equivalent of the token budget at the same blended rate, when there is one to derive.
 */
export interface CostMoney {
  run: RunMoney;
  session: RunMoney;
  budget?: number;
}

export interface RunCost {
  inputTokens: number;
  outputTokens: number;
  /** Everything above, added up: the number a budget is checked against. */
  total: number;
}

/**
 * A run's usage as one figure. Missing, partial or absurd usage counts as zero. Reasoning
 * tokens are left out: the loop never records them, and a provider that reports them
 * counts them inside its output tokens already.
 */
export function costOf(usage: Usage | undefined): RunCost {
  const inputTokens = count(usage?.inputTokens);
  const outputTokens = count(usage?.outputTokens);
  return { inputTokens, outputTokens, total: inputTokens + outputTokens };
}

/** Tokens in one usage record. A negative or fractional figure is not one: zero. */
function count(value: number | undefined): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : 0;
}

/**
 * The note that closes a run's trace: what the run spent, and what its conversation has
 * spent across its runs. Readable at a glance, and no figure a reader has to double-check
 * against the budget. DA-07: with a price for the run's model, tokens are joined by money;
 * without one, the note is tokens only, never a guessed price.
 */
export function costNote(
  run: RunCost,
  sessionTotal: number,
  budget: number,
  money?: CostMoney,
): string {
  const runPart = `${run.inputTokens} in / ${run.outputTokens} out${
    money ? ` (${formatMoney(money.run.total)})` : ""
  }`;
  const session =
    budget > 0
      ? `this conversation ${sessionTotal} of its ${budget} tokens`
      : `this conversation ${sessionTotal} tokens`;
  const sessionPart = money
    ? money.budget !== undefined
      ? `${session} (${formatMoney(money.session.total)} of ~${formatMoney(money.budget)})`
      : `${session} (${formatMoney(money.session.total)})`
    : session;
  return `cost: this run ${runPart}; ${sessionPart}`;
}

/** Why a conversation past its budget stopped, told to the model and written in the trace. */
export function budgetExhausted(budget: number): {
  code: string;
  message: string;
} {
  return {
    code: "budget_exhausted",
    message: `this conversation has used its ${budget}-token budget; start a new conversation, or raise the Hub's session budget`,
  };
}

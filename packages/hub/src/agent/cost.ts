/** Token cost formatting and budget exhaustion helpers (DA-06, DA-07). */
import type { Usage } from "@bokybot/protocol";
import { formatMoney, type RunMoney } from "./prices.ts";

export const COST_RUNS = 1000;

export interface CostMoney {
  run: RunMoney;
  session: RunMoney;
  budget?: number;
}

export interface RunCost {
  inputTokens: number;
  outputTokens: number;
  total: number;
}

const positiveInt = (v: number | undefined): number =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0;

export function costOf(usage: Usage | undefined): RunCost {
  const inputTokens = positiveInt(usage?.inputTokens);
  const outputTokens = positiveInt(usage?.outputTokens);
  return { inputTokens, outputTokens, total: inputTokens + outputTokens };
}

function cleanModelLabel(model: string): string {
  let out = "";
  for (let i = 0; i < model.length; i++) {
    const c = model.charCodeAt(i);
    out += c <= 0x1f || c === 0x7f ? " " : model[i];
  }
  return out.replace(/\s+/g, " ").trim() || "unknown";
}

export function costNote(
  run: RunCost,
  sessionTotal: number,
  budget: number,
  money?: CostMoney,
  computerUse?: Usage["computerUse"],
): string {
  const runPart = `${run.inputTokens} in / ${run.outputTokens} out${money ? ` (${formatMoney(money.run.total)})` : ""}`;
  const session =
    budget > 0
      ? `this conversation ${sessionTotal} of its ${budget} tokens`
      : `this conversation ${sessionTotal} tokens`;
  const sessionPart = money
    ? money.budget !== undefined
      ? `${session} (${formatMoney(money.session.total)} of ~${formatMoney(money.budget)})`
      : `${session} (${formatMoney(money.session.total)})`
    : session;
  const cuPart =
    computerUse && positiveInt(computerUse.calls) > 0
      ? `; computer use: ${positiveInt(computerUse.calls)} calls, ${positiveInt(computerUse.inputTokens)} in / ${positiveInt(computerUse.outputTokens)} out (${formatMoney(computerUse.costUsd ?? 0)}) on ${cleanModelLabel(computerUse.model)}`
      : "";
  return `cost: this run ${runPart}; ${sessionPart}${cuPart}`;
}

export const budgetExhausted = (budget: number) => ({
  code: "budget_exhausted",
  message: `this conversation has used its ${budget}-token budget; start a new conversation, or raise the Hub's session budget`,
});

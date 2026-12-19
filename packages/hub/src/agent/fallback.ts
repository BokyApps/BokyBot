/**
 * Pre-output model fallback within a run (F2).
 * Never switches on `bad_key`, after any output event, or from `:free` to paid.
 */

import type { ReasoningEffort } from "@bokybot/protocol";
import {
  isFreeModel,
  type LlmEvent,
  type LlmProvider,
  type LlmRequest,
} from "../providers/index.ts";
import type { ResolvedModel } from "./runs/types.ts";

export const MAX_FALLBACKS = 2;
const HTTP_5XX_RE = /HTTP (5\d\d)\b/;

export function fallbackReason(
  event: Extract<LlmEvent, { type: "error" }>,
): string | null {
  if (event.code === "rate_limited") return "rate limited (429)";
  if (event.code === "timeout") return "timed out";
  if (event.code === "provider_error") return "unavailable (provider error)";
  if (event.code === "http_error") {
    const status = HTTP_5XX_RE.exec(event.message)?.[1];
    return status ? `unavailable (${status})` : null;
  }
  return null;
}

export function withFallback(
  primary: ResolvedModel,
  candidates: () => readonly ResolvedModel[],
  onSwitch: (
    from: string,
    reason: string,
    to: string,
    answered: boolean,
  ) => void,
  mayUse: (to: ResolvedModel) => Promise<boolean> = async () => true,
  identity?: (model: ResolvedModel) => string,
): LlmProvider & {
  readonly model: string;
  readonly reasoningEffort: ReasoningEffort | undefined;
  /** OB-92: exact model that emitted `event` (safe across concurrent subagents). */
  modelOf(event: LlmEvent): string | undefined;
} {
  let current = primary;
  const emittedBy = new WeakMap<LlmEvent, string>();
  let used = 0;
  let pending: ResolvedModel[] | undefined;
  const next = (): ResolvedModel | undefined => {
    pending ??= candidates().filter(
      (c) =>
        c.model !== primary.model &&
        (!isFreeModel(primary.model) || isFreeModel(c.model)),
    );
    return pending.shift();
  };

  async function* run(request: LlmRequest): AsyncGenerator<LlmEvent> {
    const hops: { from: string; reason: string; to: string }[] = [];
    const report = (answered: boolean) => {
      for (const hop of hops.splice(0)) {
        onSwitch(
          hop.from,
          hop.reason,
          answered ? current.model : hop.to,
          answered,
        );
      }
    };
    const {
      temperature: _t,
      thinkingBudget: _b,
      reasoningEffort: _e,
      ...rest
    } = request;
    for (;;) {
      let output = false;
      let failed: Extract<LlmEvent, { type: "error" }> | undefined;
      const answering = current;
      const first = request.messages[0];
      const messages =
        identity && first?.role === "system"
          ? [
              {
                ...first,
                content: `${first.content}\n\n${identity(answering)}`,
              },
              ...request.messages.slice(1),
            ]
          : request.messages;
      for await (const event of answering.llm.stream({
        ...rest,
        model: answering.model,
        messages,
        ...(answering.reasoningEffort !== undefined
          ? { reasoningEffort: answering.reasoningEffort }
          : {}),
        ...(answering.temperature !== undefined
          ? { temperature: answering.temperature }
          : {}),
        ...(answering.thinkingBudget !== undefined
          ? { thinkingBudget: answering.thinkingBudget }
          : {}),
      })) {
        if (event.type === "error" && !output) {
          failed = event;
          break;
        }
        if (event.type !== "done" && event.type !== "error") output = true;
        if (output || event.type === "done") report(true);
        const out = event.type === "tool_call" ? { ...event } : event;
        emittedBy.set(out, answering.model);
        yield out;
        if (event.type === "done" || event.type === "error") return;
      }
      if (!failed) {
        report(false);
        return;
      }
      const reason = fallbackReason(failed);
      let to =
        reason && used < MAX_FALLBACKS && !request.signal?.aborted
          ? next()
          : undefined;
      while (to) {
        if (request.signal?.aborted) {
          report(false);
          return;
        }
        const allowed = await mayUse(to);
        if (request.signal?.aborted) {
          report(false);
          return;
        }
        if (allowed) break;
        to = next();
      }
      if (!reason || !to) {
        report(false);
        yield current !== primary
          ? { ...failed, message: `${current.model}: ${failed.message}` }
          : failed;
        return;
      }
      used++;
      hops.push({ from: current.model, reason, to: to.model });
      current = to;
    }
  }

  return {
    get model() {
      return current.model;
    },
    get reasoningEffort() {
      return current.reasoningEffort;
    },
    stream: (request) => run(request),
    modelOf: (event) => emittedBy.get(event),
  };
}

/**
 * Model fallback within one run (F2): when a model call fails with a rate limit, a 5xx, a
 * timeout or a generic provider error *before anything was streamed*, the run retries the
 * same request on another configured model instead of failing.
 *
 * - Never on `bad_key` (401/403): another model on the same key fails the same way, and a
 *   key problem must reach the user, not be hidden by a quieter model.
 * - Never after output (any event but `done`/`error`, reasoning included): the run has
 *   already taken it in, and switching mid-answer would fork the transcript (H-43's rule).
 * - Never from a `:free` model to a paid one: the user chose not to spend on this bot.
 * - At most `MAX_FALLBACKS` per run, and the switch sticks for the rest of the run, so a
 *   rate-limited model is not asked again on the next turn.
 * - Each model is sent its own temperature and thinking budget, never the primary's: a
 *   setting tuned for one model can be refused by another, turning a 429 into a 400.
 * - A model `mayUse` refuses is skipped (a bot deleted mid-run, say).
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

/** Why a pre-output failure may move to another model, or null when it may not. */
export function fallbackReason(
  event: Extract<LlmEvent, { type: "error" }>,
): string | null {
  switch (event.code) {
    case "rate_limited":
      return "rate limited (429)";
    case "timeout":
      return "timed out";
    case "provider_error":
      return "unavailable (provider error)";
    case "http_error": {
      // The adapters put the status in the message only (`statusCode` maps 5xx here).
      const status = /HTTP (5\d\d)\b/.exec(event.message)?.[1];
      return status ? `unavailable (${status})` : null;
    }
    default:
      return null;
  }
}

/**
 * The run's model with fallback: `stream()` keeps the `LlmProvider` contract, and `model`
 * names whichever model is answering now (for the trace and the cost note).
 */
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
  /**
   * OB-92 (Sol's final review of #556): the model that emitted `event`, an event this
   * wrapper yielded. `model` is shared by every request of the run, its parallel
   * subagents' too, so it may name another model by the time a call is handled.
   */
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
    // Hops taken for this request, reported once a model answers (or the last one fails),
    // so the trace never says "answered with" a model that did not.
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
    for (;;) {
      let output = false;
      let failed: Extract<LlmEvent, { type: "error" }> | undefined;
      const {
        temperature: _t,
        thinkingBudget: _b,
        reasoningEffort: _e,
        ...rest
      } = request;
      // This attempt's model, fixed: a parallel request's switch moves `current`, not it.
      const answering = current;
      for await (const event of answering.llm.stream({
        ...rest,
        model: answering.model,
        // D-09: refresh on every attempt, including fallbacks, tool turns and subagents.
        messages: identity
          ? request.messages.map((message, i) =>
              i === 0 && message.role === "system"
                ? {
                    ...message,
                    content: `${message.content}\n\n${identity(answering)}`,
                  }
                : message,
            )
          : request.messages,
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
        // Before the terminal event is yielded: the caller stops pulling once it has it.
        if (output || event.type === "done") report(true);
        // A tool call is copied, so a provider that reuses an event object (a scripted
        // mock) can't have one model's call read as another's.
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
        // After a switch, say which model failed: a bare 401 from the second provider's key
        // would read as the first one's.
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
    /** DF-12: the effort sent to whichever model is answering now. */
    get reasoningEffort() {
      return current.reasoningEffort;
    },
    stream: (request) => run(request),
    modelOf: (event) => emittedBy.get(event),
  };
}

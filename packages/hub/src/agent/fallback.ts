/**
 * Pre-output model fallback within a run (F2).
 * Never switches on `bad_key`, after any output event, or from `:free` to paid.
 */

import type { ReasoningEffort } from "@bokybot/protocol";
import {
  isFreeModel,
  type LlmEvent,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  supportsAudioClip,
} from "../providers/index.ts";
import type { ResolvedModel } from "./runs/types.ts";

/**
 * Strips provider-specific reasoning payloads and opaque tool-call metadata
 * whenever messages are sent to a different provider, protocol, or model.
 */
export function stripIncompatibleReasoning(
  messages: readonly LlmMessage[],
  target: Pick<ResolvedModel, "providerId" | "model" | "protocol">,
): LlmMessage[] {
  const targetProtocol = target.protocol ?? "chat";
  return messages.map((m) => {
    if (m.role !== "assistant") return m;
    const origin = m.reasoning?.origin;
    const compatible =
      origin === undefined
        ? m.reasoning !== undefined && targetProtocol === "chat"
        : origin.protocol === targetProtocol &&
          origin.model === target.model &&
          (origin.providerId === undefined ||
            target.providerId === undefined ||
            origin.providerId === target.providerId);
    const hasExtraOnCall = m.toolCalls?.some(
      (c) => c.extraContent !== undefined,
    );
    if (compatible && !hasExtraOnCall) return m;
    if (compatible && hasExtraOnCall) return m;
    const { reasoning: _drop, ...rest } = m;
    if (!hasExtraOnCall) return rest;
    const cleanCalls = m.toolCalls?.map((c) => {
      if (!c.extraContent) return c;
      const { extraContent: _dropExtra, ...cleanCall } = c;
      return cleanCall;
    });
    return cleanCalls !== undefined ? { ...rest, toolCalls: cleanCalls } : rest;
  });
}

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

function sameCandidate(a: ResolvedModel, b: ResolvedModel): boolean {
  if (a.model !== b.model) return false;
  if (a.providerId !== undefined || b.providerId !== undefined) {
    return a.providerId === b.providerId;
  }
  return a.llm === b.llm;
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
  prepareForCandidate?: (
    candidate: ResolvedModel,
    request: LlmRequest,
  ) => Promise<LlmRequest> | LlmRequest,
): LlmProvider & {
  readonly model: string;
  readonly currentModel: ResolvedModel;
  readonly reasoningEffort: ReasoningEffort | undefined;
  /** OB-92: exact model that emitted `event` (safe across concurrent subagents). */
  modelOf(event: LlmEvent): string | undefined;
} {
  let current = primary;
  const emittedBy = new WeakMap<LlmEvent, string>();
  let used = 0;
  let pending: Array<{ candidate: ResolvedModel; order: number }> | undefined;
  let lastSortedHasAudio: boolean | undefined;
  const next = (hasAudio: boolean): ResolvedModel | undefined => {
    if (!pending) {
      const seen: ResolvedModel[] = [primary];
      const eligible: Array<{ candidate: ResolvedModel; order: number }> = [];
      let order = 0;
      for (const c of candidates()) {
        if (isFreeModel(primary.model) && !isFreeModel(c.model)) continue;
        if (seen.some((prev) => sameCandidate(prev, c))) continue;
        seen.push(c);
        eligible.push({ candidate: c, order: order++ });
      }
      pending = eligible;
      lastSortedHasAudio = undefined;
    }
    if (lastSortedHasAudio !== hasAudio) {
      if (hasAudio) {
        pending.sort(
          (a, b) =>
            Number(b.candidate.audioInput?.supported === true) -
              Number(a.candidate.audioInput?.supported === true) ||
            a.order - b.order,
        );
      } else {
        pending.sort((a, b) => a.order - b.order);
      }
      lastSortedHasAudio = hasAudio;
    }
    return pending.shift()?.candidate;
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
      const baseMessages =
        identity && first?.role === "system"
          ? [
              {
                ...first,
                content: `${first.content}\n\n${identity(answering)}`,
              },
              ...request.messages.slice(1),
            ]
          : request.messages;
      // Never forward foreign provider reasoning/opaque blocks or unsupported inline audio bytes on switch.
      const reasonCleaned = stripIncompatibleReasoning(baseMessages, answering);
      const audioCleaned =
        answering !== primary &&
        reasonCleaned.some((m) => m.role === "user" && m.audio?.length)
          ? reasonCleaned.map((m) => {
              if (m.role !== "user" || !m.audio?.length) return m;
              const kept = m.audio.filter((clip) =>
                supportsAudioClip(
                  answering.audioInput,
                  clip.mediaType,
                  clip.data.byteLength,
                ),
              );
              if (kept.length === m.audio.length) return m;
              const dropped = m.audio.length - kept.length;
              const { audio: _drop, ...withoutAudio } = m;
              const note = `[Note: ${dropped} attached audio clip(s) could not be sent natively to fallback model ${answering.model}.]`;
              return {
                ...withoutAudio,
                content: withoutAudio.content
                  ? `${withoutAudio.content}\n${note}`
                  : note,
                ...(kept.length > 0 ? { audio: kept } : {}),
              };
            })
          : reasonCleaned;
      const baseReq: LlmRequest = {
        ...rest,
        model: answering.model,
        messages: audioCleaned,
        ...(answering.reasoningEffort !== undefined
          ? { reasoningEffort: answering.reasoningEffort }
          : {}),
        ...(answering.temperature !== undefined
          ? { temperature: answering.temperature }
          : {}),
        ...(answering.thinkingBudget !== undefined
          ? { thinkingBudget: answering.thinkingBudget }
          : {}),
      };
      const preparedReq = prepareForCandidate
        ? await prepareForCandidate(answering, baseReq)
        : baseReq;
      for await (const event of answering.llm.stream(preparedReq)) {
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
      const hasAudio = request.messages.some(
        (m) => m.role === "user" && (m.audio?.length ?? 0) > 0,
      );
      const reason = fallbackReason(failed);
      let to =
        reason && used < MAX_FALLBACKS && !request.signal?.aborted
          ? next(hasAudio)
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
        to = next(hasAudio);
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
    get currentModel() {
      return current;
    },
    get reasoningEffort() {
      return current.reasoningEffort;
    },
    stream: (request) => run(request),
    modelOf: (event) => emittedBy.get(event),
  };
}

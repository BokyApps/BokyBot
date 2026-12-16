import type { ResolvedModel } from "../agent/loop.ts";
import type { LlmEvent, LlmRequest } from "../providers/types.ts";
import type {
  HarnessJudgeResolver,
  JudgeCandidate,
  JudgeFailReason,
} from "./harness-judge.ts";

export const REFUSAL_PATTERN =
  /(permission-denied|I['’]m sorry,\s*I can['’]t help with that request|content[_ ]policy|content[_ ]filter(?:ing)?|safety[_ ]filter|usage[_ ]policy|invalid_prompt|"stop_reason"\s*:\s*"refusal")/i;

export type JudgeSource =
  | "approval-brain"
  | "boss-brain"
  | "boss-backup"
  | "requester"
  | "requester-backup"
  | "owner-harness"
  | "user-api";
export type JudgeSlot = { source: JudgeSource } & (
  | { kind: "harness"; candidate: JudgeCandidate }
  | {
      kind: "api";
      provider: string;
      model: string;
      resolve: () => ResolvedModel | null;
    }
);

interface ChainDeps {
  harness: Pick<HarnessJudgeResolver, "attempt" | "isCooled">;
  onAttempt?: (log: {
    source: JudgeSource;
    slot: string;
    result: "answer" | "failed" | "spoiled";
    reason?: string;
    exitCode?: number;
    ms: number;
  }) => void;
}

const accountFailures = new Set<JudgeFailReason>([
  "auth",
  "not-ready",
  "account-missing",
  "no-binary",
  "version",
  "refused",
  "cooldown",
]);

function key(slot: JudgeSlot): string {
  if (slot.kind === "api") return `api:${slot.provider}:${slot.model}`;
  const { id, accountId, model } = slot.candidate;
  return `h:${id}:${accountId}:${model}`;
}

/** One judgement, one deadline. Only an infrastructure failure before an answer
 * can hand the same request to another brain (Sol #512). */
export function judgeChain(
  slots: readonly JudgeSlot[],
  deps: ChainDeps,
): ResolvedModel | null {
  const unique = new Map<string, JudgeSlot>();
  for (const slot of slots)
    if (!unique.has(key(slot))) unique.set(key(slot), slot);
  const first = slots[0];
  if (!first) return null;
  return {
    model: first.kind === "api" ? first.model : first.candidate.model,
    llm: {
      async *stream(request: LlmRequest): AsyncIterable<LlmEvent> {
        const signal = request.signal ?? AbortSignal.timeout(30_000);
        const skipped = new Set<string>();
        const cooled = (s: JudgeSlot) =>
          s.kind === "harness" &&
          deps.harness.isCooled(s.candidate.id, s.candidate.accountId);
        const ordered = [...unique.values()].sort(
          (a, b) => Number(cooled(a)) - Number(cooled(b)),
        );
        for (const slot of ordered) {
          if (signal.aborted) break;
          const tag = { source: slot.source, slot: key(slot) };
          if (slot.kind === "harness") {
            const { id, accountId } = slot.candidate;
            const account = `${id}:${accountId}`;
            if (skipped.has(account)) continue;
            const result = await deps.harness.attempt(
              slot.candidate,
              { ...request, signal },
              slot.source,
            );
            deps.onAttempt?.({
              ...tag,
              result: result.kind,
              ms: result.ms,
              ...(result.kind === "answer"
                ? {}
                : {
                    reason: result.reason,
                    ...(result.exitCode !== undefined
                      ? { exitCode: result.exitCode }
                      : {}),
                  }),
            });
            if (result.kind === "failed") {
              if (accountFailures.has(result.reason)) skipped.add(account);
              continue;
            }
            if (result.kind === "spoiled") {
              yield { type: "done", reason: "length" };
              return;
            }
            yield { type: "text", text: result.text };
            yield { type: "done", reason: "stop" };
            return;
          }
          const start = Date.now();
          let started = false;
          let apiSpoiled = false;
          let reason = "unavailable";
          try {
            const resolved = slot.resolve();
            if (!resolved) continue;
            reason = "empty";
            for await (const event of resolved.llm.stream({
              ...request,
              signal,
              model: resolved.model,
              ...(resolved.reasoningEffort
                ? { reasoningEffort: resolved.reasoningEffort }
                : {}),
            })) {
              if (event.type === "error") {
                if (
                  event.code === "refused" ||
                  REFUSAL_PATTERN.test(event.message)
                ) {
                  apiSpoiled = true;
                  reason = "content-refused";
                  yield { type: "done", reason: "length" };
                  return;
                }
                if (!started) {
                  reason = "error";
                  break;
                }
                apiSpoiled = true;
                reason = "error";
              }
              if (
                event.type === "reasoning" ||
                event.type === "text" ||
                event.type === "tool_call" ||
                event.type === "done"
              ) {
                started = true;
              }
              yield event;
            }
            if (started) return;
          } catch {
            reason = "error";
            if (started) {
              apiSpoiled = true;
              yield { type: "done", reason: "length" };
              return;
            }
          } finally {
            deps.onAttempt?.({
              ...tag,
              ms: Date.now() - start,
              ...(apiSpoiled
                ? { result: "spoiled" as const, reason }
                : started
                  ? { result: "answer" as const }
                  : { result: "failed" as const, reason }),
            });
          }
        }
        yield {
          type: "error",
          message: "No eligible Approval brain answered.",
        };
      },
    },
  };
}

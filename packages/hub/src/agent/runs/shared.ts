/** Shared run helpers: sanitization, trace/reasoning writers, reply streamer, abort racing, and run finishing. */

import {
  type Bot,
  type BotId,
  type ConversationId,
  ErrorCode,
  type ErrorInfo,
  LIMITS,
  MAX_MESSAGE_DESKTOPS,
  newId,
  RpcError,
  type Run,
  type RunId,
  type TraceStep,
  type TraceStepId,
  type Usage,
  type UserId,
} from "@bokybot/protocol";
import { type Logger, scrubDeep } from "../../log.ts";
import type { HoldContext, Quarantine } from "../../quarantine/index.ts";
import { mergeMonotonicUsage } from "../../runtimes/antigravity-transcript.ts";
import type { Storage } from "../../storage/index.ts";
import type { Emit, EventStream } from "../../stream/index.ts";
import { clipForModel } from "../context.ts";
import type { CostAccounting } from "../cost/tracker.ts";
import { COST_RUNS, costOf } from "../cost.ts";
import type { AuditBase, StepInput } from "../dispatch/pipeline.ts";
import { type FencedToolContent, fenceForModel } from "../dispatch/tainted.ts";
import type { TurnState } from "../dispatch/turn-state.ts";
import { clip, errorName } from "../dispatch/util.ts";
import { cleanUntrusted, safeErrorCode } from "../untrusted.ts";
import type { Delegation, FinishRunFn } from "./types.ts";

export const TRACE_TEXT = LIMITS.traceText;
export const MESSAGE_TEXT = LIMITS.messageText;
export const ERROR_MESSAGE_MAX = 4000;

export const HUB_RESTART_ERROR_CODE = "hub_restart";
export const HUB_RESTART_ERROR: ErrorInfo = {
  code: HUB_RESTART_ERROR_CODE,
  message: "interrupted by hub restart",
};
/** Crash-safety marker written before explicit Stop aborts a run; cleared on clean cancel finish. */
export const USER_STOPPED_ERROR_CODE = "user_stopped";
export const USER_STOPPED_ERROR: ErrorInfo = {
  code: USER_STOPPED_ERROR_CODE,
  message: "stopped by user",
};
export const ABORT_REASON_EXPLICIT = "explicit_stop";
export const ABORT_REASON_SHUTDOWN = "hub_shutdown";

/** SV-04..SV-07: Hub tools offered to every conversation run (never routines, SEC-33). */
export const ALWAYS_OFFERED_TOOLS: ReadonlySet<string> = new Set([
  "secret_request",
  "secret_http_request",
  "vault_list",
  "vault_sign_in",
  "vault_fill_totp",
  "vault_passkey_register",
  "vault_passkey_sign_in",
  "vault_fill_card",
  "vault_ssh",
  "remind_user",
]);

export const SILENT_TOKEN = "[[SILENT]]";

const SILENT_PATTERN =
  /^(?:\[\[SILENT\]\]|\[SILENT\]|SILENT|NO_NOTIFICATION)\.?$/i;
const WS_RE = /\s+/g;
const SQLITE_BUSY_CODE_RE = /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/;
const SQLITE_BUSY_MSG_RE =
  /\b(?:database (?:is|table is) locked|SQLITE_BUSY|SQLITE_LOCKED)\b/i;

export function isSilentReply(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === "" || SILENT_PATTERN.test(trimmed);
}

export const notFound = (): RpcError =>
  new RpcError(ErrorCode.NotFound, "not found");

export function intersectDevices(
  a: Bot["allowedDevices"],
  b: Bot["allowedDevices"],
): Bot["allowedDevices"] {
  if (a === "all") return b;
  if (b === "all") return a;
  return a.filter((d) => b.includes(d));
}

export function titleFrom(text: string): string {
  return clip(text.replace(WS_RE, " ").trim(), 60);
}

export function statusFromRun(
  status: Run["status"],
): "ok" | "error" | "cancelled" {
  return status === "succeeded"
    ? "ok"
    : status === "cancelled"
      ? "cancelled"
      : "error";
}

/** Races an AbortSignal with a deterministically disposable listener (no listener leaks). */
export function raceAbort(signal: AbortSignal): {
  aborted: Promise<"aborted">;
  dispose: () => void;
} {
  if (signal.aborted) {
    return { aborted: Promise.resolve("aborted"), dispose: () => {} };
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return {
    aborted,
    dispose: () => {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
        onAbort = undefined;
      }
    },
  };
}

/** Resolves a bot by id or unambiguous display name (never guesses namesakes). */
export function resolveTargetBot<T extends Pick<Bot, "id" | "name" | "userId">>(
  candidates: readonly T[],
  wanted: string,
  userId: UserId,
  opts: { preferOwn?: boolean; caseInsensitive?: boolean } = {},
): { target: T } | { ambiguous: boolean } {
  const byId = candidates.find((b) => b.id === wanted);
  if (byId) return { target: byId };
  const match = opts.caseInsensitive
    ? (b: T) => b.name.toLowerCase() === wanted.toLowerCase()
    : (b: T) => b.name === wanted;
  const own = opts.preferOwn
    ? candidates.filter((b) => b.userId === userId && match(b))
    : [];
  const byName = own.length > 0 ? own : candidates.filter(match);
  if (byName.length === 1 && byName[0]) return { target: byName[0] };
  return { ambiguous: byName.length > 1 };
}

/** Shared silent/hold/clip/delegation/finish epilogue for API and harness drivers. */
export function finalizeRunAnswer(params: {
  rawAnswer: string;
  userId: UserId;
  bot: Bot;
  run: Run;
  delegation: Delegation | undefined;
  held: (text: string, found: HoldContext) => string;
  foundIn: (
    source: HoldContext["source"],
    more?: { ownerId?: UserId; exposed?: boolean },
  ) => HoldContext;
  state: TurnState;
  maxAttachments: number;
  finishOk: (answer?: {
    text: string;
    conversationId: ConversationId;
    attachments?: Run["status"] extends string
      ? TurnState["attachments"]
      : never;
    desktops?: Run["status"] extends string ? TurnState["desktops"] : never;
  }) => Run;
  sliceFromEnd?: boolean;
}): Run {
  const {
    rawAnswer,
    run,
    delegation,
    held,
    foundIn,
    state,
    maxAttachments,
    finishOk,
    sliceFromEnd = false,
  } = params;
  if (
    !delegation &&
    (run.trigger === "proactive" || run.trigger === "routine") &&
    isSilentReply(rawAnswer)
  ) {
    return finishOk();
  }
  const finalText = clip(
    held(rawAnswer, foundIn({ kind: "message" }, { exposed: true })),
    MESSAGE_TEXT,
  );
  if (delegation) {
    delegation.report = finalText;
    return finishOk();
  }
  const attachments = sliceFromEnd
    ? state.attachments.slice(-maxAttachments)
    : state.attachments.slice(0, maxAttachments);
  const desktops = state.desktops.slice(0, MAX_MESSAGE_DESKTOPS);
  return finishOk({
    text: finalText,
    conversationId: run.conversationId,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(desktops.length > 0 ? { desktops } : {}),
  });
}

export function isTransientSqliteBusyError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  return (
    (typeof code === "string" && SQLITE_BUSY_CODE_RE.test(code)) ||
    SQLITE_BUSY_MSG_RE.test(e.message)
  );
}

/** Buffers reasoning deltas and writes throttled `reasoning` trace steps. */
export function createReasoningFlusher(deps: {
  putStep: (step: StepInput) => TraceStep;
  state: TurnState;
  now: () => number;
  flushMs: number;
  onBusyError?: (e: unknown) => void;
}) {
  const { putStep, state, now, flushMs, onBusyError } = deps;
  let current:
    | {
        id: TraceStepId;
        index: number;
        text: string;
        startedAt: number;
        sent: number;
      }
    | undefined;

  return {
    append(chunk: string): void {
      current ??= {
        id: newId("traceStep"),
        index: state.nextStepIndex(),
        text: "",
        startedAt: now(),
        sent: 0,
      };
      current.text += chunk;
      this.flush(false);
    },
    flush(end: boolean): void {
      if (!current) return;
      if (!end && now() - current.sent < flushMs) return;
      current.sent = now();
      try {
        putStep({
          id: current.id,
          index: current.index,
          kind: "reasoning",
          text: clip(current.text, TRACE_TEXT),
          startedAt: current.startedAt,
          ...(end ? { endedAt: now() } : {}),
        });
        if (end) current = undefined;
      } catch (e) {
        if (!end && onBusyError && isTransientSqliteBusyError(e)) {
          onBusyError(e);
          return;
        }
        throw e;
      }
    },
  };
}

/** Opens/closes audit and trace steps for Hub-internal orchestration calls (handoff, child, delegate, order). */
export function beginTrackedToolCall(deps: {
  storage: Pick<Storage, "audit">;
  putStep: (step: StepInput) => TraceStep;
  state: TurnState;
  now: () => number;
  userId: UserId;
  auditBase: AuditBase;
  tool: string;
  args: Record<string, unknown>;
  toolOutputChars?: number;
}) {
  const { storage, putStep, state, now, userId, auditBase, tool, args } = deps;
  const callId = newId("toolCall");
  const auditId = storage.audit.open({
    ...auditBase,
    ts: now(),
    kind: "tool.call",
    callId,
  });
  const step = putStep({
    id: newId("traceStep"),
    index: state.nextStepIndex(),
    kind: "tool_call",
    callId,
    tool,
    args,
    risk: "read",
    startedAt: now(),
  });
  return {
    callId,
    finish(o: {
      status: "ok" | "error" | "cancelled";
      output: string;
      error?: ErrorInfo | undefined;
      source?: "model" | undefined;
      fenced?: FencedToolContent;
    }): FencedToolContent {
      storage.audit.close(userId, auditId, {
        status: o.status,
        closedAt: now(),
      });
      putStep({ ...step, endedAt: now() });
      putStep({
        id: newId("traceStep"),
        index: state.nextStepIndex(),
        kind: "tool_result",
        callId,
        status: o.status,
        output: o.output,
        truncated: false,
        ...(o.error ? { error: o.error } : {}),
        trust: "untrusted",
        ...(o.source ? { source: o.source } : {}),
        startedAt: now(),
        endedAt: now(),
      });
      if (o.fenced !== undefined) return o.fenced;
      const forModel = clipForModel(o.output, deps.toolOutputChars);
      return fenceForModel({
        source: o.source ?? "model",
        status: o.status,
        ...(o.error ? { error: o.error } : {}),
        truncated: forModel.length < o.output.length,
        output: forModel,
        fenceKey: `${step.runId}:${callId}`,
      });
    },
  };
}

export interface TextSanitizers {
  scrub: (text: string) => string;
  scrubFit: (cap?: number) => (text: string) => string;
  scrubStep: (step: StepInput) => StepInput;
  held: (text: string, found: HoldContext) => string;
  untrustedText: (text: string, found: HoldContext) => string;
  untrustedError: (e: ErrorInfo, found: HoldContext) => ErrorInfo;
}

export function createTextSanitizers(deps: {
  logger: Logger;
  quarantine: Pick<Quarantine, "hold"> | undefined;
}): TextSanitizers {
  const { logger, quarantine } = deps;
  const scrub = (text: string): string => logger.scrub(text);
  // Allow scrubbed output to grow up to its schema cap before clipping (SEC-23).
  const scrubFit =
    (cap = 0) =>
    (text: string): string => {
      const out = scrub(text);
      const max = Math.max(text.length, cap);
      return out.length > max ? out.slice(0, max) : out;
    };
  const scrubStep = (step: StepInput): StepInput => {
    const out = scrubDeep(step, scrubFit());
    if ("text" in step && "text" in out)
      out.text = scrubFit(LIMITS.traceText)(step.text);
    if ("output" in step && "output" in out)
      out.output = scrubFit(LIMITS.toolOutput)(step.output);
    return out;
  };
  const held = (text: string, found: HoldContext): string => {
    if (!quarantine) return scrub(text);
    try {
      return scrub(quarantine.hold(text, found));
    } catch (e) {
      logger.warn("a credential scan failed", { error: errorName(e) });
      return scrub(text);
    }
  };
  // Clean first so escape sequences cannot split credentials past redaction (SEC-21, INV-07, SEC-23).
  const untrustedText = (text: string, found: HoldContext): string =>
    held(cleanUntrusted(text), found);
  const untrustedError = (e: ErrorInfo, found: HoldContext): ErrorInfo => ({
    ...e,
    code: safeErrorCode(e.code),
    message: untrustedText(e.message, found),
  });
  return { scrub, scrubFit, scrubStep, held, untrustedText, untrustedError };
}

export function createRunTraceWriters(deps: {
  storage: Pick<Storage, "traceSteps">;
  stream: Pick<EventStream, "commit">;
  scrubStep: (step: StepInput) => StepInput;
  now: () => number;
  userId: UserId;
  runId: RunId;
  conversationId: ConversationId;
  state: TurnState;
}): {
  putStep: (step: StepInput) => TraceStep;
  note: (level: "info" | "warn" | "error", text: string) => TraceStep;
} {
  const {
    storage,
    stream,
    scrubStep,
    now,
    userId,
    runId,
    conversationId,
    state,
  } = deps;
  const putStep = (step: StepInput): TraceStep =>
    stream.commit((emit: Emit) => {
      const stored = storage.traceSteps.put(userId, {
        ...scrubStep(step),
        runId,
        conversationId,
      } as Parameters<typeof storage.traceSteps.put>[1]);
      emit(userId, { type: "trace.step", data: { step: stored } });
      return stored;
    });
  const note = (level: "info" | "warn" | "error", text: string): TraceStep =>
    putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "note",
      level,
      text: clip(text, TRACE_TEXT),
      startedAt: now(),
      endedAt: now(),
    });
  return { putStep, note };
}

export interface ReplyStreamer {
  append(delta: string): void;
  reset(): void;
  flush(): void;
}

const DEFAULT_REPLY_FLUSH_MS = 80;

/** Live-only throttled `run.text` streamer; scrubs every byte through `scrub(cleanUntrusted(...))`. */
export function createReplyStreamer(deps: {
  stream: Pick<EventStream, "emitLive">;
  scrub: (text: string) => string;
  now: () => number;
  userId: UserId;
  runId: RunId;
  conversationId: ConversationId;
  flushMs?: number;
}): ReplyStreamer {
  const {
    stream,
    scrub,
    now,
    userId,
    runId,
    conversationId,
    flushMs = DEFAULT_REPLY_FLUSH_MS,
  } = deps;
  let raw = "";
  let lastSentAt = 0;
  let lastSentText = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const emitNow = (text: string) => {
    clearTimer();
    const clean =
      text === "" ? "" : clip(scrub(cleanUntrusted(text)), MESSAGE_TEXT);
    if (clean !== "" && isSilentReply(clean)) return;
    if (clean === lastSentText) return;
    lastSentAt = now();
    lastSentText = clean;
    stream.emitLive?.(userId, {
      type: "run.text",
      data: { runId, conversationId, text: clean },
    });
  };

  return {
    append(delta) {
      if (!delta) return;
      raw += delta;
      const elapsed = now() - lastSentAt;
      if (lastSentAt === 0 || elapsed >= flushMs) {
        emitNow(raw);
        return;
      }
      if (timer === undefined) {
        timer = setTimeout(
          () => {
            timer = undefined;
            emitNow(raw);
          },
          Math.max(1, flushMs - elapsed),
        );
        timer.unref?.();
      }
    },
    reset() {
      clearTimer();
      raw = "";
      if (lastSentText !== "") emitNow("");
    },
    flush() {
      clearTimer();
      if (raw !== "") emitNow(raw);
    },
  };
}

export function createRunFinisher(deps: {
  storage: Pick<Storage, "runs" | "messages" | "conversations"> &
    Partial<Pick<Storage, "telemetry">>;
  stream: Pick<EventStream, "commit">;
  now: () => number;
  scrubFit: (cap?: number) => (text: string) => string;
  cost: CostAccounting;
  orderedBy: Map<RunId, { botId: BotId; name: string }>;
  isShutdownInterrupt?: (runId: RunId, parentRunId?: RunId) => boolean;
}): FinishRunFn {
  const {
    storage,
    stream,
    now,
    scrubFit,
    cost,
    orderedBy,
    isShutdownInterrupt,
  } = deps;
  return function finish(
    userId,
    runId,
    status,
    error,
    usage: Usage | undefined,
    answer,
    sessionTotal,
    priced,
  ): Run {
    const hasMainCost =
      usage !== undefined &&
      sessionTotal !== undefined &&
      costOf(usage).total > 0;
    const hasCuCost = (usage?.computerUse?.calls ?? 0) > 0;
    if (usage && (hasMainCost || hasCuCost)) {
      let effectiveSessionTotal = sessionTotal;
      if (effectiveSessionTotal === undefined) {
        const current = storage.runs.get(userId, runId);
        effectiveSessionTotal = current
          ? storage.runs
              .list(userId, {
                conversationId: current.conversationId,
                limit: COST_RUNS,
              })
              .reduce(
                (sum, r) => sum + (r.id === runId ? 0 : costOf(r.usage).total),
                0,
              ) + costOf(usage).total
          : costOf(usage).total;
      }
      cost.noteCost(userId, runId, usage, effectiveSessionTotal, priced);
    }
    return stream.commit((emit) => {
      const current = storage.runs.get(userId, runId);
      if (!current) throw new Error("run vanished");
      if (
        current.status === "succeeded" ||
        current.status === "failed" ||
        current.status === "cancelled"
      ) {
        return current;
      }
      const endError =
        status === "cancelled" &&
        !error &&
        current.error?.code !== USER_STOPPED_ERROR_CODE &&
        isShutdownInterrupt?.(runId, current.parentRunId)
          ? HUB_RESTART_ERROR
          : error;
      const clearStopMarker =
        endError === undefined &&
        current.error?.code === USER_STOPPED_ERROR_CODE;
      if (answer) {
        const answerAt = now();
        const requester = orderedBy.get(runId);
        const message = storage.messages.create(userId, {
          id: newId("message"),
          conversationId: answer.conversationId,
          role: "assistant",
          text: answer.text,
          final: true,
          runId,
          ...(answer.attachments?.length
            ? { attachments: answer.attachments }
            : {}),
          ...(answer.desktops?.length ? { desktops: answer.desktops } : {}),
          ...(requester ? { requestedBy: requester } : {}),
          createdAt: answerAt,
        });
        emit(userId, { type: "message.created", data: { message } });
        if (current.trigger === "proactive") {
          const touched = storage.conversations.update(
            userId,
            answer.conversationId,
            {
              updatedAt: answerAt,
            },
          );
          if (touched) {
            emit(userId, {
              type: "conversation.updated",
              data: { conversation: touched },
            });
          }
        }
      }
      const finishedAt = now();
      const finalUsage = mergeMonotonicUsage(current.usage, usage);
      const ended = storage.runs.update(userId, runId, {
        status,
        finishedAt,
        ...(endError
          ? {
              error: {
                ...endError,
                message: scrubFit(ERROR_MESSAGE_MAX)(endError.message),
              },
            }
          : clearStopMarker
            ? { error: null }
            : {}),
        ...(finalUsage ? { usage: finalUsage } : {}),
        waiting: null,
      });
      if (!ended) throw new Error("run vanished");
      try {
        const answeringBrainId = ended.brain
          ? ended.brain.kind === "api"
            ? ended.brain.providerId
              ? `api:${ended.brain.providerId}`
              : undefined
            : `harness:${ended.brain.runtimeId}:${ended.brain.accountId}`
          : ended.model
            ? `api:${ended.model.providerId}`
            : undefined;
        const requestedModel = ended.brain?.model ?? ended.model?.model;
        storage.telemetry?.recordRunFinish({
          runId,
          userId,
          status: ended.status,
          errorCategory:
            ended.status === "succeeded"
              ? null
              : (ended.error?.code ?? ended.status),
          durationMs: Math.max(0, finishedAt - ended.startedAt),
          finishedAt,
          ...(answeringBrainId ? { brainId: answeringBrainId } : {}),
          ...(requestedModel ? { requestedModel } : {}),
          ...(ended.resolvedModel
            ? { resolvedModel: ended.resolvedModel }
            : {}),
          ...(ended.modelMismatch === true ? { modelMismatch: true } : {}),
        });
      } catch {
        // Best-effort run telemetry.
      }
      orderedBy.delete(runId);
      emit(userId, { type: "run.finished", data: { run: ended } });
      return ended;
    });
  };
}

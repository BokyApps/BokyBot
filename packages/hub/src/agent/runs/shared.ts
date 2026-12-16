/**
 * RF-11: Shared run helpers — text sanitization/quarantine, step/note writers,
 * run finishing, device intersection, and shared constants.
 */

import {
  type Bot,
  type BotId,
  type ConversationId,
  ErrorCode,
  type ErrorInfo,
  LIMITS,
  newId,
  RpcError,
  type Run,
  type RunId,
  type TraceStep,
  type UserId,
} from "@bokybot/protocol";
import { type Logger, scrubDeep } from "../../log.ts";
import type { HoldContext, Quarantine } from "../../quarantine/index.ts";
import type { Storage } from "../../storage/index.ts";
import type { Emit, EventStream } from "../../stream/index.ts";
import type { CostAccounting } from "../cost/tracker.ts";
import { costOf } from "../cost.ts";
import type { StepInput } from "../dispatch/pipeline.ts";
import type { TurnState } from "../dispatch/turn-state.ts";
import { clip, errorName } from "../dispatch/util.ts";
import { cleanUntrusted, safeErrorCode } from "../untrusted.ts";
import type { FinishRunFn } from "./types.ts";

export const TRACE_TEXT = LIMITS.traceText;
export const MESSAGE_TEXT = LIMITS.messageText;
/** `ErrorInfo.message`'s schema cap. */
export const ERROR_MESSAGE_MAX = 4000;

/**
 * The error code a run carries when a Hub shutdown or restart (not a person's or a bot's
 * Stop) ended it. Background task recovery resumes only runs that ended this way.
 */
export const HUB_RESTART_ERROR_CODE = "hub_restart";
/** The error a run ended by a Hub shutdown, restart or crash carries. */
export const HUB_RESTART_ERROR: ErrorInfo = {
  code: HUB_RESTART_ERROR_CODE,
  message: "interrupted by hub restart",
};
/**
 * Persisted on a non-terminal run right before an explicit Stop aborts it, so a crash
 * before the executor finishes cannot misclassify an acknowledged Stop as `hub_restart`.
 * Cleared back to `undefined` when the run finishes cleanly as `cancelled`.
 */
export const USER_STOPPED_ERROR_CODE = "user_stopped";
export const USER_STOPPED_ERROR: ErrorInfo = {
  code: USER_STOPPED_ERROR_CODE,
  message: "stopped by user",
};
/** Immutable AbortController reason recorded on first abort: explicit user/bot Stop. */
export const ABORT_REASON_EXPLICIT = "explicit_stop";
/** Immutable AbortController reason recorded on first abort: Hub shutdown/restart. */
export const ABORT_REASON_SHUTDOWN = "hub_shutdown";

/**
 * SV-04: Hub tools every conversation run is offered, whether or not the bot's own tool
 * list names them. Adding a secret is the user's own action on the card, and `vault_list`
 * shows only the metadata of the user's own items, so this widens no bot's reach; it is
 * why neither needs a per-bot tool-list migration any more. Conversation runs only: a
 * routine and its descendants keep the tools frozen at its creation (SEC-33), and a card
 * run keeps its fixed set (H-67). SV-06's `vault_sign_in` and `vault_fill_totp` join them: each
 * use asks a person every time and a routine is refused, and an item still names the bots
 * that may use it, so offering the tool to every bot lets a bot ask, never act alone.
 * SV-07's `vault_fill_card` is the same, one card per payment.
 */
export const ALWAYS_OFFERED_TOOLS: ReadonlySet<string> = new Set([
  "secret_request",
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
  const line = text.replace(/\s+/g, " ").trim();
  return clip(line, 60);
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
  // SEC-23: every registered secret in every spelling, and every well-known credential
  // shape, is scrubbed from what reaches the trace, the model, the chat and a run's error.
  const scrub = (text: string): string => logger.scrub(text);
  // `[redacted]` can be longer than what it replaced (an 8-character secret), and the trace
  // and error fields have schema caps. Scrubbed text may grow up to its field's cap, and is
  // clipped only past it, so real text is not cut off for nothing (SEC-23 review). A field
  // whose cap isn't known here keeps the old rule: scrubbing never lengthens it.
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
  /**
   * `text` after H-64's quarantine, then `scrub` for whatever the detector didn't hold. A
   * quarantine that fails falls back to `scrub` alone: fail closed, the text still loses
   * every credential shape SEC-23 knows.
   */
  const held = (text: string, found: HoldContext): string => {
    if (!quarantine) return scrub(text);
    try {
      return scrub(quarantine.hold(text, found));
    } catch (e) {
      logger.warn("a credential scan failed", { error: errorName(e) });
      return scrub(text);
    }
  };
  /**
   * Untrusted text a tool or subagent produced, as the trace and the model may see it:
   * cleaned first (SEC-21), so an escape sequence can't split a credential past the
   * redaction (#40 review L1); then `scrub` redacts an LLM proxy token (a bearer credential
   * a device printed beside a coding CLI, H-18 review M2), every known secret (INV-07) and
   * well-known key shapes (SEC-23).
   */
  const untrustedText = (text: string, found: HoldContext): string =>
    held(cleanUntrusted(text), found);
  /**
   * A tool's error message is its output too (#40 review L2), and so is its code (RF-10):
   * a node's `ErrorInfo.code` is any string of up to 64 characters, so the trace, which
   * clients show as the Hub's own vocabulary, keeps it only when it looks like a code.
   * The model's copy already went through the same check in `toolResultForModel`.
   */
  const untrustedError = (e: ErrorInfo, found: HoldContext): ErrorInfo => ({
    ...e,
    code: safeErrorCode(e.code),
    message: untrustedText(e.message, found),
  });

  return {
    scrub,
    scrubFit,
    scrubStep,
    held,
    untrustedText,
    untrustedError,
  };
}

/** Creates a `putStep` + `note` pair scoped to a single run. */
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

/** Live-only incremental reply streamer (never writes to SQLite). */
export interface ReplyStreamer {
  /** Appends a raw text delta from the model/runtime and schedules a throttled `run.text`. */
  append(delta: string): void;
  /** Clears buffered partial text (e.g. when text moves to narration before a tool call). */
  reset(): void;
  /** Flushes any un-emitted buffered text immediately and cancels pending timers. */
  flush(): void;
}

const DEFAULT_REPLY_FLUSH_MS = 80;

/**
 * Throttles live `run.text` deltas during an active run while scrubbing every byte through
 * `scrub(cleanUntrusted(...))` so secrets and control characters never leak mid-stream.
 */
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
    // Avoid flashing a raw [[SILENT]] marker before the run finishes silently.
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
      if (lastSentText !== "") {
        emitNow("");
      }
    },
    flush() {
      clearTimer();
      if (raw !== "") emitNow(raw);
    },
  };
}

/** Ends a run, unless it already ended, and returns its final state. */
export function createRunFinisher(deps: {
  storage: Pick<Storage, "runs" | "messages" | "conversations">;
  stream: Pick<EventStream, "commit">;
  now: () => number;
  scrubFit: (cap?: number) => (text: string) => string;
  cost: CostAccounting;
  orderedBy: Map<RunId, { botId: BotId; name: string }>;
  /**
   * True when a cancellation of `runId` comes from the Hub shutting down rather than an
   * explicit Stop. Such a run is stored with `HUB_RESTART_ERROR`, so it can be told apart
   * from a person's or a bot's Stop (which keeps no error) and its task resumed later.
   */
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
    usage,
    answer,
    sessionTotal,
    priced,
  ): Run {
    // A run that spent anything says what it cost, however it ended (DA-06).
    if (usage && sessionTotal !== undefined && costOf(usage).total > 0) {
      cost.noteCost(userId, runId, usage, sessionTotal, priced);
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
          ...(answer.attachments && answer.attachments.length > 0
            ? { attachments: answer.attachments }
            : {}),
          ...(requester ? { requestedBy: requester } : {}),
          createdAt: answerAt,
        });
        emit(userId, { type: "message.created", data: { message } });
        if (current.trigger === "proactive") {
          const touched = storage.conversations.update(
            userId,
            answer.conversationId,
            { updatedAt: answerAt },
          );
          if (touched) {
            emit(userId, {
              type: "conversation.updated",
              data: { conversation: touched },
            });
          }
        }
      }
      const ended = storage.runs.update(userId, runId, {
        status,
        finishedAt: now(),
        // A provider's error text can quote what it was sent (SEC-23).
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
        ...(usage ? { usage } : {}),
        waiting: null,
      });
      if (!ended) throw new Error("run vanished");
      orderedBy.delete(runId);
      emit(userId, { type: "run.finished", data: { run: ended } });
      return ended;
    });
  };
}

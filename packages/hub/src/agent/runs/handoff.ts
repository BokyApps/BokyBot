/**
 * RF-11: Group & specialist handoff strategy (H-51, DA-03, DF-64b).
 *
 * Manages queued group handoffs, participant validation, Hub-authored handoff notices,
 * and execution of the `handoff` tool with strict security invariants:
 * - Fixed Hub-authored acknowledgement with zero interpolation of `target.name`
 *   (which may belong to another user's shared bot).
 * - Taint, allowed devices, unattended flag, and remaining turn budget are inherited
 *   and never widened across the chain (INV-10, INV-16, T4.09).
 */

import {
  type Bot,
  type BotId,
  type ConversationId,
  ErrorCode,
  newId,
  RpcError,
  type Run,
  type RunId,
  type ToolCallId,
  type TraceStep,
  type UserId,
} from "@bokybot/protocol";
import type { Logger } from "../../log.ts";
import type { Storage } from "../../storage/index.ts";
import type { EventStream } from "../../stream/index.ts";
import type {
  AuditBase,
  StepInput,
  ToolExecutionPipeline,
} from "../dispatch/pipeline.ts";
import {
  type FencedToolContent,
  hubAuthored,
  refusal,
} from "../dispatch/tainted.ts";
import type { TurnState } from "../dispatch/turn-state.ts";
import { clip, errorName } from "../dispatch/util.ts";
import { HANDOFF_TOOL } from "../specialists.ts";
import type {
  AgentLoop,
  HandoffContext,
  QueuedHandoff,
  RunOrigin,
  SendParams,
} from "./types.ts";

/** Fixed Hub-authored acknowledgements (never interpolate `target.name`). */
export const HARNESS_HANDOFF_ACK =
  "The conversation will be handed to the requested bot when this turn ends. End it now with a short note to the user.";
export const API_HANDOFF_ACK =
  "The conversation is being handed to the requested bot.";

export interface HandoffCoordinatorDeps {
  storage: Pick<Storage, "conversations" | "messages" | "audit">;
  stream: Pick<EventStream, "commit">;
  logger: Logger;
  now: () => number;
  maxHandoffs: number;
}

export interface GroupHandoffParams {
  userId: UserId;
  runId: RunId;
  handoffDepth: number;
  stepBudget: number;
  allowedDevices: Bot["allowedDevices"];
  unattended: boolean;
  runtimeMode: boolean;
  peers: readonly Bot[];
  state: TurnState;
  pipeline: Pick<ToolExecutionPipeline, "refusedRow">;
  putStep: (step: StepInput) => TraceStep;
  note: (level: "info" | "warn" | "error", text: string) => TraceStep;
  args: Record<string, unknown>;
  auditBase: AuditBase;
}

export interface HandoffCoordinator {
  /** Whether a handoff is currently queued for `runId`. */
  hasQueued(runId: RunId): boolean;
  dropQueued(runId: RunId): void;
  /**
   * H-51: verifies that a handoff's target bot is actually a participant of the
   * conversation (defense in depth against revoked/removed bots).
   */
  validateParticipant(
    userId: UserId,
    conversationId: ConversationId,
    botId: BotId,
  ): void;
  /**
   * H-51: posts a short Hub-authored note in a conversation when a handoff chain cannot
   * continue, so the user does not hit a silent dead end (review 90 #5, #6).
   */
  postNotice(
    userId: UserId,
    conversationId: ConversationId,
    text: string,
  ): void;
  /**
   * H-51: records a group handoff in the queue and emits its audit/trace rows.
   * Returns a fixed Hub-authored acknowledgement on success, or a refusal when the chain
   * is at its limit or the target peer is unknown/ambiguous.
   */
  executeGroupHandoff(params: GroupHandoffParams): Promise<FencedToolContent>;
  /**
   * H-51: consumes a finished run's queued handoff and starts the next bot's run once
   * the handing run has left `active`.
   */
  dispatchQueuedHandoff(params: {
    userId: UserId;
    conversationId: ConversationId;
    runId: RunId;
    ended: Run;
    sendOnce: (
      userId: UserId,
      params: SendParams,
      origin?: RunOrigin,
    ) => ReturnType<AgentLoop["send"]>;
  }): void;
}

export function createHandoffCoordinator(
  deps: HandoffCoordinatorDeps,
): HandoffCoordinator {
  const { storage, stream, logger, now, maxHandoffs } = deps;
  /** H-51: a run's queued handoff, consumed when the run ends to start the next bot. */
  const handoffs = new Map<RunId, QueuedHandoff>();

  function hasQueued(runId: RunId): boolean {
    return handoffs.has(runId);
  }

  function validateParticipant(
    userId: UserId,
    conversationId: ConversationId,
    botId: BotId,
  ): void {
    if (
      !storage.conversations
        .participants(userId, conversationId)
        .includes(botId)
    ) {
      throw new RpcError(ErrorCode.InvalidParams, "botId: not a participant");
    }
  }

  function postNotice(
    userId: UserId,
    conversationId: ConversationId,
    text: string,
  ): void {
    try {
      stream.commit((emit) => {
        const message = storage.messages.create(userId, {
          id: newId("message"),
          conversationId,
          role: "assistant",
          text,
          final: true,
          createdAt: now(),
        });
        emit(userId, { type: "message.created", data: { message } });
      });
    } catch (e) {
      logger.warn("a handoff notice could not be posted", {
        error: errorName(e),
      });
    }
  }

  async function executeGroupHandoff(
    params: GroupHandoffParams,
  ): Promise<FencedToolContent> {
    const {
      userId,
      runId,
      handoffDepth,
      stepBudget,
      allowedDevices,
      unattended,
      runtimeMode,
      peers,
      state,
      pipeline,
      putStep,
      note,
      args,
      auditBase,
    } = params;
    // At the cap the chain stops here: refuse, so the model answers itself rather than
    // handing on and leaving the user with no reply (review 90 #5).
    if (handoffDepth >= maxHandoffs) {
      pipeline.refusedRow("too_many_calls", HANDOFF_TOOL);
      note("warn", "a handoff was not started: the chain is at its limit");
      return refusal("too_many_handoffs", "the handoff chain is at its limit");
    }
    const wanted = String(args.bot ?? "").trim();
    const task = String(args.task ?? "");
    const byId = peers.find((b) => b.id === wanted);
    const byName = peers.filter(
      (b) => b.name.toLowerCase() === wanted.toLowerCase(),
    );
    // An ambiguous display name is refused rather than guessed: ask for the id instead
    // (review 90 #9).
    const target = byId ?? (byName.length === 1 ? byName[0] : undefined);
    if (!target) {
      const ambiguous = byName.length > 1;
      pipeline.refusedRow(
        ambiguous ? "ambiguous_bot" : "unknown_bot",
        HANDOFF_TOOL,
      );
      return refusal(
        ambiguous ? "ambiguous_bot" : "unknown_bot",
        ambiguous
          ? "more than one participant has that name; name it by id"
          : "no participant by that name",
      );
    }
    const callId = newId("toolCall") as ToolCallId;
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
      tool: HANDOFF_TOOL,
      args,
      risk: "read",
      startedAt: now(),
    });
    handoffs.set(runId, {
      botId: target.id,
      task,
      depth: handoffDepth,
      // INV-16 and T4.09: the peer inherits these, never widens them.
      allowedDevices,
      unattended,
      ...(state.provenance.servedProxy ? { servedProxy: true } : {}),
      ...(state.provenance.emailRun ? { emailRun: true } : {}),
      ...(state.provenance.externalApp ? { externalApp: true } : {}),
      remainingTurns: Math.max(0, stepBudget - state.turnsUsed),
    });
    note("info", `handing this conversation to ${clip(target.name, 80)}`);
    storage.audit.close(userId, auditId, { status: "ok", closedAt: now() });
    putStep({ ...step, endedAt: now() });
    // Fixed Hub-authored acknowledgement with no participant-controlled text:
    // `target.name` may belong to another user's shared bot, so interpolating it
    // through `hubAuthored` would turn editable peer text into unfenced tool content.
    const output = hubAuthored(
      runtimeMode ? HARNESS_HANDOFF_ACK : API_HANDOFF_ACK,
    );
    putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_result",
      callId,
      status: "ok",
      output,
      truncated: false,
      trust: "untrusted",
      startedAt: now(),
      endedAt: now(),
    });
    return output;
  }

  function dispatchQueuedHandoff(params: {
    userId: UserId;
    conversationId: ConversationId;
    runId: RunId;
    ended: Run;
    sendOnce: (
      userId: UserId,
      params: SendParams,
      origin?: RunOrigin,
    ) => ReturnType<AgentLoop["send"]>;
  }): void {
    const { userId, conversationId, runId, ended, sendOnce } = params;
    const pending = handoffs.get(runId);
    if (!pending) return;
    handoffs.delete(runId);
    if (ended.status !== "succeeded") return;
    const handoff: HandoffContext = {
      parentRunId: runId,
      botId: pending.botId,
      depth: pending.depth + 1,
      tainted: ended.tainted,
      taintSources: ended.taintSources,
      allowedDevices: pending.allowedDevices,
      unattended: pending.unattended,
      ...(pending.emailRun ? { emailRun: true } : {}),
      remainingTurns: pending.remainingTurns,
    };
    void sendOnce(
      userId,
      {
        conversationId,
        text: pending.task,
        // The peer answers the same user, from the same device: without this its
        // device tools have no default target and every call is refused `no_device`.
        ...(ended.originDeviceId
          ? { originDeviceId: ended.originDeviceId }
          : {}),
        ...(pending.servedProxy ? { automated: true as const } : {}),
        // External Bot Bridge: the peer answers the same external app's request.
        ...(pending.externalApp ? { external: true as const } : {}),
      },
      { handoff },
    ).catch((e: unknown) => {
      // The peer's run could not start (e.g. the user is at their run cap): say so, so
      // the user is not left with no answer (review 90 #5).
      logger.error("a handoff run could not start", {
        runId,
        error: errorName(e),
      });
      postNotice(
        userId,
        conversationId,
        "The next bot in this handoff could not start.",
      );
    });
  }

  return {
    hasQueued,
    dropQueued(runId) {
      handoffs.delete(runId);
    },
    validateParticipant,
    postNotice,
    executeGroupHandoff,
    dispatchQueuedHandoff,
  };
}

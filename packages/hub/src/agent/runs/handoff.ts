/**
 * Group & specialist handoff coordinator (H-51, DA-03, DF-64b).
 * Fixed Hub-authored acks never interpolate `target.name`.
 * Taint, allowed devices, unattended flag, and remaining turns never widen (INV-10, INV-16, T4.09).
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
import { beginTrackedToolCall, resolveTargetBot } from "./shared.ts";
import type {
  AgentLoop,
  HandoffContext,
  QueuedHandoff,
  RunOrigin,
  SendParams,
} from "./types.ts";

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
  hasQueued(runId: RunId): boolean;
  dropQueued(runId: RunId): void;
  validateParticipant(
    userId: UserId,
    conversationId: ConversationId,
    botId: BotId,
  ): void;
  postNotice(
    userId: UserId,
    conversationId: ConversationId,
    text: string,
  ): void;
  executeGroupHandoff(params: GroupHandoffParams): Promise<FencedToolContent>;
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
  const handoffs = new Map<RunId, QueuedHandoff>();

  const validateParticipant: HandoffCoordinator["validateParticipant"] = (
    userId,
    conversationId,
    botId,
  ) => {
    if (
      !storage.conversations
        .participants(userId, conversationId)
        .includes(botId)
    ) {
      throw new RpcError(ErrorCode.InvalidParams, "botId: not a participant");
    }
  };

  const postNotice: HandoffCoordinator["postNotice"] = (
    userId,
    conversationId,
    text,
  ) => {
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
  };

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
    if (handoffDepth >= maxHandoffs) {
      pipeline.refusedRow("too_many_calls", HANDOFF_TOOL);
      note("warn", "a handoff was not started: the chain is at its limit");
      return refusal("too_many_handoffs", "the handoff chain is at its limit");
    }
    const wanted = String(args.bot ?? "").trim();
    const resolved = resolveTargetBot(peers, wanted, userId, {
      caseInsensitive: true,
    });
    if (!("target" in resolved)) {
      const code = resolved.ambiguous ? "ambiguous_bot" : "unknown_bot";
      pipeline.refusedRow(code, HANDOFF_TOOL);
      return refusal(
        code,
        resolved.ambiguous
          ? "more than one participant has that name; name it by id"
          : "no participant by that name",
      );
    }
    const { target } = resolved;
    const tracked = beginTrackedToolCall({
      storage,
      putStep,
      state,
      now,
      userId,
      auditBase,
      tool: HANDOFF_TOOL,
      args,
    });
    handoffs.set(runId, {
      botId: target.id,
      task: String(args.task ?? ""),
      depth: handoffDepth,
      allowedDevices,
      unattended,
      ...(state.provenance.servedProxy ? { servedProxy: true } : {}),
      ...(state.provenance.emailRun ? { emailRun: true } : {}),
      ...(state.provenance.externalApp ? { externalApp: true } : {}),
      remainingTurns: Math.max(0, stepBudget - state.turnsUsed),
    });
    note("info", `handing this conversation to ${clip(target.name, 80)}`);
    const output = hubAuthored(
      runtimeMode ? HARNESS_HANDOFF_ACK : API_HANDOFF_ACK,
    );
    return tracked.finish({ status: "ok", output, fenced: output });
  }

  const dispatchQueuedHandoff: HandoffCoordinator["dispatchQueuedHandoff"] = ({
    userId,
    conversationId,
    runId,
    ended,
    sendOnce,
  }) => {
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
        ...(ended.originDeviceId
          ? { originDeviceId: ended.originDeviceId }
          : {}),
        ...(pending.servedProxy ? { automated: true as const } : {}),
        ...(pending.externalApp ? { external: true as const } : {}),
      },
      { handoff },
    ).catch((e: unknown) => {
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
  };

  return {
    hasQueued: (runId) => handoffs.has(runId),
    dropQueued: (runId) => {
      handoffs.delete(runId);
    },
    validateParticipant,
    postNotice,
    executeGroupHandoff,
    dispatchQueuedHandoff,
  };
}

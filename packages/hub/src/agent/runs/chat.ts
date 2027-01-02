/**
 * Chat run-origin strategy, steering/follow-up queue (OB-63), resend dedupe (G1-T7),
 * run cancellation, and client conversation RPC handlers (OB-32, OB-61, OB-66, H-51).
 */

import {
  type Bot,
  type BotId,
  type BridgeReadScope,
  type Conversation,
  type ConversationId,
  DEFAULT_TOPIC_EXPIRY_DAYS,
  ErrorCode,
  type ErrorInfo,
  MAX_GROUP_BOTS,
  MAX_REPLY_TEXT,
  MAX_WAITING_MESSAGES,
  type Message,
  type MessageId,
  type MessageReply,
  newId,
  RpcError,
  type Run,
  type RunId,
  TERMINAL_RUN_STATUSES,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import { DEFAULT_MAX_AUDIO, type LlmMessage } from "../../providers/index.ts";
import type { HoldContext } from "../../quarantine/index.ts";
import type { Emit } from "../../stream/event-stream.ts";
import type { AudioAttachmentRouting } from "../attachments.ts";
import { storeRestartBoundary } from "../boundary.ts";
import type { TurnState } from "../dispatch/turn-state.ts";
import { errorName } from "../dispatch/util.ts";
import { cleanUntrusted } from "../untrusted.ts";
import {
  emailMessageFields,
  emailMessageRole,
  emailOriginOf,
  emailRunFields,
} from "./email.ts";
import type { HandoffCoordinator } from "./handoff.ts";
import { type HistoryLoader, trimAudio } from "./history.ts";
import {
  ABORT_REASON_EXPLICIT,
  notFound,
  type TextSanitizers,
  titleFrom,
  USER_STOPPED_ERROR,
} from "./shared.ts";
import {
  type ActiveRun,
  type AgentLoop,
  type AgentLoopOptions,
  DEFAULT_MAX_ACTIVE_TASKS_PER_USER,
  type FinishRunFn,
  type HandoffContext,
  type ProactiveRunContext,
  type SendParams,
  type TaskRunContext,
  type WaitingMessage,
} from "./types.ts";

const MAX_RECENT_SENDS = 1000;
const WS_RE = /\s+/gu;
const LONE_HIGH_SURROGATE_RE = /[\uD800-\uDBFF]$/;

export interface CompactConversationResult {
  compacted: boolean;
  reason?:
    | "compacted"
    | "nothing_to_compact"
    | "harness_managed"
    | "no_model"
    | "failed";
  compactedMessages?: number;
  message?: string;
}

export interface ChatCoordinatorDeps {
  options: AgentLoopOptions;
  sanitizers: TextSanitizers;
  historyLoader: HistoryLoader;
  handoffs: HandoffCoordinator;
  active: Map<RunId, ActiveRun>;
  restarts: Map<ConversationId, number>;
  orderedBy: Map<RunId, { botId: BotId; name: string }>;
  isClosing: () => boolean;
  explicitlyCancelled?: Set<RunId>;
  maxActivePerUser: number;
  maxActiveTasksPerUser?: number;
  now: () => number;
  finish: FinishRunFn;
  compactConversation?: (
    userId: UserId,
    conversationId: ConversationId,
  ) => Promise<CompactConversationResult>;
  executeChatRun: (
    userId: UserId,
    bot: Bot,
    run: Run,
    controller: AbortController,
    handoffDepth: number,
    fromHandoff?: HandoffContext,
    automated?: boolean,
    fromTask?: TaskRunContext,
    fromProactive?: ProactiveRunContext,
    external?: boolean,
    externalReadScopes?: readonly BridgeReadScope[],
  ) => Promise<Run>;
}

export interface ChatCoordinator {
  send: AgentLoop["send"];
  cancel: AgentLoop["cancel"];
  cancelAllFor: AgentLoop["cancelAllFor"];
  stopConversation: AgentLoop["stopConversation"];
  stopBot: AgentLoop["stopBot"];
  waitingMessageIds: (conversationId: ConversationId) => ReadonlySet<MessageId>;
  takeSteering: (params: {
    userId: UserId;
    conversationId: ConversationId;
    runId: RunId;
    state: TurnState;
    foundIn: (
      source: HoldContext["source"],
      more?: { ownerId?: UserId; exposed?: boolean },
    ) => HoldContext;
    msgs: LlmMessage[];
    audioRouting?: AudioAttachmentRouting | undefined;
    onSteered?: (entry: {
      messageId: MessageId;
      taintSources?: readonly TrustSource[];
    }) => void;
  }) => Promise<void>;
  handler: AgentLoop["handler"];
}

const inheritedTaint = (
  tainted: boolean | undefined,
  sources: readonly TrustSource[] | undefined,
  extra: readonly TrustSource[],
): TrustSource[] => {
  const base = tainted
    ? sources?.length
      ? sources
      : (["model"] as const)
    : [];
  return [...base, ...extra];
};

const toImageParts = (
  images: readonly { mediaType: string; bytes: Uint8Array }[],
) => images.map((image) => ({ mediaType: image.mediaType, data: image.bytes }));

const toAudioParts = (
  audio: readonly { mediaType: string; bytes: Uint8Array }[],
) => audio.map((clip) => ({ mediaType: clip.mediaType, data: clip.bytes }));

export function createChatCoordinator(
  deps: ChatCoordinatorDeps,
): ChatCoordinator {
  const {
    options,
    sanitizers,
    historyLoader,
    handoffs,
    active,
    restarts,
    orderedBy,
    isClosing,
    explicitlyCancelled = new Set<RunId>(),
    maxActivePerUser,
    maxActiveTasksPerUser = DEFAULT_MAX_ACTIVE_TASKS_PER_USER,
    now,
    finish,
    compactConversation,
    executeChatRun,
  } = deps;
  const { storage, stream, logger } = options;
  const { held } = sanitizers;

  const waiting = new Map<ConversationId, WaitingMessage[]>();
  const steered = new Map<RunId, WaitingMessage[]>();
  const pendingFollowUps = new Map<ConversationId, UserId>();
  const startingFollowUp = new Set<ConversationId>();
  const recentSends = new Map<string, ReturnType<AgentLoop["send"]>>();

  const requireConversation = (
    userId: UserId,
    conversationId: ConversationId,
  ): Conversation => {
    const conversation = storage.conversations.get(userId, conversationId);
    if (!conversation) throw notFound();
    return conversation;
  };

  const activeChatRunId = (
    conversationId: ConversationId,
  ): RunId | undefined => {
    for (const [id, run] of active) {
      if (run.conversationId === conversationId) return id;
    }
    return undefined;
  };

  const dropWaiting = (conversationId: ConversationId) => {
    waiting.delete(conversationId);
    pendingFollowUps.delete(conversationId);
  };

  const clearWaiting = (
    userId: UserId,
    conversationId: ConversationId,
    emit: Emit,
  ): void => {
    if (pendingFollowUps.get(conversationId) === userId) {
      pendingFollowUps.delete(conversationId);
    }
    const list = waiting.get(conversationId);
    if (!list || list[0]?.userId !== userId) return;
    waiting.delete(conversationId);
    for (const entry of list) {
      const message = storage.messages.get(userId, entry.messageId);
      if (message) emit(userId, { type: "message.updated", data: { message } });
    }
  };

  const drainWaiting = (
    userId: UserId,
    conversationId: ConversationId,
  ): void => {
    if (isClosing() || startingFollowUp.has(conversationId)) return;
    const list = waiting.get(conversationId);
    if (!list?.length) {
      pendingFollowUps.delete(conversationId);
      return;
    }
    if (storage.users.get(userId)?.disabled === true) {
      dropWaiting(conversationId);
      return;
    }
    if (activeChatRunId(conversationId)) return;
    const last = list.at(-1);
    const message = last ? storage.messages.get(userId, last.messageId) : null;
    if (!last || !message || message.conversationId !== conversationId) {
      dropWaiting(conversationId);
      return;
    }
    pendingFollowUps.delete(conversationId);
    startingFollowUp.add(conversationId);
    const queuedIsTask =
      list.some((w) => w.isTask) ||
      Boolean(options.taskForConversation?.(userId, conversationId));
    const queuedTaint = [...new Set(list.flatMap((w) => w.taintSources ?? []))];
    void sendOnce(
      userId,
      {
        conversationId,
        text: message.text,
        ...(last.originDeviceId ? { originDeviceId: last.originDeviceId } : {}),
        ...(list.some((w) => w.automated) ? { automated: true as const } : {}),
      },
      {
        queued: {
          messageId: message.id,
          ...(queuedIsTask ? { isTask: true } : {}),
          ...(queuedTaint.length > 0 ? { taintSources: queuedTaint } : {}),
        },
      },
    )
      .then(() => startingFollowUp.delete(conversationId))
      .catch((e: unknown) => {
        startingFollowUp.delete(conversationId);
        if (waiting.get(conversationId) !== list) return;
        if (e instanceof RpcError && e.code === ErrorCode.RateLimited) {
          pendingFollowUps.set(conversationId, userId);
          return;
        }
        logger.warn("a waiting message could not start its run", {
          conversationId,
          error: errorName(e),
        });
        waiting.delete(conversationId);
      });
  };

  const retryWaiting = (userId: UserId): void => {
    for (const [conversationId, owner] of [...pendingFollowUps]) {
      if (owner === userId) drainWaiting(userId, conversationId);
    }
  };

  const settleSteering = (
    userId: UserId,
    conversationId: ConversationId,
    runId: RunId,
    ended: Run,
  ): void => {
    const taken = steered.get(runId);
    steered.delete(runId);
    if (taken?.length && ended.status !== "succeeded") {
      const rest = waiting.get(conversationId) ?? [];
      waiting.set(conversationId, [
        ...taken.map(({ runId: _r, ...w }) => w),
        ...rest,
      ]);
      stream.commit((emit) => {
        for (const w of taken) {
          const message = storage.messages.get(userId, w.messageId);
          if (message) {
            emit(userId, {
              type: "message.updated",
              data: { message: { ...message, waiting: true } },
            });
          }
        }
      });
    }
    drainWaiting(userId, conversationId);
    retryWaiting(userId);
  };

  const takeSteering: ChatCoordinator["takeSteering"] = async ({
    userId,
    conversationId,
    runId,
    state,
    foundIn,
    msgs,
    audioRouting,
    onSteered,
  }) => {
    const list = waiting.get(conversationId);
    if (!list?.length) return;
    const mine = list.filter((e) => e.runId === runId && e.userId === userId);
    if (!mine.length) return;
    const left = list.filter((e) => !mine.includes(e));
    if (left.length > 0) waiting.set(conversationId, left);
    else waiting.delete(conversationId);
    steered.set(runId, [...(steered.get(runId) ?? []), ...mine]);
    for (const entry of mine) {
      const message = storage.messages.get(userId, entry.messageId);
      if (message?.role !== "user") continue;
      const turn = await historyLoader.renderModelUserTurn(
        userId,
        message,
        foundIn({ kind: "message" }),
        audioRouting,
      );
      state.markTainted([...turn.taint, ...(entry.taintSources ?? [])]);
      msgs.push({
        role: "user",
        content: turn.content,
        ...(turn.images.length > 0
          ? { images: toImageParts(turn.images) }
          : {}),
        ...(turn.audio.length > 0 ? { audio: toAudioParts(turn.audio) } : {}),
      });
      onSteered?.({
        messageId: entry.messageId,
        ...(entry.taintSources ? { taintSources: entry.taintSources } : {}),
      });
      stream.commit((emit) => {
        emit(userId, { type: "message.updated", data: { message } });
      });
    }
    trimAudio(msgs, DEFAULT_MAX_AUDIO);
  };

  const send: AgentLoop["send"] = async (userId, params, origin) => {
    if (params.clientMessageId === undefined || origin) {
      return sendOnce(userId, params, origin);
    }
    const key = `${userId}\0${params.clientMessageId}`;
    const earlier = recentSends.get(key);
    if (earlier) return earlier;
    const sent = sendOnce(userId, params);
    recentSends.set(key, sent);
    sent.catch(() => recentSends.delete(key));
    if (recentSends.size > MAX_RECENT_SENDS) {
      const oldest = recentSends.keys().next().value;
      if (oldest !== undefined) recentSends.delete(oldest);
    }
    return sent;
  };

  const sendOnce: AgentLoop["send"] = async (userId, params, origin) => {
    if (isClosing()) throw new RpcError(ErrorCode.Conflict, "hub is stopping");
    const at = now();
    const fromHandoff =
      origin && "handoff" in origin ? origin.handoff : undefined;
    const fromOrder = origin && "order" in origin ? origin.order : undefined;
    const fromQueue = origin && "queued" in origin ? origin.queued : undefined;
    const fromEmail = emailOriginOf(origin);
    const fromTask = origin && "task" in origin ? origin.task : undefined;
    const fromProactive =
      origin && "proactive" in origin ? origin.proactive : undefined;

    let bot: Bot | null;
    let conversationId: ConversationId;
    let created = false;
    let group = false;
    if (params.conversationId !== undefined) {
      const conversation = requireConversation(userId, params.conversationId);
      conversationId = conversation.id;
      const wanted = fromHandoff?.botId ?? conversation.botId;
      if (fromHandoff !== undefined) {
        handoffs.validateParticipant(userId, conversationId, wanted);
      }
      bot = storage.bots.getVisible(userId, wanted);
    } else {
      if (params.botId === undefined) {
        throw new RpcError(ErrorCode.InvalidParams, "botId: required");
      }
      bot = storage.bots.getVisible(userId, params.botId);
      if (!bot) throw notFound();
      group = [...new Set(params.botIds ?? [])].some((id) => id !== bot?.id);
      const main = group ? null : storage.conversations.main(userId, bot.id);
      conversationId = main?.id ?? newId("conversation");
      created = main === null;
    }
    if (!bot) throw notFound();

    let replyTarget: Message | undefined;
    if (params.replyToMessageId !== undefined) {
      const target = storage.messages.get(userId, params.replyToMessageId);
      if (
        !target ||
        target.conversationId !== conversationId ||
        target.boundary ||
        (target.role === "system" && !target.email) ||
        (target.role === "assistant" && !target.final)
      ) {
        throw notFound();
      }
      replyTarget = target;
    }

    const isTask =
      fromTask !== undefined ||
      fromQueue?.isTask === true ||
      Boolean(options.taskForConversation?.(userId, conversationId));

    // SEC-33: freeze tool offering on routines and scheduled follow-ups.
    const frozenTools =
      origin && "routineId" in origin ? origin.tools : fromProactive?.tools;
    if (frozenTools !== undefined) {
      const allowed = new Set(frozenTools);
      bot = { ...bot, tools: bot.tools.filter((name) => allowed.has(name)) };
    }

    const extraBotIds = [...new Set(params.botIds ?? [])].filter(
      (id) => id !== bot.id,
    );
    if (extraBotIds.length > 0) {
      if (params.conversationId !== undefined) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "botIds: only when starting a conversation",
        );
      }
      if (extraBotIds.length + 1 > MAX_GROUP_BOTS) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          `at most ${MAX_GROUP_BOTS} bots in a conversation`,
        );
      }
      for (const id of extraBotIds) {
        if (!storage.bots.getVisible(userId, id)) {
          throw new RpcError(ErrorCode.InvalidParams, "botIds: unknown bot");
        }
      }
    }

    const steerRun = activeChatRunId(conversationId);
    const taskSteerAllowed =
      fromTask?.allowSteer === true && params.external !== true;
    // External apps never steer an ongoing (potentially owner-untainted) run.
    if (
      ((origin !== undefined && !taskSteerAllowed) ||
        params.external === true) &&
      steerRun !== undefined
    ) {
      throw new RpcError(
        ErrorCode.Conflict,
        "a run is already going in this conversation",
      );
    }
    if (steerRun === undefined) {
      let count = 0;
      const limit = isTask ? maxActiveTasksPerUser : maxActivePerUser;
      for (const run of active.values()) {
        if (Boolean(run.isTask) === isTask && (isTask || run.userId === userId))
          count++;
      }
      if (count >= limit) {
        throw new RpcError(
          ErrorCode.RateLimited,
          isTask
            ? "too many tasks going at once"
            : "too many runs going at once",
        );
      }
    } else if (
      (waiting.get(conversationId)?.length ?? 0) >= MAX_WAITING_MESSAGES
    ) {
      throw new RpcError(
        ErrorCode.RateLimited,
        `at most ${MAX_WAITING_MESSAGES} messages can wait for the bot`,
        { reason: "waiting_cap" },
      );
    }

    let queuedMessage: Message | null = null;
    if (fromQueue !== undefined) {
      queuedMessage = storage.messages.get(userId, fromQueue.messageId);
      if (
        !queuedMessage ||
        queuedMessage.conversationId !== conversationId ||
        queuedMessage.role !== "user"
      ) {
        throw notFound();
      }
    }

    const messageId = queuedMessage ? queuedMessage.id : newId("message");
    const runId = fromQueue?.runId ?? newId("run");
    const text = queuedMessage
      ? queuedMessage.text
      : held(params.text, {
          ownerId: userId,
          runId,
          botId: bot.id,
          source: { kind: "message" },
        });
    let replyTo: MessageReply | undefined;
    if (replyTarget !== undefined) {
      const safeTargetText = held(replyTarget.text, {
        ownerId: userId,
        runId: steerRun ?? runId,
        botId: bot.id,
        source: { kind: "message" },
        exposed: true,
      });
      const excerpt = cleanUntrusted(safeTargetText)
        .trim()
        .replace(WS_RE, " ")
        .slice(0, MAX_REPLY_TEXT)
        .replace(LONE_HIGH_SURROGATE_RE, "");
      replyTo = {
        messageId: replyTarget.id,
        role: replyTarget.role,
        text: excerpt,
        ...(replyTarget.attachments?.length ? { hasAttachments: true } : {}),
      };
    }

    const attachmentIds = queuedMessage ? [] : (params.attachments ?? []);
    const title =
      titleFrom(text) || (attachmentIds.length > 0 ? "Attachment" : "");
    const leadBot = bot;

    const run = stream.commit((emit) => {
      const attachments =
        attachmentIds.length > 0
          ? options.attachments?.claimUploads(userId, attachmentIds)
          : [];
      if (
        attachments === null ||
        (attachmentIds.length > 0 && attachments === undefined)
      ) {
        throw notFound();
      }
      const uploaded = attachments ?? [];
      const uploadTaint: TrustSource[] =
        uploaded.length > 0 || (queuedMessage?.attachments?.length ?? 0) > 0
          ? ["file"]
          : [];
      const touch = () => {
        if (created) return;
        const touched = storage.conversations.update(userId, conversationId, {
          updatedAt: at,
        });
        if (touched)
          emit(userId, {
            type: "conversation.updated",
            data: { conversation: touched },
          });
      };
      if (created) {
        if (group) {
          storage.conversations.create(userId, {
            id: conversationId,
            botId: leadBot.id,
            title: title || "New conversation",
            createdAt: at,
            updatedAt: at,
            kind: "topic",
            expiryDays: DEFAULT_TOPIC_EXPIRY_DAYS,
            ...(extraBotIds.length > 0
              ? { participantBotIds: [leadBot.id, ...extraBotIds] }
              : {}),
          });
          const conversation = storage.conversations.get(
            userId,
            conversationId,
          );
          if (!conversation) throw new Error("conversation vanished");
          emit(userId, {
            type: "conversation.created",
            data: { conversation },
          });
        } else {
          const minted = conversationId;
          const main = storage.conversations.getOrCreateMain(userId, {
            id: minted,
            botId: leadBot.id,
            title: leadBot.name,
            at,
          });
          conversationId = main.id;
          if (main.id === minted) {
            emit(userId, {
              type: "conversation.created",
              data: { conversation: main },
            });
          }
        }
      }
      if (queuedMessage === null && !fromProactive) {
        const role =
          fromHandoff || fromOrder
            ? "system"
            : fromEmail
              ? emailMessageRole(fromEmail)
              : "user";
        const parentRunId = fromHandoff?.parentRunId ?? fromOrder?.parentRunId;
        const message = storage.messages.create(userId, {
          id: messageId,
          conversationId,
          role,
          text,
          final: true,
          ...(replyTo ? { replyToMessageId: replyTo.messageId, replyTo } : {}),
          ...(uploaded.length > 0 ? { attachments: uploaded } : {}),
          ...(fromEmail ? emailMessageFields(fromEmail) : {}),
          ...(parentRunId ? { runId: parentRunId } : {}),
          createdAt: at,
        });
        if (params.external === true && params.externalApp !== undefined) {
          storage.messages.setExternalApp(
            userId,
            message.id,
            params.externalApp,
            at,
          );
        }
        emit(userId, {
          type: "message.created",
          data: {
            message: {
              ...message,
              ...(!origin && params.clientMessageId
                ? { clientMessageId: params.clientMessageId }
                : {}),
              ...(steerRun !== undefined ? { waiting: true } : {}),
            },
          },
        });
        if (
          !origin &&
          role === "user" &&
          params.automated !== true &&
          params.external !== true
        ) {
          const replyTask = options.taskForConversation?.(
            userId,
            conversationId,
          );
          emit(userId, {
            type: "notifications.cleared",
            data: {
              conversationId,
              ...(replyTask ? { taskId: replyTask.id } : {}),
              scope: "conversation",
            },
          });
        }
        if (steerRun !== undefined) {
          touch();
          const steerTaint = fromTask
            ? inheritedTaint(
                fromTask.tainted,
                fromTask.taintSources,
                uploadTaint,
              )
            : uploadTaint;
          return { waiting: true as const, message, steerTaint };
        }
      }
      clearWaiting(userId, conversationId, emit);
      const originDeviceId = params.originDeviceId ?? fromTask?.originDeviceId;
      let runMeta: Record<string, unknown> = {};
      if (origin && "routineId" in origin) {
        runMeta = { trigger: "routine" as const, routineId: origin.routineId };
      } else if (fromEmail) {
        runMeta = emailRunFields(fromEmail);
      } else if (fromProactive) {
        const taint = inheritedTaint(
          fromProactive.tainted,
          fromProactive.taintSources,
          uploadTaint,
        );
        runMeta = {
          trigger: "proactive" as const,
          ...(taint.length > 0 ? { tainted: true, taintSources: taint } : {}),
        };
      } else if (fromTask) {
        const taint = inheritedTaint(
          fromTask.tainted,
          fromTask.taintSources,
          uploadTaint,
        );
        runMeta = {
          trigger: "task" as const,
          ...(fromTask.sourceRunId
            ? { parentRunId: fromTask.sourceRunId }
            : {}),
          ...(taint.length > 0 ? { tainted: true, taintSources: taint } : {}),
        };
      } else if (fromQueue) {
        const taint = [
          ...new Set([...(fromQueue.taintSources ?? []), ...uploadTaint]),
        ];
        if (taint.length > 0) {
          runMeta = { tainted: true, taintSources: taint };
        }
      } else if (fromHandoff ?? fromOrder) {
        const src = fromHandoff ?? fromOrder;
        if (src) {
          runMeta = {
            trigger: fromHandoff ? ("delegation" as const) : ("order" as const),
            parentRunId: src.parentRunId,
            tainted: src.tainted || uploadTaint.length > 0,
            taintSources: [...src.taintSources, ...uploadTaint],
          };
        }
      } else if (params.external === true || uploadTaint.length > 0) {
        const taint: TrustSource[] = [
          ...(params.external === true ? (["model"] as const) : []),
          ...uploadTaint,
        ];
        runMeta = { tainted: true, taintSources: taint };
      }
      const started = storage.runs.create(userId, {
        id: runId,
        conversationId,
        botId: leadBot.id,
        ...(fromProactive ? {} : { triggerMessageId: messageId }),
        status: "running",
        startedAt: at,
        ...runMeta,
        ...(originDeviceId ? { originDeviceId } : {}),
      });
      emit(userId, { type: "run.started", data: { run: started } });
      if (!fromProactive) touch();
      return { waiting: false as const, run: started };
    });

    const chatId = conversationId;
    if (run.waiting) {
      if (steerRun === undefined)
        throw new Error("a waiting message needs a run");
      const ongoing = active.get(steerRun);
      if (!ongoing) throw new Error("the run a message waited for vanished");
      waiting.set(chatId, [
        ...(waiting.get(chatId) ?? []),
        {
          messageId,
          userId,
          runId: steerRun,
          ...(params.originDeviceId
            ? { originDeviceId: params.originDeviceId }
            : {}),
          ...(params.automated ? { automated: true as const } : {}),
          ...(ongoing.isTask ? { isTask: true as const } : {}),
          ...(run.steerTaint.length > 0
            ? { taintSources: run.steerTaint }
            : {}),
        },
      ]);
      return {
        conversationId: chatId,
        messageId,
        runId: steerRun,
        delivery: "steer",
        done: ongoing.done,
      };
    }

    const startedRun = run.run;
    if (fromOrder) orderedBy.set(runId, fromOrder.requester);
    const controller = new AbortController();
    const crashed: ErrorInfo = {
      code: "internal",
      message: "the run failed unexpectedly",
    };
    const command =
      origin !== undefined && fromQueue === undefined
        ? undefined
        : options.command;
    const done = (async () => {
      await Bun.sleep(0);
      if (controller.signal.aborted) return finish(userId, runId, "cancelled");
      const reply = command?.(userId, chatId, text) ?? null;
      return reply === null
        ? executeChatRun(
            userId,
            leadBot,
            startedRun,
            controller,
            fromHandoff?.depth ?? 0,
            fromHandoff,
            params.automated === true,
            fromTask,
            fromProactive,
            params.external === true,
            params.externalReadScopes,
          )
        : finish(userId, runId, "succeeded", undefined, undefined, {
            text: reply,
            conversationId: chatId,
          });
    })().catch((e: unknown) => {
      logger.error("agent run crashed", { runId, error: errorName(e) });
      try {
        return finish(userId, runId, "failed", crashed);
      } catch (again) {
        logger.error("could not record the end of a run", {
          runId,
          error: errorName(again),
        });
        return {
          ...startedRun,
          status: "failed",
          error: crashed,
          finishedAt: now(),
        } as Run;
      }
    });

    active.set(runId, {
      userId,
      conversationId: chatId,
      botId: leadBot.id,
      controller,
      done,
      ...(isTask ? { isTask: true } : {}),
    });
    void done.finally(() => {
      active.delete(runId);
      explicitlyCancelled.delete(runId);
    });
    void done.then((ended) => {
      if (options.onRunEnd) {
        try {
          options.onRunEnd(userId, ended);
        } catch (e) {
          logger.warn("a run-end listener failed", {
            runId,
            error: errorName(e),
          });
        }
      }
      handoffs.dispatchQueuedHandoff({
        userId,
        conversationId: chatId,
        runId,
        ended,
        sendOnce,
      });
      try {
        settleSteering(userId, chatId, runId, ended);
      } catch (e) {
        logger.warn("could not settle a conversation's waiting messages", {
          runId,
          error: errorName(e),
        });
      }
    });
    return { conversationId: chatId, messageId, runId, done };
  };

  /** Records durable `user_stopped` marker before aborting (first abort wins). */
  const abortExplicitly = (runId: RunId, run: ActiveRun): void => {
    if (run.controller.signal.aborted) return;
    explicitlyCancelled.add(runId);
    try {
      const current = storage.runs.get(run.userId, runId);
      if (current && !TERMINAL_RUN_STATUSES.includes(current.status)) {
        storage.runs.update(run.userId, runId, { error: USER_STOPPED_ERROR });
      }
    } catch {
      // Best-effort crash marker; still abort immediately.
    }
    run.controller.abort(ABORT_REASON_EXPLICIT);
  };

  const cancel: AgentLoop["cancel"] = (userId, runId) => {
    const run = active.get(runId);
    if (run) {
      if (run.userId !== userId) return false;
      abortExplicitly(runId, run);
      return true;
    }
    const child = storage.runs.get(userId, runId);
    return child?.status === "running" && child.parentRunId
      ? cancel(userId, child.parentRunId)
      : false;
  };

  const cancelAllFor: AgentLoop["cancelAllFor"] = (userId) => {
    let n = 0;
    for (const [runId, run] of active) {
      if (run.userId !== userId) continue;
      abortExplicitly(runId, run);
      n++;
    }
    return n;
  };

  const resolveExcludedActiveRun = (
    userId: UserId,
    excludeRunId: RunId | undefined,
  ): RunId | undefined => {
    if (!excludeRunId || active.has(excludeRunId)) return excludeRunId;
    let cursor: RunId | undefined = excludeRunId;
    const seen = new Set<RunId>();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const row = storage.runs.get(userId, cursor);
      if (!row?.parentRunId) return excludeRunId;
      cursor = row.parentRunId;
      if (active.has(cursor)) return cursor;
    }
    return excludeRunId;
  };

  const stopConversation: AgentLoop["stopConversation"] = (
    userId,
    conversationId,
    opts,
  ) => {
    const excludedRunId = resolveExcludedActiveRun(userId, opts?.excludeRunId);
    let stopped = 0;
    for (const [runId, run] of active) {
      if (run.userId !== userId || run.conversationId !== conversationId)
        continue;
      if (opts?.dropWaiting) {
        steered.delete(runId);
        handoffs.dropQueued(runId);
      }
      if (runId === excludedRunId || run.controller.signal.aborted) continue;
      abortExplicitly(runId, run);
      stopped++;
    }
    if (
      opts?.dropWaiting &&
      (waiting.has(conversationId) || pendingFollowUps.has(conversationId))
    ) {
      stream.commit((emit) => clearWaiting(userId, conversationId, emit));
    }
    return stopped;
  };

  const stopBot: AgentLoop["stopBot"] = (botId) => {
    let stopped = 0;
    for (const [runId, run] of active) {
      if (run.botId !== botId || run.controller.signal.aborted) continue;
      abortExplicitly(runId, run);
      stopped++;
    }
    return stopped;
  };

  const handler: AgentLoop["handler"] = {
    client: {
      methods: {
        "chat.send": async (conn, params) => {
          // Strip Hub-internal provenance fields before entering `send` (H-30, OB-99).
          const {
            automated: _w,
            external: _e,
            externalApp: _a,
            externalReadScopes: _s,
            ...typed
          } = params as SendParams;
          const sent = await send(conn.identity.userId, typed);
          return {
            conversationId: sent.conversationId,
            messageId: sent.messageId,
            runId: sent.runId,
            ...(sent.delivery === undefined ? {} : { delivery: sent.delivery }),
          };
        },
        "run.cancel": (conn, params) => ({
          cancelled: cancel(conn.identity.userId, params.runId),
        }),
        "run.traceSteps": (conn, params) => {
          const userId = conn.identity.userId;
          const run = storage.runs.get(userId, params.runId);
          if (!run) throw notFound();
          return { steps: storage.traceSteps.listForRun(userId, run.id) };
        },
        "conversation.messages": (conn, params) => {
          const userId = conn.identity.userId;
          const conversation = requireConversation(
            userId,
            params.conversationId,
          );
          return storage.messages.pageBefore(userId, conversation.id, {
            ...(params.before !== undefined ? { before: params.before } : {}),
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
          });
        },
        "conversation.restart": (conn, params) => {
          const userId = conn.identity.userId;
          const conversation = requireConversation(
            userId,
            params.conversationId,
          );
          restarts.set(
            params.conversationId,
            (restarts.get(params.conversationId) ?? 0) + 1,
          );
          const queued = waiting.get(params.conversationId);
          if (queued) for (const entry of queued) delete entry.runId;
          const stopped = stopConversation(userId, params.conversationId);
          const cleared = storage.runtimeSessions.clear(
            userId,
            params.conversationId,
          );
          storage.compactions?.clear(userId, params.conversationId);
          const convTask = options.taskForConversation?.(
            userId,
            conversation.id,
          );
          if (convTask?.state !== "working") {
            const removedRepos =
              storage.permissionGrants?.deleteForConversation(
                userId,
                conversation.id,
              ) ?? [];
            if (removedRepos.length > 0) {
              options.onRemovedRepoGrants?.(removedRepos);
            }
          }
          const botName =
            storage.bots.getVisible(userId, conversation.botId)?.name ??
            "The bot";
          stream.commit((emit) => {
            storeRestartBoundary({
              storage,
              emit,
              userId,
              conversationId: conversation.id,
              botName,
              at: now(),
            });
          });
          return { stopped, cleared };
        },
        "conversation.compact": async (conn, params) => {
          const userId = conn.identity.userId;
          const conversation = requireConversation(
            userId,
            params.conversationId,
          );
          if (activeChatRunId(conversation.id) !== undefined) {
            throw new RpcError(
              ErrorCode.Conflict,
              "wait for the current turn to finish before compacting",
            );
          }
          if (!compactConversation) {
            return {
              compacted: false,
              reason: "failed" as const,
              message: "Compaction is not available.",
            };
          }
          return compactConversation(userId, conversation.id);
        },
        "conversation.createTopic": (conn, params) => {
          const userId = conn.identity.userId;
          const bot = storage.bots.getVisible(userId, params.botId);
          if (!bot) throw notFound();
          const at = now();
          const conversation = stream.commit((emit) => {
            const created = storage.conversations.create(userId, {
              id: newId("conversation"),
              botId: bot.id,
              title: params.title?.trim() || "New topic",
              createdAt: at,
              updatedAt: at,
              kind: "topic",
              expiryDays: params.expiryDays ?? DEFAULT_TOPIC_EXPIRY_DAYS,
            });
            emit(userId, {
              type: "conversation.created",
              data: { conversation: created },
            });
            return created;
          });
          return { conversation };
        },
        "conversation.update": (conn, params) => {
          const userId = conn.identity.userId;
          const conversation = requireConversation(
            userId,
            params.conversationId,
          );
          if ((conversation.kind ?? "topic") !== "topic") {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "a main chat can't be renamed or expire",
            );
          }
          const patch = {
            ...(params.title !== undefined
              ? { title: params.title.trim() || "New topic" }
              : {}),
            ...(params.expiryDays !== undefined
              ? { expiryDays: params.expiryDays }
              : {}),
          };
          const updated = stream.commit((emit) => {
            const next = storage.conversations.update(
              userId,
              params.conversationId,
              patch,
            );
            if (!next) throw notFound();
            emit(userId, {
              type: "conversation.updated",
              data: { conversation: next },
            });
            return next;
          });
          return { conversation: updated };
        },
        "conversation.delete": async (conn, params) => {
          const userId = conn.identity.userId;
          const conversation = requireConversation(
            userId,
            params.conversationId,
          );
          if (conversation.kind === "main") {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "a main chat can't be deleted; restart it instead",
            );
          }
          if (storage.conversations.isRunRecord(userId, conversation.id)) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "a card run's conversation can't be deleted",
            );
          }
          stopConversation(userId, conversation.id);
          dropWaiting(conversation.id);
          const uploads = storage.messages.attachmentIds(
            userId,
            conversation.id,
          );
          stream.deleteConversation(userId, conversation.id);
          if (options.attachments) {
            for (const id of uploads) {
              if (!storage.messages.attachmentReferenced(id)) {
                await options.attachments.remove(userId, id);
              }
            }
          }
          return { deleted: true };
        },
        "conversation.setBots": (conn, params) => {
          const userId = conn.identity.userId;
          const conversation = requireConversation(
            userId,
            params.conversationId,
          );
          const botIds = [...new Set(params.botIds)].filter(
            (id) => id !== conversation.botId,
          );
          if (conversation.kind === "main" && botIds.length > 0) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "a main chat has one bot; start a topical chat for a group",
            );
          }
          if (conversation.externalApp !== undefined && botIds.length > 0) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "an external app's thread has one bot",
              { reason: "external_app_thread" },
            );
          }
          if (botIds.length + 1 > MAX_GROUP_BOTS) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              `at most ${MAX_GROUP_BOTS} bots in a conversation`,
            );
          }
          for (const id of botIds) {
            if (!storage.bots.getVisible(userId, id)) {
              throw new RpcError(
                ErrorCode.InvalidParams,
                "botIds: unknown bot",
              );
            }
          }
          const updated = stream.commit((emit) => {
            storage.conversations.setParticipants(
              userId,
              params.conversationId,
              botIds,
            );
            const next = storage.conversations.get(
              userId,
              params.conversationId,
            );
            if (!next) throw notFound();
            emit(userId, {
              type: "conversation.updated",
              data: { conversation: next },
            });
            return next;
          });
          return { conversation: updated };
        },
      },
    },
  };

  return {
    send,
    cancel,
    cancelAllFor,
    stopConversation,
    stopBot,
    waitingMessageIds: (conversationId) =>
      new Set((waiting.get(conversationId) ?? []).map((w) => w.messageId)),
    takeSteering,
    handler,
  };
}

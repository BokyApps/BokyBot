/**
 * RF-11: Chat run-origin strategy, steering/follow-up queue (OB-63), resend dedupe
 * (SEC-G1 G1-T7), run cancellation, and client conversation RPC handlers (OB-32, OB-61,
 * OB-66, H-51).
 */

import {
  type Bot,
  type BotId,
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
import type { LlmMessage } from "../../providers/index.ts";
import type { HoldContext } from "../../quarantine/index.ts";
import type { Emit } from "../../stream/event-stream.ts";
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
import type { HistoryLoader } from "./history.ts";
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

/** Sends remembered for resend dedupe: a resend comes seconds after, never this many later. */
const MAX_RECENT_SENDS = 1000;

export interface ChatCoordinatorDeps {
  options: AgentLoopOptions;
  sanitizers: TextSanitizers;
  historyLoader: HistoryLoader;
  handoffs: HandoffCoordinator;
  active: Map<RunId, ActiveRun>;
  restarts: Map<ConversationId, number>;
  orderedBy: Map<RunId, { botId: BotId; name: string }>;
  isClosing: () => boolean;
  /**
   * Runs an explicit Stop (`cancel`, `cancelAllFor`, `stopConversation`, `stopBot`) aborted,
   * while they are still going. A run cancelled during shutdown that is not here was
   * interrupted by the Hub, not stopped by a person or a bot.
   */
  explicitlyCancelled?: Set<RunId>;
  maxActivePerUser: number;
  maxActiveTasksPerUser?: number;
  now: () => number;
  finish: FinishRunFn;
  executeChatRun: (
    userId: UserId,
    bot: Bot,
    run: Run,
    controller: AbortController,
    handoffDepth: number,
    fromHandoff?: HandoffContext,
    /** OB-99: a program, not a person, started it (`SendParams.automated`). */
    automated?: boolean,
    fromTask?: TaskRunContext,
    fromProactive?: ProactiveRunContext,
    /** External Bot Bridge: an external app started it (`SendParams.external`). */
    external?: boolean,
    externalReadScopes?: readonly import("@bokybot/protocol").BridgeReadScope[],
  ) => Promise<Run>;
}

export interface ChatCoordinator {
  send: AgentLoop["send"];
  cancel: AgentLoop["cancel"];
  cancelAllFor: AgentLoop["cancelAllFor"];
  stopConversation: AgentLoop["stopConversation"];
  stopBot: AgentLoop["stopBot"];
  /** OB-63: message ids currently queued in `waiting` for this conversation. */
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
  }) => Promise<void>;
  handler: AgentLoop["handler"];
}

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
    executeChatRun,
  } = deps;
  const { storage, stream, logger } = options;
  const { held } = sanitizers;

  /**
   * OB-63: each conversation's messages that are waiting for a run, oldest first. The cap
   * is `MAX_WAITING_MESSAGES`; a message past it is refused before it is stored.
   */
  const waiting = new Map<ConversationId, WaitingMessage[]>();
  /**
   * OB-63: messages a run took mid-way as steering. If the run does not succeed, they go
   * back on the waiting list so a follow-up run answers them (a Stop must not swallow a
   * message). A run that succeeds already answered them.
   */
  const steered = new Map<RunId, WaitingMessage[]>();
  /** OB-63: conversations whose follow-up run waits for a free slot under the run cap. */
  const pendingFollowUps = new Map<ConversationId, UserId>();
  /** OB-63: conversations a follow-up is starting for, so one start is in flight at most. */
  const startingFollowUp = new Set<ConversationId>();
  const recentSends = new Map<string, ReturnType<AgentLoop["send"]>>();

  /**
   * OB-63: the chat run a conversation is waiting on, if any. A card run is not a chat: its
   * conversation is its own record, and `chat.send` to it keeps the old Conflict.
   */
  const activeChatRun = (
    conversationId: ConversationId,
  ): { runId: RunId; run: ActiveRun } | undefined => {
    for (const [runId, run] of active) {
      if (run.conversationId === conversationId) return { runId, run };
    }
    return undefined;
  };

  /** Clear waiting labels when a run claims the messages or a task drops its queue. */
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

  /**
   * OB-63: starts one run for a conversation's waiting messages once no run of it is going.
   * The last waiting message is its trigger; all of them are in its history. A follow-up
   * respects the per-user run cap: if the cap is hit it stays pending and the end of any
   * run of that user retries, so a queued message is never dropped silently.
   */
  const drainWaiting = (
    userId: UserId,
    conversationId: ConversationId,
  ): void => {
    // A Hub that is shutting down starts nothing: the stored messages stay, unanswered, as
    // the design accepts (the waiting list itself is in memory).
    if (isClosing()) return;
    if (startingFollowUp.has(conversationId)) return;
    const list = waiting.get(conversationId);
    if (!list || list.length === 0) {
      pendingFollowUps.delete(conversationId);
      return;
    }
    // A disabled user's runs stop (H-11), so their queued messages start nothing either.
    if (storage.users.get(userId)?.disabled === true) {
      waiting.delete(conversationId);
      pendingFollowUps.delete(conversationId);
      return;
    }
    // A run of the conversation is going: its own end comes back here.
    if (activeChatRun(conversationId)) return;
    const last = list.at(-1);
    const message = last ? storage.messages.get(userId, last.messageId) : null;
    if (!last || !message || message.conversationId !== conversationId) {
      waiting.delete(conversationId);
      pendingFollowUps.delete(conversationId);
      return;
    }
    pendingFollowUps.delete(conversationId);
    startingFollowUp.add(conversationId);
    const queuedIsTask =
      list.some((w) => w.isTask) ||
      Boolean(options.taskForConversation?.(userId, conversationId));
    void sendOnce(
      userId,
      {
        conversationId,
        text: message.text,
        // The last message's device, as a run that message started would have had.
        ...(last.originDeviceId ? { originDeviceId: last.originDeviceId } : {}),
        // OB-99: one program-sent message among them and the follow-up is not person-typed.
        ...(list.some((w) => w.automated) ? { automated: true as const } : {}),
      },
      {
        queued: {
          messageId: message.id,
          ...(queuedIsTask ? { isTask: true } : {}),
        },
      },
    )
      .then(() => {
        startingFollowUp.delete(conversationId);
      })
      .catch((e: unknown) => {
        startingFollowUp.delete(conversationId);
        if (waiting.get(conversationId) !== list) return;
        if (e instanceof RpcError && e.code === ErrorCode.RateLimited) {
          // The user is at their run cap. Keep the messages and start when a slot frees:
          // the end of any of their runs calls `retryWaiting`.
          pendingFollowUps.set(conversationId, userId);
          return;
        }
        logger.warn("a waiting message could not start its run", {
          conversationId,
          error: errorName(e),
        });
        // The conversation or its lead bot is gone. Nothing can answer them; retrying
        // would never succeed, so the list goes rather than looping.
        waiting.delete(conversationId);
      });
  };

  /** OB-63: retries a user's pending follow-ups now that a run of theirs has ended. */
  const retryWaiting = (userId: UserId): void => {
    for (const [conversationId, owner] of [...pendingFollowUps]) {
      if (owner === userId) drainWaiting(userId, conversationId);
    }
  };

  /**
   * OB-63: a message a run took as a steer is only answered if the run succeeds. One that
   * failed or was stopped goes back on the waiting list (its label returns), for the
   * follow-up to answer.
   */
  const settleSteering = (
    userId: UserId,
    conversationId: ConversationId,
    runId: RunId,
    ended: Run,
  ): void => {
    const taken = steered.get(runId);
    steered.delete(runId);
    if (taken && taken.length > 0 && ended.status !== "succeeded") {
      const list = waiting.get(conversationId) ?? [];
      // No `runId`: the run that took them is over, so only the follow-up answers them.
      waiting.set(conversationId, [
        ...taken.map((w) => ({
          messageId: w.messageId,
          userId: w.userId,
          ...(w.originDeviceId ? { originDeviceId: w.originDeviceId } : {}),
          ...(w.automated ? { automated: true as const } : {}),
          ...(w.isTask ? { isTask: true as const } : {}),
        })),
        ...list,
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

  /**
   * OB-63: messages the user sent while this run was going, taken as extra user turns.
   * Only the conversation's own API turn does this: a subagent (depth 1), a delegated
   * helper and a card run are not the run a person is steering. The stored text is the
   * user's own and already held (H-64); the model sees it exactly as their first message.
   */
  const takeSteering: ChatCoordinator["takeSteering"] = async ({
    userId,
    conversationId,
    runId,
    state,
    foundIn,
    msgs,
  }) => {
    const list = waiting.get(conversationId);
    if (!list || list.length === 0) return;
    const mine = list.filter(
      (entry) => entry.runId === runId && entry.userId === userId,
    );
    if (mine.length === 0) return;
    const left = list.filter((entry) => !mine.includes(entry));
    if (left.length > 0) waiting.set(conversationId, left);
    else waiting.delete(conversationId);
    // Kept until this run succeeds: a Stop or a failure puts them back for the follow-up.
    steered.set(runId, [...(steered.get(runId) ?? []), ...mine]);
    for (const entry of mine) {
      const message = storage.messages.get(userId, entry.messageId);
      if (message?.role !== "user") continue;
      const turn = await historyLoader.renderModelUserTurn(
        userId,
        message,
        foundIn({ kind: "message" }),
      );
      state.markTainted(turn.taint);
      msgs.push({
        role: "user",
        content: turn.content,
        ...(turn.images.length > 0
          ? {
              images: turn.images.map((image) => ({
                mediaType: image.mediaType,
                data: image.bytes,
              })),
            }
          : {}),
      });
      // The message is no longer waiting: clients drop its "Waiting for …" label.
      stream.commit((emit) => {
        emit(userId, { type: "message.updated", data: { message } });
      });
    }
  };

  const send: AgentLoop["send"] = async (userId, params, origin) => {
    // A resend after a dropped connection carries the same clientMessageId: answer with the
    // first send's ids instead of starting a second run of the same tools (SEC-G1 G1-T7).
    if (params.clientMessageId === undefined || origin) {
      return sendOnce(userId, params, origin);
    }
    const key = `${userId}\0${params.clientMessageId}`;
    const earlier = recentSends.get(key);
    if (earlier) return earlier;
    // The promise, not its result: two resends racing each other still start one run.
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
    if (isClosing()) {
      throw new RpcError(ErrorCode.Conflict, "hub is stopping");
    }
    const at = now();
    // H-51: a bot handed the conversation here. Its task, target, devices, attendance and
    // turn budget come from the run that handed over (INV-16, T4.09), never the wire.
    const fromHandoff =
      origin !== undefined && "handoff" in origin ? origin.handoff : undefined;
    // DF-15: an order starts a separate run in the target bot's own conversation.
    const fromOrder =
      origin !== undefined && "order" in origin ? origin.order : undefined;
    // OB-63: the Hub starts the run a conversation's waiting messages waited for, over a
    // message that is already stored.
    const fromQueue =
      origin !== undefined && "queued" in origin ? origin.queued : undefined;
    // BE-01: mail to a bot's own address. The service decides verified/tainted; the loop
    // only carries it to the run and the message role.
    const fromEmail = emailOriginOf(origin);
    // Background task thread run (immediate, scheduled, or handed off).
    const fromTask =
      origin !== undefined && "task" in origin ? origin.task : undefined;
    // Scheduled one-shot follow-up or autonomous proactive check-in.
    const fromProactive =
      origin !== undefined && "proactive" in origin
        ? origin.proactive
        : undefined;
    let bot: Bot | null;
    let conversationId: ConversationId;
    let created = false;
    // OB-61: a send with only a bot goes to its main chat; only a group starts a new one.
    let group = false;
    if (params.conversationId !== undefined) {
      const conversation = storage.conversations.get(
        userId,
        params.conversationId,
      );
      // Someone else's conversation reads exactly like a missing one (PR-29).
      if (!conversation) throw notFound();
      conversationId = conversation.id;
      const wanted = fromHandoff?.botId ?? conversation.botId;
      // H-51: a turn may be handed to another participant, never to a bot the user can't
      // see or one that isn't in this conversation (INV-04). The visibility check is
      // defence in depth: a participant row can only have been written for a visible bot,
      // but a shared bot's owner can revoke it after the fact.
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
      // An existing main chat is used as it is; when there is none, the commit below
      // creates it (with this id, unless a concurrent send made it first), so a send that
      // fails its checks leaves no conversation behind.
      const main = group ? null : storage.conversations.main(userId, bot.id);
      conversationId = main?.id ?? newId("conversation");
      // Only a conversation that does not exist yet is created in the commit below.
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
      )
        throw notFound();
      replyTarget = target;
    }
    const isTask =
      fromTask !== undefined ||
      fromQueue?.isTask === true ||
      Boolean(options.taskForConversation?.(userId, conversationId));
    // SEC-33: a routine or scheduled follow-up run offers at most the tools its bot had when
    // created, so an unattended job never silently gains a tool the bot was given later.
    if (
      origin !== undefined &&
      "routineId" in origin &&
      origin.tools !== undefined
    ) {
      const frozen = new Set(origin.tools);
      bot = { ...bot, tools: bot.tools.filter((name) => frozen.has(name)) };
    } else if (fromProactive?.tools !== undefined) {
      const frozen = new Set(fromProactive.tools);
      bot = { ...bot, tools: bot.tools.filter((name) => frozen.has(name)) };
    }
    // H-51: the extra bots of a new group. Validated before anything is written, and only
    // from bots this user can see.
    const extraBotIds = [...new Set(params.botIds ?? [])].filter(
      (id) => id !== (bot as Bot).id,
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
    // OB-63: a user's message into a conversation whose chat run is still going waits for
    // it (steering) instead of failing. An internal send — a handoff, an order, the
    // follow-up below — keeps the old rule: a conversation runs one chat run at a time.
    let steerRun: RunId | undefined;
    for (const [id, run] of active) {
      if (run.conversationId !== conversationId) continue;
      if (steerRun === undefined) steerRun = id;
    }
    // External Bot Bridge: an external app's message never steers a run that is going (it
    // could be the owner's own, untainted one); the bridge answers "busy" instead.
    if (
      (origin !== undefined || params.external === true) &&
      steerRun !== undefined
    ) {
      throw new RpcError(
        ErrorCode.Conflict,
        "a run is already going in this conversation",
      );
    }
    if (steerRun === undefined) {
      // A steer starts no run, so it doesn't count against the cap; a new one does.
      // Interactive chats and background tasks use separate per-user concurrency pools.
      let mine = 0;
      const limit = isTask ? maxActiveTasksPerUser : maxActivePerUser;
      for (const run of active.values()) {
        if (run.userId === userId && Boolean(run.isTask) === isTask) mine++;
      }
      if (mine >= limit) {
        // `botId` mints a new conversation per call, so the per-conversation check alone
        // would let one user start unbounded concurrent runs.
        throw new RpcError(
          ErrorCode.RateLimited,
          isTask
            ? "too many tasks going at once"
            : "too many runs going at once",
        );
      }
    }
    // OB-63: a conversation may hold this many waiting messages. The refusal is checked
    // before anything is written or held, and names the rule, never the text.
    if (steerRun !== undefined) {
      const list = waiting.get(conversationId) ?? [];
      if (list.length >= MAX_WAITING_MESSAGES) {
        throw new RpcError(
          ErrorCode.RateLimited,
          `at most ${MAX_WAITING_MESSAGES} messages can wait for the bot`,
          { reason: "waiting_cap" },
        );
      }
    }
    // OB-63: the follow-up's trigger is a message already stored as the user's own.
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
    const runId = newId("run");
    // H-64: a credential typed into the chat is held before it is stored or sent: the
    // model, the trace and the conversation get the placeholder. A queued message was held
    // when it was stored, so its placeholder must not be held again.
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
      // H-64: a quoted target may come from an unheld source (e.g. a queued incoming email
      // or a pre-rule row). Hold any credential before copying the excerpt into `reply_to`.
      const safeTargetText = held(replyTarget.text, {
        ownerId: userId,
        runId: steerRun ?? runId,
        botId: bot.id,
        source: { kind: "message" },
        exposed: true,
      });
      // A slice can split a surrogate pair. Leave the final high surrogate out.
      const excerpt = cleanUntrusted(safeTargetText)
        .trim()
        .replace(/\s+/gu, " ")
        .slice(0, MAX_REPLY_TEXT)
        .replace(/[\uD800-\uDBFF]$/, "");
      replyTo = {
        messageId: replyTarget.id,
        role: replyTarget.role,
        text: excerpt,
        ...(replyTarget.attachments?.length ? { hasAttachments: true } : {}),
      };
    }
    // OB-47: a message with no text still needs a title; it is the Hub's own word, not the
    // file's (an untrusted name makes a better label in the message than in the sidebar).
    const attachmentIds = queuedMessage ? [] : (params.attachments ?? []);
    const title =
      titleFrom(text) || (attachmentIds.length > 0 ? "Attachment" : "");
    // H-51: a handoff's task, devices, attendance and turn budget come from the run that
    // handed over (INV-16, T4.09), never the wire.
    const run = stream.commit((emit) => {
      // OB-47: claiming is part of this commit, so a send either stores the message with
      // exactly its own uploads or stores nothing and leaves every upload unclaimed. A
      // refusal is the same NotFound whatever the reason, so an id is never an oracle.
      const attachments =
        attachmentIds.length > 0
          ? options.attachments?.claimUploads(userId, attachmentIds)
          : [];
      if (attachments === null) throw notFound();
      if (attachmentIds.length > 0 && attachments === undefined)
        throw notFound();
      const uploaded = attachments ?? [];
      // OB-47: an attached file is a file the user handed over, so it taints with the
      // existing `file` source. A new `upload` value would break every deployed client's
      // parser (`TrustSource`), and the client drops the whole event when it sees one.
      // OB-63: a queued follow-up's trigger may carry such a file too.
      const uploadTaint: TrustSource[] =
        uploaded.length > 0 || (queuedMessage?.attachments?.length ?? 0) > 0
          ? ["file"]
          : [];
      // OB-61: a message is activity, so it restarts a topical chat's idle clock (and the
      // column's "last activity") instead of letting a used chat expire on its age. A new
      // conversation already has this timestamp; only an existing one is touched.
      const touch = (sendEvent: typeof emit) => {
        if (created) return;
        const touched = storage.conversations.update(userId, conversationId, {
          updatedAt: at,
        });
        if (touched) {
          sendEvent(userId, {
            type: "conversation.updated",
            data: { conversation: touched },
          });
        }
      };
      if (created) {
        const lead = bot as Bot;
        if (group) {
          // H-51 review 6: a group's extras are inserted with the conversation itself, so
          // the lead is not deleted and re-inserted by a separate `setParticipants` call.
          const id = conversationId;
          storage.conversations.create(userId, {
            id,
            botId: lead.id,
            title: title || "New conversation",
            createdAt: at,
            updatedAt: at,
            // OB-61: a group is always a topical chat; it is one-off by nature.
            kind: "topic",
            expiryDays: DEFAULT_TOPIC_EXPIRY_DAYS,
            ...(extraBotIds.length > 0
              ? { participantBotIds: [lead.id, ...extraBotIds] }
              : {}),
          });
          const conversation = storage.conversations.get(userId, id);
          if (!conversation) throw new Error("conversation vanished");
          conversationId = id;
          emit(userId, {
            type: "conversation.created",
            data: { conversation },
          });
        } else {
          // OB-61: one main chat per user and bot, created on first use in this commit so
          // its creation and its first message move together.
          const minted = conversationId;
          const main = storage.conversations.getOrCreateMain(userId, {
            id: minted,
            botId: lead.id,
            title: lead.name,
            at,
          });
          conversationId = main.id;
          // A concurrent first send made it already: that one announced it.
          if (main.id === minted) {
            emit(userId, {
              type: "conversation.created",
              data: { conversation: main },
            });
          }
        }
      }
      if (queuedMessage === null && !fromProactive) {
        // H-51: a handoff's task is another model's words, not the user's and not the Hub's.
        // It is stored as a `system` message (the only non-user role the schema has, and one
        // the UI does not render), but `loadHistory` never lets it become a later run's system
        // prompt: it is fenced as untrusted content in a user turn and taints the run
        // (INV-10, INV-11, INV-15). For the first run `triggerMessageId` is the user's real
        // message; a handoff run points at its task.
        const role =
          fromHandoff || fromOrder
            ? "system"
            : fromEmail
              ? emailMessageRole(fromEmail)
              : "user";
        const message = storage.messages.create(userId, {
          id: messageId,
          conversationId,
          role,
          text,
          final: true,
          ...(replyTo ? { replyToMessageId: replyTo.messageId, replyTo } : {}),
          ...(uploaded.length > 0 ? { attachments: uploaded } : {}),
          ...(fromEmail ? emailMessageFields(fromEmail) : {}),
          // H-51: the task points at the run that wrote it (the handing-off run), so history
          // carries that run's taint, never the peer's own (review 90 #4). DF-15's order is
          // another model's words too.
          ...(fromHandoff
            ? { runId: fromHandoff.parentRunId }
            : fromOrder
              ? { runId: fromOrder.parentRunId }
              : {}),
          createdAt: at,
        });
        // B7: an external app's message keeps who sent it, whatever later happens to the app.
        if (params.external === true && params.externalApp !== undefined)
          storage.messages.setExternalApp(
            userId,
            message.id,
            params.externalApp,
            at,
          );
        // OB-63: a message that waits for the going run says so in its event, so every
        // client shows it at once with its "Waiting for …" label. The flag is not stored:
        // the list is in memory, and taking the message (or restarting the Hub) clears it.
        emit(userId, {
          type: "message.created",
          data: {
            message: {
              ...message,
              ...(!origin && params.clientMessageId
                ? { clientMessageId: params.clientMessageId }
                : {}),
              ...(steerRun === undefined ? {} : { waiting: true }),
            },
          },
        });
        if (steerRun !== undefined) {
          touch(emit);
          return { waiting: true as const, message };
        }
      }
      // OB-63: a run starting now owns the conversation's waiting messages: they were
      // stored before its history is read, so the model sees them without resending. An
      // event per message clears their labels.
      clearWaiting(userId, conversationId, emit);
      const taskTaint: TrustSource[] = fromTask?.tainted
        ? fromTask.taintSources && fromTask.taintSources.length > 0
          ? [...fromTask.taintSources]
          : ["model"]
        : [];
      const combinedTaskTaint = [...taskTaint, ...uploadTaint];
      const proactiveTaint: TrustSource[] = fromProactive?.tainted
        ? fromProactive.taintSources && fromProactive.taintSources.length > 0
          ? [...fromProactive.taintSources]
          : ["model"]
        : [];
      const combinedProactiveTaint = [...proactiveTaint, ...uploadTaint];
      // External Bot Bridge: another program's words, so the run is tainted from its start
      // (INV-10). `model` is the closest existing source; a new value would break every
      // deployed client's `TrustSource` parser.
      const externalTaint: TrustSource[] =
        params.external === true ? ["model"] : [];
      const originDeviceId = params.originDeviceId ?? fromTask?.originDeviceId;
      const started = storage.runs.create(userId, {
        id: runId,
        conversationId,
        botId: (bot as Bot).id,
        ...(fromProactive ? {} : { triggerMessageId: messageId }),
        status: "running",
        startedAt: at,
        ...(origin && "routineId" in origin
          ? { trigger: "routine" as const, routineId: origin.routineId }
          : {}),
        ...(fromEmail ? emailRunFields(fromEmail) : {}),
        ...(fromProactive
          ? {
              trigger: "proactive" as const,
              ...(combinedProactiveTaint.length > 0
                ? { tainted: true, taintSources: combinedProactiveTaint }
                : {}),
            }
          : fromTask
            ? {
                trigger: "task" as const,
                ...(fromTask.sourceRunId
                  ? { parentRunId: fromTask.sourceRunId }
                  : {}),
                ...(combinedTaskTaint.length > 0
                  ? { tainted: true, taintSources: combinedTaskTaint }
                  : {}),
              }
            : fromHandoff
              ? {
                  trigger: "delegation" as const,
                  parentRunId: fromHandoff.parentRunId,
                  tainted: fromHandoff.tainted || uploadTaint.length > 0,
                  taintSources: [...fromHandoff.taintSources, ...uploadTaint],
                }
              : fromOrder
                ? {
                    trigger: "order" as const,
                    parentRunId: fromOrder.parentRunId,
                    tainted: fromOrder.tainted || uploadTaint.length > 0,
                    taintSources: [...fromOrder.taintSources, ...uploadTaint],
                  }
                : externalTaint.length + uploadTaint.length > 0
                  ? {
                      tainted: true,
                      taintSources: [...externalTaint, ...uploadTaint],
                    }
                  : {}),
        ...(originDeviceId ? { originDeviceId } : {}),
      });
      emit(userId, { type: "run.started", data: { run: started } });
      if (!fromProactive) touch(emit);
      return { waiting: false as const, run: started };
    });
    // A stable id for the closures below (TS cannot keep the `let` narrowed).
    const chatId = conversationId;

    if (run.waiting) {
      // The message waits for the run already going. It starts no run, so `done` is that
      // run's: when it finishes, the message has either been steered into it or is answered
      // by the follow-up.
      if (steerRun === undefined)
        throw new Error("a waiting message needs a run");
      const ongoing = active.get(steerRun);
      if (!ongoing) throw new Error("the run a message waited for vanished");
      waiting.set(conversationId, [
        ...(waiting.get(conversationId) ?? []),
        {
          messageId,
          userId,
          runId: steerRun,
          ...(params.originDeviceId
            ? { originDeviceId: params.originDeviceId }
            : {}),
          ...(params.automated ? { automated: true as const } : {}),
          ...(ongoing.isTask ? { isTask: true as const } : {}),
        },
      ]);
      return {
        conversationId,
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
    // OB-63: a queued message is still the user's own words, so a command it spells acts
    // as it would have on a direct send; a handoff's or an order's text never is.
    const command =
      origin !== undefined && fromQueue === undefined
        ? undefined
        : options.command;
    // `done` never rejects: an unhandled rejection here would take the whole Hub down
    // (review M2), for a failure that belongs to one run.
    const done = (async () => {
      // Let the RPC response flush before runtime setup, history, commands or model work.
      // Also register `active` before any executor can complete or re-enter `send`.
      await Bun.sleep(0);
      if (controller.signal.aborted) return finish(userId, runId, "cancelled");
      const reply = command?.(userId, chatId, text) ?? null;
      return reply === null
        ? executeChatRun(
            userId,
            bot,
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
        // Recording the end failed too (the run's conversation was deleted, or the
        // database is failing). Report a failed run to the caller; storage keeps what it has.
        logger.error("could not record the end of a run", {
          runId,
          error: errorName(again),
        });
        const fallback: Run = {
          ...startedRun,
          status: "failed",
          error: crashed,
          finishedAt: now(),
        };
        return fallback;
      }
    });
    active.set(runId, {
      userId,
      conversationId: chatId,
      botId: bot.id,
      controller,
      done,
      ...(isTask ? { isTask: true } : {}),
    });
    void done.finally(() => {
      active.delete(runId);
      explicitlyCancelled.delete(runId);
    });
    const onRunEnd = options.onRunEnd;
    if (onRunEnd) {
      void done.then((ended) => {
        try {
          onRunEnd(userId, ended);
        } catch (e) {
          logger.warn("a run-end listener failed", {
            runId,
            error: errorName(e),
          });
        }
      });
    }
    // H-51: a run that handed the conversation off starts the next bot's run once this one
    // has left `active` (the `finally` above runs first), so one conversation still runs
    // one bot at a time. The new run inherits the handoff's taint (INV-10), its devices, its
    // attendance and the chain's remaining turn budget (INV-16, T4.09).
    void done.then((ended) => {
      handoffs.dispatchQueuedHandoff({
        userId,
        conversationId: chatId,
        runId,
        ended,
        sendOnce,
      });
    });
    // OB-63: a message that was still waiting when this run ended is answered by one
    // follow-up run, started once this run has left `active` and any handoff run has taken
    // the conversation. A message this run steered in and did not get to answer goes back
    // on the list first, so a Stop never swallows it.
    void done.then((ended) => {
      try {
        settleSteering(userId, conversationId, runId, ended);
      } catch (e) {
        logger.warn("could not settle a conversation's waiting messages", {
          runId,
          error: errorName(e),
        });
      }
    });
    return { conversationId, messageId, runId, done };
  };

  /**
   * Aborts an active run on explicit user/bot Stop, recording durable `user_stopped` intent
   * in SQLite before signalling the controller so a crash before `finish()` never turns an
   * acknowledged Stop into a restart recovery. Immutable on first abort: a late Stop never
   * overrides an in-progress Hub shutdown.
   */
  const abortExplicitly = (runId: RunId, run: ActiveRun): void => {
    if (run.controller.signal.aborted) return;
    explicitlyCancelled.add(runId);
    try {
      const current = storage.runs.get(run.userId, runId);
      if (current && !TERMINAL_RUN_STATUSES.includes(current.status)) {
        storage.runs.update(run.userId, runId, { error: USER_STOPPED_ERROR });
      }
    } catch {
      // Best-effort crash marker; aborting the in-flight run must still happen immediately.
    }
    run.controller.abort(ABORT_REASON_EXPLICIT);
  };

  const cancel: AgentLoop["cancel"] = (userId, runId) => {
    const run = active.get(runId);
    // Another user's run id gets the same answer as an unknown one.
    if (run) {
      if (run.userId !== userId) return false;
      abortExplicitly(runId, run);
      return true;
    }
    // A delegated run is not in `active`; it is stopped through its parent, which shares
    // the same signal, while it is still running (H-41 review 5).
    const child = storage.runs.get(userId, runId);
    if (child?.status === "running" && child.parentRunId) {
      return cancel(userId, child.parentRunId);
    }
    return false;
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

  /**
   * Resolves an excluded run ID to its active ancestor when a delegated child run
   * (not directly in `active`, matching `cancel()`) excludes itself during self-settle.
   */
  const resolveExcludedActiveRun = (
    userId: UserId,
    excludeRunId: RunId | undefined,
  ): RunId | undefined => {
    if (!excludeRunId) return undefined;
    if (active.has(excludeRunId)) return excludeRunId;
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

  /**
   * OB-66: every run going in one conversation stops, as `conversation.restart` has always
   * done for its own chat. A run already aborting is not counted twice, so the number is
   * what this call stopped.
   */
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
      // A settling turn may finish its reply, but must not start another turn.
      // Also discard work from runs already aborting before their done handlers run.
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

  // OB-66: the caller (owner-only `bot.delete`) already checked the bot is theirs. Stopping
  // across users is the point: a shared bot's members' turns on it must stop too.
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
          // No origin: a run from the wire is always the user's own (H-30). OB-99: nor may
          // the wire mark itself automated (or not); only the Hub's own callers set that.
          const {
            automated: _wire,
            external: _external,
            externalApp: _externalApp,
            externalReadScopes: _externalReadScopes,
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
          const conversation = storage.conversations.get(
            userId,
            params.conversationId,
          );
          if (!conversation) throw notFound();
          return storage.messages.pageBefore(userId, conversation.id, {
            ...(params.before !== undefined ? { before: params.before } : {}),
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
          });
        },
        // OB-32: stop the conversation's turns and drop its runtime sessions, so the next
        // message starts fresh with the bots as they are now. The caller's own only.
        "conversation.restart": (conn, params) => {
          const userId = conn.identity.userId;
          const conversation = storage.conversations.get(
            userId,
            params.conversationId,
          );
          if (!conversation) throw notFound();
          restarts.set(
            params.conversationId,
            (restarts.get(params.conversationId) ?? 0) + 1,
          );
          // OB-63: the waiting messages stay, but no run that is stopping can take them
          // as a steer any more. The fresh run after the stop answers them.
          const queued = waiting.get(params.conversationId);
          if (queued) {
            for (const entry of queued) delete entry.runId;
          }
          // OB-66: the same stop `conversation.delete` uses.
          const stopped = stopConversation(userId, params.conversationId);
          const cleared = storage.runtimeSessions.clear(
            userId,
            params.conversationId,
          );
          // OB-62: the transcript keeps a line where the fresh context starts, and from
          // here on no brain gets what is above it. Open clients draw it at once.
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
        // OB-61: a one-off chat with a bot, with fresh context. A group is always a
        // topic; a main chat is made by `chat.send` on first use, never here.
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
              expiryDays:
                params.expiryDays === undefined
                  ? DEFAULT_TOPIC_EXPIRY_DAYS
                  : params.expiryDays,
            });
            emit(userId, {
              type: "conversation.created",
              data: { conversation: created },
            });
            return created;
          });
          return { conversation };
        },
        // OB-61: a topic's title and expiry are the user's; a main chat's title is its
        // bot's name and it never expires, so changing either is refused.
        "conversation.update": (conn, params) => {
          const userId = conn.identity.userId;
          const conversation = storage.conversations.get(
            userId,
            params.conversationId,
          );
          if (!conversation) throw notFound();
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
        // OB-66: delete a topical or group chat outright. Only the caller's own; a main
        // chat is refused, and so is a card run's own conversation (its project keeps it
        // as the run's record). A run going stops first, the way a restart stops it, and
        // the uploads only this chat named go with it. Its audit rows stay (INV-20).
        "conversation.delete": async (conn, params) => {
          const userId = conn.identity.userId;
          const conversation = storage.conversations.get(
            userId,
            params.conversationId,
          );
          if (!conversation) throw notFound();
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
          // OB-66: a turn still going is stopped before its rows go, so it can't keep
          // working on a chat the user deleted. Its waiting messages have nothing left
          // to answer them.
          stopConversation(userId, conversation.id);
          waiting.delete(conversation.id);
          pendingFollowUps.delete(conversation.id);
          // Read before the rows go: an upload is claimed by exactly one message, but the
          // check below keeps a still-referenced one anyway.
          const uploads = storage.messages.attachmentIds(
            userId,
            conversation.id,
          );
          stream.deleteConversation(userId, conversation.id);
          if (options.attachments) {
            for (const id of uploads) {
              if (storage.messages.attachmentReferenced(id)) continue;
              await options.attachments.remove(userId, id);
            }
          }
          return { deleted: true };
        },
        // H-51: change who is in a group. The conversation must be the caller's (get
        // enforces it), and every named bot must be one they can see.
        "conversation.setBots": (conn, params) => {
          const userId = conn.identity.userId;
          const conversation = storage.conversations.get(
            userId,
            params.conversationId,
          );
          if (!conversation) throw notFound();
          // The lead always stays, first: it is `conversation.botId` and nothing may
          // drop it. The cap counts it, so a group is never larger than the schema says.
          const botIds = [...new Set(params.botIds)].filter(
            (id) => id !== conversation.botId,
          );
          // OB-61: a main chat is one bot's own. A group there would stay `main`, so every
          // later send to that bot alone would land in the group (Sol, #476). A group is
          // a topical chat.
          if (conversation.kind === "main" && botIds.length > 0) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "a main chat has one bot; start a topical chat for a group",
            );
          }
          // External Bot Bridge: an app's dedicated thread is one bot's, the one the app was
          // allowed. Another participant would answer the app without being on its allowlist.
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

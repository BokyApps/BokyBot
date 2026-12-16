/**
 * Push notifications (H-31, S-07): Web Push wake-ups for the three moments that matter
 * away from the desk — an approval needed, a run finished, a routine result — plus a
 * project note (H-82).
 *
 * The subscription methods are unremarkable; the sender is the security-sensitive part and
 * lives in `sender.ts` (SEC-28). This module decides *when* to wake a user and which of
 * their subscriptions to try:
 * - a wake-up is content-free by default (`webpush.ts`), so a push service learns only
 *   "something happened, for this endpoint"; the client fetches the real event over its
 *   connection. A subscription that asked for a preview (AA-03) gets the v1 JSON instead;
 *   content-free stays the default for every existing and browser subscription;
 * - a subscription belongs to the user and the session that registered it, so a revoked
 *   session (INV-17) stops being woken. A preview only ever goes to the user the event
 *   belongs to: an approval addressed to a device owner who did not have the conversation
 *   (OQ-01) falls back to content-free;
 * - `404`/`410` deletes a dead subscription; `429` and other failures back it off (after
 *   `maxFailures` consecutive failures it is left alone until it is re-registered).
 */
import type { Database } from "bun:sqlite";
import {
  type BotId,
  type ClientToHub,
  type Conversation,
  type ConversationId,
  ErrorCode,
  type Event,
  type Message,
  type NotificationCategory,
  type NotificationPreferences,
  type PushSubscriptionId,
  RpcError,
  type Run,
  type Task,
  type UserId,
} from "@bokybot/protocol";
import { HUB_RESTART_ERROR_CODE } from "../agent/runs/shared.ts";
import { bridgeStore } from "../bridge/store.ts";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import {
  resolveTaskTargetConversation,
  type TaskTargetLookup,
  tasksRepo,
} from "../projects/index.ts";
import { botsRepo } from "../storage/bots.ts";
import { conversationsRepo } from "../storage/conversations.ts";
import { devicesRepo } from "../storage/devices.ts";
import { messagesRepo } from "../storage/messages.ts";
import { runsRepo } from "../storage/runs.ts";
import {
  buildPreview,
  cleanPreviewText,
  clipPreviewText,
  joinTruncated,
  joinWithContext,
  PREVIEW_BODY_MAX,
  PREVIEW_NAME_MAX,
} from "./preview.ts";
import { pushRepo } from "./repo.ts";
import type { PushRequest, PushSender } from "./sender.ts";

/** How many consecutive send failures before an endpoint is left alone. */
export const PUSH_MAX_FAILURES = 5;
/** How many endpoints one user may register (H-31 review: a member can't exhaust the Hub). */
export const PUSH_MAX_SUBSCRIPTIONS = 10;
/** How many push sends the Hub runs at once, across every user. */
export const PUSH_MAX_IN_FLIGHT = 4;

export interface PushServiceOptions {
  db: Database;
  /** The Hub's VAPID public key, base64url, for `push.config`. */
  vapidPublicKey: string;
  send: PushSender;
  /** H-84: true for an event whose wake-up is held (a project's quiet hours). */
  held?: (event: Event) => boolean;
  /**
   * Called after `push.preferences.set` changed a user's categories, so the Hub can tell
   * that user's other connected clients (`push.preferences.changed`). Best effort: a throw
   * is logged and the RPC still answers with the saved preferences.
   */
  onPreferencesChanged?: (
    userId: UserId,
    preferences: NotificationPreferences,
  ) => void;
  logger: Logger;
  now?: () => number;
  maxFailures?: number;
}

export interface PushService {
  readonly handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
  /** Wakes `userId` for the interesting events in a commit. Never throws; sends async. */
  notify(userId: UserId, events: readonly Event[]): void;
  /** A session was revoked: forget the subscriptions it registered. */
  removeSessions(sessions: readonly string[]): void;
  /** A user was disabled: forget all their subscriptions. */
  removeUser(userId: UserId): void;
  /** Waits for the sends in flight (bounded by the sender's timeout). */
  close(): Promise<void>;
}

/** The wake-up a committed event asks for, or null if it doesn't. */
function wakeFor(
  event: Event,
  answered: (run: Run) => boolean,
  parentSucceeded: (run: Run) => boolean,
  isTaskConversation: (run: Run) => boolean,
  isHubNotice: (message: Message) => boolean,
): {
  urgency: "high" | "normal";
  topic: string;
  category: NotificationCategory;
} | null {
  if (event.type === "approval.requested") {
    return { urgency: "high", topic: "approval", category: "approvals" };
  }
  if (
    event.type === "secret.requested" &&
    event.data.request.status === "pending"
  ) {
    return { urgency: "high", topic: "approval", category: "approvals" };
  }
  if (
    (event.type === "browser.help" || event.type === "desktop.help") &&
    event.data.help.status === "waiting"
  ) {
    return { urgency: "high", topic: "approval", category: "approvals" };
  }
  // OB-78c: only a recipe that stopped working is news; a draft or a save is not.
  if (
    event.type === "recipe.changed" &&
    event.data.recipe.status === "broken"
  ) {
    return { urgency: "normal", topic: "recipe", category: "errors" };
  }
  if (event.type === "message.created") {
    const message = event.data.message;
    // H-51 review 90 #4: the Hub's "the next bot could not start" notice is a final
    // assistant message with no `runId` — a bot's own answer always carries one. When a
    // handoff hop can't start, that notice is the only news the user gets, so wake for it.
    //
    // Every other message stays quiet: a bot's answer (a task's report in the main chat
    // included) carries its run's `runId` and is announced once at `run.finished`, under
    // that run's category, so a disabled category (`tasks`) is never bypassed here.
    if (isHubNotice(message)) {
      return { urgency: "normal", topic: "error", category: "errors" };
    }
    return null;
  }
  if (event.type === "run.finished") {
    const run = event.data.run;
    // H-51: a run that handed the conversation to another bot ends succeeded with no answer
    // of its own, and an H-41 delegated/subagent helper ends with its report in the parent,
    // not the chat. Only a run that wrote an answer is the user's news; without this the
    // user is woken when the handing-off run ends and never when the answer arrives
    // (review 90 #3). A handoff run's answer is its own, so it does wake.
    //
    // A delegation run whose parent *succeeded* is a handoff hop: only a succeeded parent
    // handed the conversation off and stopped, so however the hop ends (failed or
    // cancelled, with no answer) the user must still learn the chain died (review 90 #3).
    // An H-41 helper's parent is still running and waiting for its report, so a failed
    // helper stays quiet; checking the parent's status, not just that it ended, also stops
    // a cancelled parent's helper from waking the user twice (review 90 #6).
    if (run.trigger === "proactive") {
      if (run.status === "succeeded" && answered(run)) {
        return { urgency: "normal", topic: "proactive", category: "messages" };
      }
      return null;
    }
    // A background task's run a Hub restart interrupted is not the user's news: the task
    // resumes on its own, and one that stops resuming says so in its target chat.
    if (
      run.status === "cancelled" &&
      run.error?.code === HUB_RESTART_ERROR_CODE &&
      (isTaskConversation(run) || run.trigger === "task")
    ) {
      return null;
    }
    if (
      !answered(run) &&
      (run.status === "succeeded" ||
        (run.trigger === "delegation" && !parentSucceeded(run)))
    ) {
      return null;
    }
    if (run.status === "failed") {
      return { urgency: "normal", topic: "error", category: "errors" };
    }
    if (isTaskConversation(run) || run.trigger === "task") {
      return { urgency: "normal", topic: "task", category: "tasks" };
    }
    // A routine run is unattended, so its result is a routine wake-up.
    if (run.trigger === "routine") {
      return { urgency: "normal", topic: "routine", category: "routines" };
    }
    return { urgency: "normal", topic: "run", category: "messages" };
  }
  return null;
}

/** Shared by native live events and encrypted push; no message or secret text. */
function notificationIdFor(event: Event): string {
  switch (event.type) {
    case "run.finished":
      return `run:${event.data.run.id}`;
    case "message.created":
      return `message:${event.data.message.id}`;
    case "approval.requested":
      return `approval:${event.data.approval.id}`;
    case "secret.requested":
      return `secret:${event.data.request.id}`;
    default:
      return `event:${event.seq}`;
  }
}

export function createPush(options: PushServiceOptions): PushService {
  const { db, logger } = options;
  const now = options.now ?? Date.now;
  const maxFailures = options.maxFailures ?? PUSH_MAX_FAILURES;
  const repo = pushRepo(db, now);
  const messages = messagesRepo(db);
  const runs = runsRepo(db);
  const bots = botsRepo(db, now);
  const conversations = conversationsRepo(db, now);
  const devices = devicesRepo(db);
  const tasks = tasksRepo(db);
  const bridge = bridgeStore(db);
  const targetLookup: TaskTargetLookup = {
    getConversation: (u: UserId, id: ConversationId) =>
      conversations.get(u, id),
    mainConversation: (u: UserId, botId: BotId) => conversations.main(u, botId),
    getTaskByConversation: (u: UserId, id: ConversationId) =>
      tasks.getByConversation(u, id),
    getBot: (u: UserId, botId: BotId) => bots.get(u, botId),
  };
  // H-51: a run's own answer is a final assistant message carrying its `runId`; a handed-off
  // run (or a delegated helper) has none. Read straight from storage so the wake decision
  // does not depend on the run's in-memory state, and the SQL stays in `storage/`
  // (review 90 #3, #6, #5).
  const answered = (run: Run): boolean =>
    messages.hasFinalForRun(run.userId, run.conversationId, run.id);
  // A delegation run whose parent run *succeeded* is a handoff hop, not an H-41 helper: a
  // successful parent handed the conversation off and stopped, and `loop` only starts a hop
  // from a succeeded parent. A helper's parent is running, or was cancelled, so it can never
  // look like a hop (review 90 #3, #6).
  const parentSucceeded = (run: Run): boolean =>
    run.parentRunId
      ? runs.get(run.userId, run.parentRunId)?.status === "succeeded"
      : false;
  // A Hub-authored notice (H-51 "could not start") is a final assistant message with no
  // `runId`. The External Bot Bridge's copy of a bot's outbound message to an app has the
  // same shape, but it is written mid-run into the app's dedicated thread: it is neither an
  // error nor news of its own (the run that sent it wakes the user under its own category,
  // `tasks` and `routines` included), so it stays quiet.
  const isHubNotice = (message: Message): boolean =>
    message.role === "assistant" &&
    message.final &&
    !message.runId &&
    message.boundary === undefined &&
    bridge.threadOf(message.conversationId) === null;

  const sanitize = (text: string | undefined): string =>
    text ? cleanPreviewText(logger.scrub(cleanPreviewText(text))) : "";

  const topicalTitleOf = (
    conversation: Conversation | null,
    botName?: string,
  ): string => {
    if (!conversation || conversation.kind === "main") return "";
    const title = sanitize(conversation.title);
    if (!title) return "";
    if (botName && title === botName) return "";
    return title;
  };

  function resolveChatContext(
    userId: UserId,
    conversationId: ConversationId,
    botIdOverride?: BotId,
  ): {
    conversation: Conversation | null;
    task: Task | null;
    botId: BotId | undefined;
    botName: string;
  } {
    const conversation = conversations.get(userId, conversationId);
    const task = tasks.getByConversation(userId, conversationId);
    const botId = botIdOverride ?? conversation?.botId ?? task?.botId;
    const bot = botId ? bots.getVisible(userId, botId) : null;
    return {
      conversation,
      task,
      botId,
      botName: sanitize(bot?.name),
    };
  }

  /**
   * Privacy-safe v1 summary payload for `content: "summary"` subscriptions.
   * NEVER includes raw message text, tool arguments, approval `summary`, raw
   * `run.error.message`, or secret labels/purposes/commands/hosts/reasons.
   * Re-checks `userId` ownership before any lookup so cross-user events stay content-free.
   */
  function summaryFor(userId: UserId, event: Event): Uint8Array | null {
    switch (event.type) {
      case "approval.requested": {
        const approval = event.data.approval;
        // OQ-01: cross-user device owner approval must stay content-free.
        if (approval.userId !== userId) return null;
        const { conversation, task, botId, botName } = resolveChatContext(
          userId,
          approval.conversationId,
        );
        const device = approval.deviceId
          ? devices.get(userId, approval.deviceId)
          : null;
        const title = botName
          ? joinTruncated("Approval needed", botName, " — ", PREVIEW_NAME_MAX)
          : "Approval needed";
        const tool = sanitize(approval.tool) || "Action requested";
        const deviceName = sanitize(device?.name);
        const action = deviceName ? `${tool} on ${deviceName}` : tool;
        const taskTitle = sanitize(task?.title);
        const chatTitle = task ? "" : topicalTitleOf(conversation, botName);
        const context = taskTitle || chatTitle;
        const body = context
          ? joinWithContext(context, action, " · ", PREVIEW_BODY_MAX)
          : clipPreviewText(action, PREVIEW_BODY_MAX);
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: "approval",
            title,
            body,
            at: event.ts,
            conversationId: approval.conversationId,
            ...(task ? { taskId: task.id } : {}),
            ...(botId ? { botId } : {}),
            ...(botName ? { botName } : {}),
          },
          logger.scrub,
        );
      }
      case "secret.requested": {
        const request = event.data.request;
        if (request.userId !== userId || request.status !== "pending") {
          return null;
        }
        const { conversation, task, botName } = resolveChatContext(
          userId,
          request.conversationId,
          request.botId,
        );
        const title = botName
          ? joinTruncated("Approval needed", botName, " — ", PREVIEW_NAME_MAX)
          : "Approval needed";
        const taskTitle = sanitize(task?.title);
        const chatTitle = task ? "" : topicalTitleOf(conversation, botName);
        const context = taskTitle || chatTitle;
        const body = context
          ? joinWithContext(
              context,
              "Secret requested",
              " · ",
              PREVIEW_BODY_MAX,
            )
          : "Secret requested";
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: "approval",
            title,
            body,
            at: event.ts,
            conversationId: request.conversationId,
            ...(task ? { taskId: task.id } : {}),
            botId: request.botId,
            ...(botName ? { botName } : {}),
          },
          logger.scrub,
        );
      }
      case "browser.help":
      case "desktop.help": {
        const help = event.data.help;
        if (help.userId !== userId || help.status !== "waiting") return null;
        const { conversation, task, botName } = resolveChatContext(
          userId,
          help.conversationId,
          help.botId,
        );
        const title = botName
          ? joinTruncated("Approval needed", botName, " — ", PREVIEW_NAME_MAX)
          : "Approval needed";
        const taskTitle = sanitize(task?.title);
        const chatTitle = task ? "" : topicalTitleOf(conversation, botName);
        const context = taskTitle || chatTitle;
        const body = context
          ? joinWithContext(context, "Help needed", " · ", PREVIEW_BODY_MAX)
          : "Help needed";
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: "approval",
            title,
            body,
            at: event.ts,
            conversationId: help.conversationId,
            ...(task ? { taskId: task.id } : {}),
            botId: help.botId,
            ...(botName ? { botName } : {}),
          },
          logger.scrub,
        );
      }
      case "recipe.changed": {
        const recipe = event.data.recipe;
        if (recipe.userId !== userId || recipe.status !== "broken") {
          return null;
        }
        const recipeName = sanitize(recipe.name);
        const body = recipeName
          ? joinTruncated("Recipe broken", recipeName, ": ", PREVIEW_BODY_MAX)
          : "Recipe broken";
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: "error",
            title: "Error — BokyBot",
            body,
            at: event.ts,
          },
          logger.scrub,
        );
      }
      case "message.created": {
        const message = event.data.message;
        if (message.userId !== userId) return null;
        if (!isHubNotice(message)) return null;
        const { conversation, task, botId, botName } = resolveChatContext(
          userId,
          message.conversationId,
        );
        const title = botName
          ? joinTruncated("Error", botName, " — ", PREVIEW_NAME_MAX)
          : "Error — BokyBot";
        const taskTitle = sanitize(task?.title);
        const chatTitle = task ? "" : topicalTitleOf(conversation, botName);
        const body = task
          ? taskTitle
            ? joinTruncated("Task failed", taskTitle, ": ", PREVIEW_BODY_MAX)
            : "Task failed"
          : chatTitle
            ? joinTruncated("Error", chatTitle, " · ", PREVIEW_BODY_MAX)
            : "Something went wrong";
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: "error",
            title,
            body,
            at: event.ts,
            conversationId: message.conversationId,
            ...(task ? { taskId: task.id } : {}),
            ...(botId ? { botId } : {}),
            ...(botName ? { botName } : {}),
          },
          logger.scrub,
        );
      }
      case "run.finished": {
        const run = event.data.run;
        if (run.userId !== userId) return null;
        const { conversation, task, botName } = resolveChatContext(
          userId,
          run.conversationId,
          run.botId,
        );
        const taskTitle = sanitize(task?.title);
        const sourceConv =
          task?.sourceConversationId &&
          task.sourceConversationId !== task.conversationId
            ? conversations.get(userId, task.sourceConversationId)
            : null;
        const sourceChatTitle = topicalTitleOf(sourceConv);

        if (run.status === "failed") {
          const title = botName
            ? joinTruncated("Error", botName, " — ", PREVIEW_NAME_MAX)
            : "Error — BokyBot";
          let body: string;
          if (task) {
            if (taskTitle && sourceChatTitle && sourceChatTitle !== taskTitle) {
              const prefix = "Task failed: ";
              const combined = joinTruncated(
                taskTitle,
                sourceChatTitle,
                " · ",
                PREVIEW_BODY_MAX - prefix.length,
              );
              body = `${prefix}${combined}`;
            } else if (taskTitle) {
              body = joinTruncated(
                "Task failed",
                taskTitle,
                ": ",
                PREVIEW_BODY_MAX,
              );
            } else if (sourceChatTitle) {
              body = joinTruncated(
                "Task failed",
                sourceChatTitle,
                " · ",
                PREVIEW_BODY_MAX,
              );
            } else {
              body = "Task failed";
            }
          } else {
            const chatTitle = topicalTitleOf(conversation, botName);
            body = chatTitle
              ? joinTruncated("Run failed", chatTitle, " · ", PREVIEW_BODY_MAX)
              : "Run failed";
          }
          return buildPreview(
            {
              notificationId: notificationIdFor(event),
              kind: "error",
              title,
              body,
              at: event.ts,
              conversationId: run.conversationId,
              ...(task ? { taskId: task.id } : {}),
              botId: run.botId,
              ...(botName ? { botName } : {}),
            },
            logger.scrub,
          );
        }

        if (run.status === "succeeded" && task) {
          const title = botName
            ? joinTruncated("Task completed", botName, " — ", PREVIEW_NAME_MAX)
            : "Task completed";
          let body: string;
          if (taskTitle && sourceChatTitle && sourceChatTitle !== taskTitle) {
            body = joinTruncated(
              taskTitle,
              sourceChatTitle,
              " · ",
              PREVIEW_BODY_MAX,
            );
          } else if (taskTitle) {
            body = clipPreviewText(taskTitle, PREVIEW_BODY_MAX);
          } else if (sourceChatTitle) {
            body = clipPreviewText(sourceChatTitle, PREVIEW_BODY_MAX);
          } else {
            body = "Task finished";
          }
          return buildPreview(
            {
              notificationId: notificationIdFor(event),
              kind: "task",
              title,
              body,
              at: event.ts,
              conversationId: run.conversationId,
              taskId: task.id,
              botId: run.botId,
              ...(botName ? { botName } : {}),
            },
            logger.scrub,
          );
        }

        const chatTitle = task ? "" : topicalTitleOf(conversation, botName);
        const title =
          botName && chatTitle
            ? joinTruncated(botName, chatTitle, " · ", PREVIEW_NAME_MAX)
            : botName
              ? clipPreviewText(botName, PREVIEW_NAME_MAX)
              : chatTitle
                ? clipPreviewText(chatTitle, PREVIEW_NAME_MAX)
                : "BokyBot";

        if (run.status === "cancelled") {
          const body =
            task && taskTitle
              ? joinWithContext(
                  taskTitle,
                  "Run cancelled",
                  " · ",
                  PREVIEW_BODY_MAX,
                )
              : "Run cancelled";
          return buildPreview(
            {
              notificationId: notificationIdFor(event),
              kind: run.trigger === "routine" ? "routine" : "message",
              title,
              body,
              at: event.ts,
              conversationId: run.conversationId,
              ...(task ? { taskId: task.id } : {}),
              botId: run.botId,
              ...(botName ? { botName } : {}),
            },
            logger.scrub,
          );
        }

        const body =
          run.trigger === "routine" ? "Routine finished" : "New message";
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: run.trigger === "routine" ? "routine" : "message",
            title,
            body,
            at: event.ts,
            conversationId: run.conversationId,
            botId: run.botId,
            ...(botName ? { botName } : {}),
          },
          logger.scrub,
        );
      }
      default:
        return null;
    }
  }

  /**
   * The v1 preview for one committed event, or null when it must stay content-free
   * (AA-03). Every branch re-checks that the event belongs to `userId`: a preview is
   * only ever encrypted to the person whose conversation it is.
   */
  function previewFor(userId: UserId, event: Event): Uint8Array | null {
    switch (event.type) {
      case "approval.requested": {
        const approval = event.data.approval;
        // OQ-01: a device owner deciding someone else's call gets the event but not that
        // conversation (event-stream's `conversationOf` says so). A preview would leak
        // the other user's chat, so this falls back to content-free.
        if (approval.userId !== userId) return null;
        const task = tasks.getByConversation(userId, approval.conversationId);
        const target = task
          ? resolveTaskTargetConversation(targetLookup, userId, task)
          : null;
        const conversation =
          target ?? conversations.get(userId, approval.conversationId);
        const bot = conversation
          ? bots.getVisible(userId, conversation.botId)
          : null;
        const device = approval.deviceId
          ? devices.get(userId, approval.deviceId)
          : null;
        // The call's arguments and the Hub's `summary` never go in: only the tool and
        // the device the person is being asked about (AA-03).
        const body = device
          ? `${approval.tool} on ${device.name}`
          : approval.tool;
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: "approval",
            body,
            at: event.ts,
            conversationId: conversation?.id ?? approval.conversationId,
            ...(task ? { taskId: task.id } : {}),
            ...(conversation ? { botId: conversation.botId } : {}),
            ...(bot ? { botName: bot.name } : {}),
          },
          logger.scrub,
        );
      }
      case "secret.requested": {
        const request = event.data.request;
        if (request.userId !== userId || request.status !== "pending") {
          return null;
        }
        const { task, botName } = resolveChatContext(
          userId,
          request.conversationId,
          request.botId,
        );
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: "approval",
            body: "Secret requested",
            at: event.ts,
            conversationId: request.conversationId,
            ...(task ? { taskId: task.id } : {}),
            botId: request.botId,
            ...(botName ? { botName } : {}),
          },
          logger.scrub,
        );
      }
      case "browser.help":
      case "desktop.help": {
        const help = event.data.help;
        if (help.userId !== userId || help.status !== "waiting") return null;
        const { task, botName } = resolveChatContext(
          userId,
          help.conversationId,
          help.botId,
        );
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: "approval",
            body: "Help needed",
            at: event.ts,
            conversationId: help.conversationId,
            ...(task ? { taskId: task.id } : {}),
            botId: help.botId,
            ...(botName ? { botName } : {}),
          },
          logger.scrub,
        );
      }
      case "recipe.changed": {
        const recipe = event.data.recipe;
        if (recipe.userId !== userId || recipe.status !== "broken") {
          return null;
        }
        const recipeName = sanitize(recipe.name);
        const body = recipeName
          ? joinTruncated("Recipe broken", recipeName, ": ", PREVIEW_BODY_MAX)
          : "Recipe broken";
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: "note",
            body,
            at: event.ts,
          },
          logger.scrub,
        );
      }
      case "message.created": {
        const message = event.data.message;
        if (message.userId !== userId) return null;
        const { task, botId, botName } = resolveChatContext(
          userId,
          message.conversationId,
        );
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: "message",
            body: message.text.trim() === "" ? "Finished" : message.text,
            at: event.ts,
            conversationId: message.conversationId,
            ...(task ? { taskId: task.id } : {}),
            ...(botId ? { botId } : {}),
            ...(botName ? { botName } : {}),
          },
          logger.scrub,
        );
      }
      case "run.finished": {
        const run = event.data.run;
        if (run.userId !== userId) return null;
        const { task, botName } = resolveChatContext(
          userId,
          run.conversationId,
          run.botId,
        );
        const answer = messages.finalForRun(userId, run.conversationId, run.id);
        const answerText = sanitize(answer?.text);
        const taskTitle = sanitize(task?.title);
        if (run.status === "failed") {
          const body = task
            ? taskTitle
              ? joinTruncated("Task failed", taskTitle, ": ", PREVIEW_BODY_MAX)
              : "Task failed"
            : answerText !== ""
              ? answerText
              : "Run failed";
          return buildPreview(
            {
              notificationId: notificationIdFor(event),
              kind: run.trigger === "routine" ? "routine" : "message",
              body,
              at: event.ts,
              conversationId: run.conversationId,
              ...(task ? { taskId: task.id } : {}),
              botId: run.botId,
              ...(botName ? { botName } : {}),
            },
            logger.scrub,
          );
        }
        if (run.status === "succeeded" && task) {
          const body =
            answerText !== ""
              ? taskTitle
                ? joinTruncated(
                    `Task completed: ${taskTitle}`,
                    answerText,
                    " — ",
                    PREVIEW_BODY_MAX,
                  )
                : answerText
              : taskTitle
                ? joinTruncated(
                    "Task completed",
                    taskTitle,
                    ": ",
                    PREVIEW_BODY_MAX,
                  )
                : "Task finished";
          return buildPreview(
            {
              notificationId: notificationIdFor(event),
              kind: "note",
              body,
              at: event.ts,
              conversationId: run.conversationId,
              taskId: task.id,
              botId: run.botId,
              ...(botName ? { botName } : {}),
            },
            logger.scrub,
          );
        }
        return buildPreview(
          {
            notificationId: notificationIdFor(event),
            kind: run.trigger === "routine" ? "routine" : "message",
            body:
              answerText !== ""
                ? answerText
                : run.status === "cancelled"
                  ? "Run cancelled"
                  : "Finished",
            at: event.ts,
            conversationId: run.conversationId,
            ...(task ? { taskId: task.id } : {}),
            botId: run.botId,
            ...(botName ? { botName } : {}),
          },
          logger.scrub,
        );
      }
      default:
        return null;
    }
  }
  const pending = new Set<Promise<void>>();
  // A wake-up opens one socket per subscription; a member with many endpoints must not make
  // the Hub open them all at once (H-31 review, resource limits).
  const queue: (() => void)[] = [];
  let inFlight = 0;
  function withSlot(fn: () => Promise<void>): Promise<void> {
    return new Promise((resolve) => {
      const run = () => {
        inFlight++;
        void fn().finally(() => {
          inFlight--;
          queue.shift()?.();
          resolve();
        });
      };
      if (inFlight < PUSH_MAX_IN_FLIGHT) run();
      else queue.push(run);
    });
  }

  async function deliver(
    subscriptionId: PushSubscriptionId,
    request: PushRequest,
  ): Promise<void> {
    try {
      const outcome = await options.send(request);
      // A 404/410 means dead; `blocked` is an endpoint the security rules refuse for good,
      // so drop the row rather than resolve its name five more times.
      if (outcome === "gone" || outcome === "blocked") {
        repo.delete(subscriptionId);
      } else if (outcome === "sent") {
        repo.recordSuccess(subscriptionId);
      } else {
        // throttled and failed mean "don't try again in a hurry".
        repo.recordFailure(subscriptionId);
      }
    } catch (e) {
      repo.recordFailure(subscriptionId);
      logger.warn("a push send failed", {
        subscriptionId,
        error: e instanceof Error ? e.name : "unknown",
      });
    }
  }

  const schedule = (p: Promise<void>): void => {
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };

  function notify(userId: UserId, events: readonly Event[]): void {
    const isTaskConversation = (run: Run): boolean =>
      run.userId === userId &&
      tasks.getByConversation(userId, run.conversationId) !== null;
    const wakes: {
      urgency: "high" | "normal";
      topic: string;
      category: NotificationCategory;
      /** The most recent event of this topic, for a preview or summary subscription. */
      event: Event;
    }[] = [];
    for (const event of events) {
      if (options.held?.(event)) continue;
      const wake = wakeFor(
        event,
        answered,
        parentSucceeded,
        isTaskConversation,
        isHubNotice,
      );
      if (!wake) continue;
      // One push per kind of news in a commit: a burst collapses to one notification. The
      // first wake keeps its urgency (so a later, calmer note can't downgrade an urgent
      // one); the newest event of that kind supplies the preview text.
      const same = wakes.find((w) => w.topic === wake.topic);
      if (same) same.event = event;
      else wakes.push({ ...wake, event });
    }
    if (wakes.length === 0) return;
    const preferences = repo.getPreferences(userId);
    const enabledWakes = wakes.filter((wake) => preferences[wake.category]);
    if (enabledWakes.length === 0) return;
    // High-urgency news (an approval) queues ahead of routine wake-ups, so a run that
    // finished in the same commit can't take the send slots first (H-31 review). The queue
    // is still shared across users; a per-user send cap is noted for v2.
    enabledWakes.sort((a, b) =>
      a.urgency === b.urgency ? 0 : a.urgency === "high" ? -1 : 1,
    );
    const subscriptions = repo.list(userId, maxFailures);
    if (subscriptions.length === 0) return;
    // Only subscriptions asking for content pay for the storage reads that build it.
    const wantsPreview = subscriptions.some((s) => s.content === "preview");
    const wantsSummary = subscriptions.some((s) => s.content === "summary");
    for (const wake of enabledWakes) {
      const preview = wantsPreview ? previewFor(userId, wake.event) : null;
      const summary = wantsSummary ? summaryFor(userId, wake.event) : null;
      for (const sub of subscriptions) {
        // Content-free is the default and the fallback: a subscription only gets the v1
        // JSON when it asked for it and this event's payload belongs to its user.
        const payload =
          sub.content === "preview"
            ? preview
            : sub.content === "summary"
              ? summary
              : null;
        schedule(
          withSlot(() =>
            deliver(sub.id, {
              endpoint: sub.endpoint,
              p256dh: sub.p256dh,
              auth: sub.auth,
              urgency: wake.urgency,
              topic: wake.topic,
              ...(payload ? { payload } : {}),
            }),
          ),
        );
      }
    }
  }

  return {
    handler: {
      client: {
        methods: {
          "push.config": () => ({ publicKey: options.vapidPublicKey }),
          "push.subscribe": (conn, params) => {
            const session = conn.identity.session;
            // A subscription belongs to a session (INV-17): without one it would outlive the
            // bootstrap token's claim and never be revoked. Fail closed.
            if (!session) {
              throw new RpcError(
                ErrorCode.Forbidden,
                "a push subscription needs a signed-in session",
              );
            }
            // Drop rows that will never be tried again before counting, so a user whose old
            // browser rows are dead or at the failure cap can still subscribe (H-31 review).
            repo.prune(conn.identity.userId, maxFailures);
            if (
              repo.count(conn.identity.userId) >= PUSH_MAX_SUBSCRIPTIONS &&
              !repo.hasEndpoint(conn.identity.userId, params.endpoint)
            ) {
              throw new RpcError(
                ErrorCode.Conflict,
                "too many push subscriptions; remove one first",
              );
            }
            const subscription = repo.upsert(conn.identity.userId, session, {
              endpoint: params.endpoint,
              p256dh: params.keys.p256dh,
              auth: params.keys.auth,
              content: params.content ?? "none",
            });
            return { subscriptionId: subscription.id };
          },
          "push.unsubscribe": (conn, params) => ({
            removed: repo.removeByEndpoint(
              conn.identity.userId,
              params.endpoint,
            ),
          }),
          "push.preferences.get": (conn) => ({
            preferences: repo.getPreferences(conn.identity.userId),
          }),
          "push.preferences.set": (conn, params) => {
            const userId = conn.identity.userId;
            const before = repo.getPreferences(userId);
            const preferences = repo.setPreferences(userId, params);
            const changed = (
              Object.keys(preferences) as NotificationCategory[]
            ).some((key) => preferences[key] !== before[key]);
            if (changed && options.onPreferencesChanged) {
              try {
                options.onPreferencesChanged(userId, { ...preferences });
              } catch (e) {
                logger.warn("a notification preference change was not sent", {
                  error: e instanceof Error ? e.name : "unknown",
                });
              }
            }
            return { preferences };
          },
        },
      },
    },
    notify,
    removeSessions(sessions) {
      repo.removeBySessions(sessions);
    },
    removeUser(userId) {
      repo.removeByUser(userId);
    },
    close() {
      return Promise.allSettled([...pending]).then(() => undefined);
    },
  };
}

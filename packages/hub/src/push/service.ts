import type { Database } from "bun:sqlite";
import {
  type BotId,
  type ClientToHub,
  type Conversation,
  type ConversationId,
  ErrorCode,
  type Event,
  type EventOf,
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
  type PreviewInput,
} from "./preview.ts";
import { pushRepo } from "./repo.ts";
import type { PushRequest, PushSender } from "./sender.ts";

export const PUSH_MAX_FAILURES = 5;
export const PUSH_MAX_SUBSCRIPTIONS = 10;
export const PUSH_MAX_IN_FLIGHT = 4;

export interface PushServiceOptions {
  db: Database;
  vapidPublicKey: string;
  send: PushSender;
  held?: (event: Event) => boolean;
  onPreferencesChanged?: (
    userId: UserId,
    preferences: NotificationPreferences,
  ) => void;
  onNotificationsCleared?: (
    userId: UserId,
    data: EventOf<"notifications.cleared">["data"],
  ) => number | undefined;
  logger: Logger;
  now?: () => number;
  maxFailures?: number;
}

export interface PushService {
  readonly handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
  notify(userId: UserId, events: readonly Event[]): void;
  removeSessions(sessions: readonly string[]): void;
  removeUser(userId: UserId): void;
  close(): Promise<void>;
}

type Wake = {
  urgency: "high" | "normal";
  topic: string;
  category: NotificationCategory;
};

function wakeFor(
  event: Event,
  answered: (run: Run) => boolean,
  parentSucceeded: (run: Run) => boolean,
  isTaskConv: (run: Run) => boolean,
  isHubNotice: (m: Message) => boolean,
): Wake | null {
  if (event.type === "approval.requested")
    return { urgency: "high", topic: "approval", category: "approvals" };
  if (
    event.type === "secret.requested" &&
    event.data.request.status === "pending"
  )
    return { urgency: "high", topic: "approval", category: "approvals" };
  if (
    (event.type === "browser.help" || event.type === "desktop.help") &&
    event.data.help.status === "waiting"
  )
    return { urgency: "high", topic: "approval", category: "approvals" };
  if (event.type === "recipe.changed" && event.data.recipe.status === "broken")
    return { urgency: "normal", topic: "recipe", category: "errors" };
  if (event.type === "message.created")
    return isHubNotice(event.data.message)
      ? { urgency: "normal", topic: "error", category: "errors" }
      : null;
  if (event.type !== "run.finished") return null;
  const run = event.data.run;
  if (run.trigger === "proactive")
    return run.status === "succeeded" && answered(run)
      ? { urgency: "normal", topic: "proactive", category: "messages" }
      : null;
  if (
    run.status === "cancelled" &&
    run.error?.code === HUB_RESTART_ERROR_CODE &&
    (isTaskConv(run) || run.trigger === "task")
  )
    return null;
  if (
    !answered(run) &&
    (run.status === "succeeded" ||
      (run.trigger === "delegation" && !parentSucceeded(run)))
  )
    return null;
  if (run.status === "failed")
    return { urgency: "normal", topic: "error", category: "errors" };
  if (isTaskConv(run) || run.trigger === "task")
    return { urgency: "normal", topic: "task", category: "tasks" };
  return run.trigger === "routine"
    ? { urgency: "normal", topic: "routine", category: "routines" }
    : { urgency: "normal", topic: "run", category: "messages" };
}

const notificationIdFor = (event: Event) =>
  event.type === "run.finished"
    ? `run:${event.data.run.id}`
    : event.type === "message.created"
      ? `message:${event.data.message.id}`
      : event.type === "approval.requested"
        ? `approval:${event.data.approval.id}`
        : event.type === "secret.requested"
          ? `secret:${event.data.request.id}`
          : event.type === "browser.help"
            ? `browser_help:${event.data.help.id}`
            : event.type === "desktop.help"
              ? `desktop_help:${event.data.help.id}`
              : `event:${event.seq}`;

const READ_TRACKING_MAX_KEYS = 2_000;

function rememberSeq(map: Map<string, number>, key: string, seq: number): void {
  const prev = map.get(key);
  if (prev !== undefined && prev >= seq) return;
  if (prev !== undefined) map.delete(key);
  map.set(key, seq);
  while (map.size > READ_TRACKING_MAX_KEYS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function dropUserKeys(map: Map<string, number>, userId: UserId): void {
  const prefix = `${userId}:`;
  for (const key of map.keys()) {
    if (key.startsWith(prefix)) map.delete(key);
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
    getConversation: (u, id) => conversations.get(u, id),
    mainConversation: (u, botId) => conversations.main(u, botId),
    getTaskByConversation: (u, id) => tasks.getByConversation(u, id),
    getBot: (u, botId) => bots.get(u, botId),
  };

  const answered = (r: Run) =>
    messages.hasFinalForRun(r.userId, r.conversationId, r.id);
  const parentSucceeded = (r: Run) =>
    r.parentRunId
      ? runs.get(r.userId, r.parentRunId)?.status === "succeeded"
      : false;
  const isHubNotice = (m: Message) =>
    m.role === "assistant" &&
    m.final &&
    !m.runId &&
    m.boundary === undefined &&
    bridge.threadOf(m.conversationId) === null;
  const sanitize = (text?: string) =>
    text ? cleanPreviewText(logger.scrub(cleanPreviewText(text))) : "";
  const topicalTitleOf = (c: Conversation | null, botName?: string) => {
    if (!c || c.kind === "main") return "";
    const title = sanitize(c.title);
    return !title || (botName && title === botName) ? "" : title;
  };
  const resolveChatContext = (
    userId: UserId,
    conversationId: ConversationId,
    botIdOverride?: BotId,
  ) => {
    const conversation = conversations.get(userId, conversationId);
    const task = tasks.getByConversation(userId, conversationId);
    const botId = botIdOverride ?? conversation?.botId ?? task?.botId;
    const bot = botId ? bots.getVisible(userId, botId) : null;
    return { conversation, task, botId, botName: sanitize(bot?.name) };
  };
  const encode = (input: PreviewInput) => buildPreview(input, logger.scrub);
  const titled = (prefix: string, botName: string, fallback = prefix) =>
    botName
      ? joinTruncated(prefix, botName, " — ", PREVIEW_NAME_MAX)
      : fallback;
  const contextOf = (
    task: Task | null,
    c: Conversation | null,
    botName: string,
  ) => sanitize(task?.title) || (task ? "" : topicalTitleOf(c, botName));

  function buildEventPayload(
    userId: UserId,
    event: Event,
    mode: "summary" | "preview",
  ): Uint8Array | null {
    const summary = mode === "summary";
    const notificationId = notificationIdFor(event);
    switch (event.type) {
      case "approval.requested": {
        const a = event.data.approval;
        if (a.userId !== userId) return null;
        if (summary) {
          const { conversation, task, botId, botName } = resolveChatContext(
            userId,
            a.conversationId,
          );
          const devName = sanitize(
            a.deviceId ? devices.get(userId, a.deviceId)?.name : undefined,
          );
          const action = devName
            ? `${sanitize(a.tool) || "Action requested"} on ${devName}`
            : sanitize(a.tool) || "Action requested";
          const ctx = contextOf(task, conversation, botName);
          return encode({
            notificationId,
            kind: "approval",
            title: titled("Approval needed", botName),
            body: ctx
              ? joinWithContext(ctx, action, " · ", PREVIEW_BODY_MAX)
              : clipPreviewText(action, PREVIEW_BODY_MAX),
            at: event.ts,
            conversationId: a.conversationId,
            ...(task ? { taskId: task.id } : {}),
            ...(botId ? { botId } : {}),
            ...(botName ? { botName } : {}),
          });
        }
        const task = tasks.getByConversation(userId, a.conversationId);
        const conv =
          (task
            ? resolveTaskTargetConversation(targetLookup, userId, task)
            : null) ?? conversations.get(userId, a.conversationId);
        const bot = conv ? bots.getVisible(userId, conv.botId) : null;
        const dev = a.deviceId ? devices.get(userId, a.deviceId) : null;
        return encode({
          notificationId,
          kind: "approval",
          body: dev ? `${a.tool} on ${dev.name}` : a.tool,
          at: event.ts,
          conversationId: conv?.id ?? a.conversationId,
          ...(task ? { taskId: task.id } : {}),
          ...(conv ? { botId: conv.botId } : {}),
          ...(bot ? { botName: bot.name } : {}),
        });
      }
      case "secret.requested":
      case "browser.help":
      case "desktop.help": {
        const isSecret = event.type === "secret.requested";
        const item = isSecret ? event.data.request : event.data.help;
        if (
          item.userId !== userId ||
          item.status !== (isSecret ? "pending" : "waiting")
        )
          return null;
        const { conversation, task, botName } = resolveChatContext(
          userId,
          item.conversationId,
          item.botId,
        );
        const label = isSecret ? "Secret requested" : "Help needed";
        const ctx = summary ? contextOf(task, conversation, botName) : "";
        return encode({
          notificationId,
          kind: "approval",
          ...(summary ? { title: titled("Approval needed", botName) } : {}),
          body: ctx
            ? joinWithContext(ctx, label, " · ", PREVIEW_BODY_MAX)
            : label,
          at: event.ts,
          conversationId: item.conversationId,
          ...(task ? { taskId: task.id } : {}),
          botId: item.botId,
          ...(botName ? { botName } : {}),
        });
      }
      case "recipe.changed": {
        const r = event.data.recipe;
        if (r.userId !== userId || r.status !== "broken") return null;
        const name = sanitize(r.name);
        return encode({
          notificationId,
          kind: summary ? "error" : "note",
          ...(summary ? { title: "Error — BokyBot" } : {}),
          body: name
            ? joinTruncated("Recipe broken", name, ": ", PREVIEW_BODY_MAX)
            : "Recipe broken",
          at: event.ts,
        });
      }
      case "message.created": {
        const m = event.data.message;
        if (m.userId !== userId || (summary && !isHubNotice(m))) return null;
        const { conversation, task, botId, botName } = resolveChatContext(
          userId,
          m.conversationId,
        );
        const base = {
          notificationId,
          at: event.ts,
          conversationId: m.conversationId,
          ...(task ? { taskId: task.id } : {}),
          ...(botId ? { botId } : {}),
          ...(botName ? { botName } : {}),
        };
        if (!summary)
          return encode({
            ...base,
            kind: "message",
            body: m.text.trim() === "" ? "Finished" : m.text,
          });
        const tTitle = sanitize(task?.title);
        const cTitle = task ? "" : topicalTitleOf(conversation, botName);
        return encode({
          ...base,
          kind: "error",
          title: titled("Error", botName, "Error — BokyBot"),
          body: task
            ? tTitle
              ? joinTruncated("Task failed", tTitle, ": ", PREVIEW_BODY_MAX)
              : "Task failed"
            : cTitle
              ? joinTruncated("Error", cTitle, " · ", PREVIEW_BODY_MAX)
              : "Something went wrong",
        });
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
        const common = {
          notificationId,
          at: event.ts,
          conversationId: run.conversationId,
          botId: run.botId,
          ...(botName ? { botName } : {}),
        };
        if (!summary) {
          const ans = sanitize(
            messages.finalForRun(userId, run.conversationId, run.id)?.text,
          );
          if (run.status === "failed") {
            return encode({
              ...common,
              kind: run.trigger === "routine" ? "routine" : "message",
              ...(task ? { taskId: task.id } : {}),
              body: task
                ? taskTitle
                  ? joinTruncated(
                      "Task failed",
                      taskTitle,
                      ": ",
                      PREVIEW_BODY_MAX,
                    )
                  : "Task failed"
                : ans || "Run failed",
            });
          }
          if (run.status === "succeeded" && task) {
            const label =
              task.state === "settled" && task.outcome === "not_completed"
                ? "Task could not be completed"
                : "Task completed";
            const body = ans
              ? taskTitle
                ? joinTruncated(
                    `${label}: ${taskTitle}`,
                    ans,
                    " — ",
                    PREVIEW_BODY_MAX,
                  )
                : ans
              : taskTitle
                ? joinTruncated(label, taskTitle, ": ", PREVIEW_BODY_MAX)
                : task.state === "settled" && task.outcome === "not_completed"
                  ? "Task could not be completed"
                  : "Task finished";
            return encode({ ...common, kind: "note", body, taskId: task.id });
          }
          return encode({
            ...common,
            kind: run.trigger === "routine" ? "routine" : "message",
            body:
              ans ||
              (run.status === "cancelled" ? "Run cancelled" : "Finished"),
            ...(task ? { taskId: task.id } : {}),
          });
        }
        const sourceConv =
          task?.sourceConversationId &&
          task.sourceConversationId !== task.conversationId
            ? conversations.get(userId, task.sourceConversationId)
            : null;
        const srcTitle = topicalTitleOf(sourceConv);
        const chatTitle = task ? "" : topicalTitleOf(conversation, botName);
        if (run.status === "failed") {
          let body = chatTitle
            ? joinTruncated("Run failed", chatTitle, " · ", PREVIEW_BODY_MAX)
            : "Run failed";
          if (task) {
            body =
              taskTitle && srcTitle && srcTitle !== taskTitle
                ? `Task failed: ${joinTruncated(taskTitle, srcTitle, " · ", PREVIEW_BODY_MAX - 13)}`
                : taskTitle
                  ? joinTruncated(
                      "Task failed",
                      taskTitle,
                      ": ",
                      PREVIEW_BODY_MAX,
                    )
                  : srcTitle
                    ? joinTruncated(
                        "Task failed",
                        srcTitle,
                        " · ",
                        PREVIEW_BODY_MAX,
                      )
                    : "Task failed";
          }
          return encode({
            ...common,
            kind: "error",
            title: titled("Error", botName, "Error — BokyBot"),
            body,
            ...(task ? { taskId: task.id } : {}),
          });
        }
        if (run.status === "succeeded" && task) {
          const notCompleted =
            task.state === "settled" && task.outcome === "not_completed";
          return encode({
            ...common,
            kind: "task",
            title: titled(
              notCompleted ? "Task could not be completed" : "Task completed",
              botName,
            ),
            taskId: task.id,
            body:
              taskTitle && srcTitle && srcTitle !== taskTitle
                ? joinTruncated(taskTitle, srcTitle, " · ", PREVIEW_BODY_MAX)
                : taskTitle || srcTitle
                  ? clipPreviewText(taskTitle || srcTitle, PREVIEW_BODY_MAX)
                  : notCompleted
                    ? "Task could not be completed"
                    : "Task finished",
          });
        }
        const title =
          botName && chatTitle
            ? joinTruncated(botName, chatTitle, " · ", PREVIEW_NAME_MAX)
            : botName || chatTitle
              ? clipPreviewText(botName || chatTitle, PREVIEW_NAME_MAX)
              : "BokyBot";
        const body =
          run.status === "cancelled"
            ? task && taskTitle
              ? joinWithContext(
                  taskTitle,
                  "Run cancelled",
                  " · ",
                  PREVIEW_BODY_MAX,
                )
              : "Run cancelled"
            : run.trigger === "routine"
              ? "Routine finished"
              : "New message";
        return encode({
          ...common,
          kind: run.trigger === "routine" ? "routine" : "message",
          title,
          body,
          ...(task && run.status === "cancelled" ? { taskId: task.id } : {}),
        });
      }
      default:
        return null;
    }
  }

  const pending = new Set<Promise<void>>();
  const queue: (() => void)[] = [];
  let inFlight = 0;
  const lastActivitySeqByConv = new Map<string, number>();
  const lastClearedSeqByConv = new Map<string, number>();
  const readKey = (userId: UserId, conversationId: ConversationId) =>
    `${userId}:${conversationId}`;

  const recordConversationActivity = (
    userId: UserId,
    conversationId: ConversationId,
    seq: number,
  ): void => {
    rememberSeq(lastActivitySeqByConv, readKey(userId, conversationId), seq);
    const task = tasks.getByConversation(userId, conversationId);
    if (task) {
      const target = resolveTaskTargetConversation(targetLookup, userId, task);
      if (target && target.id !== conversationId) {
        rememberSeq(lastActivitySeqByConv, readKey(userId, target.id), seq);
      }
    }
  };

  const withSlot = (fn: () => Promise<void>) =>
    new Promise<void>((resolve) => {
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

  async function deliver(id: PushSubscriptionId, request: PushRequest) {
    try {
      const outcome = await options.send(request);
      if (outcome === "gone" || outcome === "blocked") repo.delete(id);
      else if (outcome === "sent") repo.recordSuccess(id);
      else repo.recordFailure(id);
    } catch (e) {
      repo.recordFailure(id);
      logger.warn("a push send failed", {
        subscriptionId: id,
        error: e instanceof Error ? e.name : "unknown",
      });
    }
  }

  function notify(userId: UserId, events: readonly Event[]): void {
    const isTaskConv = (run: Run) =>
      run.userId === userId &&
      tasks.getByConversation(userId, run.conversationId) !== null;
    const wakes: (Wake & { event: Event })[] = [];
    for (const event of events) {
      if (
        event.type === "notifications.cleared" &&
        event.data.conversationId !== undefined &&
        event.data.scope !== "approval"
      ) {
        rememberSeq(
          lastClearedSeqByConv,
          readKey(userId, event.data.conversationId),
          event.seq,
        );
        continue;
      }
      if (event.type === "conversation.deleted") {
        const key = readKey(userId, event.data.conversationId);
        lastActivitySeqByConv.delete(key);
        lastClearedSeqByConv.delete(key);
        continue;
      }
      if (options.held?.(event)) continue;
      const wake = wakeFor(
        event,
        answered,
        parentSucceeded,
        isTaskConv,
        isHubNotice,
      );
      if (!wake) continue;
      if (event.type === "run.finished" && event.data.run.userId === userId) {
        recordConversationActivity(
          userId,
          event.data.run.conversationId,
          event.seq,
        );
      } else if (
        event.type === "message.created" &&
        event.data.message.userId === userId
      ) {
        recordConversationActivity(
          userId,
          event.data.message.conversationId,
          event.seq,
        );
      }
      const same = wakes.find((w) => w.topic === wake.topic);
      if (same) same.event = event;
      else wakes.push({ ...wake, event });
    }
    if (!wakes.length) return;
    const prefs = repo.getPreferences(userId);
    const enabled = wakes.filter((w) => prefs[w.category]);
    if (!enabled.length) return;
    enabled.sort((a, b) =>
      a.urgency === b.urgency ? 0 : a.urgency === "high" ? -1 : 1,
    );
    const subs = repo.list(userId, maxFailures);
    if (!subs.length) return;
    const wantsPreview = subs.some((s) => s.content === "preview");
    const wantsSummary = subs.some((s) => s.content === "summary");
    for (const wake of enabled) {
      const preview = wantsPreview
        ? buildEventPayload(userId, wake.event, "preview")
        : null;
      const summary = wantsSummary
        ? buildEventPayload(userId, wake.event, "summary")
        : null;
      for (const sub of subs) {
        const payload =
          sub.content === "preview"
            ? preview
            : sub.content === "summary"
              ? summary
              : null;
        const p = withSlot(() =>
          deliver(sub.id, {
            endpoint: sub.endpoint,
            p256dh: sub.p256dh,
            auth: sub.auth,
            urgency: wake.urgency,
            topic: wake.topic,
            ...(payload ? { payload } : {}),
          }),
        );
        pending.add(p);
        void p.finally(() => pending.delete(p));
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
            if (!session)
              throw new RpcError(
                ErrorCode.Forbidden,
                "a push subscription needs a signed-in session",
              );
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
            const sub = repo.upsert(conn.identity.userId, session, {
              endpoint: params.endpoint,
              p256dh: params.keys.p256dh,
              auth: params.keys.auth,
              content: params.content ?? "none",
            });
            return { subscriptionId: sub.id };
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
            if (
              (Object.keys(preferences) as NotificationCategory[]).some(
                (k) => preferences[k] !== before[k],
              ) &&
              options.onPreferencesChanged
            ) {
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
          "conversation.read": (conn, params) => {
            const userId = conn.identity.userId;
            const conv = conversations.get(userId, params.conversationId);
            if (!conv) {
              throw new RpcError(ErrorCode.NotFound, "conversation not found");
            }
            const key = readKey(userId, conv.id);
            const lastCleared = lastClearedSeqByConv.get(key);
            const lastActivity = lastActivitySeqByConv.get(key);
            if (
              lastCleared !== undefined &&
              (lastActivity === undefined || lastCleared >= lastActivity)
            ) {
              return { ok: true as const, cleared: false };
            }
            const task = tasks.getByConversation(userId, conv.id);
            const payload: EventOf<"notifications.cleared">["data"] = {
              conversationId: conv.id,
              ...(task ? { taskId: task.id } : {}),
              scope: "conversation",
            };
            let clearedSeq: number | undefined;
            if (options.onNotificationsCleared) {
              try {
                clearedSeq = options.onNotificationsCleared(userId, payload);
              } catch (e) {
                logger.warn("a notification clear event was not sent", {
                  error: e instanceof Error ? e.name : "unknown",
                });
                return { ok: true as const, cleared: false };
              }
            }
            rememberSeq(
              lastClearedSeqByConv,
              key,
              clearedSeq ?? lastActivity ?? 0,
            );
            return { ok: true as const, cleared: true };
          },
        },
      },
    },
    notify,
    removeSessions: (s) => repo.removeBySessions(s),
    removeUser: (u) => {
      dropUserKeys(lastActivitySeqByConv, u);
      dropUserKeys(lastClearedSeqByConv, u);
      repo.removeByUser(u);
    },
    close: () => Promise.allSettled([...pending]).then(() => undefined),
  };
}

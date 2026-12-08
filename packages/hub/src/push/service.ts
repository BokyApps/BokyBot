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
  type ConversationId,
  ErrorCode,
  type Event,
  type PushSubscriptionId,
  RpcError,
  type Run,
  type UserId,
} from "@bokybot/protocol";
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
import { buildPreview } from "./preview.ts";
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
): { urgency: "high" | "normal"; topic: string } | null {
  if (event.type === "approval.requested") {
    return { urgency: "high", topic: "approval" };
  }
  // OB-78c: only a recipe that stopped working is news; a draft or a save is not.
  if (
    event.type === "recipe.changed" &&
    event.data.recipe.status === "broken"
  ) {
    return { urgency: "normal", topic: "recipe" };
  }
  if (event.type === "message.created") {
    const message = event.data.message;
    // H-51 review 90 #4: the Hub's "the next bot could not start" notice is a final
    // assistant message with no `runId` — a bot's own answer always carries one. When a
    // handoff hop can't start, that notice is the only news the user gets, so wake for it.
    if (message.role === "assistant" && message.final && !message.runId) {
      return { urgency: "normal", topic: "run" };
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
    if (
      !answered(run) &&
      (run.status === "succeeded" ||
        (run.trigger === "delegation" && !parentSucceeded(run)))
    ) {
      return null;
    }
    // A routine run is unattended, so its result is a routine wake-up.
    return {
      urgency: "normal",
      topic: run.trigger === "routine" ? "routine" : "run",
    };
  }
  return null;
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
            kind: "approval",
            body,
            at: event.ts,
            conversationId: conversation?.id ?? approval.conversationId,
            ...(conversation ? { botId: conversation.botId } : {}),
            ...(bot ? { botName: bot.name } : {}),
          },
          logger.scrub,
        );
      }
      case "message.created": {
        const message = event.data.message;
        if (message.userId !== userId) return null;
        const conversation = conversations.get(userId, message.conversationId);
        const bot = conversation
          ? bots.getVisible(userId, conversation.botId)
          : null;
        return buildPreview(
          {
            kind: "message",
            body: message.text.trim() === "" ? "Finished" : message.text,
            at: event.ts,
            conversationId: message.conversationId,
            ...(conversation ? { botId: conversation.botId } : {}),
            ...(bot ? { botName: bot.name } : {}),
          },
          logger.scrub,
        );
      }
      case "run.finished": {
        const run = event.data.run;
        if (run.userId !== userId) return null;
        const bot = bots.getVisible(userId, run.botId);
        const answer = messages.finalForRun(userId, run.conversationId, run.id);
        return buildPreview(
          {
            kind: run.trigger === "routine" ? "routine" : "message",
            body:
              answer && answer.text.trim() !== "" ? answer.text : "Finished",
            at: event.ts,
            conversationId: run.conversationId,
            botId: run.botId,
            ...(bot ? { botName: bot.name } : {}),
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
    const wakes: {
      urgency: "high" | "normal";
      topic: string;
      /** The most recent event of this topic, for a preview subscription. */
      event: Event;
    }[] = [];
    for (const event of events) {
      if (options.held?.(event)) continue;
      const wake = wakeFor(event, answered, parentSucceeded);
      if (!wake) continue;
      // One push per kind of news in a commit: a burst collapses to one notification. The
      // first wake keeps its urgency (so a later, calmer note can't downgrade an urgent
      // one); the newest event of that kind supplies the preview text.
      const same = wakes.find((w) => w.topic === wake.topic);
      if (same) same.event = event;
      else wakes.push({ ...wake, event });
    }
    if (wakes.length === 0) return;
    // High-urgency news (an approval) queues ahead of routine wake-ups, so a run that
    // finished in the same commit can't take the send slots first (H-31 review). The queue
    // is still shared across users; a per-user send cap is noted for v2.
    wakes.sort((a, b) =>
      a.urgency === b.urgency ? 0 : a.urgency === "high" ? -1 : 1,
    );
    const subscriptions = repo.list(userId, maxFailures);
    if (subscriptions.length === 0) return;
    // Only a preview subscription pays for the storage reads that build the payload.
    const wantsPreview = subscriptions.some((s) => s.content === "preview");
    for (const wake of wakes) {
      const preview = wantsPreview ? previewFor(userId, wake.event) : null;
      for (const sub of subscriptions) {
        // Content-free is the default and the fallback: a subscription only gets the v1
        // JSON when it asked for it and this event's preview belongs to its user.
        const payload = sub.content === "preview" ? preview : null;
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

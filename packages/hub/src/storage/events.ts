import type { Database } from "bun:sqlite";
import { type ConversationId, Event, type UserId } from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import {
  atomically,
  type DistributiveOmit,
  json,
  pageSize,
  parseInput,
  parseStored,
  readJson,
} from "./util.ts";

interface EventRow {
  seq: number;
  ts: number;
  type: string;
  data: string;
}

export type NewEvent = DistributiveOmit<Event, "seq">;
export type DescribableEvent = DistributiveOmit<Event, "seq" | "ts">;

export function describeEvent(e: DescribableEvent): {
  owner?: UserId;
  conversationId?: ConversationId;
} {
  switch (e.type) {
    case "conversation.created":
    case "conversation.updated":
      return {
        owner: e.data.conversation.userId,
        conversationId: e.data.conversation.id,
      };
    case "conversation.deleted":
      return { conversationId: e.data.conversationId };
    case "message.created":
    case "message.updated":
      return {
        owner: e.data.message.userId,
        conversationId: e.data.message.conversationId,
      };
    case "run.started":
    case "run.updated":
    case "run.finished":
      return {
        owner: e.data.run.userId,
        conversationId: e.data.run.conversationId,
      };
    case "run.text":
      return { conversationId: e.data.conversationId };
    case "trace.step":
      return {
        owner: e.data.step.userId,
        conversationId: e.data.step.conversationId,
      };
    case "secret.requested":
    case "secret.resolved":
      return {
        owner: e.data.request.userId,
        conversationId: e.data.request.conversationId,
      };
    case "browser.help":
    case "desktop.help":
      return {
        owner: e.data.help.userId,
        conversationId: e.data.help.conversationId,
      };
    case "secret.quarantined":
    case "secret.quarantineResolved":
      return { owner: e.data.quarantine.userId };
    case "approval.requested":
    case "approval.resolved": {
      const a = e.data.approval;
      return a.deciderId !== undefined && a.deciderId !== a.userId
        ? { owner: a.deciderId }
        : { owner: a.userId, conversationId: a.conversationId };
    }
    case "task.updated":
      return {
        owner: e.data.task.userId,
        conversationId: e.data.task.conversationId,
      };
    case "task.deleted":
      return { owner: e.data.userId };
    case "bot.changed":
      return { owner: e.data.bot.userId };
    case "recipe.changed":
      return { owner: e.data.recipe.userId };
    case "screen_session.changed":
      return { conversationId: e.data.conversationId };
    case "notifications.cleared":
      return e.data.conversationId !== undefined
        ? { conversationId: e.data.conversationId }
        : {};
    case "vault.changed":
    case "vault.removed":
    case "device.status":
    case "device.updated":
    case "device.deleted":
    case "device.update":
    case "desktop.updated":
    case "runtime.login":
    case "mcpServer.changed":
    case "hub.settings.changed":
    case "hub.update.changed":
    case "user.approvalMode.changed":
    case "approval.botDeviceMode.changed":
    case "push.preferences.changed":
    case "user.preferences.changed":
    case "bot.deleted":
    case "gateway.changed":
    case "gateway.deleted":
    case "room.updated":
    case "room.message.created":
    case "room.turn.updated":
      return {};
    default: {
      const _exhaustive: never = e;
      return _exhaustive;
    }
  }
}

export function eventsRepo(db: Database) {
  const fromRow = (userId: string, r: EventRow): Event =>
    parseStored(Event, "event", `${userId}#${r.seq}`, {
      seq: r.seq,
      ts: r.ts,
      type: r.type,
      data: readJson(r.data, "event", `${userId}#${r.seq}`, "data"),
    });

  const qOtherConv = db.query<{ one: number }, [string, string]>(
    "SELECT 1 AS one FROM conversations WHERE id = ? AND user_id != ?",
  );
  const qNextSeq = db.query<{ last_seq: number }, [string]>(
    `INSERT INTO event_seq (user_id, last_seq) VALUES (?, 1)
     ON CONFLICT (user_id) DO UPDATE SET last_seq = last_seq + 1
     RETURNING last_seq`,
  );
  const qInsert = db.query<
    void,
    [string, number, number, string, string | null, string]
  >(
    "INSERT INTO events (user_id, seq, ts, type, conversation_id, data) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const qList = db.query<
    EventRow,
    [string, number, number | null, number | null, number, number]
  >(
    `SELECT seq, ts, type, data FROM events
     WHERE user_id = ? AND seq > ? AND (? IS NULL OR seq <= ?) AND (? = 0 OR type != 'trace.step')
     ORDER BY seq LIMIT ?`,
  );
  const qLatest = db.query<EventRow, [string, number, number, number, number]>(
    `SELECT seq, ts, type, data FROM events
     WHERE user_id = ? AND seq > ? AND seq < ? AND (? = 0 OR type != 'trace.step')
     ORDER BY seq DESC LIMIT ?`,
  );
  const qLatestRaw = db.query<
    { seq: number; type: string; data: string },
    [string, number, number, number, number]
  >(
    `SELECT seq, type, data FROM events
     WHERE user_id = ? AND seq > ? AND seq < ? AND (? = 0 OR type != 'trace.step')
     ORDER BY seq DESC LIMIT ?`,
  );
  const qHeadSeq = db.query<{ last_seq: number }, [string]>(
    "SELECT last_seq FROM event_seq WHERE user_id = ?",
  );
  const qPurge = db.query<void, [string, string]>(
    "DELETE FROM events WHERE user_id = ? AND conversation_id = ?",
  );
  const qOldest = db.query<{ seq: number | null }, [string]>(
    "SELECT MIN(seq) AS seq FROM events WHERE user_id = ?",
  );

  return {
    append(userId: UserId, input: NewEvent): Event {
      const event = parseInput(Event, "event", { ...input, seq: 1 });
      const { owner, conversationId } = describeEvent(event);
      if (owner !== undefined && owner !== userId) {
        throw new StorageError(
          "invariant",
          "refusing to append an event carrying another user's entity",
        );
      }
      if (
        conversationId !== undefined &&
        qOtherConv.get(conversationId, userId)
      ) {
        throw new StorageError(
          "invariant",
          "refusing to append an event carrying another user's conversation",
        );
      }
      return atomically(db, () => {
        const seq = (qNextSeq.get(userId) as { last_seq: number }).last_seq;
        qInsert.run(
          userId,
          seq,
          event.ts,
          event.type,
          conversationId ?? null,
          json(event.data),
        );
        return { ...event, seq };
      });
    },

    list(
      userId: UserId,
      opts: {
        after?: number;
        maxSeq?: number;
        limit?: number;
        excludeTraceSteps?: boolean;
      } = {},
    ): Event[] {
      const after = opts.after ?? 0;
      if (!Number.isSafeInteger(after) || after < 0) {
        throw new StorageError(
          "invalid_input",
          "after must be an integer >= 0",
        );
      }
      const maxSeq = opts.maxSeq ?? null;
      return qList
        .all(
          userId,
          after,
          maxSeq,
          maxSeq,
          opts.excludeTraceSteps ? 1 : 0,
          pageSize(opts.limit, 1000, 10_000),
        )
        .map((r) => fromRow(userId, r));
    },

    headSeq(userId: UserId): number {
      return qHeadSeq.get(userId)?.last_seq ?? 0;
    },

    latest(
      userId: UserId,
      opts: {
        after?: number;
        before?: number;
        limit?: number;
        excludeTraceSteps?: boolean;
      } = {},
    ): Event[] {
      return qLatest
        .all(
          userId,
          opts.after ?? 0,
          opts.before ?? Number.MAX_SAFE_INTEGER,
          opts.excludeTraceSteps ? 1 : 0,
          pageSize(opts.limit, 100, 10_000),
        )
        .map((r) => fromRow(userId, r));
    },

    latestRaw(
      userId: UserId,
      opts: {
        after?: number;
        before?: number;
        limit?: number;
        excludeTraceSteps?: boolean;
      } = {},
    ): Array<{ seq: number; type: string; data: string }> {
      return qLatestRaw.all(
        userId,
        opts.after ?? 0,
        opts.before ?? Number.MAX_SAFE_INTEGER,
        opts.excludeTraceSteps ? 1 : 0,
        pageSize(opts.limit, 100, 10_000),
      );
    },

    purgeConversation(userId: UserId, conversationId: string): number {
      return qPurge.run(userId, conversationId).changes;
    },

    oldestSeq(userId: UserId): number | null {
      return qOldest.get(userId)?.seq ?? null;
    },
  };
}

export type EventsRepo = ReturnType<typeof eventsRepo>;

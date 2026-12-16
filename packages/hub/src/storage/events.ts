import type { Database } from "bun:sqlite";
import { Event, type UserId } from "@bokybot/protocol";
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

/** An event before it has a `seq`. The log assigns that. */
export type NewEvent = DistributiveOmit<Event, "seq">;

/** Whose entity an event carries, and which conversation it belongs to (if either). */
function describeEvent(e: Event): { owner?: string; conversationId?: string } {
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
    // RD-01: only the bot's owner gets the card, and it lives in the run's conversation.
    case "browser.help":
      return {
        owner: e.data.help.userId,
        conversationId: e.data.help.conversationId,
      };
    // RD-05: the desktop hand-off card, exactly the browser one's rule.
    case "desktop.help":
      return {
        owner: e.data.help.userId,
        conversationId: e.data.help.conversationId,
      };
    // P-09: no conversation, since the owner asked may not be the run's user (H-64).
    case "secret.quarantined":
    case "secret.quarantineResolved":
      return { owner: e.data.quarantine.userId };
    case "approval.requested":
    case "approval.resolved": {
      const a = e.data.approval;
      // The device owner deciding someone else's call (OQ-01) gets its events, but not the
      // run's conversation: that stays its user's.
      return a.deciderId !== undefined && a.deciderId !== a.userId
        ? { owner: a.deciderId }
        : { owner: a.userId, conversationId: a.conversationId };
    }
    case "task.updated":
      return { owner: e.data.task.userId };
    case "task.deleted":
      return { owner: e.data.userId };
    // OB-01: only ever sent to the bot's owner.
    case "bot.changed":
      return { owner: e.data.bot.userId };
    // OB-78c: a recipe is its owner's; the view carries who, so the log checks it.
    case "recipe.changed":
      return { owner: e.data.recipe.userId };
    // OB-66: a tombstone naming only an id, sent to the owner and every user it was shared
    // with, so there is no single owner to check.
    case "bot.deleted":
      return {};
    // CN-01b: a remote MCP server is its owner's; the view carries no userId, and only its
    // owner's stream is ever sent one.
    case "mcpServer.changed":
      return {};
    case "hub.settings.changed":
    case "hub.update.changed":
    // A user's own notification categories: only `push.preferences.set` emits it, to the caller.
    case "push.preferences.changed":
    // A user's own UI appearance preferences: only `user.preferences.set` emits it, to the caller.
    case "user.preferences.changed":
    case "user.approvalMode.changed":
    // Security and Approvals: only `approval.setBotDeviceMode` emits it, to the caller.
    case "approval.botDeviceMode.changed":
    // DF-48: the owner's own sign-in progress, sent only to the caller who started it.
    case "runtime.login":
      return {};
    // Devices can be shared, so a stream may carry a device its user doesn't own.
    case "device.status":
    case "device.updated":
    case "device.deleted":
    // NU-01: a device's remote update, emitted to the device's owner only.
    case "device.update":
    // RD-02: a desktop belongs to its device's owner alone; no conversation.
    case "desktop.updated":
    // SV-01: emitted to their owner only; no conversation.
    case "vault.changed":
    case "vault.removed":
      return {};
    // RA-25: the grant's own user hears about it; the conversation id lets a delete purge
    // the notice with the chat.
    case "screen_session.changed":
      return { conversationId: e.data.conversationId };
  }
}

/**
 * The per-user event log: the table H-03 builds the client stream on. This layer only
 * guarantees the log's own rules; fan-out, audience for shared devices, replay limits and
 * deletion semantics (threat model G7) are H-03's.
 *
 *  - `seq` is per user and strictly increasing, from 1. It comes from a counter row, not
 *    from MAX(seq), so it never goes backwards even if old events are purged.
 *  - `append` validates the event with the protocol schema (unknown fields are stripped)
 *    and refuses an event whose entity belongs to another user (INV-05). Device events
 *    are exempt: a shared device appears in the sharees' streams.
 *  - To append together with a state change, wrap both in `db.transaction(...)`.
 */
export function eventsRepo(db: Database) {
  const fromRow = (userId: string, r: EventRow): Event =>
    parseStored(Event, "event", `${userId}#${r.seq}`, {
      seq: r.seq,
      ts: r.ts,
      type: r.type,
      data: readJson(r.data, "event", `${userId}#${r.seq}`, "data"),
    });

  return {
    /** Appends an event to the user's log and returns it with its `seq`. */
    append(userId: UserId, input: NewEvent): Event {
      // Validate as a full event; the real seq is assigned below.
      const event = parseInput(Event, "event", { ...input, seq: 1 });
      const { owner, conversationId } = describeEvent(event);
      if (owner !== undefined && owner !== userId) {
        throw new StorageError(
          "invariant",
          "refusing to append an event carrying another user's entity",
        );
      }
      // The owner check above reads `proposal.userId` and the like, not the conversation
      // the event also carries (INV-05). A conversation with this id that belongs to
      // someone else is another user's entity too. A missing conversation is fine:
      // `conversation.deleted` is appended after its row is gone.
      if (
        conversationId !== undefined &&
        db
          .query<{ one: number }, [string, string]>(
            "SELECT 1 AS one FROM conversations WHERE id = ? AND user_id != ?",
          )
          .get(conversationId, userId)
      ) {
        throw new StorageError(
          "invariant",
          "refusing to append an event carrying another user's conversation",
        );
      }
      return atomically(db, () => {
        const next = db
          .query<{ last_seq: number }, [string]>(
            `INSERT INTO event_seq (user_id, last_seq) VALUES (?, 1)
             ON CONFLICT (user_id) DO UPDATE SET last_seq = last_seq + 1
             RETURNING last_seq`,
          )
          .get(userId);
        const seq = (next as { last_seq: number }).last_seq;
        db.query(
          `INSERT INTO events (user_id, seq, ts, type, conversation_id, data)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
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

    /** Events with `seq` greater than `after`, oldest first (default 0, 1000 per page). */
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
      const limit = pageSize(opts.limit, 1000, 10_000);
      if (opts.maxSeq !== undefined) {
        if (opts.excludeTraceSteps) {
          return db
            .query<EventRow, [string, number, number, number]>(
              `SELECT seq, ts, type, data FROM events
               WHERE user_id = ? AND seq > ? AND seq <= ? AND type != 'trace.step'
               ORDER BY seq LIMIT ?`,
            )
            .all(userId, after, opts.maxSeq, limit)
            .map((r) => fromRow(userId, r));
        }
        return db
          .query<EventRow, [string, number, number, number]>(
            `SELECT seq, ts, type, data FROM events
             WHERE user_id = ? AND seq > ? AND seq <= ?
             ORDER BY seq LIMIT ?`,
          )
          .all(userId, after, opts.maxSeq, limit)
          .map((r) => fromRow(userId, r));
      }
      if (opts.excludeTraceSteps) {
        return db
          .query<EventRow, [string, number, number]>(
            `SELECT seq, ts, type, data FROM events
             WHERE user_id = ? AND seq > ? AND type != 'trace.step'
             ORDER BY seq LIMIT ?`,
          )
          .all(userId, after, limit)
          .map((r) => fromRow(userId, r));
      }
      return db
        .query<EventRow, [string, number, number]>(
          `SELECT seq, ts, type, data FROM events
           WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
        )
        .all(userId, after, limit)
        .map((r) => fromRow(userId, r));
    },

    /** The last `seq` handed out to this user (0 if none), even if that event was purged. */
    headSeq(userId: UserId): number {
      return (
        db
          .query<{ last_seq: number }, [string]>(
            "SELECT last_seq FROM event_seq WHERE user_id = ?",
          )
          .get(userId)?.last_seq ?? 0
      );
    },

    /** The newest events with `seq` below `before` (default: all), newest first. */
    latest(
      userId: UserId,
      opts: {
        before?: number;
        limit?: number;
        excludeTraceSteps?: boolean;
      } = {},
    ): Event[] {
      const before = opts.before ?? Number.MAX_SAFE_INTEGER;
      const limit = pageSize(opts.limit, 100, 10_000);
      if (opts.excludeTraceSteps) {
        return db
          .query<EventRow, [string, number, number]>(
            `SELECT seq, ts, type, data FROM events
             WHERE user_id = ? AND seq < ? AND type != 'trace.step'
             ORDER BY seq DESC LIMIT ?`,
          )
          .all(userId, before, limit)
          .map((r) => fromRow(userId, r));
      }
      return db
        .query<EventRow, [string, number, number]>(
          `SELECT seq, ts, type, data FROM events
           WHERE user_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
        )
        .all(userId, before, limit)
        .map((r) => fromRow(userId, r));
    },

    /**
     * Removes every event of one conversation from the user's log (G7: a deleted
     * conversation's content must not be replayable). `seq` is not reused: the counter row
     * is untouched. Returns how many rows went.
     */
    purgeConversation(userId: UserId, conversationId: string): number {
      return db
        .query("DELETE FROM events WHERE user_id = ? AND conversation_id = ?")
        .run(userId, conversationId).changes;
    },

    /** The oldest `seq` still stored, or null if the log is empty (for `CursorExpired`). */
    oldestSeq(userId: UserId): number | null {
      return (
        db
          .query<{ seq: number | null }, [string]>(
            "SELECT MIN(seq) AS seq FROM events WHERE user_id = ?",
          )
          .get(userId)?.seq ?? null
      );
    },
  };
}

export type EventsRepo = ReturnType<typeof eventsRepo>;

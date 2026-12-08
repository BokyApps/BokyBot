/**
 * Push subscriptions in SQLite (H-31). Every statement is scoped by `user_id`; the only
 * cross-user query is `removeBySessions`, which the account service drives when a session
 * is revoked (INV-17), and `removeByUser` for a disabled user.
 */
import type { Database } from "bun:sqlite";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
  type NotificationPreferencesPatch,
  newId,
  type PushSubscriptionId,
  type UserId,
} from "@bokybot/protocol";

export interface PushSubscription {
  id: PushSubscriptionId;
  userId: UserId;
  /** The session digest the client registered through (INV-17). */
  session: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  /** `"none"` (the default) sends today's content-free wake-up; `"summary"` sends metadata; `"preview"` sends v1 preview. */
  content: PushContent;
  failures: number;
}

/** How much a subscription's wake-up may say (AA-03). */
export type PushContent = "none" | "summary" | "preview";

interface Row {
  id: string;
  user_id: string;
  session: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  content: string;
  failures: number;
}

interface PreferencesRow {
  messages: number;
  approvals: number;
  errors: number;
  routines: number;
  tasks: number;
}

const COLUMNS =
  "id, user_id, session, endpoint, p256dh, auth, content, failures";

const fromRow = (r: Row): PushSubscription => ({
  id: r.id as PushSubscriptionId,
  userId: r.user_id as UserId,
  session: r.session,
  endpoint: r.endpoint,
  p256dh: r.p256dh,
  auth: r.auth,
  // Migration 82 backfilled every existing row with "none"; migration 116 added "summary".
  content:
    r.content === "preview"
      ? "preview"
      : r.content === "summary"
        ? "summary"
        : "none",
  failures: r.failures,
});

export function pushRepo(db: Database, now: () => number) {
  return {
    /** Registers an endpoint, or replaces the keys and content mode of the caller's own. */
    upsert(
      userId: UserId,
      session: string,
      subscription: {
        endpoint: string;
        p256dh: string;
        auth: string;
        content: PushContent;
      },
    ): PushSubscription {
      const row = db
        .query<
          Row,
          [string, string, string, string, string, string, string, number]
        >(
          `INSERT INTO push_subscriptions (${COLUMNS}, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT (user_id, endpoint) DO UPDATE SET
             session = excluded.session, p256dh = excluded.p256dh,
             auth = excluded.auth, content = excluded.content,
             -- Re-registering the same keys is not a fresh start: keep the back-off so a
             -- failing endpoint can't reset its strikes by subscribing again (H-31 review).
             failures = CASE
               WHEN push_subscriptions.p256dh = excluded.p256dh
                AND push_subscriptions.auth = excluded.auth
               THEN push_subscriptions.failures ELSE 0 END
           RETURNING ${COLUMNS}`,
        )
        .get(
          newId("pushSubscription"),
          userId,
          session,
          subscription.endpoint,
          subscription.p256dh,
          subscription.auth,
          subscription.content,
          now(),
        );
      return fromRow(row as Row);
    },

    /** How many endpoints this user has registered. */
    count(userId: UserId): number {
      const row = db
        .query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM push_subscriptions WHERE user_id = ?",
        )
        .get(userId);
      return row?.n ?? 0;
    },

    hasEndpoint(userId: UserId, endpoint: string): boolean {
      return (
        db
          .query<{ one: number }, [string, string]>(
            "SELECT 1 AS one FROM push_subscriptions WHERE user_id = ? AND endpoint = ?",
          )
          .get(userId, endpoint) !== null
      );
    },

    /**
     * Drops the caller's rows that will never be tried again: ones at the failure cap, and
     * ones whose session is gone (INV-17, fail closed at send time). `list` and `subscribe`
     * both call it, so a user at the cap isn't blocked by dead rows that `notify` alone
     * would have pruned (H-31 review).
     */
    prune(userId: UserId, maxFailures: number): void {
      db.query(
        `DELETE FROM push_subscriptions
         WHERE user_id = ?
           AND (failures >= ?
                OR session NOT IN (SELECT digest FROM sessions WHERE expires_at > ?))`,
      ).run(userId, maxFailures, now());
    },

    /** The caller's subscriptions that are still worth trying. */
    list(userId: UserId, maxFailures: number): PushSubscription[] {
      this.prune(userId, maxFailures);
      return db
        .query<Row, [string, number]>(
          `SELECT ${COLUMNS} FROM push_subscriptions
           WHERE user_id = ? AND failures < ? ORDER BY created_at, rowid`,
        )
        .all(userId, maxFailures)
        .map(fromRow);
    },

    recordFailure(id: PushSubscriptionId): void {
      db.query(
        "UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?",
      ).run(id);
    },

    recordSuccess(id: PushSubscriptionId): void {
      db.query(
        "UPDATE push_subscriptions SET failures = 0 WHERE id = ? AND failures <> 0",
      ).run(id);
    },

    delete(id: PushSubscriptionId): void {
      db.query("DELETE FROM push_subscriptions WHERE id = ?").run(id);
    },

    removeByEndpoint(userId: UserId, endpoint: string): boolean {
      return (
        db
          .query(
            "DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?",
          )
          .run(userId, endpoint).changes > 0
      );
    },

    /** A session was revoked: its subscriptions go (INV-17). */
    removeBySessions(sessions: readonly string[]): void {
      const del = db.query("DELETE FROM push_subscriptions WHERE session = ?");
      db.transaction(() => {
        for (const session of sessions) del.run(session);
      })();
    },

    removeByUser(userId: UserId): void {
      db.query("DELETE FROM push_subscriptions WHERE user_id = ?").run(userId);
    },

    /** Reads the user's notification category preferences, defaulting when no row exists. */
    getPreferences(userId: UserId): NotificationPreferences {
      const row = db
        .query<PreferencesRow, [string]>(
          `SELECT messages, approvals, errors, routines, tasks
           FROM user_notification_preferences
           WHERE user_id = ?`,
        )
        .get(userId);
      if (!row) return { ...DEFAULT_NOTIFICATION_PREFERENCES };
      return {
        messages: row.messages === 1,
        approvals: row.approvals === 1,
        errors: row.errors === 1,
        routines: row.routines === 1,
        tasks: row.tasks === 1,
      };
    },

    /** Merges a preference patch into the user's current row and returns full preferences. */
    setPreferences(
      userId: UserId,
      patch: NotificationPreferencesPatch,
    ): NotificationPreferences {
      return db.transaction(() => {
        const current = this.getPreferences(userId);
        const next: NotificationPreferences = {
          messages: patch.messages ?? current.messages,
          approvals: patch.approvals ?? current.approvals,
          errors: patch.errors ?? current.errors,
          routines: patch.routines ?? current.routines,
          tasks: patch.tasks ?? current.tasks,
        };
        db.query(
          `INSERT INTO user_notification_preferences
             (user_id, messages, approvals, errors, routines, tasks, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id) DO UPDATE SET
             messages = excluded.messages,
             approvals = excluded.approvals,
             errors = excluded.errors,
             routines = excluded.routines,
             tasks = excluded.tasks,
             updated_at = excluded.updated_at`,
        ).run(
          userId,
          next.messages ? 1 : 0,
          next.approvals ? 1 : 0,
          next.errors ? 1 : 0,
          next.routines ? 1 : 0,
          next.tasks ? 1 : 0,
          now(),
        );
        return next;
      })();
    },
  };
}

export type PushRepo = ReturnType<typeof pushRepo>;

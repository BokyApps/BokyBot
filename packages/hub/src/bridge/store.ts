/**
 * External Bot Bridge storage: the four `external_app*` tables (migration v124).
 *
 * Every statement is a fixed SQL literal with bound parameters (`schema.test.ts` scans this
 * directory too). Every read the bridge serves to an app is scoped by that app's id, and
 * every read for the owner by their user id; nothing here takes an id from a request
 * without one of those beside it.
 */
import type { Database } from "bun:sqlite";
import type {
  BotId,
  ConversationId,
  ExternalAppId,
  ExternalBridgeMessageId,
  MessageId,
  RunId,
  UserId,
} from "@bokybot/protocol";
import { atomically } from "../storage/util.ts";

export interface AppRow {
  id: ExternalAppId;
  user_id: UserId;
  name: string;
  slug: string;
  token_hash: string;
  token_prefix: string;
  enabled: number;
  webhook_url: string | null;
  webhook_secret_enc: string | null;
  allow_private_webhook: number;
  read_scopes: string | null;
  forward_owner_replies: number;
  created_at: number;
  updated_at: number;
  last_seen_at: number | null;
}

export type OutboxDirection = "outbound" | "reply";

export interface OutboxRow {
  seq: number;
  id: ExternalBridgeMessageId;
  app_id: ExternalAppId;
  bot_id: BotId;
  conversation_id: ConversationId;
  message_id: MessageId | null;
  direction: OutboxDirection;
  text: string;
  metadata_json: string | null;
  created_at: number;
  delivered_at: number | null;
  acked_at: number | null;
  delivery_attempts: number;
  last_error: string | null;
  next_attempt_at: string | null;
}

export type NewOutbox = Omit<
  OutboxRow,
  | "seq"
  | "delivered_at"
  | "acked_at"
  | "delivery_attempts"
  | "last_error"
  | "next_attempt_at"
> & {
  /** A run's reply: at most one per (app, run), by the table's unique index. */
  run_id: RunId | null;
};

export function bridgeStore(db: Database) {
  const getApp = (userId: UserId, id: ExternalAppId): AppRow | null =>
    db
      .query<AppRow, [string, string]>(
        `SELECT id, user_id, name, slug, token_hash, token_prefix, enabled, webhook_url,
           webhook_secret_enc, allow_private_webhook, read_scopes, forward_owner_replies,
           created_at, updated_at, last_seen_at
         FROM external_apps WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);

  const getAppById = (id: ExternalAppId): AppRow | null =>
    db
      .query<AppRow, [string]>(
        `SELECT id, user_id, name, slug, token_hash, token_prefix, enabled, webhook_url,
           webhook_secret_enc, allow_private_webhook, read_scopes, forward_owner_replies,
           created_at, updated_at, last_seen_at
         FROM external_apps WHERE id = ?`,
      )
      .get(id);

  const appBots = (appId: ExternalAppId): BotId[] =>
    db
      .query<{ bot_id: string }, [string]>(
        "SELECT bot_id FROM external_app_bots WHERE app_id = ? ORDER BY rowid",
      )
      .all(appId)
      .map((r) => r.bot_id as BotId);

  return {
    getApp,
    getAppById,
    appBots,

    listApps(userId: UserId): AppRow[] {
      return db
        .query<AppRow, [string]>(
          `SELECT id, user_id, name, slug, token_hash, token_prefix, enabled, webhook_url,
             webhook_secret_enc, allow_private_webhook, read_scopes, forward_owner_replies,
             created_at, updated_at, last_seen_at
           FROM external_apps WHERE user_id = ? ORDER BY created_at, id`,
        )
        .all(userId);
    },

    countApps(userId: UserId): number {
      return (
        db
          .query<{ n: number }, [string]>(
            "SELECT COUNT(*) AS n FROM external_apps WHERE user_id = ?",
          )
          .get(userId)?.n ?? 0
      );
    },

    slugTaken(userId: UserId, slug: string): boolean {
      return (
        db
          .query<{ one: number }, [string, string]>(
            "SELECT 1 AS one FROM external_apps WHERE user_id = ? AND slug = ?",
          )
          .get(userId, slug) !== null
      );
    },

    /** The app a token digest belongs to, whoever owns it: the bridge's front door. */
    findByTokenHash(hash: string): AppRow | null {
      return db
        .query<AppRow, [string]>(
          `SELECT id, user_id, name, slug, token_hash, token_prefix, enabled, webhook_url,
             webhook_secret_enc, allow_private_webhook, read_scopes, forward_owner_replies,
             created_at, updated_at, last_seen_at
           FROM external_apps WHERE token_hash = ?`,
        )
        .get(hash);
    },

    insertApp(row: AppRow, botIds: readonly BotId[]): void {
      atomically(db, () => {
        db.query(
          `INSERT INTO external_apps (id, user_id, name, slug, token_hash, token_prefix,
             enabled, webhook_url, webhook_secret_enc, allow_private_webhook, read_scopes,
             forward_owner_replies, created_at, updated_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          row.id,
          row.user_id,
          row.name,
          row.slug,
          row.token_hash,
          row.token_prefix,
          row.enabled,
          row.webhook_url,
          row.webhook_secret_enc,
          row.allow_private_webhook,
          row.read_scopes,
          row.forward_owner_replies,
          row.created_at,
          row.updated_at,
          row.last_seen_at,
        );
        const insert = db.query(
          "INSERT INTO external_app_bots (app_id, bot_id) VALUES (?, ?)",
        );
        for (const botId of botIds) insert.run(row.id, botId);
      });
    },

    /** Writes every mutable column of one of the user's apps. False when it isn't theirs. */
    saveApp(row: AppRow): boolean {
      return (
        db
          .query(
            `UPDATE external_apps SET name = ?, token_hash = ?, token_prefix = ?, enabled = ?,
               webhook_url = ?, webhook_secret_enc = ?, allow_private_webhook = ?,
               read_scopes = ?, forward_owner_replies = ?, updated_at = ?
             WHERE id = ? AND user_id = ?`,
          )
          .run(
            row.name,
            row.token_hash,
            row.token_prefix,
            row.enabled,
            row.webhook_url,
            row.webhook_secret_enc,
            row.allow_private_webhook,
            row.read_scopes,
            row.forward_owner_replies,
            row.updated_at,
            row.id,
            row.user_id,
          ).changes > 0
      );
    },

    setAppBots(appId: ExternalAppId, botIds: readonly BotId[]): void {
      atomically(db, () => {
        db.query("DELETE FROM external_app_bots WHERE app_id = ?").run(appId);
        const insert = db.query(
          "INSERT INTO external_app_bots (app_id, bot_id) VALUES (?, ?)",
        );
        for (const botId of botIds) insert.run(appId, botId);
      });
    },

    deleteApp(userId: UserId, id: ExternalAppId): boolean {
      return (
        db
          .query("DELETE FROM external_apps WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },

    touchSeen(id: ExternalAppId, at: number): void {
      db.query("UPDATE external_apps SET last_seen_at = ? WHERE id = ?").run(
        at,
        id,
      );
    },

    /** Whether `botId` is on the app's allowlist. */
    allows(appId: ExternalAppId, botId: BotId): boolean {
      return (
        db
          .query<{ one: number }, [string, string]>(
            "SELECT 1 AS one FROM external_app_bots WHERE app_id = ? AND bot_id = ?",
          )
          .get(appId, botId) !== null
      );
    },

    /** The user's enabled apps whose allowlist includes `botId`, oldest first. */
    enabledAppsForBot(userId: UserId, botId: BotId): AppRow[] {
      return db
        .query<AppRow, [string, string]>(
          `SELECT a.id, a.user_id, a.name, a.slug, a.token_hash, a.token_prefix, a.enabled,
             a.webhook_url, a.webhook_secret_enc, a.allow_private_webhook, a.read_scopes,
             a.forward_owner_replies, a.created_at, a.updated_at, a.last_seen_at
           FROM external_apps a
           JOIN external_app_bots b ON b.app_id = a.id
           WHERE a.user_id = ? AND b.bot_id = ? AND a.enabled = 1
           ORDER BY a.created_at, a.id`,
        )
        .all(userId, botId);
    },

    thread(appId: ExternalAppId, botId: BotId): ConversationId | null {
      return (
        (db
          .query<{ conversation_id: string }, [string, string]>(
            "SELECT conversation_id FROM external_app_threads WHERE app_id = ? AND bot_id = ?",
          )
          .get(appId, botId)?.conversation_id as ConversationId | undefined) ??
        null
      );
    },

    setThread(
      appId: ExternalAppId,
      botId: BotId,
      conversationId: ConversationId,
    ): void {
      db.query(
        `INSERT INTO external_app_threads (app_id, bot_id, conversation_id) VALUES (?, ?, ?)
         ON CONFLICT (app_id, bot_id) DO UPDATE SET conversation_id = excluded.conversation_id`,
      ).run(appId, botId, conversationId);
    },

    /** Every dedicated thread an app has, one per bot it has talked with. */
    threadsOf(appId: ExternalAppId): ConversationId[] {
      return db
        .query<{ conversation_id: string }, [string]>(
          "SELECT conversation_id FROM external_app_threads WHERE app_id = ? ORDER BY conversation_id",
        )
        .all(appId)
        .map((r) => r.conversation_id as ConversationId);
    },

    /** The (app, bot) a conversation is the dedicated thread of, or null. */
    threadOf(
      conversationId: ConversationId,
    ): { appId: ExternalAppId; botId: BotId } | null {
      const row = db
        .query<{ app_id: string; bot_id: string }, [string]>(
          "SELECT app_id, bot_id FROM external_app_threads WHERE conversation_id = ?",
        )
        .get(conversationId);
      return row
        ? { appId: row.app_id as ExternalAppId, botId: row.bot_id as BotId }
        : null;
    },

    /** The stored row, or null when this run's reply is already queued for the app. */
    insertOutbox(row: NewOutbox): OutboxRow | null {
      const inserted = db
        .query(
          `INSERT INTO external_app_outbox (id, app_id, bot_id, conversation_id, message_id,
             run_id, direction, text, metadata_json, created_at, delivered_at, acked_at,
             delivery_attempts, last_error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL)
           ON CONFLICT DO NOTHING`,
        )
        .run(
          row.id,
          row.app_id,
          row.bot_id,
          row.conversation_id,
          row.message_id,
          row.run_id,
          row.direction,
          row.text,
          row.metadata_json,
          row.created_at,
        );
      if (inserted.changes === 0) return null;
      const stored = db
        .query<OutboxRow, [string]>(
          `SELECT seq, id, app_id, bot_id, conversation_id, message_id, direction, text,
             metadata_json, created_at, delivered_at, acked_at, delivery_attempts, last_error,
             next_attempt_at
           FROM external_app_outbox WHERE id = ?`,
        )
        .get(row.id);
      if (!stored) throw new Error("outbox row vanished");
      return stored;
    },

    getOutbox(id: ExternalBridgeMessageId): OutboxRow | null {
      return db
        .query<OutboxRow, [string]>(
          `SELECT seq, id, app_id, bot_id, conversation_id, message_id, direction, text,
             metadata_json, created_at, delivered_at, acked_at, delivery_attempts, last_error,
             next_attempt_at
           FROM external_app_outbox WHERE id = ?`,
        )
        .get(id);
    },

    /**
     * The app's outbox after `since`, oldest first, only from bots still on its allowlist
     * (a bot taken off it stops being readable through the app).
     */
    outbox(
      appId: ExternalAppId,
      opts: { since: number; limit: number; unackedOnly: boolean },
    ): OutboxRow[] {
      return db
        .query<OutboxRow, [string, number, number, string, number]>(
          `SELECT seq, id, app_id, bot_id, conversation_id, message_id, direction, text,
             metadata_json, created_at, delivered_at, acked_at, delivery_attempts, last_error,
             next_attempt_at
           FROM external_app_outbox
           WHERE app_id = ?1 AND seq > ?2 AND (?3 = 0 OR acked_at IS NULL)
             AND bot_id IN (SELECT bot_id FROM external_app_bots WHERE app_id = ?4)
           ORDER BY seq LIMIT ?5`,
        )
        .all(appId, opts.since, opts.unackedOnly ? 1 : 0, appId, opts.limit);
    },

    /** Unacknowledged items still readable by the app. */
    pendingCount(appId: ExternalAppId): number {
      return (
        db
          .query<{ n: number }, [string, string]>(
            `SELECT COUNT(*) AS n FROM external_app_outbox
             WHERE app_id = ? AND acked_at IS NULL
               AND bot_id IN (SELECT bot_id FROM external_app_bots WHERE app_id = ?)`,
          )
          .get(appId, appId)?.n ?? 0
      );
    },

    /** The newest `seq` in an app's outbox, or 0 (SSE's live-only starting point). */
    latestSeq(appId: ExternalAppId): number {
      return (
        db
          .query<{ seq: number | null }, [string]>(
            "SELECT MAX(seq) AS seq FROM external_app_outbox WHERE app_id = ?",
          )
          .get(appId)?.seq ?? 0
      );
    },

    /** Marks items acknowledged, by `seq` ceiling and/or ids, within this app only. */
    ack(
      appId: ExternalAppId,
      upToSeq: number | null,
      ids: readonly string[] | null,
      at: number,
    ): number {
      return db
        .query(
          `UPDATE external_app_outbox SET acked_at = ?1, next_attempt_at = NULL
           WHERE app_id = ?2 AND acked_at IS NULL
             AND bot_id IN (SELECT bot_id FROM external_app_bots WHERE app_id = ?2)
             AND ((?3 IS NOT NULL AND seq <= ?3)
               OR (?4 IS NOT NULL AND id IN (SELECT value FROM json_each(?4))))`,
        )
        .run(at, appId, upToSeq, ids === null ? null : JSON.stringify(ids))
        .changes;
    },

    markDelivered(id: ExternalBridgeMessageId, at: number): void {
      db.query(
        `UPDATE external_app_outbox
         SET delivered_at = COALESCE(delivered_at, ?), delivery_attempts = delivery_attempts + 1,
           last_error = NULL, next_attempt_at = NULL
         WHERE id = ?`,
      ).run(at, id);
    },

    markLive(id: ExternalBridgeMessageId, at: number): void {
      db.query(
        "UPDATE external_app_outbox SET delivered_at = COALESCE(delivered_at, ?) WHERE id = ?",
      ).run(at, id);
    },

    markFailed(
      id: ExternalBridgeMessageId,
      error: string,
      nextAttemptAt: string | null = null,
    ): void {
      db.query(
        `UPDATE external_app_outbox
         SET delivery_attempts = delivery_attempts + 1, last_error = ?, next_attempt_at = ?
         WHERE id = ?`,
      ).run(error, nextAttemptAt, id);
    },

    dueRetries(nowIso: string, limit: number): OutboxRow[] {
      return db
        .query<OutboxRow, [string, number]>(
          `SELECT seq, id, app_id, bot_id, conversation_id, message_id, direction, text,
             metadata_json, created_at, delivered_at, acked_at, delivery_attempts, last_error,
             next_attempt_at
           FROM external_app_outbox
           WHERE next_attempt_at IS NOT NULL
             AND next_attempt_at <= ?
             AND delivered_at IS NULL
             AND acked_at IS NULL
           ORDER BY next_attempt_at, seq
           LIMIT ?`,
        )
        .all(nowIso, limit);
    },

    nextRetryAt(): string | null {
      return (
        db
          .query<{ next_at: string | null }, []>(
            `SELECT MIN(next_attempt_at) AS next_at
             FROM external_app_outbox
             WHERE next_attempt_at IS NOT NULL
               AND delivered_at IS NULL
               AND acked_at IS NULL`,
          )
          .get()?.next_at ?? null
      );
    },

    clearRetry(id: ExternalBridgeMessageId): void {
      db.query(
        "UPDATE external_app_outbox SET next_attempt_at = NULL WHERE id = ?",
      ).run(id);
    },

    clearRetries(appId: ExternalAppId): void {
      db.query(
        "UPDATE external_app_outbox SET next_attempt_at = NULL WHERE app_id = ? AND next_attempt_at IS NOT NULL",
      ).run(appId);
    },

    /**
     * Retention: acknowledged items older than `ackedBefore`, and any item older than
     * `before`, go. The outbox is a mailbox, not an archive (the thread keeps the chat).
     */
    prune(appId: ExternalAppId, ackedBefore: number, before: number): number {
      return db
        .query(
          `DELETE FROM external_app_outbox
           WHERE app_id = ? AND ((acked_at IS NOT NULL AND created_at < ?) OR created_at < ?)`,
        )
        .run(appId, ackedBefore, before).changes;
    },

    /** The bot's own description column, for `GET /bots`. Null when none. */
    botDescription(botId: BotId): string | null {
      return (
        db
          .query<{ description: string | null }, [string]>(
            "SELECT description FROM bots WHERE id = ?",
          )
          .get(botId)?.description ?? null
      );
    },
  };
}

export type BridgeStore = ReturnType<typeof bridgeStore>;

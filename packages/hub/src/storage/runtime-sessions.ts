import type { Database } from "bun:sqlite";
import type {
  BotId,
  ConversationId,
  RuntimeId,
  UserId,
} from "@bokybot/protocol";
import { StorageError } from "./errors.ts";

/** A runtime's native session id is opaque to the Hub; this bounds what it stores. */
const MAX_RESUME_ID = 256;

/**
 * DF-32: each conversation's native session id in each runtime it ran on, so the next turn
 * resumes that session instead of starting over. Scoped by user like every conversation row.
 */
export function runtimeSessionsRepo(db: Database) {
  /**
   * OB-50: how many times each bot's brain changed. A turn notes this when it opens its
   * session and saves the session back only while it is unchanged, so a turn that started
   * on the old brain can't revive the one a change dropped.
   */
  const brainGenerations = new Map<BotId, number>();
  let allGeneration = 0;
  return {
    get(
      userId: UserId,
      conversationId: ConversationId,
      runtimeId: RuntimeId,
    ): string | null {
      return (
        db
          .query<{ resume_id: string }, [string, string, string]>(
            `SELECT resume_id FROM runtime_sessions
             WHERE user_id = ? AND conversation_id = ? AND runtime_id = ?`,
          )
          .get(userId, conversationId, runtimeId)?.resume_id ?? null
      );
    },

    /**
     * Lists every stored native `resume_id` for `runtimeId` across both per-bot keys
     * (`<runtimeId>:<accountId>:<botId>`) and pre-PR-355 bare `<runtimeId>` rows, so runtime
     * profile hygiene never prunes a resumable session database.
     */
    listResumeIds(runtimeId: RuntimeId): string[] {
      return db
        .query<{ resume_id: string }, [string]>(
          `SELECT DISTINCT resume_id FROM runtime_sessions
           WHERE runtime_id = ?1
              OR substr(runtime_id, 1, length(?1) + 1) = ?1 || ':'`,
        )
        .all(runtimeId)
        .map((row) => row.resume_id);
    },

    /**
     * DF-51: before DF-50 a session was stored under `runtimeId` alone. It moves to the bot's
     * `key` only when it can have been no one else's: no other bot was ever a participant in
     * the conversation, and no other bot ever ran in it (a delegation runs a non-participant
     * there, H-41). Otherwise it stays put and the bot starts its own session. Returns the
     * moved resume id, or null.
     */
    claimLegacy(
      userId: UserId,
      conversationId: ConversationId,
      runtimeId: RuntimeId,
      botId: BotId,
      key: RuntimeId,
    ): string | null {
      return (
        db
          .query<
            { resume_id: string },
            [string, string, string, string, string]
          >(
            `UPDATE OR IGNORE runtime_sessions SET runtime_id = ?1
             WHERE user_id = ?2 AND conversation_id = ?3 AND runtime_id = ?4
               AND NOT EXISTS (SELECT 1 FROM conversation_participant_bots p
                 WHERE p.conversation_id = ?3 AND p.user_id = ?2 AND p.bot_id <> ?5)
               AND NOT EXISTS (SELECT 1 FROM runs r
                 WHERE r.conversation_id = ?3 AND r.user_id = ?2 AND r.bot_id <> ?5)
               AND EXISTS (SELECT 1 FROM conversations c
                 WHERE c.id = ?3 AND c.user_id = ?2 AND c.bot_id = ?5)
             RETURNING resume_id`,
          )
          .get(key, userId, conversationId, runtimeId, botId)?.resume_id ?? null
      );
    },

    put(
      userId: UserId,
      conversationId: ConversationId,
      runtimeId: RuntimeId,
      resumeId: string,
    ): void {
      if (resumeId.length === 0 || resumeId.length > MAX_RESUME_ID) {
        throw new StorageError(
          "invalid_input",
          "runtime session.resumeId is empty or too long",
        );
      }
      db.query(
        `INSERT INTO runtime_sessions (user_id, conversation_id, runtime_id, resume_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (conversation_id, runtime_id) DO UPDATE SET resume_id = excluded.resume_id
         WHERE runtime_sessions.user_id = excluded.user_id`,
      ).run(userId, conversationId, runtimeId, resumeId);
    },

    /**
     * Evicts one stored native session the runtime reported as broken or reset (e.g. an
     * Antigravity `INVALID_ARGUMENT` / invalid thinking signature, or a session the CLI could
     * no longer find). Only the row still holding `resumeId` goes, so a newer session another
     * turn already saved is never dropped. Returns how many rows went (0 or 1).
     */
    drop(
      userId: UserId,
      conversationId: ConversationId,
      runtimeId: RuntimeId,
      resumeId: string,
    ): number {
      return db
        .query(
          `DELETE FROM runtime_sessions
           WHERE user_id = ? AND conversation_id = ? AND runtime_id = ? AND resume_id = ?`,
        )
        .run(userId, conversationId, runtimeId, resumeId).changes;
    },

    /** OB-32: drops every runtime session of the conversation; returns how many went. */
    clear(userId: UserId, conversationId: ConversationId): number {
      return db
        .query(
          "DELETE FROM runtime_sessions WHERE user_id = ? AND conversation_id = ?",
        )
        .run(userId, conversationId).changes;
    },

    /**
     * OB-50 (Sarel 2026-11-11: a brain change mid conversation should be "seamless"):
     * drops every session the bot saved, in every conversation and on every runtime. Its
     * brain will start each chat over from DF-39's hand-over of the whole chat, rather than
     * resuming a session that missed the turns made on the other brain. A key ends in
     * `:<botId>` (PR-355), so this compares that exact suffix instead of a LIKE pattern a
     * bot id could steer.
     *
     * Bot ids are globally unique, and a shared bot's members chat under their own user id,
     * so there is no user filter (Sol, #450): every row ending in this bot's key goes, whose
     * conversation it is. A pre-PR-355 row is stored under the bare runtime id (`claude-code`)
     * and `claimLegacy` later moves it into this bot's key, so it would otherwise bring a
     * stale session back. The second clause deletes exactly the rows `claimLegacy` would let
     * this bot claim (DF-51): its conversation, no other participant and no other bot's run.
     * A row already ending in some bot's key is never a legacy one.
     */
    dropForBot(botId: BotId): number {
      const suffix = `:${botId}`;
      const dropped = db
        .query(
          `DELETE FROM runtime_sessions AS rs
           WHERE substr(rs.runtime_id, -length(?1)) = ?1
              OR (
                NOT EXISTS (
                  SELECT 1 FROM bots b
                  WHERE substr(rs.runtime_id, -length(b.id) - 1) = ':' || b.id
                )
                AND EXISTS (
                  SELECT 1 FROM conversations c
                  WHERE c.id = rs.conversation_id AND c.user_id = rs.user_id
                    AND c.bot_id = ?2
                )
                AND NOT EXISTS (
                  SELECT 1 FROM conversation_participant_bots p
                  WHERE p.conversation_id = rs.conversation_id
                    AND p.user_id = rs.user_id AND p.bot_id <> ?2
                )
                AND NOT EXISTS (
                  SELECT 1 FROM runs r
                  WHERE r.conversation_id = rs.conversation_id
                    AND r.user_id = rs.user_id AND r.bot_id <> ?2
                )
              )`,
        )
        .run(suffix, botId).changes;
      brainGenerations.set(botId, (brainGenerations.get(botId) ?? 0) + 1);
      return dropped;
    },

    /** Drops every stored native session across all bots so new skills, connectors, or MCP tools load on next turn. */
    dropAll(): number {
      const dropped = db.query("DELETE FROM runtime_sessions").run().changes;
      allGeneration += 1;
      return dropped;
    },

    /** OB-50: see `dropForBot` / `dropAll`; a turn compares this before it saves its session back. */
    brainGeneration(botId: BotId): number {
      return (brainGenerations.get(botId) ?? 0) + allGeneration;
    },
  };
}

export type RuntimeSessionsRepo = ReturnType<typeof runtimeSessionsRepo>;

import type { Database } from "bun:sqlite";
import type {
  BotId,
  ConversationId,
  RuntimeId,
  UserId,
} from "@bokybot/protocol";
import { StorageError } from "./errors.ts";

const MAX_RESUME_ID = 256;

export function runtimeSessionsRepo(db: Database) {
  const brainGenerations = new Map<BotId, number>();
  let allGeneration = 0;

  const qGet = db.query<{ resume_id: string }, [string, string, string]>(
    "SELECT resume_id FROM runtime_sessions WHERE user_id = ? AND conversation_id = ? AND runtime_id = ?",
  );
  const qListResumeIds = db.query<{ resume_id: string }, [string]>(
    `SELECT DISTINCT resume_id FROM runtime_sessions
     WHERE runtime_id = ?1 OR substr(runtime_id, 1, length(?1) + 1) = ?1 || ':'`,
  );
  const qClaimLegacy = db.query<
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
  );
  const qPut = db.query<void, [string, string, string, string]>(
    `INSERT INTO runtime_sessions (user_id, conversation_id, runtime_id, resume_id)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (conversation_id, runtime_id) DO UPDATE SET resume_id = excluded.resume_id
     WHERE runtime_sessions.user_id = excluded.user_id`,
  );
  const qDrop = db.query<void, [string, string, string, string]>(
    "DELETE FROM runtime_sessions WHERE user_id = ? AND conversation_id = ? AND runtime_id = ? AND resume_id = ?",
  );
  const qClear = db.query<void, [string, string]>(
    "DELETE FROM runtime_sessions WHERE user_id = ? AND conversation_id = ?",
  );
  const qDropForBot = db.query<void, [string, string]>(
    `DELETE FROM runtime_sessions AS rs
     WHERE substr(rs.runtime_id, -length(?1)) = ?1
        OR (
          NOT EXISTS (
            SELECT 1 FROM bots b WHERE substr(rs.runtime_id, -length(b.id) - 1) = ':' || b.id
          )
          AND EXISTS (
            SELECT 1 FROM conversations c
            WHERE c.id = rs.conversation_id AND c.user_id = rs.user_id AND c.bot_id = ?2
          )
          AND NOT EXISTS (
            SELECT 1 FROM conversation_participant_bots p
            WHERE p.conversation_id = rs.conversation_id AND p.user_id = rs.user_id AND p.bot_id <> ?2
          )
          AND NOT EXISTS (
            SELECT 1 FROM runs r
            WHERE r.conversation_id = rs.conversation_id AND r.user_id = rs.user_id AND r.bot_id <> ?2
          )
        )`,
  );
  const qDropAll = db.query<void, []>("DELETE FROM runtime_sessions");

  return {
    get(
      userId: UserId,
      conversationId: ConversationId,
      runtimeId: RuntimeId,
    ): string | null {
      return qGet.get(userId, conversationId, runtimeId)?.resume_id ?? null;
    },

    listResumeIds(runtimeId: RuntimeId): string[] {
      return qListResumeIds.all(runtimeId).map((row) => row.resume_id);
    },

    claimLegacy(
      userId: UserId,
      conversationId: ConversationId,
      runtimeId: RuntimeId,
      botId: BotId,
      key: RuntimeId,
    ): string | null {
      return (
        qClaimLegacy.get(key, userId, conversationId, runtimeId, botId)
          ?.resume_id ?? null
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
      qPut.run(userId, conversationId, runtimeId, resumeId);
    },

    drop(
      userId: UserId,
      conversationId: ConversationId,
      runtimeId: RuntimeId,
      resumeId: string,
    ): number {
      return qDrop.run(userId, conversationId, runtimeId, resumeId).changes;
    },

    clear(userId: UserId, conversationId: ConversationId): number {
      return qClear.run(userId, conversationId).changes;
    },

    dropForBot(botId: BotId): number {
      const suffix = `:${botId}`;
      const dropped = qDropForBot.run(suffix, botId).changes;
      brainGenerations.set(botId, (brainGenerations.get(botId) ?? 0) + 1);
      return dropped;
    },

    dropAll(): number {
      const dropped = qDropAll.run().changes;
      allGeneration += 1;
      return dropped;
    },

    brainGeneration(botId: BotId): number {
      return (brainGenerations.get(botId) ?? 0) + allGeneration;
    },
  };
}

export type RuntimeSessionsRepo = ReturnType<typeof runtimeSessionsRepo>;

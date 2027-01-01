/**
 * Strictly self-scoped, read-only SQLite queries for a bot's own token usage and USD cost.
 *
 * Every query enforces BOTH `user_id = ?` AND `bot_id = ?` and uses plain static literal SQL
 * (verified by `storage/schema.test.ts`). Message bodies, prompts, and secrets are never read.
 */
import type { Database } from "bun:sqlite";
import type {
  BotId,
  ConversationId,
  RunId,
  TaskId,
  UserId,
} from "@bokybot/protocol";

export interface BotUsageRunRow {
  id: string;
  conversation_id: string;
  status: string;
  model: string | null;
  brain: string | null;
  resolved_model: string | null;
  parent_run_id: string | null;
  usage: string | null;
  started_at: number;
  finished_at: number | null;
}

export interface BotUsageConversationRow {
  id: string;
  title: string;
  kind: string | null;
  created_at: number;
  updated_at: number;
}

export interface BotUsageTaskRow {
  id: string;
  conversation_id: string;
  source_conversation_id: string | null;
  title: string;
  state: string;
  outcome: string | null;
  brain_override: string | null;
  created_at: number;
  updated_at: number;
  settled_at: number | null;
}

export function botUsageQueries(db: Database) {
  const qConversationForBot = db.query<
    BotUsageConversationRow,
    [string, string, string]
  >(
    `SELECT c.id, c.title, c.kind, c.created_at, c.updated_at
     FROM conversations c
     WHERE c.id = ?1
       AND c.user_id = ?2
       AND (
         c.bot_id = ?3
         OR EXISTS (
           SELECT 1 FROM conversation_participant_bots p
           WHERE p.conversation_id = c.id
             AND p.user_id = ?2
             AND p.bot_id = ?3
             AND p.removed_at IS NULL
         )
         OR EXISTS (
           SELECT 1 FROM runs r
           WHERE r.conversation_id = c.id
             AND r.user_id = ?2
             AND r.bot_id = ?3
         )
       )`,
  );

  const qConversationsByIds = db.query<
    BotUsageConversationRow,
    [string, string, string]
  >(
    `SELECT c.id, c.title, c.kind, c.created_at, c.updated_at
     FROM conversations c
     WHERE c.user_id = ?1
       AND c.id IN (SELECT value FROM json_each(?3))
       AND (
         c.bot_id = ?2
         OR EXISTS (
           SELECT 1 FROM conversation_participant_bots p
           WHERE p.conversation_id = c.id
             AND p.user_id = ?1
             AND p.bot_id = ?2
             AND p.removed_at IS NULL
         )
         OR EXISTS (
           SELECT 1 FROM runs r
           WHERE r.conversation_id = c.id
             AND r.user_id = ?1
             AND r.bot_id = ?2
         )
       )`,
  );

  const qTaskByConversation = db.query<
    BotUsageTaskRow,
    [string, string, string]
  >(
    `SELECT id, conversation_id, source_conversation_id, title, state, outcome, brain_override, created_at, updated_at, settled_at
     FROM tasks
     WHERE user_id = ?1
       AND bot_id = ?2
       AND conversation_id = ?3`,
  );

  const qTaskById = db.query<BotUsageTaskRow, [string, string, string]>(
    `SELECT id, conversation_id, source_conversation_id, title, state, outcome, brain_override, created_at, updated_at, settled_at
     FROM tasks
     WHERE user_id = ?1
       AND bot_id = ?2
       AND id = ?3`,
  );

  const qSearchTasksByTitle = db.query<
    BotUsageTaskRow,
    [string, string, string, number]
  >(
    `SELECT id, conversation_id, source_conversation_id, title, state, outcome, brain_override, created_at, updated_at, settled_at
     FROM tasks
     WHERE user_id = ?1
       AND bot_id = ?2
       AND instr(lower(title), ?3) > 0
     ORDER BY CASE WHEN lower(title) = ?3 THEN 0 ELSE 1 END,
              updated_at DESC,
              created_at DESC,
              id ASC
     LIMIT ?4`,
  );

  const qChildTasks = db.query<BotUsageTaskRow, [string, string, string]>(
    `SELECT id, conversation_id, source_conversation_id, title, state, outcome, brain_override, created_at, updated_at, settled_at
     FROM tasks
     WHERE user_id = ?1
       AND bot_id = ?2
       AND source_conversation_id IN (SELECT value FROM json_each(?3))
     ORDER BY created_at ASC, id ASC`,
  );

  const qTasksByConversations = db.query<
    BotUsageTaskRow,
    [string, string, string]
  >(
    `SELECT id, conversation_id, source_conversation_id, title, state, outcome, brain_override, created_at, updated_at, settled_at
     FROM tasks
     WHERE user_id = ?1
       AND bot_id = ?2
       AND conversation_id IN (SELECT value FROM json_each(?3))`,
  );

  const qRunsForConversation = db.query<
    BotUsageRunRow,
    [string, string, string]
  >(
    `SELECT id, conversation_id, status, model, brain, resolved_model, parent_run_id, usage, started_at, finished_at
     FROM runs
     WHERE user_id = ?1
       AND bot_id = ?2
       AND conversation_id = ?3
     ORDER BY started_at ASC, rowid ASC`,
  );

  const qRunsForConversations = db.query<
    BotUsageRunRow,
    [string, string, string]
  >(
    `SELECT id, conversation_id, status, model, brain, resolved_model, parent_run_id, usage, started_at, finished_at
     FROM runs
     WHERE user_id = ?1
       AND bot_id = ?2
       AND conversation_id IN (SELECT value FROM json_each(?3))
     ORDER BY started_at ASC, rowid ASC`,
  );

  const qChildRunsByParents = db.query<
    BotUsageRunRow,
    [string, string, string]
  >(
    `SELECT id, conversation_id, status, model, brain, resolved_model, parent_run_id, usage, started_at, finished_at
     FROM runs
     WHERE user_id = ?1
       AND bot_id = ?2
       AND parent_run_id IN (SELECT value FROM json_each(?3))
     ORDER BY started_at ASC, rowid ASC`,
  );

  const qBotRunsAll = db.query<BotUsageRunRow, [string, string]>(
    `SELECT id, conversation_id, status, model, brain, resolved_model, parent_run_id, usage, started_at, finished_at
     FROM runs
     WHERE user_id = ?1
       AND bot_id = ?2
     ORDER BY started_at ASC, rowid ASC`,
  );

  const qBotRunsSince = db.query<BotUsageRunRow, [string, string, number]>(
    `SELECT id, conversation_id, status, model, brain, resolved_model, parent_run_id, usage, started_at, finished_at
     FROM runs
     WHERE user_id = ?1
       AND bot_id = ?2
       AND started_at >= ?3
     ORDER BY started_at ASC, rowid ASC`,
  );

  return {
    getConversationForBot(
      userId: UserId,
      botId: BotId,
      conversationId: ConversationId,
    ): BotUsageConversationRow | null {
      return qConversationForBot.get(conversationId, userId, botId) ?? null;
    },

    listConversationsByIds(
      userId: UserId,
      botId: BotId,
      conversationIds: readonly string[],
    ): BotUsageConversationRow[] {
      if (conversationIds.length === 0) return [];
      return qConversationsByIds.all(
        userId,
        botId,
        JSON.stringify(conversationIds),
      );
    },

    getTaskByConversationForBot(
      userId: UserId,
      botId: BotId,
      conversationId: ConversationId,
    ): BotUsageTaskRow | null {
      return qTaskByConversation.get(userId, botId, conversationId) ?? null;
    },

    getTaskByIdForBot(
      userId: UserId,
      botId: BotId,
      taskId: TaskId | string,
    ): BotUsageTaskRow | null {
      return qTaskById.get(userId, botId, taskId) ?? null;
    },

    searchTasksByTitleForBot(
      userId: UserId,
      botId: BotId,
      needleLower: string,
      limit: number,
    ): BotUsageTaskRow[] {
      if (!needleLower) return [];
      return qSearchTasksByTitle.all(userId, botId, needleLower, limit);
    },

    listChildTasksForConversations(
      userId: UserId,
      botId: BotId,
      conversationIds: readonly string[],
    ): BotUsageTaskRow[] {
      if (conversationIds.length === 0) return [];
      return qChildTasks.all(userId, botId, JSON.stringify(conversationIds));
    },

    listTasksByConversations(
      userId: UserId,
      botId: BotId,
      conversationIds: readonly string[],
    ): BotUsageTaskRow[] {
      if (conversationIds.length === 0) return [];
      return qTasksByConversations.all(
        userId,
        botId,
        JSON.stringify(conversationIds),
      );
    },

    listRunsForConversation(
      userId: UserId,
      botId: BotId,
      conversationId: ConversationId,
    ): BotUsageRunRow[] {
      return qRunsForConversation.all(userId, botId, conversationId);
    },

    listRunsForConversations(
      userId: UserId,
      botId: BotId,
      conversationIds: readonly string[],
    ): BotUsageRunRow[] {
      if (conversationIds.length === 0) return [];
      return qRunsForConversations.all(
        userId,
        botId,
        JSON.stringify(conversationIds),
      );
    },

    listChildRunsByParents(
      userId: UserId,
      botId: BotId,
      parentRunIds: readonly (RunId | string)[],
    ): BotUsageRunRow[] {
      if (parentRunIds.length === 0) return [];
      return qChildRunsByParents.all(
        userId,
        botId,
        JSON.stringify(parentRunIds),
      );
    },

    iterateBotRuns(
      userId: UserId,
      botId: BotId,
      sinceMs?: number,
    ): IterableIterator<BotUsageRunRow> {
      return sinceMs !== undefined
        ? qBotRunsSince.iterate(userId, botId, sinceMs)
        : qBotRunsAll.iterate(userId, botId);
    },
  };
}

export type BotUsageQueries = ReturnType<typeof botUsageQueries>;

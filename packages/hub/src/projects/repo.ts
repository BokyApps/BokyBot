import type { Database } from "bun:sqlite";
import {
  type BotId,
  type ConversationId,
  type RunId,
  Task,
  type TaskAuthor,
  type TaskId,
  type TaskState,
  type UserId,
} from "@bokybot/protocol";
import { compact, pageSize, parseInput, parseStored } from "../storage/util.ts";

interface TaskRow {
  id: string;
  user_id: string;
  bot_id: string;
  conversation_id: string;
  source_conversation_id: string | null;
  title: string;
  prompt: string;
  state: string;
  scheduled_at: number | null;
  checkin_at: number | null;
  checkin_prompt: string | null;
  checkin_count: number;
  stall_recoveries: number;
  last_run_id: string | null;
  last_run_status: string | null;
  created_by_kind: string;
  created_by_bot_id: string | null;
  handed_off_from_bot_id: string | null;
  tainted: number;
  taint_sources: string | null;
  created_at: number;
  updated_at: number;
  settled_at: number | null;
}

function parseTaintSources(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const list = parsed.filter(
      (s): s is string => typeof s === "string" && s.length > 0,
    );
    return list.length > 0 ? list : undefined;
  } catch {
    return undefined;
  }
}

function toAuthor(kind: string, botId: string | null): TaskAuthor {
  return kind === "bot"
    ? {
        kind: "bot",
        botId: botId as BotId,
      }
    : { kind: "user" };
}

function rowToTask(r: TaskRow): Task {
  return parseStored(
    Task,
    "task",
    r.id,
    compact({
      id: r.id,
      userId: r.user_id,
      botId: r.bot_id,
      conversationId: r.conversation_id,
      sourceConversationId: r.source_conversation_id,
      title: r.title,
      prompt: r.prompt,
      state: r.state,
      scheduledAt: r.scheduled_at,
      checkinAt: r.checkin_at,
      checkinPrompt: r.checkin_prompt,
      checkinCount: r.checkin_count > 0 ? r.checkin_count : undefined,
      stallRecoveries: r.stall_recoveries > 0 ? r.stall_recoveries : undefined,
      lastRunId: r.last_run_id,
      lastRunStatus: r.last_run_status,
      createdBy: toAuthor(r.created_by_kind, r.created_by_bot_id),
      handedOffFromBotId: r.handed_off_from_bot_id,
      tainted: r.tainted === 1 ? true : undefined,
      taintSources: parseTaintSources(r.taint_sources),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      settledAt: r.settled_at,
    }),
  );
}

/**
 * Whether `(userId, conversationId)` has a pending approval or a pending secret request,
 * i.e. a person is being asked something there.
 */
export function hasPendingInteractive(
  db: Database,
  userId: UserId,
  conversationId: ConversationId,
): boolean {
  const row = db
    .query<{ n: number }, [string, string, string, string]>(
      `SELECT
         EXISTS (
           SELECT 1 FROM approvals
           WHERE user_id = ? AND conversation_id = ? AND status = 'pending'
         ) OR EXISTS (
           SELECT 1 FROM secret_requests
           WHERE user_id = ? AND conversation_id = ? AND status = 'pending'
         ) AS n`,
    )
    .get(userId, conversationId, userId, conversationId);
  return (row?.n ?? 0) === 1;
}

/**
 * Persistence layer for background task threads.
 * Every user-facing query scopes explicitly by `user_id` and uses static literal SQL.
 */
export function tasksRepo(db: Database) {
  const get = (userId: UserId, taskId: TaskId): Task | null => {
    const row = db
      .query<TaskRow, [string, string]>(
        `SELECT id, user_id, bot_id, conversation_id, source_conversation_id,
                title, prompt, state, scheduled_at, checkin_at, checkin_prompt,
                checkin_count, stall_recoveries, last_run_id, last_run_status,
                created_by_kind, created_by_bot_id, handed_off_from_bot_id,
                tainted, taint_sources, created_at, updated_at, settled_at
         FROM tasks
         WHERE id = ? AND user_id = ?`,
      )
      .get(taskId, userId);
    return row ? rowToTask(row) : null;
  };

  return {
    list(
      userId: UserId,
      filter?: { state?: TaskState; botId?: BotId },
    ): Task[] {
      const state = filter?.state ?? null;
      const botId = filter?.botId ?? null;
      return db
        .query<TaskRow, [string, string | null, string | null]>(
          `SELECT id, user_id, bot_id, conversation_id, source_conversation_id,
                  title, prompt, state, scheduled_at, checkin_at, checkin_prompt,
                  checkin_count, stall_recoveries, last_run_id, last_run_status,
                  created_by_kind, created_by_bot_id, handed_off_from_bot_id,
                  tainted, taint_sources, created_at, updated_at, settled_at
           FROM tasks
           WHERE user_id = ?1
             AND (?2 IS NULL OR state = ?2)
             AND (?3 IS NULL OR bot_id = ?3)
           ORDER BY CASE WHEN state = 'working' THEN 0 ELSE 1 END, updated_at DESC, created_at DESC, id ASC`,
        )
        .all(userId, state, botId)
        .map(rowToTask);
    },

    count(userId: UserId): number {
      return (
        db
          .query<{ n: number }, [string]>(
            "SELECT COUNT(*) AS n FROM tasks WHERE user_id = ?",
          )
          .get(userId)?.n ?? 0
      );
    },

    get,

    getByConversation(
      userId: UserId,
      conversationId: ConversationId,
    ): Task | null {
      const row = db
        .query<TaskRow, [string, string]>(
          `SELECT id, user_id, bot_id, conversation_id, source_conversation_id,
                  title, prompt, state, scheduled_at, checkin_at, checkin_prompt,
                  checkin_count, stall_recoveries, last_run_id, last_run_status,
                  created_by_kind, created_by_bot_id, handed_off_from_bot_id,
                  tainted, taint_sources, created_at, updated_at, settled_at
           FROM tasks
           WHERE conversation_id = ? AND user_id = ?`,
        )
        .get(conversationId, userId);
      return row ? rowToTask(row) : null;
    },

    insert(task: Task): Task {
      const t = parseInput(Task, "task", task);
      const isTainted = t.tainted === true || (t.taintSources?.length ?? 0) > 0;
      const taintSourcesJson =
        t.taintSources && t.taintSources.length > 0
          ? JSON.stringify(t.taintSources)
          : null;
      db.query(
        `INSERT INTO tasks
           (id, user_id, bot_id, conversation_id, source_conversation_id,
            title, prompt, state, scheduled_at, checkin_at, checkin_prompt,
            checkin_count, stall_recoveries, last_run_id, last_run_status,
            created_by_kind, created_by_bot_id, handed_off_from_bot_id,
            tainted, taint_sources, created_at, updated_at, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        t.id,
        t.userId,
        t.botId,
        t.conversationId,
        t.sourceConversationId ?? null,
        t.title,
        t.prompt,
        t.state,
        t.scheduledAt ?? null,
        t.checkinAt ?? null,
        t.checkinPrompt ?? null,
        t.checkinCount ?? 0,
        t.stallRecoveries ?? 0,
        t.lastRunId ?? null,
        t.lastRunStatus ?? null,
        t.createdBy.kind,
        t.createdBy.kind === "bot" ? t.createdBy.botId : null,
        t.handedOffFromBotId ?? null,
        isTainted ? 1 : 0,
        taintSourcesJson,
        t.createdAt,
        t.updatedAt,
        t.settledAt ?? null,
      );
      return get(t.userId, t.id) as Task;
    },

    update(userId: UserId, task: Task): Task | null {
      const t = parseInput(Task, "task", task);
      const isTainted = t.tainted === true || (t.taintSources?.length ?? 0) > 0;
      const taintSourcesJson =
        t.taintSources && t.taintSources.length > 0
          ? JSON.stringify(t.taintSources)
          : null;
      const result = db
        .query(
          `UPDATE tasks
           SET bot_id = ?, title = ?, prompt = ?, state = ?, scheduled_at = ?,
               checkin_at = ?, checkin_prompt = ?, checkin_count = ?, stall_recoveries = ?,
               last_run_id = ?, last_run_status = ?, handed_off_from_bot_id = ?,
               tainted = CASE WHEN tainted = 1 OR ? = 1 THEN 1 ELSE 0 END,
               taint_sources = COALESCE(?, taint_sources),
               updated_at = ?, settled_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(
          t.botId,
          t.title,
          t.prompt,
          t.state,
          t.scheduledAt ?? null,
          t.checkinAt ?? null,
          t.checkinPrompt ?? null,
          t.checkinCount ?? 0,
          t.stallRecoveries ?? 0,
          t.lastRunId ?? null,
          t.lastRunStatus ?? null,
          t.handedOffFromBotId ?? null,
          isTainted ? 1 : 0,
          taintSourcesJson,
          t.updatedAt,
          t.settledAt ?? null,
          t.id,
          userId,
        );
      return result.changes === 0 ? null : get(userId, t.id);
    },

    delete(userId: UserId, taskId: TaskId): boolean {
      return (
        db
          .query("DELETE FROM tasks WHERE id = ? AND user_id = ?")
          .run(taskId, userId).changes > 0
      );
    },

    /** Cross-user lookup for `beforeBotDelete`, called only after owner authorization. */
    listByBot(botId: BotId): Task[] {
      return db
        .query<TaskRow, [string]>(
          `SELECT id, user_id, bot_id, conversation_id, source_conversation_id,
                  title, prompt, state, scheduled_at, checkin_at, checkin_prompt,
                  checkin_count, stall_recoveries, last_run_id, last_run_status,
                  created_by_kind, created_by_bot_id, handed_off_from_bot_id,
                  tainted, taint_sources, created_at, updated_at, settled_at
           FROM tasks
           WHERE bot_id = ?
           ORDER BY updated_at DESC, created_at DESC, id ASC`,
        )
        .all(botId)
        .map(rowToTask);
    },

    /** Scheduled working tasks whose `scheduled_at` has arrived and have not run yet. */
    dueScheduled(at: number, limit = 50): Task[] {
      return db
        .query<TaskRow, [number, number]>(
          `SELECT id, user_id, bot_id, conversation_id, source_conversation_id,
                  title, prompt, state, scheduled_at, checkin_at, checkin_prompt,
                  checkin_count, stall_recoveries, last_run_id, last_run_status,
                  created_by_kind, created_by_bot_id, handed_off_from_bot_id,
                  tainted, taint_sources, created_at, updated_at, settled_at
           FROM tasks
           WHERE scheduled_at IS NOT NULL
             AND last_run_id IS NULL
             AND state = 'working'
             AND scheduled_at <= ?
           ORDER BY scheduled_at ASC, created_at ASC, id ASC
           LIMIT ?`,
        )
        .all(at, pageSize(limit, 50, 500))
        .map(rowToTask);
    },

    /** Working tasks with a due check-in timestamp and no active run currently in progress. */
    dueCheckins(at: number, limit = 50): Task[] {
      return db
        .query<TaskRow, [number, number]>(
          `SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id,
                  t.title, t.prompt, t.state, t.scheduled_at, t.checkin_at, t.checkin_prompt,
                  t.checkin_count, t.stall_recoveries, t.last_run_id, t.last_run_status,
                  t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id,
                  t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at
           FROM tasks t
           INNER JOIN users u ON u.id = t.user_id AND u.disabled = 0
           INNER JOIN bots b ON b.id = t.bot_id AND b.user_id = t.user_id AND b.archived_at IS NULL
           WHERE t.checkin_at IS NOT NULL
             AND t.state = 'working'
             AND t.checkin_at <= ?
             AND (t.last_run_status IS NULL OR t.last_run_status NOT IN ('queued', 'running', 'awaiting_approval'))
           ORDER BY t.checkin_at ASC, t.created_at ASC, t.id ASC
           LIMIT ?`,
        )
        .all(at, pageSize(limit, 50, 500))
        .map(rowToTask);
    },

    /**
     * Cross-user: working tasks for active users and non-archived bots that have run, with
     * no future schedule and no pending check-in, oldest `updated_at` first. Only includes
     * unfinished run statuses or runs cancelled by a Hub restart so user-stopped tasks,
     * disabled users, and archived bots cannot starve live tasks under `LIMIT`.
     */
    workingUnscheduled(limit = 200): Task[] {
      return db
        .query<TaskRow, [number]>(
          `SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id,
                  t.title, t.prompt, t.state, t.scheduled_at, t.checkin_at, t.checkin_prompt,
                  t.checkin_count, t.stall_recoveries, t.last_run_id, t.last_run_status,
                  t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id,
                  t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at
           FROM tasks t
           INNER JOIN users u ON u.id = t.user_id AND u.disabled = 0
           INNER JOIN bots b ON b.id = t.bot_id AND b.user_id = t.user_id AND b.archived_at IS NULL
           LEFT JOIN runs r ON r.id = t.last_run_id AND r.user_id = t.user_id
           WHERE t.state = 'working'
             AND t.scheduled_at IS NULL
             AND t.checkin_at IS NULL
             AND t.last_run_id IS NOT NULL
             AND (
               t.last_run_status IN ('queued', 'running', 'awaiting_approval')
               OR (
                 t.last_run_status = 'cancelled'
                 AND json_extract(r.error, '$.code') = 'hub_restart'
               )
             )
           ORDER BY t.updated_at ASC, t.created_at ASC, t.id ASC
           LIMIT ?`,
        )
        .all(pageSize(limit, 200, 1000))
        .map(rowToTask);
    },

    /**
     * Cross-user: working tasks whose `last_run_status` is still unfinished (`queued`,
     * `running`, or `awaiting_approval`), including tasks that already have a `checkin_at`
     * armed. Used at startup to reconcile tasks whose run committed a terminal status just
     * before the Hub crashed (before `onRunEvent` could update the task row).
     */
    workingWithUnfinishedStatus(): Task[] {
      return db
        .query<TaskRow, []>(
          `SELECT id, user_id, bot_id, conversation_id, source_conversation_id,
                  title, prompt, state, scheduled_at, checkin_at, checkin_prompt,
                  checkin_count, stall_recoveries, last_run_id, last_run_status,
                  created_by_kind, created_by_bot_id, handed_off_from_bot_id,
                  tainted, taint_sources, created_at, updated_at, settled_at
           FROM tasks
           WHERE state = 'working'
             AND last_run_id IS NOT NULL
             AND last_run_status IN ('queued', 'running', 'awaiting_approval')
           ORDER BY updated_at ASC, created_at ASC, id ASC`,
        )
        .all()
        .map(rowToTask);
    },

    /**
     * Cross-user: working tasks with a non-zero `stall_recoveries` streak, used on clean
     * Hub shutdown to reset crash-loop backoff without scanning settled or zero-streak rows.
     */
    workingWithStallRecoveries(): Task[] {
      return db
        .query<TaskRow, []>(
          `SELECT id, user_id, bot_id, conversation_id, source_conversation_id,
                  title, prompt, state, scheduled_at, checkin_at, checkin_prompt,
                  checkin_count, stall_recoveries, last_run_id, last_run_status,
                  created_by_kind, created_by_bot_id, handed_off_from_bot_id,
                  tainted, taint_sources, created_at, updated_at, settled_at
           FROM tasks
           WHERE state = 'working'
             AND stall_recoveries > 0
           ORDER BY updated_at ASC, created_at ASC, id ASC`,
        )
        .all()
        .map(rowToTask);
    },

    /**
     * Whether `runId` (or any direct child subagent run of it) recorded at least one
     * completed `tool_result` trace step (i.e. status neither `cancelled` nor `denied`).
     */
    hasCompletedToolCall(userId: UserId, runId: RunId): boolean {
      const row = db
        .query<{ n: number }, [string, string]>(
          `SELECT EXISTS (
             SELECT 1 FROM trace_steps ts
             WHERE ts.user_id = ?1
               AND (
                 ts.run_id = ?2
                 OR ts.run_id IN (
                   SELECT r.id FROM runs r
                   WHERE r.user_id = ?1 AND r.parent_run_id = ?2
                 )
               )
               AND ts.kind = 'tool_result'
               AND COALESCE(json_extract(ts.data, '$.status'), '') NOT IN ('cancelled', 'denied')
           ) AS n`,
        )
        .get(userId, runId);
      return (row?.n ?? 0) === 1;
    },

    /**
     * Error code of the most recent top-level (`task` or `user`) run in `conversationId`
     * other than `excludeRunId`, or `null` when none exists or that run has no error code.
     * Filters by `trigger IN ('task', 'user')` rather than `parent_run_id IS NULL` because
     * bot-spawned initial task runs record their spawning chat's run in `parent_run_id`.
     */
    previousTopLevelRunErrorCode(
      userId: UserId,
      conversationId: ConversationId,
      excludeRunId: RunId,
    ): string | null {
      const row = db
        .query<{ code: string | null }, [string, string, string]>(
          `SELECT json_extract(error, '$.code') AS code
           FROM runs
           WHERE user_id = ?
             AND conversation_id = ?
             AND id != ?
             AND trigger_kind IN ('task', 'user')
           ORDER BY started_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(userId, conversationId, excludeRunId);
      return typeof row?.code === "string" ? row.code : null;
    },

    /**
     * Whether a conversation of this user is waiting on a person: a pending approval or a
     * pending secret request. A task in such a conversation waits; it is never resumed.
     */
    hasPendingInteractive(
      userId: UserId,
      conversationId: ConversationId,
    ): boolean {
      return hasPendingInteractive(db, userId, conversationId);
    },

    /**
     * Settled tasks whose `settled_at` is at or before `cutoff`, excluding any
     * whose conversation still has an active run or a pending approval.
     */
    expiredSettled(cutoff: number, limit = 50): Task[] {
      return db
        .query<TaskRow, [number, number]>(
          `SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id,
                  t.title, t.prompt, t.state, t.scheduled_at, t.last_run_id, t.last_run_status,
                  t.checkin_at, t.checkin_prompt, t.checkin_count, t.stall_recoveries,
                  t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id,
                  t.tainted, t.taint_sources,
                  t.created_at, t.updated_at, t.settled_at
           FROM tasks t
           WHERE t.state = 'settled'
             AND t.settled_at IS NOT NULL
             AND t.settled_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM runs r
               WHERE r.conversation_id = t.conversation_id
                 AND r.user_id = t.user_id
                 AND r.status IN ('queued', 'running', 'awaiting_approval')
             )
             AND NOT EXISTS (
               SELECT 1 FROM approvals a
               WHERE a.conversation_id = t.conversation_id
                 AND a.user_id = t.user_id
                 AND a.status = 'pending'
             )
           ORDER BY t.settled_at ASC, t.created_at ASC, t.id ASC
           LIMIT ?`,
        )
        .all(cutoff, pageSize(limit, 50, 500))
        .map(rowToTask);
    },
  };
}

export type TasksRepo = ReturnType<typeof tasksRepo>;

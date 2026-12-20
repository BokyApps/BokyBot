import type { Database } from "bun:sqlite";
import {
  type BotId,
  type ConversationId,
  type DeviceId,
  type ErrorInfo,
  type RunId,
  type RunStatus,
  Task,
  type TaskId,
  type TaskState,
  type UserId,
} from "@bokybot/protocol";
import { compact, pageSize, parseInput, parseStored } from "../storage/util.ts";

export interface PendingApprovalSummaryRow {
  id: string;
  tool: string;
  risk: string;
  summary: string;
  reason: string;
  deviceId: DeviceId | undefined;
  createdAt: number;
  expiresAt: number;
}

export interface PendingSecretRequestSummaryRow {
  id: string;
  label: string;
  purpose: string;
  status: string;
  delivery: string | undefined;
  createdAt: number;
  expiresAt: number;
}

export interface TaskRunSnapshot {
  id: RunId;
  status: RunStatus;
  startedAt: number;
  finishedAt: number | undefined;
  error: ErrorInfo | undefined;
  waitingUntil: number | undefined;
}

export interface TaskTraceStepRow {
  id: string;
  index: number;
  kind: string;
  startedAt: number;
  endedAt: number | undefined;
  data: Record<string, unknown>;
}

export interface TaskMessageRow {
  id: string;
  role: string;
  text: string;
  final: boolean;
  createdAt: number;
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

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

const rowToTask = (r: TaskRow): Task =>
  parseStored(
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
      createdBy:
        r.created_by_kind === "bot"
          ? { kind: "bot", botId: r.created_by_bot_id as BotId }
          : { kind: "user" },
      handedOffFromBotId: r.handed_off_from_bot_id,
      tainted: r.tainted === 1 ? true : undefined,
      taintSources: parseTaintSources(r.taint_sources),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      settledAt: r.settled_at,
    }),
  );

export function hasPendingInteractive(
  db: Database,
  userId: UserId,
  conversationId: ConversationId,
): boolean {
  return (
    (db
      .query<{ n: number }, [string, string, string, string]>(
        `SELECT EXISTS (SELECT 1 FROM approvals WHERE user_id = ? AND conversation_id = ? AND status = 'pending')
           OR EXISTS (SELECT 1 FROM secret_requests WHERE user_id = ? AND conversation_id = ? AND status = 'pending') AS n`,
      )
      .get(userId, conversationId, userId, conversationId)?.n ?? 0) === 1
  );
}

const taintFields = (t: Task) => {
  const isTainted = t.tainted === true || (t.taintSources?.length ?? 0) > 0;
  return {
    bit: isTainted ? 1 : 0,
    json:
      t.taintSources && t.taintSources.length > 0
        ? JSON.stringify(t.taintSources)
        : null,
  };
};

/** SQLite persistence for background task threads (static literal SQL per schema.test.ts). */
export function tasksRepo(db: Database) {
  const get = (userId: UserId, taskId: TaskId): Task | null => {
    const row = db
      .query<TaskRow, [string, string]>(
        "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, scheduled_at, checkin_at, checkin_prompt, checkin_count, stall_recoveries, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE id = ? AND user_id = ?",
      )
      .get(taskId, userId);
    return row ? rowToTask(row) : null;
  };

  return {
    list(
      userId: UserId,
      filter?: { state?: TaskState; botId?: BotId },
    ): Task[] {
      return db
        .query<TaskRow, [string, string | null, string | null]>(
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, scheduled_at, checkin_at, checkin_prompt, checkin_count, stall_recoveries, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE user_id = ?1 AND (?2 IS NULL OR state = ?2) AND (?3 IS NULL OR bot_id = ?3) ORDER BY CASE WHEN state = 'working' THEN 0 ELSE 1 END, updated_at DESC, created_at DESC, id ASC",
        )
        .all(userId, filter?.state ?? null, filter?.botId ?? null)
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
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, scheduled_at, checkin_at, checkin_prompt, checkin_count, stall_recoveries, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE conversation_id = ? AND user_id = ?",
        )
        .get(conversationId, userId);
      return row ? rowToTask(row) : null;
    },
    insert(task: Task): Task {
      const t = parseInput(Task, "task", task);
      const taint = taintFields(t);
      db.query(
        "INSERT INTO tasks (id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, scheduled_at, checkin_at, checkin_prompt, checkin_count, stall_recoveries, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
        taint.bit,
        taint.json,
        t.createdAt,
        t.updatedAt,
        t.settledAt ?? null,
      );
      return get(t.userId, t.id) as Task;
    },
    update(userId: UserId, task: Task): Task | null {
      const t = parseInput(Task, "task", task);
      const taint = taintFields(t);
      const res = db
        .query(
          "UPDATE tasks SET bot_id = ?, title = ?, prompt = ?, state = ?, scheduled_at = ?, checkin_at = ?, checkin_prompt = ?, checkin_count = ?, stall_recoveries = ?, last_run_id = ?, last_run_status = ?, handed_off_from_bot_id = ?, tainted = CASE WHEN tainted = 1 OR ? = 1 THEN 1 ELSE 0 END, taint_sources = COALESCE(?, taint_sources), updated_at = ?, settled_at = ? WHERE id = ? AND user_id = ?",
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
          taint.bit,
          taint.json,
          t.updatedAt,
          t.settledAt ?? null,
          t.id,
          userId,
        );
      return res.changes === 0 ? null : get(userId, t.id);
    },
    delete(userId: UserId, taskId: TaskId): boolean {
      return (
        db
          .query("DELETE FROM tasks WHERE id = ? AND user_id = ?")
          .run(taskId, userId).changes > 0
      );
    },
    listByBot(botId: BotId): Task[] {
      return db
        .query<TaskRow, [string]>(
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, scheduled_at, checkin_at, checkin_prompt, checkin_count, stall_recoveries, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE bot_id = ? ORDER BY updated_at DESC, created_at DESC, id ASC",
        )
        .all(botId)
        .map(rowToTask);
    },
    /** Batched: filters active users and live bots in SQL to eliminate per-task N+1 selects. */
    dueScheduled(at: number, limit = 50): Task[] {
      return db
        .query<TaskRow, [number, number]>(
          "SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id, t.title, t.prompt, t.state, t.scheduled_at, t.checkin_at, t.checkin_prompt, t.checkin_count, t.stall_recoveries, t.last_run_id, t.last_run_status, t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id, t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at FROM tasks t INNER JOIN users u ON u.id = t.user_id AND u.disabled = 0 INNER JOIN bots b ON b.id = t.bot_id AND b.user_id = t.user_id AND b.archived_at IS NULL WHERE t.scheduled_at IS NOT NULL AND t.last_run_id IS NULL AND t.state = 'working' AND t.scheduled_at <= ? ORDER BY t.scheduled_at ASC, t.created_at ASC, t.id ASC LIMIT ?",
        )
        .all(at, pageSize(limit, 50, 500))
        .map(rowToTask);
    },
    /** Batched: joins active users, live bots, and excludes pending approvals/secret requests in SQL. */
    dueCheckins(at: number, limit = 50): Task[] {
      return db
        .query<TaskRow, [number, number]>(
          "SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id, t.title, t.prompt, t.state, t.scheduled_at, t.checkin_at, t.checkin_prompt, t.checkin_count, t.stall_recoveries, t.last_run_id, t.last_run_status, t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id, t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at FROM tasks t INNER JOIN users u ON u.id = t.user_id AND u.disabled = 0 INNER JOIN bots b ON b.id = t.bot_id AND b.user_id = t.user_id AND b.archived_at IS NULL WHERE t.checkin_at IS NOT NULL AND t.state = 'working' AND t.checkin_at <= ? AND (t.last_run_status IS NULL OR t.last_run_status NOT IN ('queued', 'running', 'awaiting_approval')) AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.user_id = t.user_id AND a.conversation_id = t.conversation_id AND a.status = 'pending') AND NOT EXISTS (SELECT 1 FROM secret_requests sr WHERE sr.user_id = t.user_id AND sr.conversation_id = t.conversation_id AND sr.status = 'pending') ORDER BY t.checkin_at ASC, t.created_at ASC, t.id ASC LIMIT ?",
        )
        .all(at, pageSize(limit, 50, 500))
        .map(rowToTask);
    },
    workingUnscheduled(limit = 200): Task[] {
      return db
        .query<TaskRow, [number]>(
          "SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id, t.title, t.prompt, t.state, t.scheduled_at, t.checkin_at, t.checkin_prompt, t.checkin_count, t.stall_recoveries, t.last_run_id, t.last_run_status, t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id, t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at FROM tasks t INNER JOIN users u ON u.id = t.user_id AND u.disabled = 0 INNER JOIN bots b ON b.id = t.bot_id AND b.user_id = t.user_id AND b.archived_at IS NULL LEFT JOIN runs r ON r.id = t.last_run_id AND r.user_id = t.user_id WHERE t.state = 'working' AND t.scheduled_at IS NULL AND t.checkin_at IS NULL AND t.last_run_id IS NOT NULL AND (t.last_run_status IN ('queued', 'running', 'awaiting_approval') OR (t.last_run_status = 'cancelled' AND json_extract(r.error, '$.code') = 'hub_restart')) ORDER BY t.updated_at ASC, t.created_at ASC, t.id ASC LIMIT ?",
        )
        .all(pageSize(limit, 200, 1000))
        .map(rowToTask);
    },
    workingWithUnfinishedStatus(): Task[] {
      return db
        .query<TaskRow, []>(
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, scheduled_at, checkin_at, checkin_prompt, checkin_count, stall_recoveries, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE state = 'working' AND last_run_id IS NOT NULL AND last_run_status IN ('queued', 'running', 'awaiting_approval') ORDER BY updated_at ASC, created_at ASC, id ASC",
        )
        .all()
        .map(rowToTask);
    },
    workingWithStallRecoveries(): Task[] {
      return db
        .query<TaskRow, []>(
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, scheduled_at, checkin_at, checkin_prompt, checkin_count, stall_recoveries, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE state = 'working' AND stall_recoveries > 0 ORDER BY updated_at ASC, created_at ASC, id ASC",
        )
        .all()
        .map(rowToTask);
    },
    hasCompletedToolCall(userId: UserId, runId: RunId): boolean {
      return (
        (db
          .query<{ n: number }, [string, string]>(
            "SELECT EXISTS (SELECT 1 FROM trace_steps ts WHERE ts.user_id = ?1 AND (ts.run_id = ?2 OR ts.run_id IN (SELECT r.id FROM runs r WHERE r.user_id = ?1 AND r.parent_run_id = ?2)) AND ts.kind = 'tool_result' AND COALESCE(json_extract(ts.data, '$.status'), '') NOT IN ('cancelled', 'denied')) AS n",
          )
          .get(userId, runId)?.n ?? 0) === 1
      );
    },
    previousTopLevelRunErrorCode(
      userId: UserId,
      conversationId: ConversationId,
      excludeRunId: RunId,
    ): string | null {
      const code = db
        .query<{ code: string | null }, [string, string, string]>(
          "SELECT json_extract(error, '$.code') AS code FROM runs WHERE user_id = ? AND conversation_id = ? AND id != ? AND trigger_kind IN ('task', 'user') ORDER BY started_at DESC, rowid DESC LIMIT 1",
        )
        .get(userId, conversationId, excludeRunId)?.code;
      return typeof code === "string" ? code : null;
    },
    hasPendingInteractive: (userId: UserId, conversationId: ConversationId) =>
      hasPendingInteractive(db, userId, conversationId),
    /** Read-only pending approval metadata for a task thread (never selects `args`). */
    pendingApprovals(
      userId: UserId,
      conversationId: ConversationId,
    ): PendingApprovalSummaryRow[] {
      return db
        .query<
          {
            id: string;
            tool: string;
            risk: string;
            summary: string;
            reason: string;
            device_id: string | null;
            created_at: number;
            expires_at: number;
          },
          [string, string]
        >(
          "SELECT id, tool, risk, summary, reason, device_id, created_at, expires_at FROM approvals WHERE user_id = ? AND conversation_id = ? AND status = 'pending' ORDER BY created_at ASC, rowid ASC LIMIT 20",
        )
        .all(userId, conversationId)
        .map((r) => ({
          id: r.id,
          tool: r.tool,
          risk: r.risk,
          summary: r.summary,
          reason: r.reason,
          deviceId: (r.device_id as DeviceId | null) ?? undefined,
          createdAt: r.created_at,
          expiresAt: r.expires_at,
        }));
    },
    /** Read-only pending secret prompt metadata (table never stores secret values). */
    pendingSecretRequests(
      userId: UserId,
      conversationId: ConversationId,
    ): PendingSecretRequestSummaryRow[] {
      return db
        .query<
          {
            id: string;
            label: string;
            purpose: string;
            status: string;
            delivery: string | null;
            created_at: number;
            expires_at: number;
          },
          [string, string]
        >(
          "SELECT id, label, purpose, status, delivery, created_at, expires_at FROM secret_requests WHERE user_id = ? AND conversation_id = ? AND (status = 'pending' OR delivery = 'submitting') ORDER BY created_at ASC, rowid ASC LIMIT 20",
        )
        .all(userId, conversationId)
        .map((r) => ({
          id: r.id,
          label: r.label,
          purpose: r.purpose,
          status: r.status,
          delivery: r.delivery ?? undefined,
          createdAt: r.created_at,
          expiresAt: r.expires_at,
        }));
    },
    latestRun(
      userId: UserId,
      conversationId: ConversationId,
      runId?: RunId,
    ): TaskRunSnapshot | null {
      type RunSnapRow = {
        id: string;
        status: string;
        started_at: number;
        finished_at: number | null;
        error: string | null;
        waiting: string | null;
      };
      const row = runId
        ? db
            .query<RunSnapRow, [string, string]>(
              "SELECT id, status, started_at, finished_at, error, waiting FROM runs WHERE user_id = ? AND id = ?",
            )
            .get(userId, runId)
        : db
            .query<RunSnapRow, [string, string]>(
              "SELECT id, status, started_at, finished_at, error, waiting FROM runs WHERE user_id = ? AND conversation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
            )
            .get(userId, conversationId);
      if (!row) return null;
      const errObj = parseJsonObject(row.error);
      const error: ErrorInfo | undefined =
        typeof errObj.code === "string" && typeof errObj.message === "string"
          ? { code: errObj.code, message: errObj.message }
          : undefined;
      const waitObj = parseJsonObject(row.waiting);
      const waitingUntil =
        typeof waitObj.until === "number" && Number.isFinite(waitObj.until)
          ? waitObj.until
          : undefined;
      return {
        id: row.id as RunId,
        status: row.status as RunStatus,
        startedAt: row.started_at,
        finishedAt: row.finished_at ?? undefined,
        error,
        waitingUntil,
      };
    },
    recentTraceSteps(
      userId: UserId,
      runId: RunId,
      limit = 40,
    ): TaskTraceStepRow[] {
      const cap = pageSize(limit, 40, 100);
      return db
        .query<
          {
            id: string;
            step_index: number;
            kind: string;
            started_at: number;
            ended_at: number | null;
            data: string;
          },
          [string, string, number]
        >(
          "SELECT id, step_index, kind, started_at, ended_at, data FROM (SELECT rowid AS rid, id, step_index, kind, started_at, ended_at, data FROM trace_steps WHERE user_id = ? AND run_id = ? ORDER BY step_index DESC, started_at DESC, rid DESC LIMIT ?) ORDER BY step_index ASC, started_at ASC, rid ASC",
        )
        .all(userId, runId, cap)
        .map((r) => ({
          id: r.id,
          index: r.step_index,
          kind: r.kind,
          startedAt: r.started_at,
          endedAt: r.ended_at ?? undefined,
          data: parseJsonObject(r.data),
        }));
    },
    /** Latest substantive step timestamp (ignores periodic Hub progress-check notes). */
    lastSubstantiveStepAt(userId: UserId, runId: RunId): number | null {
      const row = db
        .query<{ last_at: number | null }, [string, string]>(
          "SELECT MAX(COALESCE(ended_at, started_at)) AS last_at FROM trace_steps WHERE user_id = ? AND run_id = ? AND NOT (kind = 'note' AND COALESCE(json_extract(data, '$.text'), '') LIKE 'Progress check after %')",
        )
        .get(userId, runId);
      return typeof row?.last_at === "number" ? row.last_at : null;
    },
    recentMessages(
      userId: UserId,
      conversationId: ConversationId,
      limit = 8,
    ): TaskMessageRow[] {
      return db
        .query<
          {
            id: string;
            role: string;
            text: string;
            is_final: number;
            created_at: number;
          },
          [string, string, number]
        >(
          "SELECT id, role, text, is_final, created_at FROM messages WHERE user_id = ? AND conversation_id = ? AND boundary_kind IS NULL AND trim(text) != '' ORDER BY created_at DESC, rowid DESC LIMIT ?",
        )
        .all(userId, conversationId, pageSize(limit, 8, 25))
        .map((r) => ({
          id: r.id,
          role: r.role,
          text: r.text,
          final: r.is_final === 1,
          createdAt: r.created_at,
        }));
    },
    expiredSettled(cutoff: number, limit = 50): Task[] {
      return db
        .query<TaskRow, [number, number]>(
          "SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id, t.title, t.prompt, t.state, t.scheduled_at, t.last_run_id, t.last_run_status, t.checkin_at, t.checkin_prompt, t.checkin_count, t.stall_recoveries, t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id, t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at FROM tasks t WHERE t.state = 'settled' AND t.settled_at IS NOT NULL AND t.settled_at <= ? AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = t.conversation_id AND r.user_id = t.user_id AND r.status IN ('queued', 'running', 'awaiting_approval')) AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.conversation_id = t.conversation_id AND a.user_id = t.user_id AND a.status = 'pending') ORDER BY t.settled_at ASC, t.created_at ASC, t.id ASC LIMIT ?",
        )
        .all(cutoff, pageSize(limit, 50, 500))
        .map(rowToTask);
    },
  };
}

export type TasksRepo = ReturnType<typeof tasksRepo>;

import type { Database } from "bun:sqlite";
import {
  BotBrain,
  type BotId,
  type ConversationId,
  DeviceId,
  type ErrorInfo,
  normalizeBrain,
  RunId,
  type RunStatus,
  Task,
  TaskCheckinWatchState,
  type TaskId,
  type TaskState,
  TrustSource,
  type UserId,
} from "@bokybot/protocol";
import {
  WATCH_NUDGE_PREFIX,
  WATCH_PROGRESS_CHECK_PREFIX,
} from "../agent/watchdog.ts";
import { compact, pageSize, parseInput, parseStored } from "../storage/util.ts";
import { AGENT_TRACE_TOOL_NAMES, type TaskAgentRunInfo } from "./agents.ts";

export type QueuedTaskKind =
  | "initial"
  | "scheduled"
  | "checkin"
  | "restart_recovery"
  | "error_recovery"
  | "handoff"
  | "manual";

export interface QueuedTaskMeta {
  sourceRunId?: RunId | undefined;
  tainted?: boolean | undefined;
  taintSources?: readonly TrustSource[] | undefined;
  originDeviceId?: DeviceId | undefined;
  resetRuntimeSession?: true | undefined;
}

export interface QueuedTaskRecord {
  task: Task;
  queuedAt: number;
  prompt: string;
  kind: QueuedTaskKind;
  note?: string | undefined;
  meta?: QueuedTaskMeta | undefined;
}

export interface EnqueueTaskInput {
  at: number;
  prompt: string;
  kind: QueuedTaskKind;
  note?: string | undefined;
  meta?: QueuedTaskMeta | undefined;
  clearSchedule?: boolean | undefined;
  clearCheckin?: boolean | undefined;
  incrementCheckinCount?: boolean | undefined;
}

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
  runId?: RunId | undefined;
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
  outcome: string | null;
  lane: string | null;
  queued_at: number | null;
  scheduled_at: number | null;
  checkin_at: number | null;
  checkin_prompt: string | null;
  checkin_watch: string | null;
  checkin_count: number;
  stall_recoveries: number;
  crash_recoveries: number;
  error_recoveries: number | null;
  brain_override: string | null;
  active_backup_brain: string | null;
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

interface QueuedTaskRow extends TaskRow {
  queued_prompt: string | null;
  queued_kind: string | null;
  queued_note: string | null;
  queued_meta: string | null;
}

const VALID_QUEUED_KINDS = new Set<QueuedTaskKind>([
  "initial",
  "scheduled",
  "checkin",
  "restart_recovery",
  "error_recovery",
  "handoff",
  "manual",
]);

function parseStoredBrain(raw: string | null): BotBrain | undefined {
  if (!raw) return undefined;
  try {
    const parsed = BotBrain.safeParse(JSON.parse(raw));
    return parsed.success ? normalizeBrain(parsed.data) : undefined;
  } catch {
    return undefined;
  }
}

function parseStoredWatch(
  raw: string | null,
): TaskCheckinWatchState | undefined {
  if (!raw) return undefined;
  try {
    const parsed = TaskCheckinWatchState.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    const data = parsed.data;
    return data.totalNudgesSent !== undefined
      ? data
      : { ...data, totalNudgesSent: data.nudgesSent };
  } catch {
    return undefined;
  }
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

function parseQueuedMeta(raw: string | null): QueuedTaskMeta | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const sourceRunId =
      typeof parsed.sourceRunId === "string" &&
      RunId.safeParse(parsed.sourceRunId).success
        ? (parsed.sourceRunId as RunId)
        : undefined;
    const originDeviceId =
      typeof parsed.originDeviceId === "string" &&
      DeviceId.safeParse(parsed.originDeviceId).success
        ? (parsed.originDeviceId as DeviceId)
        : undefined;
    const taintSources = Array.isArray(parsed.taintSources)
      ? parsed.taintSources.flatMap((s) => {
          const r = TrustSource.safeParse(s);
          return r.success ? [r.data] : [];
        })
      : [];
    const tainted = parsed.tainted === true || taintSources.length > 0;
    const resetRuntimeSession =
      parsed.resetRuntimeSession === true ? true : undefined;
    if (!sourceRunId && !originDeviceId && !tainted && !resetRuntimeSession) {
      return undefined;
    }
    return {
      ...(sourceRunId ? { sourceRunId } : {}),
      ...(originDeviceId ? { originDeviceId } : {}),
      ...(tainted ? { tainted: true } : {}),
      ...(taintSources.length > 0 ? { taintSources } : {}),
      ...(resetRuntimeSession ? { resetRuntimeSession: true } : {}),
    };
  } catch {
    return undefined;
  }
}

function serializeQueuedMeta(meta?: QueuedTaskMeta): string | null {
  if (!meta) return null;
  const taintSources = (meta.taintSources ?? []).flatMap((s) => {
    const r = TrustSource.safeParse(s);
    return r.success ? [r.data] : [];
  });
  const payload = {
    ...(meta.sourceRunId ? { sourceRunId: meta.sourceRunId } : {}),
    ...(meta.originDeviceId ? { originDeviceId: meta.originDeviceId } : {}),
    ...(meta.tainted || taintSources.length > 0 ? { tainted: true } : {}),
    ...(taintSources.length > 0 ? { taintSources } : {}),
    ...(meta.resetRuntimeSession ? { resetRuntimeSession: true } : {}),
  };
  return Object.keys(payload).length > 0 ? JSON.stringify(payload) : null;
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
      outcome: r.outcome,
      lane: r.lane,
      queuedAt: r.queued_at,
      scheduledAt: r.scheduled_at,
      checkinAt: r.checkin_at,
      checkinPrompt: r.checkin_prompt,
      checkinWatch: parseStoredWatch(r.checkin_watch),
      checkinCount: r.checkin_count > 0 ? r.checkin_count : undefined,
      stallRecoveries: r.stall_recoveries > 0 ? r.stall_recoveries : undefined,
      crashRecoveries: r.crash_recoveries > 0 ? r.crash_recoveries : undefined,
      errorRecoveries:
        (r.error_recoveries ?? 0) > 0
          ? (r.error_recoveries ?? undefined)
          : undefined,
      brainOverride: parseStoredBrain(r.brain_override),
      activeBackupBrain: parseStoredBrain(r.active_backup_brain),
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

const rowToQueuedRecord = (r: QueuedTaskRow): QueuedTaskRecord => {
  const task = rowToTask(r);
  const kind: QueuedTaskKind =
    r.queued_kind !== null &&
    VALID_QUEUED_KINDS.has(r.queued_kind as QueuedTaskKind)
      ? (r.queued_kind as QueuedTaskKind)
      : "initial";
  const meta = parseQueuedMeta(r.queued_meta);
  return {
    task,
    queuedAt: r.queued_at ?? task.createdAt,
    prompt: r.queued_prompt ?? task.prompt,
    kind,
    ...(r.queued_note !== null ? { note: r.queued_note } : {}),
    ...(meta !== undefined ? { meta } : {}),
  };
};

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
        "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, outcome, lane, queued_at, scheduled_at, checkin_at, checkin_prompt, checkin_watch, checkin_count, stall_recoveries, crash_recoveries, error_recoveries, brain_override, active_backup_brain, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE id = ? AND user_id = ?",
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
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, outcome, lane, queued_at, scheduled_at, checkin_at, checkin_prompt, checkin_watch, checkin_count, stall_recoveries, crash_recoveries, error_recoveries, brain_override, active_backup_brain, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE user_id = ?1 AND (?2 IS NULL OR state = ?2) AND (?3 IS NULL OR bot_id = ?3) ORDER BY CASE WHEN state = 'working' THEN 0 ELSE 1 END, updated_at DESC, created_at DESC, id ASC",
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
    countActive(userId: UserId): number {
      return (
        db
          .query<{ n: number }, [string]>(
            "SELECT COUNT(*) AS n FROM tasks WHERE user_id = ? AND state = 'working'",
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
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, outcome, lane, queued_at, scheduled_at, checkin_at, checkin_prompt, checkin_watch, checkin_count, stall_recoveries, crash_recoveries, error_recoveries, brain_override, active_backup_brain, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE conversation_id = ? AND user_id = ?",
        )
        .get(conversationId, userId);
      return row ? rowToTask(row) : null;
    },
    insert(task: Task): Task {
      const t = parseInput(Task, "task", task);
      const taint = taintFields(t);
      db.query(
        "INSERT INTO tasks (id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, outcome, lane, queued_at, scheduled_at, checkin_at, checkin_prompt, checkin_watch, checkin_count, stall_recoveries, crash_recoveries, error_recoveries, brain_override, active_backup_brain, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        t.id,
        t.userId,
        t.botId,
        t.conversationId,
        t.sourceConversationId ?? null,
        t.title,
        t.prompt,
        t.state,
        t.outcome ?? null,
        t.lane ?? null,
        t.queuedAt ?? null,
        t.scheduledAt ?? null,
        t.checkinAt ?? null,
        t.checkinPrompt ?? null,
        t.checkinWatch ? JSON.stringify(t.checkinWatch) : null,
        t.checkinCount ?? 0,
        t.stallRecoveries ?? 0,
        t.crashRecoveries ?? 0,
        t.errorRecoveries ?? null,
        t.brainOverride
          ? JSON.stringify(normalizeBrain(t.brainOverride))
          : null,
        t.activeBackupBrain
          ? JSON.stringify(normalizeBrain(t.activeBackupBrain))
          : null,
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
      const keepQueued = t.queuedAt !== undefined && t.state === "working";
      const res = db
        .query(
          "UPDATE tasks SET bot_id = ?, title = ?, prompt = ?, state = ?, outcome = ?, lane = ?, queued_at = ?, queued_prompt = CASE WHEN ? = 1 THEN queued_prompt ELSE NULL END, queued_kind = CASE WHEN ? = 1 THEN queued_kind ELSE NULL END, queued_note = CASE WHEN ? = 1 THEN queued_note ELSE NULL END, queued_meta = CASE WHEN ? = 1 THEN queued_meta ELSE NULL END, scheduled_at = ?, checkin_at = ?, checkin_prompt = ?, checkin_watch = ?, checkin_count = ?, stall_recoveries = ?, crash_recoveries = ?, error_recoveries = ?, brain_override = ?, active_backup_brain = ?, last_run_id = ?, last_run_status = ?, handed_off_from_bot_id = ?, tainted = CASE WHEN tainted = 1 OR ? = 1 THEN 1 ELSE 0 END, taint_sources = COALESCE(?, taint_sources), updated_at = ?, settled_at = ? WHERE id = ? AND user_id = ?",
        )
        .run(
          t.botId,
          t.title,
          t.prompt,
          t.state,
          t.outcome ?? null,
          t.lane ?? null,
          keepQueued ? (t.queuedAt ?? null) : null,
          keepQueued ? 1 : 0,
          keepQueued ? 1 : 0,
          keepQueued ? 1 : 0,
          keepQueued ? 1 : 0,
          t.scheduledAt ?? null,
          t.checkinAt ?? null,
          t.checkinPrompt ?? null,
          t.checkinWatch ? JSON.stringify(t.checkinWatch) : null,
          t.checkinCount ?? 0,
          t.stallRecoveries ?? 0,
          t.crashRecoveries ?? 0,
          t.errorRecoveries ?? null,
          t.brainOverride
            ? JSON.stringify(normalizeBrain(t.brainOverride))
            : null,
          t.activeBackupBrain
            ? JSON.stringify(normalizeBrain(t.activeBackupBrain))
            : null,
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
    enqueue(
      userId: UserId,
      taskId: TaskId,
      input: EnqueueTaskInput,
    ): Task | null {
      const metaJson = serializeQueuedMeta(input.meta);
      const clearSchedule = input.clearSchedule === true ? 1 : 0;
      const clearCheckin = input.clearCheckin === true ? 1 : 0;
      const incCheckin = input.incrementCheckinCount === true ? 1 : 0;
      const res = db
        .query(
          "UPDATE tasks SET state = 'working', outcome = NULL, settled_at = NULL, queued_at = COALESCE(queued_at, ?), queued_prompt = ?, queued_kind = ?, queued_note = ?, queued_meta = ?, scheduled_at = CASE WHEN ? = 1 THEN NULL ELSE scheduled_at END, checkin_at = CASE WHEN ? = 1 THEN NULL ELSE checkin_at END, checkin_prompt = CASE WHEN ? = 1 THEN NULL ELSE checkin_prompt END, checkin_watch = CASE WHEN ? = 1 THEN NULL ELSE checkin_watch END, checkin_count = checkin_count + ?, last_run_status = 'queued', updated_at = ? WHERE id = ? AND user_id = ? AND state = 'working'",
        )
        .run(
          input.at,
          input.prompt,
          input.kind,
          input.note ?? null,
          metaJson,
          clearSchedule,
          clearCheckin,
          clearCheckin,
          clearCheckin,
          incCheckin,
          input.at,
          taskId,
          userId,
        );
      return res.changes === 0 ? null : get(userId, taskId);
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
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, outcome, lane, queued_at, scheduled_at, checkin_at, checkin_prompt, checkin_watch, checkin_count, stall_recoveries, crash_recoveries, error_recoveries, brain_override, active_backup_brain, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE bot_id = ? ORDER BY updated_at DESC, created_at DESC, id ASC",
        )
        .all(botId)
        .map(rowToTask);
    },
    /** Hub-wide durable queue across all active users and non-archived bots. */
    listQueuedHubWide(limit = 500): QueuedTaskRecord[] {
      return db
        .query<QueuedTaskRow, [number]>(
          "SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id, t.title, t.prompt, t.state, t.outcome, t.lane, t.queued_at, t.queued_prompt, t.queued_kind, t.queued_note, t.queued_meta, t.scheduled_at, t.checkin_at, t.checkin_prompt, t.checkin_watch, t.checkin_count, t.stall_recoveries, t.crash_recoveries, t.error_recoveries, t.brain_override, t.active_backup_brain, t.last_run_id, t.last_run_status, t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id, t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at FROM tasks t INNER JOIN users u ON u.id = t.user_id AND u.disabled = 0 INNER JOIN bots b ON b.id = t.bot_id AND b.user_id = t.user_id AND b.archived_at IS NULL WHERE t.state = 'working' AND t.queued_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.user_id = t.user_id AND a.conversation_id = t.conversation_id AND a.status = 'pending') AND NOT EXISTS (SELECT 1 FROM secret_requests sr WHERE sr.user_id = t.user_id AND sr.conversation_id = t.conversation_id AND sr.status = 'pending') ORDER BY t.queued_at ASC, t.created_at ASC, t.id ASC LIMIT ?",
        )
        .all(pageSize(limit, 500, 1000))
        .map(rowToQueuedRecord);
    },
    /** Hub-wide non-queued tasks currently in an active run status (for lane slot accounting). */
    listActiveHubWide(): Task[] {
      return db
        .query<TaskRow, []>(
          "SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id, t.title, t.prompt, t.state, t.outcome, t.lane, t.queued_at, t.scheduled_at, t.checkin_at, t.checkin_prompt, t.checkin_watch, t.checkin_count, t.stall_recoveries, t.crash_recoveries, t.error_recoveries, t.brain_override, t.active_backup_brain, t.last_run_id, t.last_run_status, t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id, t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at FROM tasks t WHERE t.state = 'working' AND t.queued_at IS NULL AND t.last_run_status IN ('queued', 'running', 'awaiting_approval') ORDER BY t.updated_at ASC, t.id ASC",
        )
        .all()
        .map(rowToTask);
    },
    /** Batched: filters active users and live bots in SQL to eliminate per-task N+1 selects. */
    dueScheduled(at: number, limit = 50): Task[] {
      return db
        .query<TaskRow, [number, number]>(
          "SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id, t.title, t.prompt, t.state, t.outcome, t.lane, t.queued_at, t.scheduled_at, t.checkin_at, t.checkin_prompt, t.checkin_watch, t.checkin_count, t.stall_recoveries, t.crash_recoveries, t.error_recoveries, t.brain_override, t.active_backup_brain, t.last_run_id, t.last_run_status, t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id, t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at FROM tasks t INNER JOIN users u ON u.id = t.user_id AND u.disabled = 0 INNER JOIN bots b ON b.id = t.bot_id AND b.user_id = t.user_id AND b.archived_at IS NULL WHERE t.scheduled_at IS NOT NULL AND t.queued_at IS NULL AND t.last_run_id IS NULL AND t.state = 'working' AND t.scheduled_at <= ? ORDER BY t.scheduled_at ASC, t.created_at ASC, t.id ASC LIMIT ?",
        )
        .all(at, pageSize(limit, 50, 500))
        .map(rowToTask);
    },
    /** Batched: joins active users, live bots, and excludes pending approvals/secret requests in SQL. */
    dueCheckins(at: number, limit = 50): Task[] {
      return db
        .query<TaskRow, [number, number]>(
          "SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id, t.title, t.prompt, t.state, t.outcome, t.lane, t.queued_at, t.scheduled_at, t.checkin_at, t.checkin_prompt, t.checkin_watch, t.checkin_count, t.stall_recoveries, t.crash_recoveries, t.error_recoveries, t.brain_override, t.active_backup_brain, t.last_run_id, t.last_run_status, t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id, t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at FROM tasks t INNER JOIN users u ON u.id = t.user_id AND u.disabled = 0 INNER JOIN bots b ON b.id = t.bot_id AND b.user_id = t.user_id AND b.archived_at IS NULL WHERE t.checkin_at IS NOT NULL AND t.queued_at IS NULL AND t.state = 'working' AND t.checkin_at <= ? AND (t.last_run_status IS NULL OR t.last_run_status NOT IN ('queued', 'running', 'awaiting_approval')) AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.user_id = t.user_id AND a.conversation_id = t.conversation_id AND a.status = 'pending') AND NOT EXISTS (SELECT 1 FROM secret_requests sr WHERE sr.user_id = t.user_id AND sr.conversation_id = t.conversation_id AND sr.status = 'pending') ORDER BY t.checkin_at ASC, t.created_at ASC, t.id ASC LIMIT ?",
        )
        .all(at, pageSize(limit, 50, 500))
        .map(rowToTask);
    },
    workingUnscheduled(limit = 200): Task[] {
      return db
        .query<TaskRow, [number]>(
          "SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id, t.title, t.prompt, t.state, t.outcome, t.lane, t.queued_at, t.scheduled_at, t.checkin_at, t.checkin_prompt, t.checkin_watch, t.checkin_count, t.stall_recoveries, t.crash_recoveries, t.error_recoveries, t.brain_override, t.active_backup_brain, t.last_run_id, t.last_run_status, t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id, t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at FROM tasks t INNER JOIN users u ON u.id = t.user_id AND u.disabled = 0 INNER JOIN bots b ON b.id = t.bot_id AND b.user_id = t.user_id AND b.archived_at IS NULL LEFT JOIN runs r ON r.id = t.last_run_id AND r.user_id = t.user_id WHERE t.state = 'working' AND t.scheduled_at IS NULL AND t.checkin_at IS NULL AND t.queued_at IS NULL AND t.last_run_id IS NOT NULL AND (t.last_run_status IN ('queued', 'running', 'awaiting_approval') OR (t.last_run_status = 'cancelled' AND json_extract(r.error, '$.code') = 'hub_restart')) ORDER BY t.updated_at ASC, t.created_at ASC, t.id ASC LIMIT ?",
        )
        .all(pageSize(limit, 200, 1000))
        .map(rowToTask);
    },
    workingWithUnfinishedStatus(): Task[] {
      return db
        .query<TaskRow, []>(
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, outcome, lane, queued_at, scheduled_at, checkin_at, checkin_prompt, checkin_watch, checkin_count, stall_recoveries, crash_recoveries, error_recoveries, brain_override, active_backup_brain, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE state = 'working' AND queued_at IS NULL AND last_run_id IS NOT NULL AND last_run_status IN ('queued', 'running', 'awaiting_approval') ORDER BY updated_at ASC, created_at ASC, id ASC",
        )
        .all()
        .map(rowToTask);
    },
    workingWithStallRecoveries(): Task[] {
      return db
        .query<TaskRow, []>(
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, outcome, lane, queued_at, scheduled_at, checkin_at, checkin_prompt, checkin_watch, checkin_count, stall_recoveries, crash_recoveries, error_recoveries, brain_override, active_backup_brain, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE state = 'working' AND stall_recoveries > 0 ORDER BY updated_at ASC, created_at ASC, id ASC",
        )
        .all()
        .map(rowToTask);
    },
    workingWithCrashRecoveries(): Task[] {
      return db
        .query<TaskRow, []>(
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, outcome, lane, queued_at, scheduled_at, checkin_at, checkin_prompt, checkin_watch, checkin_count, stall_recoveries, crash_recoveries, error_recoveries, brain_override, active_backup_brain, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE state = 'working' AND crash_recoveries > 0 ORDER BY updated_at ASC, created_at ASC, id ASC",
        )
        .all()
        .map(rowToTask);
    },
    /** True when this task's conversation has spawned at least one child background task. */
    hasChildTasks(
      userId: UserId,
      sourceConversationId: ConversationId,
    ): boolean {
      return (
        (db
          .query<{ n: number }, [string, string]>(
            "SELECT EXISTS (SELECT 1 FROM tasks WHERE user_id = ?1 AND source_conversation_id = ?2) AS n",
          )
          .get(userId, sourceConversationId)?.n ?? 0) === 1
      );
    },
    /** Lists direct child background tasks spawned from `sourceConversationId` for `userId`. */
    listChildTasks(
      userId: UserId,
      sourceConversationId: ConversationId,
    ): Task[] {
      return db
        .query<TaskRow, [string, string]>(
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, outcome, lane, queued_at, scheduled_at, checkin_at, checkin_prompt, checkin_watch, checkin_count, stall_recoveries, crash_recoveries, error_recoveries, brain_override, active_backup_brain, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE user_id = ?1 AND source_conversation_id = ?2 ORDER BY created_at ASC, id ASC",
        )
        .all(userId, sourceConversationId)
        .map(rowToTask);
    },
    /** Batch-lists all child tasks for a user, avoiding N+1 queries on task.list. */
    listChildTasksForUser(userId: UserId): Task[] {
      return db
        .query<TaskRow, [string]>(
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, outcome, lane, queued_at, scheduled_at, checkin_at, checkin_prompt, checkin_watch, checkin_count, stall_recoveries, crash_recoveries, error_recoveries, brain_override, active_backup_brain, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE user_id = ?1 AND source_conversation_id IS NOT NULL ORDER BY created_at ASC, id ASC",
        )
        .all(userId)
        .map(rowToTask);
    },
    /** Batch-loads recent runs (up to 12 per conversation) with model metadata for task agent hydration. */
    listRunsForConversations(
      userId: UserId,
      conversationIds: readonly ConversationId[],
    ): Map<ConversationId, TaskAgentRunInfo[]> {
      const grouped = new Map<ConversationId, TaskAgentRunInfo[]>();
      if (conversationIds.length === 0) return grouped;
      type RawRunRow = {
        id: string;
        conversation_id: string;
        bot_id: string;
        status: string;
        model: string | null;
        brain: string | null;
        resolved_model: string | null;
        parent_run_id: string | null;
        started_at: number;
        finished_at: number | null;
      };
      const rows = db
        .query<RawRunRow, [string, string]>(
          `WITH ranked AS (
             SELECT id, conversation_id, bot_id, status, model, brain, resolved_model, parent_run_id, started_at, finished_at, rowid AS rid,
                    ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY started_at DESC, rowid DESC) AS rn
             FROM runs
             WHERE user_id = ?1 AND conversation_id IN (SELECT value FROM json_each(?2))
           )
           SELECT id, conversation_id, bot_id, status, model, brain, resolved_model, parent_run_id, started_at, finished_at
           FROM ranked
           WHERE rn <= 12
           ORDER BY started_at DESC, rid DESC`,
        )
        .all(userId, JSON.stringify(conversationIds));
      for (const r of rows) {
        const convId = r.conversation_id as ConversationId;
        const list = grouped.get(convId) ?? [];
        const modelObj = parseJsonObject(r.model);
        const modelId =
          typeof modelObj.model === "string" && modelObj.model.trim()
            ? modelObj.model.trim()
            : undefined;
        const brain = parseStoredBrain(r.brain);
        list.push({
          id: r.id as RunId,
          botId: r.bot_id as BotId,
          status: r.status as RunStatus,
          ...(r.parent_run_id ? { parentRunId: r.parent_run_id as RunId } : {}),
          ...(r.resolved_model ? { resolvedModel: r.resolved_model } : {}),
          ...(brain ? { brain } : {}),
          ...(modelId ? { modelId } : {}),
          startedAt: r.started_at,
          ...(r.finished_at !== null ? { finishedAt: r.finished_at } : {}),
        });
        grouped.set(convId, list);
      }
      return grouped;
    },
    /** Batch-loads subagent/swarm tool_call trace steps (bounded per run so old settled tasks never starve newer runs) and their paired tool_result steps. */
    listAgentTraceStepsForRuns(
      userId: UserId,
      runIds: readonly RunId[],
    ): Map<RunId, TaskTraceStepRow[]> {
      const grouped = new Map<RunId, TaskTraceStepRow[]>();
      if (runIds.length === 0) return grouped;
      type RawStepRow = {
        rid: number;
        id: string;
        run_id: string;
        step_index: number;
        kind: string;
        started_at: number;
        ended_at: number | null;
        data: string;
      };
      const callsRaw = db
        .query<RawStepRow, [string, string, string]>(
          `WITH ranked AS (
             SELECT rowid AS rid, id, run_id, step_index, kind, started_at, ended_at, data,
                    ROW_NUMBER() OVER (PARTITION BY run_id ORDER BY rowid DESC) AS rn
             FROM trace_steps
             WHERE user_id = ?1
               AND run_id IN (SELECT value FROM json_each(?2))
               AND kind = 'tool_call'
               AND LOWER(json_extract(data, '$.tool')) IN (SELECT value FROM json_each(?3))
           )
           SELECT rid, id, run_id, step_index, kind, started_at, ended_at, data
           FROM ranked
           WHERE rn <= 200
           ORDER BY rid ASC`,
        )
        .all(
          userId,
          JSON.stringify(runIds),
          JSON.stringify(AGENT_TRACE_TOOL_NAMES),
        );
      if (callsRaw.length === 0) return grouped;

      const matchedCallIds: string[] = [];
      const seenCallIds = new Set<string>();
      const matchedRunIds = new Set<string>();
      const parsedCalls: Array<{
        row: RawStepRow;
        data: Record<string, unknown>;
      }> = [];
      for (const row of callsRaw) {
        const data = parseJsonObject(row.data);
        parsedCalls.push({ row, data });
        matchedRunIds.add(row.run_id);
        const callId =
          typeof data.callId === "string" ? data.callId : undefined;
        if (callId && !seenCallIds.has(callId)) {
          seenCallIds.add(callId);
          matchedCallIds.push(callId);
        }
      }

      const resultsRaw =
        matchedCallIds.length > 0
          ? db
              .query<RawStepRow, [string, string, string]>(
                "SELECT rowid AS rid, id, run_id, step_index, kind, started_at, ended_at, data FROM trace_steps WHERE user_id = ?1 AND run_id IN (SELECT value FROM json_each(?2)) AND kind = 'tool_result' AND json_extract(data, '$.callId') IN (SELECT value FROM json_each(?3)) ORDER BY rowid ASC",
              )
              .all(
                userId,
                JSON.stringify([...matchedRunIds]),
                JSON.stringify(matchedCallIds),
              )
          : [];

      const pushRow = (r: RawStepRow, data: Record<string, unknown>) => {
        const runId = r.run_id as RunId;
        const list = grouped.get(runId) ?? [];
        list.push({
          id: r.id,
          runId,
          index: r.step_index,
          kind: r.kind,
          startedAt: r.started_at,
          endedAt: r.ended_at ?? undefined,
          data,
        });
        grouped.set(runId, list);
      };

      for (const item of parsedCalls) pushRow(item.row, item.data);
      for (const row of resultsRaw) pushRow(row, parseJsonObject(row.data));
      return grouped;
    },
    /** Lists all working tasks currently awaiting a native event-driven `kind: "tasks"` watch. */
    workingWithTasksWatch(): Task[] {
      return db
        .query<TaskRow, []>(
          "SELECT id, user_id, bot_id, conversation_id, source_conversation_id, title, prompt, state, outcome, lane, queued_at, scheduled_at, checkin_at, checkin_prompt, checkin_watch, checkin_count, stall_recoveries, crash_recoveries, error_recoveries, brain_override, active_backup_brain, last_run_id, last_run_status, created_by_kind, created_by_bot_id, handed_off_from_bot_id, tainted, taint_sources, created_at, updated_at, settled_at FROM tasks WHERE state = 'working' AND checkin_watch IS NOT NULL AND json_extract(checkin_watch, '$.spec.kind') = 'tasks' ORDER BY updated_at ASC, id ASC",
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
    /**
     * Recent trace steps across the latest runs of a task conversation, using the indexed
     * `(user_id, conversation_id)` runs lookup + `(user_id, run_id, step_index)` trace_steps index
     * (avoids unindexed full-table scans), plus the latest checklist tool call even if older than `limit`.
     */
    recentConversationTraceSteps(
      userId: UserId,
      conversationId: ConversationId,
      limit = 120,
    ): { rows: TaskTraceStepRow[]; latestRunId: RunId | undefined } {
      const cap = pageSize(limit, 120, 250);
      const runRows = db
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM runs WHERE user_id = ? AND conversation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 6",
        )
        .all(userId, conversationId);
      if (runRows.length === 0) {
        return { rows: [], latestRunId: undefined };
      }
      const latestRunId = runRows[0]?.id as RunId | undefined;
      const runIds = runRows.map((r) => r.id);
      const placeholders = runIds.map(() => "?").join(", ");

      type RawStepRow = {
        rid: number;
        id: string;
        run_id: string;
        step_index: number;
        kind: string;
        started_at: number;
        ended_at: number | null;
        data: string;
      };

      const recentRaw = db
        .query<RawStepRow, (string | number)[]>(
          `SELECT rowid AS rid, id, run_id, step_index, kind, started_at, ended_at, data
           FROM trace_steps
           WHERE user_id = ? AND run_id IN (${placeholders}) AND kind IN ('tool_call', 'tool_result')
           ORDER BY rowid DESC
           LIMIT ?`,
        )
        .all(userId, ...runIds, cap);

      const latestChecklistRaw = db
        .query<RawStepRow, string[]>(
          `SELECT rowid AS rid, id, run_id, step_index, kind, started_at, ended_at, data
           FROM trace_steps
           WHERE user_id = ? AND run_id IN (${placeholders}) AND kind = 'tool_call'
             AND json_extract(data, '$.tool') IN ('todo', 'mcp_hub_todo', 'TodoWrite', 'update_steps', 'write_todos', 'runtime_other')
           ORDER BY rowid DESC
           LIMIT 20`,
        )
        .all(userId, ...runIds);

      const byId = new Map<string, RawStepRow>();
      for (const row of recentRaw) byId.set(row.id, row);
      for (const row of latestChecklistRaw) {
        if (!byId.has(row.id)) byId.set(row.id, row);
      }

      const ordered = [...byId.values()].sort((a, b) => a.rid - b.rid);
      return {
        latestRunId,
        rows: ordered.map((r) => ({
          id: r.id,
          runId: r.run_id as RunId,
          index: r.step_index,
          kind: r.kind,
          startedAt: r.started_at,
          endedAt: r.ended_at ?? undefined,
          data: parseJsonObject(r.data),
        })),
      };
    },
    /** Latest substantive step timestamp (ignores periodic Hub progress-check and watchdog nudge notes). */
    lastSubstantiveStepAt(userId: UserId, runId: RunId): number | null {
      const row = db
        .query<{ last_at: number | null }, [string, string, string, string]>(
          "SELECT MAX(COALESCE(ended_at, started_at)) AS last_at FROM trace_steps WHERE user_id = ? AND run_id = ? AND NOT (kind = 'note' AND (COALESCE(json_extract(data, '$.text'), '') LIKE ? OR COALESCE(json_extract(data, '$.text'), '') LIKE ?))",
        )
        .get(
          userId,
          runId,
          `${WATCH_PROGRESS_CHECK_PREFIX}%`,
          `${WATCH_NUDGE_PREFIX}%`,
        );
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
          "SELECT t.id, t.user_id, t.bot_id, t.conversation_id, t.source_conversation_id, t.title, t.prompt, t.state, t.outcome, t.lane, t.queued_at, t.scheduled_at, t.last_run_id, t.last_run_status, t.checkin_at, t.checkin_prompt, t.checkin_watch, t.checkin_count, t.stall_recoveries, t.crash_recoveries, t.error_recoveries, t.brain_override, t.active_backup_brain, t.created_by_kind, t.created_by_bot_id, t.handed_off_from_bot_id, t.tainted, t.taint_sources, t.created_at, t.updated_at, t.settled_at FROM tasks t WHERE t.state = 'settled' AND t.settled_at IS NOT NULL AND t.settled_at <= ? AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = t.conversation_id AND r.user_id = t.user_id AND r.status IN ('queued', 'running', 'awaiting_approval')) AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.conversation_id = t.conversation_id AND a.user_id = t.user_id AND a.status = 'pending') ORDER BY t.settled_at ASC, t.created_at ASC, t.id ASC LIMIT ?",
        )
        .all(cutoff, pageSize(limit, 50, 500))
        .map(rowToTask);
    },
  };
}

export type TasksRepo = ReturnType<typeof tasksRepo>;

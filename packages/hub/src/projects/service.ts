import type { Database } from "bun:sqlite";
import {
  type Bot,
  type BotId,
  type Conversation,
  type ConversationId,
  type DeviceId,
  ErrorCode,
  type Event,
  LIMITS,
  MAX_TASK_CHECKINS,
  MAX_TASK_STALL_RECOVERIES,
  newId,
  RpcError,
  type Run,
  type RunId,
  TASK_CHECKIN_DEFAULT_SECONDS,
  TASK_CHECKIN_MAX_SECONDS,
  TASK_CHECKIN_MIN_SECONDS,
  TASK_NOTE_MAX,
  TASK_TITLE_MAX,
  TASKS_MAX,
  Task,
  type TaskAuthor,
  type TaskId,
  type TaskState,
  Timestamp,
  type TraceStep,
  type TrustSource,
  taskProse,
  type UserId,
} from "@bokybot/protocol";
import {
  HUB_RESTART_ERROR,
  HUB_RESTART_ERROR_CODE,
  USER_STOPPED_ERROR_CODE,
} from "../agent/runs/shared.ts";
import type { AgentLoop, RunOrigin, SendParams } from "../agent/runs/types.ts";
import type { Approvals } from "../approvals/service.ts";
import { effectiveBrainId } from "../bots/brain.ts";
import { turnedOff } from "../features.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { ANTIGRAVITY_AUTH_TRANSIENT } from "../runtimes/antigravity.ts";
import type { BotsRepo } from "../storage/bots.ts";
import type { ConversationsRepo } from "../storage/conversations.ts";
import type { MessagesRepo } from "../storage/messages.ts";
import type { Storage } from "../storage/repos.ts";
import type { RuntimeSessionsRepo } from "../storage/runtime-sessions.ts";
import type { UsersRepo } from "../storage/users.ts";
import type { Clock } from "../storage/util.ts";
import type { Emit, EventInput, EventStream } from "../stream/event-stream.ts";
import { tasksRepo } from "./repo.ts";
import {
  ensureTaskTargetConversation,
  resolveTaskTargetConversation,
  type TaskTargetEnsurer,
} from "./target-chat.ts";

/** How often the scheduler checks for due scheduled tasks. */
export const TASK_TICK_MS = 15_000;
/** Delay before auto-resuming a background task that stalled silently. */
export const STALL_RECOVERY_DELAY_MS = 15_000;
/** Fixed Hub-authored resume prompt after a silent harness stall. */
export const STALL_RECOVERY_PROMPT =
  "[BokyBot stall recovery] The previous turn stalled with no runtime activity. Check current state, continue with a different approach, call task_checkin if waiting on a background job, or call task_settle when done.";
/** Delay before automatically retrying a check-in run whose runtime session failed to open transiently. */
export const CHECKIN_TRANSIENT_RETRY_DELAY_MS = 120_000;
/** Maximum automatic deferral retries for a scheduled check-in that fails at session-open with a transient runtime error. */
export const MAX_CHECKIN_TRANSIENT_RETRIES = 2;
/** Fallback note when automatically deferring a scheduled check-in that had no custom note. */
export const CHECKIN_TRANSIENT_RETRY_PROMPT =
  "[BokyBot check-in retry] The previous check-in could not start a runtime session due to a temporary runtime error. Check current state, continue if ready, call task_checkin if still waiting on a background job, or call task_settle when done.";

/**
 * Delay after the Hub starts before the first restart-recovery check-in fires, so runtimes
 * and nodes have a moment to come back.
 */
export const STARTUP_RECOVERY_BASE_DELAY_MS = 10_000;
/** Spacing between restart-recovery check-ins of several tasks, so they don't stampede. */
export const STARTUP_RECOVERY_STAGGER_MS = 8_000;
/**
 * Gentle bounded backoff steps applied after rapid zero-progress crash-loop restarts
 * (`30s -> 2m -> 5m` cap). Graceful restarts and runs that made tool progress always
 * resume with `0ms` extra backoff.
 */
export const RESTART_CRASH_BACKOFF_MS = [30_000, 120_000, 300_000] as const;
/**
 * Window within which consecutive zero-progress crashes count as a rapid crash streak
 * (15 minutes). A run that lasted at least this long before crashing resets the streak.
 */
export const RESTART_RAPID_WINDOW_MS = 15 * 60_000;
/**
 * Minimum runtime (60 seconds) a run must survive alongside a completed tool call before
 * resetting crash-loop backoff (`stallRecoveries`), so mid-turn crash loops that die shortly
 * after their first tool call still apply bounded backoff.
 */
export const RESTART_PROGRESS_MIN_RUNTIME_MS = 60_000;
/**
 * Returns the extra backoff delay in milliseconds for a rapid zero-progress crash streak:
 * `0` for `streak <= 1`, `steps[0]` (`30s`) for `2`, `steps[1]` (`2m`) for `3`, and
 * `steps[steps.length - 1]` (`5m` cap) for `>= 4`.
 */
export function restartCrashBackoffMs(
  streak: number,
  steps: readonly number[] = RESTART_CRASH_BACKOFF_MS,
): number {
  if (streak <= 1 || steps.length === 0) return 0;
  return steps[Math.min(streak - 2, steps.length - 1)] ?? 0;
}
/** How many due check-ins (recoveries included) one scheduler tick dispatches at most. */
export const MAX_CHECKINS_PER_TICK = 3;
/**
 * How long a working task may sit with no run going, no pending person and no check-in
 * before the scheduler treats its last run as orphaned.
 */
export const ORPHAN_TASK_GRACE_MS = 60_000;
/** Fixed Hub-authored resume prompt after a Hub restart interrupted a task. */
export const RESTART_RECOVERY_PROMPT =
  "[BokyBot restart recovery] The Hub restarted while this background task was running. Check current state and workspace progress first so you do not duplicate completed work, continue from where you left off, call task_checkin if waiting on a background job, or call task_settle when done.";

/** How long a settled task is kept before automatic removal if not reopened (7 days). */
export const SETTLED_TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** How often the Hub sweeps for expired settled tasks (1 hour). */
export const SETTLED_TASK_SWEEP_MS = 60 * 60 * 1000;

const PRUNE_BATCH_SIZE = 50;

const TERMINAL = new Set<Run["status"]>(["succeeded", "failed", "cancelled"]);

export interface SwarmBrainStorage {
  modelPresets?: Pick<Storage["modelPresets"], "getUsable">;
  runtimeSettings?: Pick<
    Storage["runtimeSettings"],
    "allowSwarm" | "listAllowSwarm"
  >;
}

/**
 * Resolves whether Swarm mode is enabled for `bot`'s active brain.
 */
export function resolveBrainSwarm(
  storage: SwarmBrainStorage,
  bot: Bot,
): boolean {
  const id = effectiveBrainId(storage, bot.userId, bot);
  if (!id || !storage.runtimeSettings) return false;
  return storage.runtimeSettings.allowSwarm(id);
}

export interface TaskServiceOptions {
  db: Database;
  stream: Pick<EventStream, "commit" | "deleteConversation">;
  bots: Pick<BotsRepo, "get" | "list">;
  conversations: Pick<
    ConversationsRepo,
    "create" | "get" | "update" | "reassignLead" | "main" | "getOrCreateMain"
  >;
  messages: Pick<MessagesRepo, "create" | "finalForRun">;
  runs?: Pick<Storage["runs"], "get"> &
    Partial<
      Pick<Storage["runs"], "update" | "listUnfinished" | "abortOrphaned">
    >;
  /**
   * Whether a run is going in this conversation in this process. Wired, it enables the
   * orphaned-task watchdog; at startup a missing callback means nothing is going yet.
   */
  hasActiveRun?: (conversationId: ConversationId) => boolean;
  /** Overrides `STARTUP_RECOVERY_BASE_DELAY_MS` (tests). */
  startupRecoveryBaseDelayMs?: number | undefined;
  /** Overrides `STARTUP_RECOVERY_STAGGER_MS` (tests). */
  startupRecoveryStaggerMs?: number | undefined;
  /** Overrides `ORPHAN_TASK_GRACE_MS` (tests). */
  orphanGraceMs?: number | undefined;
  /** Overrides `RESTART_CRASH_BACKOFF_MS` (tests). */
  restartCrashBackoffMs?: readonly number[] | undefined;
  /** Overrides `RESTART_RAPID_WINDOW_MS` (tests). */
  restartRapidWindowMs?: number | undefined;
  /** Overrides `RESTART_PROGRESS_MIN_RUNTIME_MS` (tests). */
  restartProgressMinRuntimeMs?: number | undefined;
  runtimeSessions: Pick<RuntimeSessionsRepo, "clear">;
  users: Pick<UsersRepo, "get">;
  runtimeSettings?: Pick<
    Storage["runtimeSettings"],
    "allowSwarm" | "listAllowSwarm"
  >;
  modelPresets?: Pick<Storage["modelPresets"], "getUsable">;
  runtimeAccounts?: Pick<Storage["runtimeAccounts"], "list">;
  send: (
    userId: UserId,
    params: SendParams,
    origin?: RunOrigin,
  ) => ReturnType<AgentLoop["send"]>;
  stopConversation: AgentLoop["stopConversation"];
  cancelApprovalsForConversation?: Approvals["cancelForConversation"];
  isOwner: (userId: UserId) => boolean;
  isFeatureEnabled?: () => boolean;
  settledSweepMs?: number | undefined;
  logger?: Pick<Logger, "info" | "warn" | "error">;
  now?: Clock;
}

export type ProjectServiceOptions = TaskServiceOptions;

export interface ListTasksInput {
  state?: TaskState | undefined;
  botId?: BotId | undefined;
}

export interface CreateTaskInput {
  title?: string | undefined;
  prompt: string;
  botId: BotId;
  sourceConversationId?: ConversationId | undefined;
  scheduledAt?: number | undefined;
}

export interface UpdateTaskInput {
  taskId: TaskId;
  title?: string | undefined;
  state?: TaskState | undefined;
  scheduledAt?: number | null | undefined;
}

export interface CancelTaskResult {
  task: Task;
  cancelledRun: boolean;
  cancelledApprovals: number;
  cancelledCheckins: number;
}

export interface HandoffTaskInput {
  taskId: TaskId;
  botId: BotId;
  note?: string | undefined;
}

export interface RunTaskNowInput {
  taskId: TaskId;
  prompt?: string | undefined;
}

export interface ScheduleCheckinInput {
  taskId: TaskId;
  delayMs?: number | undefined;
  note?: string | undefined;
}

export interface RuntimeTimerCapture {
  delaySeconds: number;
  note?: string | undefined;
}

export interface TaskRunMeta {
  sourceRunId?: RunId | undefined;
  tainted?: boolean | undefined;
  taintSources?: readonly TrustSource[] | undefined;
  originDeviceId?: DeviceId | undefined;
}

export interface HandoffCallerMeta {
  inTaskConversation?: boolean | undefined;
  runId?: RunId | undefined;
  originDeviceId?: DeviceId | undefined;
  tainted?: boolean | undefined;
  taintSources?: readonly TrustSource[] | undefined;
}

/** Initial backoff delay when a scheduled task or check-in hits Conflict / RateLimited. */
export const TASK_DISPATCH_RETRY_BASE_MS = 30_000;
/** Maximum backoff cap for transient Conflict / RateLimited task retries (15 minutes). */
export const TASK_DISPATCH_RETRY_MAX_MS = 15 * 60_000;
/** Maximum transient Conflict / RateLimited dispatch retries before failing a scheduled task/check-in. */
export const MAX_TASK_DISPATCH_RETRIES = 8;

function isTransientDispatchError(err: unknown): boolean {
  return (
    err instanceof RpcError &&
    (err.code === ErrorCode.Conflict || err.code === ErrorCode.RateLimited)
  );
}

function dispatchRetryDelayMs(attempt: number): number {
  return Math.min(
    TASK_DISPATCH_RETRY_BASE_MS * 2 ** Math.min(attempt, 30),
    TASK_DISPATCH_RETRY_MAX_MS,
  );
}

const VALID_TRUST_SOURCES = new Set<string>([
  "owner",
  "user",
  "web",
  "email",
  "file",
  "mcp",
  "shell",
  "screen",
  "node_info",
  "model",
  "external",
]);

function normalizeTrustSources(
  sources?: readonly string[] | undefined,
): TrustSource[] {
  if (!sources || sources.length === 0) return [];
  const seen = new Set<TrustSource>();
  for (const s of sources) {
    if (VALID_TRUST_SOURCES.has(s)) {
      seen.add(s as TrustSource);
    }
  }
  return [...seen];
}

function mergeTaskTaint(
  base?: {
    tainted?: boolean | undefined;
    taintSources?: readonly string[] | undefined;
  },
  incoming?: {
    tainted?: boolean | undefined;
    taintSources?: readonly string[] | undefined;
  },
): { tainted: boolean; taintSources: TrustSource[] } {
  const sources = normalizeTrustSources([
    ...(base?.taintSources ?? []),
    ...(incoming?.taintSources ?? []),
  ]);
  const tainted =
    base?.tainted === true || incoming?.tainted === true || sources.length > 0;
  return {
    tainted,
    taintSources: tainted && sources.length === 0 ? ["model"] : sources,
  };
}

export interface UpdateTaskCallerMeta {
  runId?: RunId | undefined;
  conversationId?: ConversationId | undefined;
}

type RunLifecycleEvent = {
  type: "run.started" | "run.updated" | "run.finished";
  data: { run: Run };
};

interface PendingHandoffStart {
  userId: UserId;
  taskId: TaskId;
  prompt: string;
  originDeviceId?: DeviceId | undefined;
}

interface CheckinRunMeta {
  taskId: TaskId;
  note?: string | undefined;
  isRestartRecovery?: boolean | undefined;
}

const TRANSIENT_SESSION_OPEN_ERROR = /^[a-z0-9_-]+ did not start a session$/;

function isTransientSessionOpenError(error: Run["error"]): boolean {
  if (error?.code !== "runtime_error") return false;
  const msg = error.message.trim();
  return (
    TRANSIENT_SESSION_OPEN_ERROR.test(msg) ||
    msg === ANTIGRAVITY_AUTH_TRANSIENT ||
    msg.startsWith("Antigravity authentication timed out")
  );
}

const SPOOFING_CHARS =
  /\p{Cf}|[\u{E0100}-\u{E01EF}]|[\uFE00-\uFE0D]|[\uFE0E\uFE0F]{2,}/gu;

function replaceControlWithSpace(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isCtrl =
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029;
    out += isCtrl ? " " : ch;
  }
  return out;
}

function sanitizeSingleLine(text: string, max: number): string {
  return replaceControlWithSpace(text)
    .replace(SPOOFING_CHARS, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
}

function titleFromPrompt(prompt: string): string {
  const firstLine = prompt.split(/\r?\n/, 1)[0] ?? prompt;
  const candidate = sanitizeSingleLine(firstLine, TASK_TITLE_MAX);
  if (candidate && Task.shape.title.safeParse(candidate).success) {
    return candidate;
  }
  const fallback = sanitizeSingleLine(prompt, TASK_TITLE_MAX);
  if (fallback && Task.shape.title.safeParse(fallback).success) {
    return fallback;
  }
  return "New task";
}

function formatTaskReport(opts: {
  title: string;
  state: TaskState;
  status: "succeeded" | "failed";
  botName?: string | undefined;
  includeBotName: boolean;
  answerText?: string | undefined;
  errorMessage?: string | undefined;
}): string {
  const label =
    opts.status === "failed"
      ? "Task failed"
      : opts.state === "settled"
        ? "Task completed"
        : "Task update";
  const cleanBot =
    opts.includeBotName && opts.botName
      ? sanitizeSingleLine(opts.botName, 80)
      : "";
  const botSuffix = cleanBot ? ` (${cleanBot})` : "";
  const cleanTitle = sanitizeSingleLine(opts.title, 200) || "Background task";
  const header = `**${label}${botSuffix}:** ${cleanTitle}`;
  const trimmedAnswer = opts.answerText?.trim();
  const body = trimmedAnswer
    ? trimmedAnswer
    : opts.status === "failed"
      ? opts.errorMessage?.trim() || "The background task failed."
      : "Finished. Open the Tasks tab for full details.";
  const combined = `${header}\n\n${body}`;
  if (combined.length <= LIMITS.messageText) return combined;
  return `${combined.slice(0, LIMITS.messageText - 1)}…`;
}

function formatCheckinPrompt(attempt: number, note?: string): string {
  const header = `[Check-in ${attempt}/${MAX_TASK_CHECKINS}]`;
  const body = note?.trim() || "Check progress on this task and continue.";
  return `${header} ${body}\nVerify current state briefly: continue if ready, call task_checkin if still waiting on a background job, or call task_settle and finish with a brief, plain-English summary of the outcome when complete.`;
}

function clearCheckinFields(task: Task, clearCounters = true): void {
  delete task.checkinAt;
  delete task.checkinPrompt;
  if (clearCounters) {
    delete task.checkinCount;
    delete task.stallRecoveries;
  }
}

function parseField<T>(
  schema: {
    safeParse: (v: unknown) => { success: true; data: T } | { success: false };
  },
  value: unknown,
  label: string,
): T {
  const res = schema.safeParse(value);
  if (!res.success) {
    throw new RpcError(ErrorCode.InvalidParams, `Invalid ${label}`);
  }
  return res.data;
}

/**
 * Coordinates authorization, dedicated thread persistence, immediate/scheduled background
 * execution, bot handoffs, run lifecycle synchronization, and client RPC handling for Tasks.
 */
export function createProjectService(options: TaskServiceOptions) {
  const repo = tasksRepo(options.db);
  const now = options.now ?? Date.now;
  const isFeatureEnabled = options.isFeatureEnabled ?? (() => true);
  const settledSweepMs = options.settledSweepMs ?? SETTLED_TASK_SWEEP_MS;
  const startupBaseDelayMs =
    options.startupRecoveryBaseDelayMs ?? STARTUP_RECOVERY_BASE_DELAY_MS;
  const startupStaggerMs =
    options.startupRecoveryStaggerMs ?? STARTUP_RECOVERY_STAGGER_MS;
  const orphanGraceMs = options.orphanGraceMs ?? ORPHAN_TASK_GRACE_MS;
  const crashBackoffStepsMs =
    options.restartCrashBackoffMs ?? RESTART_CRASH_BACKOFF_MS;
  const restartRapidWindowMs =
    options.restartRapidWindowMs ?? RESTART_RAPID_WINDOW_MS;
  const restartProgressMinRuntimeMs =
    options.restartProgressMinRuntimeMs ?? RESTART_PROGRESS_MIN_RUNTIME_MS;
  const targetEnsurer: TaskTargetEnsurer = {
    getConversation: (u, id) => options.conversations.get(u, id),
    mainConversation: (u, botId) => options.conversations.main(u, botId),
    getTaskByConversation: (u, id) => repo.getByConversation(u, id),
    getBot: (u, botId) => options.bots.get(u, botId),
    getOrCreateMain: (u, input) =>
      options.conversations.getOrCreateMain(u, input),
  };

  const firing = new Set<TaskId>();
  const pending = new Set<Promise<void>>();
  const pendingHandoffStarts = new Map<RunId, PendingHandoffStart>();
  const keepOpenRuns = new Map<RunId, TaskId>();
  const pendingCheckinStarts = new Map<
    TaskId,
    { note?: string | undefined; isRestartRecovery?: boolean | undefined }
  >();
  const checkinRuns = new Map<RunId, CheckinRunMeta>();
  const checkinTransientRetries = new Map<TaskId, number>();
  const scheduledBusyRetries = new Map<TaskId, number>();
  const checkinBusyRetries = new Map<TaskId, number>();
  const pendingTimers = new Map<RunId, ReturnType<typeof setTimeout>>();
  const conversationWaiters = new Map<
    ConversationId,
    Set<(cancelled?: boolean) => void>
  >();
  const reportedRuns = new Set<RunId>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  /** The cross-user sweep of runs a dead process left runs once per process. */
  let orphanRunSweepDone = false;
  /** True while an orphan-run sweep commit is running so `onRunEvent` does not treat it as graceful shutdown. */
  let inOrphanSweep = false;

  const track = (promise: Promise<void>) => {
    pending.add(promise);
    void promise.finally(() => pending.delete(promise));
  };

  const rememberReported = (runId: RunId): void => {
    reportedRuns.add(runId);
    if (reportedRuns.size > 1000) {
      const oldest = reportedRuns.values().next().value;
      if (oldest !== undefined) reportedRuns.delete(oldest);
    }
  };

  const clearKeepOpenForTask = (taskId: TaskId): void => {
    for (const [runId, trackedTaskId] of keepOpenRuns) {
      if (trackedTaskId === taskId) {
        keepOpenRuns.delete(runId);
      }
    }
  };

  const clearCheckinTrackingForTask = (taskId: TaskId): void => {
    pendingCheckinStarts.delete(taskId);
    checkinTransientRetries.delete(taskId);
    checkinBusyRetries.delete(taskId);
    for (const [runId, meta] of checkinRuns) {
      if (meta.taskId === taskId) {
        checkinRuns.delete(runId);
      }
    }
  };

  const assertAuthorizedActor = (userId: UserId, actor: TaskAuthor): void => {
    if (!options.isOwner(userId)) {
      throw new RpcError(ErrorCode.Forbidden, "owner only");
    }
    if (!isFeatureEnabled()) {
      throw turnedOff("projects");
    }
    if (actor.kind === "bot") {
      const bot = options.bots.get(userId, actor.botId);
      if (!bot || bot.userId !== userId || bot.archivedAt !== undefined) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "Bot is not permitted to access owner tasks",
        );
      }
    }
  };

  const requireValidBot = (userId: UserId, botId: BotId): Bot => {
    const bot = options.bots.get(userId, botId);
    if (!bot || bot.userId !== userId || bot.archivedAt !== undefined) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        `Unknown or archived bot: ${botId}`,
      );
    }
    return bot;
  };

  const canSwarm = (bot: Bot): boolean =>
    resolveBrainSwarm(
      {
        ...(options.modelPresets ? { modelPresets: options.modelPresets } : {}),
        ...(options.runtimeSettings
          ? { runtimeSettings: options.runtimeSettings }
          : {}),
        ...(options.runtimeAccounts
          ? { runtimeAccounts: options.runtimeAccounts }
          : {}),
      },
      bot,
    );

  const markRunFailed = (
    userId: UserId,
    taskId: TaskId,
    clearSchedule = false,
  ): Task | null => {
    return options.stream.commit((emit) => {
      const current = repo.get(userId, taskId);
      if (!current) return null;
      const next: Task = {
        ...current,
        lastRunStatus: "failed",
        updatedAt: now(),
      };
      if (clearSchedule) delete next.scheduledAt;
      const saved = repo.update(userId, next);
      if (saved) {
        emit(userId, { type: "task.updated", data: { task: saved } });
      }
      return saved;
    });
  };

  const startTaskRun = async (
    userId: UserId,
    task: Task,
    text: string,
    runMeta?: TaskRunMeta,
    clearScheduleOnFail = false,
    retryContext?:
      | { kind: "scheduled" }
      | { kind: "checkin"; note?: string | undefined }
      | { kind: "restart_recovery" },
  ): Promise<Task> => {
    const persisted = repo.get(userId, task.id);
    if (!persisted || persisted.state === "settled") {
      pendingCheckinStarts.delete(task.id);
      return persisted ?? task;
    }
    const mergedTaint = mergeTaskTaint(persisted, runMeta);
    try {
      const sent = await options.send(
        userId,
        {
          conversationId: task.conversationId,
          text,
          ...(runMeta?.originDeviceId
            ? { originDeviceId: runMeta.originDeviceId }
            : {}),
        },
        {
          task: {
            taskId: task.id,
            ...(runMeta?.sourceRunId
              ? { sourceRunId: runMeta.sourceRunId }
              : {}),
            ...(mergedTaint.tainted
              ? {
                  tainted: true,
                  taintSources: mergedTaint.taintSources,
                }
              : {}),
            ...(runMeta?.originDeviceId
              ? { originDeviceId: runMeta.originDeviceId }
              : {}),
          },
        },
      );
      const latest = repo.get(userId, task.id);
      if (!latest || latest.state === "settled") return latest ?? task;
      scheduledBusyRetries.delete(task.id);
      checkinBusyRetries.delete(task.id);
      const pendingCheckin = pendingCheckinStarts.get(task.id);
      if (pendingCheckin) {
        pendingCheckinStarts.delete(task.id);
        checkinRuns.set(sent.runId, {
          taskId: task.id,
          ...(pendingCheckin.note !== undefined
            ? { note: pendingCheckin.note }
            : {}),
          ...(pendingCheckin.isRestartRecovery
            ? { isRestartRecovery: true }
            : {}),
        });
      }
      if (latest.lastRunId !== sent.runId) {
        return (
          options.stream.commit((emit) => {
            const cur = repo.get(userId, task.id);
            if (!cur || cur.lastRunId === sent.runId) return cur;
            const next: Task = {
              ...cur,
              lastRunId: sent.runId,
              lastRunStatus: "running",
              updatedAt: now(),
            };
            if (cur.scheduledAt !== undefined) delete next.scheduledAt;
            const updated = repo.update(userId, next);
            if (updated) {
              emit(userId, { type: "task.updated", data: { task: updated } });
            }
            return updated;
          }) ?? latest
        );
      }
      return latest;
    } catch (err) {
      pendingCheckinStarts.delete(task.id);
      const latest = repo.get(userId, task.id);
      if (!latest || latest.state === "settled") return latest ?? task;
      if (retryContext && isTransientDispatchError(err)) {
        const retryMap =
          retryContext.kind === "scheduled"
            ? scheduledBusyRetries
            : checkinBusyRetries;
        const attempt = retryMap.get(task.id) ?? 0;
        const unlimited = retryContext.kind === "restart_recovery";
        if (unlimited || attempt < MAX_TASK_DISPATCH_RETRIES) {
          retryMap.set(task.id, attempt + 1);
          const delayMs = dispatchRetryDelayMs(attempt);
          const deferred = options.stream.commit((emit) => {
            const cur = repo.get(userId, task.id);
            if (cur?.state !== "working") return cur;
            const at = now();
            const next: Task = {
              ...cur,
              updatedAt: at,
            };
            if (retryContext.kind === "scheduled") {
              next.scheduledAt = at + delayMs;
            } else if (retryContext.kind === "restart_recovery") {
              next.checkinAt = at + delayMs;
              next.checkinPrompt = RESTART_RECOVERY_PROMPT;
            } else {
              next.checkinAt = at + delayMs;
              if (retryContext.note !== undefined) {
                next.checkinPrompt = retryContext.note;
              } else {
                delete next.checkinPrompt;
              }
              const rolledBack = Math.max(0, (cur.checkinCount ?? 1) - 1);
              if (rolledBack > 0) {
                next.checkinCount = rolledBack;
              } else {
                delete next.checkinCount;
              }
            }
            const saved = repo.update(userId, next);
            if (saved) {
              emit(userId, { type: "task.updated", data: { task: saved } });
            }
            return saved;
          });
          options.logger?.warn(
            "deferring task run after transient busy error",
            {
              taskId: task.id,
              kind: retryContext.kind,
              attempt: attempt + 1,
              delayMs,
            },
          );
          return deferred ?? task;
        }
        retryMap.delete(task.id);
      }
      options.logger?.warn("a task run could not start", {
        taskId: task.id,
        error: err instanceof Error ? err.name : "unknown",
      });
      return markRunFailed(userId, task.id, clearScheduleOnFail) ?? task;
    }
  };

  const stopAndAwaitConversation = (
    userId: UserId,
    conversationId: ConversationId,
  ): Promise<void> | undefined => {
    const stopped = options.stopConversation(userId, conversationId);
    if (stopped <= 0) return;
    return new Promise<void>((resolve, reject) => {
      const done = (cancelled = false) => {
        clearTimeout(timeout);
        const waiters = conversationWaiters.get(conversationId);
        waiters?.delete(done);
        if (!waiters?.size) conversationWaiters.delete(conversationId);
        if (cancelled) reject(new RpcError(ErrorCode.Conflict, "Task stopped"));
        else resolve();
      };
      const timeout = setTimeout(() => done(), 2_000);
      timeout.unref?.();
      let set = conversationWaiters.get(conversationId);
      if (!set) {
        set = new Set();
        conversationWaiters.set(conversationId, set);
      }
      set.add(done);
    });
  };

  const listTasks = (
    userId: UserId,
    actor: TaskAuthor,
    input: ListTasksInput = {},
  ): Task[] => {
    assertAuthorizedActor(userId, actor);
    const state =
      input.state === undefined
        ? undefined
        : parseField(Task.shape.state, input.state, "task state");
    const botId =
      input.botId === undefined
        ? undefined
        : parseField(Task.shape.botId, input.botId, "botId");
    return repo.list(userId, {
      ...(state !== undefined ? { state } : {}),
      ...(botId !== undefined ? { botId } : {}),
    });
  };

  const getTask = (userId: UserId, actor: TaskAuthor, taskId: TaskId): Task => {
    assertAuthorizedActor(userId, actor);
    const task = repo.get(userId, taskId);
    if (!task) throw new RpcError(ErrorCode.NotFound, "Task not found");
    return task;
  };

  const createTask = async (
    userId: UserId,
    actor: TaskAuthor,
    input: CreateTaskInput,
    runMeta?: TaskRunMeta,
  ): Promise<Task> => {
    assertAuthorizedActor(userId, actor);
    const prompt = parseField(Task.shape.prompt, input.prompt, "task prompt");
    const rawTitle = input.title?.trim();
    const title =
      rawTitle !== undefined && rawTitle.length > 0
        ? parseField(Task.shape.title, input.title, "task title")
        : titleFromPrompt(prompt);
    const bot = requireValidBot(userId, input.botId);
    const scheduledAt =
      input.scheduledAt === undefined
        ? undefined
        : parseField(Timestamp, input.scheduledAt, "scheduledAt");
    if (
      input.sourceConversationId !== undefined &&
      !options.conversations.get(userId, input.sourceConversationId)
    ) {
      throw new RpcError(ErrorCode.NotFound, "Source conversation not found");
    }

    const saved = options.stream.commit((emit) => {
      if (repo.count(userId) >= TASKS_MAX) {
        throw new RpcError(
          ErrorCode.Conflict,
          `Maximum of ${TASKS_MAX} tasks reached`,
        );
      }
      const at = now();
      const conversation = options.conversations.create(userId, {
        id: newId("conversation"),
        botId: bot.id,
        title,
        createdAt: at,
        updatedAt: at,
        kind: "topic",
        expiryDays: null,
      });
      emit(userId, {
        type: "conversation.created",
        data: { conversation },
      });

      const initialTaint = mergeTaskTaint(undefined, runMeta);
      const task = repo.insert({
        id: newId("task"),
        userId,
        botId: bot.id,
        conversationId: conversation.id,
        ...(input.sourceConversationId !== undefined
          ? { sourceConversationId: input.sourceConversationId }
          : {}),
        title,
        prompt,
        state: "working",
        ...(scheduledAt !== undefined ? { scheduledAt } : {}),
        ...(initialTaint.tainted
          ? { tainted: true, taintSources: initialTaint.taintSources }
          : {}),
        createdBy: actor,
        createdAt: at,
        updatedAt: at,
      });
      emit(userId, { type: "task.updated", data: { task } });
      return task;
    });

    if (scheduledAt === undefined || scheduledAt <= now()) {
      return startTaskRun(userId, saved, saved.prompt, runMeta, true);
    }
    return saved;
  };

  const stopTaskWork = (
    current: Task,
    callerMeta?: UpdateTaskCallerMeta,
  ): Omit<CancelTaskResult, "task"> => {
    const { userId, conversationId } = current;
    const hadCheckin =
      current.checkinAt !== undefined || pendingCheckinStarts.has(current.id);
    const callerRunId = callerMeta?.runId;
    const isSelfRun =
      callerRunId !== undefined &&
      callerMeta?.conversationId === conversationId;
    const exclusion = isSelfRun ? { excludeRunId: callerRunId } : undefined;

    // Count real approval transitions before abort listeners can close them. Abort
    // synchronously, before any unblocked authorize() continuation can resume.
    const cancelledApprovals =
      options.cancelApprovalsForConversation?.(
        userId,
        conversationId,
        exclusion,
      ) ?? 0;
    const stoppedRuns = options.stopConversation(userId, conversationId, {
      dropWaiting: true,
      ...exclusion,
    });
    for (const [runId, entry] of pendingHandoffStarts) {
      if (entry.taskId === current.id) {
        pendingHandoffStarts.delete(runId);
        const t = pendingTimers.get(runId);
        if (t) {
          clearTimeout(t);
          pendingTimers.delete(runId);
        }
      }
    }
    clearKeepOpenForTask(current.id);
    clearCheckinTrackingForTask(current.id);
    scheduledBusyRetries.delete(current.id);
    for (const notify of [
      ...(conversationWaiters.get(current.conversationId) ?? []),
    ]) {
      notify(true);
    }
    return {
      cancelledRun: stoppedRuns > 0,
      cancelledApprovals,
      cancelledCheckins: hadCheckin ? 1 : 0,
    };
  };

  const updateTaskWithResult = (
    userId: UserId,
    actor: TaskAuthor,
    input: UpdateTaskInput,
    callerMeta?: UpdateTaskCallerMeta,
  ): CancelTaskResult => {
    assertAuthorizedActor(userId, actor);
    const nextTitle =
      input.title === undefined
        ? undefined
        : parseField(Task.shape.title, input.title, "task title");
    const nextState =
      input.state === undefined
        ? undefined
        : parseField(Task.shape.state, input.state, "task state");
    const nextScheduledAt =
      input.scheduledAt === undefined || input.scheduledAt === null
        ? input.scheduledAt
        : parseField(Timestamp, input.scheduledAt, "scheduledAt");

    const { current, saved } = options.stream.commit((emit) => {
      const current = repo.get(userId, input.taskId);
      if (!current) throw new RpcError(ErrorCode.NotFound, "Task not found");
      if (
        nextScheduledAt !== undefined &&
        nextScheduledAt !== null &&
        current.lastRunId !== undefined
      ) {
        throw new RpcError(
          ErrorCode.Conflict,
          "Cannot change scheduledAt after the task has already run",
        );
      }
      const at = now();
      const resolvedState = nextState ?? current.state;
      const next: Task = {
        ...current,
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        state: resolvedState,
        updatedAt: at,
      };
      if (resolvedState === "settled") {
        next.settledAt =
          current.state === "settled" && current.settledAt !== undefined
            ? current.settledAt
            : at;
        clearCheckinFields(next);
      } else {
        delete next.settledAt;
      }
      if (nextState === "settled" || nextScheduledAt === null) {
        delete next.scheduledAt;
      } else if (nextScheduledAt !== undefined) {
        next.scheduledAt = nextScheduledAt;
      }

      if (nextTitle !== undefined && nextTitle !== current.title) {
        const updatedConv = options.conversations.update(
          userId,
          current.conversationId,
          { title: nextTitle },
        );
        if (updatedConv) {
          emit(userId, {
            type: "conversation.updated",
            data: { conversation: updatedConv },
          });
        }
      }

      const persisted = repo.update(userId, next);
      if (!persisted) throw new RpcError(ErrorCode.NotFound, "Task not found");
      emit(userId, { type: "task.updated", data: { task: persisted } });
      return { current, saved: persisted };
    });
    if (nextState === "settled") {
      return { task: saved, ...stopTaskWork(current, callerMeta) };
    }
    if (
      saved.state === "working" &&
      callerMeta?.runId !== undefined &&
      callerMeta.conversationId === saved.conversationId
    ) {
      keepOpenRuns.set(callerMeta.runId, saved.id);
    }
    return {
      task: saved,
      cancelledRun: false,
      cancelledApprovals: 0,
      cancelledCheckins: 0,
    };
  };

  const updateTask = (
    userId: UserId,
    actor: TaskAuthor,
    input: UpdateTaskInput,
    callerMeta?: UpdateTaskCallerMeta,
  ): Task => updateTaskWithResult(userId, actor, input, callerMeta).task;

  const cancelTask = (
    userId: UserId,
    actor: TaskAuthor,
    taskId: TaskId,
  ): CancelTaskResult =>
    updateTaskWithResult(userId, actor, { taskId, state: "settled" });

  const handoffTask = async (
    userId: UserId,
    actor: TaskAuthor,
    input: HandoffTaskInput,
    callerMeta?: HandoffCallerMeta,
  ): Promise<Task> => {
    assertAuthorizedActor(userId, actor);
    const noteText =
      input.note === undefined
        ? undefined
        : parseField(taskProse(TASK_NOTE_MAX), input.note, "handoff note");
    const targetBot = requireValidBot(userId, input.botId);

    const inTaskThread =
      callerMeta?.inTaskConversation === true && callerMeta.runId !== undefined;
    const preCheck = repo.get(userId, input.taskId);
    if (!preCheck) throw new RpcError(ErrorCode.NotFound, "Task not found");
    if (preCheck.botId === targetBot.id) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "Task is already assigned to that bot",
      );
    }

    if (!inTaskThread) {
      const wait = stopAndAwaitConversation(userId, preCheck.conversationId);
      if (wait) await wait;
      if (closed) {
        throw new RpcError(ErrorCode.Conflict, "hub is stopping");
      }
    }

    const updated = options.stream.commit((emit) => {
      const current = repo.get(userId, input.taskId);
      if (!current) throw new RpcError(ErrorCode.NotFound, "Task not found");
      if (current.botId === targetBot.id) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "Task is already assigned to that bot",
        );
      }
      const oldBotName =
        options.bots.get(userId, current.botId)?.name ?? current.botId;
      const updatedConv = options.conversations.reassignLead(
        userId,
        current.conversationId,
        targetBot.id,
      );
      if (!updatedConv) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "Failed to reassign task conversation",
        );
      }
      options.runtimeSessions.clear(userId, current.conversationId);

      const at = now();
      const label = sanitizeSingleLine(
        `Handed off from ${sanitizeSingleLine(oldBotName, 80) || "Bot"} to ${sanitizeSingleLine(targetBot.name, 80) || "Bot"}`,
        200,
      );
      const boundaryMsg = options.messages.create(userId, {
        id: newId("message"),
        conversationId: current.conversationId,
        role: "system",
        text: "",
        final: true,
        boundary: { kind: "brain", label: label || "Handed off" },
        createdAt: at,
      });

      const mergedTaint = mergeTaskTaint(current, callerMeta);
      const next: Task = {
        ...current,
        botId: targetBot.id,
        handedOffFromBotId: current.botId,
        state: "working",
        ...(mergedTaint.tainted
          ? { tainted: true, taintSources: mergedTaint.taintSources }
          : {}),
        updatedAt: at,
      };
      delete next.settledAt;
      delete next.scheduledAt;
      clearCheckinFields(next);

      const saved = repo.update(userId, next);
      if (!saved) throw new RpcError(ErrorCode.NotFound, "Task not found");

      emit(userId, {
        type: "conversation.updated",
        data: { conversation: updatedConv },
      });
      emit(userId, {
        type: "message.created",
        data: { message: boundaryMsg },
      });
      emit(userId, { type: "task.updated", data: { task: saved } });
      return saved;
    });
    clearKeepOpenForTask(updated.id);
    clearCheckinTrackingForTask(updated.id);

    const handoffPrompt =
      noteText?.trim() ||
      "Continue working on this task based on the conversation history above.";

    if (inTaskThread && callerMeta?.runId) {
      pendingHandoffStarts.set(callerMeta.runId, {
        userId,
        taskId: updated.id,
        prompt: handoffPrompt,
        ...(callerMeta.originDeviceId
          ? { originDeviceId: callerMeta.originDeviceId }
          : {}),
      });
      return updated;
    }

    return startTaskRun(
      userId,
      updated,
      handoffPrompt,
      callerMeta?.originDeviceId
        ? { originDeviceId: callerMeta.originDeviceId }
        : undefined,
    );
  };

  const runTaskNow = async (
    userId: UserId,
    actor: TaskAuthor,
    input: RunTaskNowInput,
  ): Promise<Task> => {
    assertAuthorizedActor(userId, actor);
    const nextPrompt =
      input.prompt === undefined
        ? undefined
        : parseField(Task.shape.prompt, input.prompt, "task prompt");
    const preCheck = repo.get(userId, input.taskId);
    if (!preCheck) throw new RpcError(ErrorCode.NotFound, "Task not found");
    requireValidBot(userId, preCheck.botId);

    const wait = stopAndAwaitConversation(userId, preCheck.conversationId);
    if (wait) await wait;
    if (closed) {
      throw new RpcError(ErrorCode.Conflict, "hub is stopping");
    }

    const updated = options.stream.commit((emit) => {
      const current = repo.get(userId, input.taskId);
      if (!current) throw new RpcError(ErrorCode.NotFound, "Task not found");
      requireValidBot(userId, current.botId);
      const next: Task = {
        ...current,
        ...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
        state: "working",
        updatedAt: now(),
      };
      delete next.scheduledAt;
      delete next.settledAt;
      clearCheckinFields(next);
      const saved = repo.update(userId, next);
      if (!saved) throw new RpcError(ErrorCode.NotFound, "Task not found");
      emit(userId, { type: "task.updated", data: { task: saved } });
      return saved;
    });
    clearCheckinTrackingForTask(updated.id);

    return startTaskRun(userId, updated, nextPrompt ?? updated.prompt);
  };

  const scheduleCheckin = (
    userId: UserId,
    actor: TaskAuthor,
    input: ScheduleCheckinInput,
  ): Task => {
    assertAuthorizedActor(userId, actor);
    const delayMs = input.delayMs ?? TASK_CHECKIN_DEFAULT_SECONDS * 1000;
    const minMs = TASK_CHECKIN_MIN_SECONDS * 1000;
    const maxMs = TASK_CHECKIN_MAX_SECONDS * 1000;
    if (
      !Number.isFinite(delayMs) ||
      !Number.isInteger(delayMs) ||
      delayMs < minMs ||
      delayMs > maxMs
    ) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        `delaySeconds must be between ${TASK_CHECKIN_MIN_SECONDS} and ${TASK_CHECKIN_MAX_SECONDS}`,
      );
    }
    const noteText =
      input.note !== undefined && input.note.trim() !== ""
        ? parseField(taskProse(TASK_NOTE_MAX), input.note, "check-in note")
        : undefined;
    if (
      noteText !== undefined &&
      (noteText.trim() === RESTART_RECOVERY_PROMPT ||
        noteText.trim() === STALL_RECOVERY_PROMPT)
    ) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "Check-in note cannot match an internal Hub recovery prompt",
      );
    }

    return options.stream.commit((emit) => {
      const current = repo.get(userId, input.taskId);
      if (!current) throw new RpcError(ErrorCode.NotFound, "Task not found");
      if ((current.checkinCount ?? 0) >= MAX_TASK_CHECKINS) {
        throw new RpcError(
          ErrorCode.Conflict,
          "Maximum automatic check-ins reached; report current status to the user instead.",
        );
      }
      const at = now();
      const next: Task = {
        ...current,
        state: "working",
        checkinAt: at + delayMs,
        updatedAt: at,
      };
      if (noteText !== undefined) {
        next.checkinPrompt = noteText;
      } else {
        delete next.checkinPrompt;
      }
      delete next.settledAt;
      const saved = repo.update(userId, next);
      if (!saved) throw new RpcError(ErrorCode.NotFound, "Task not found");
      checkinTransientRetries.delete(saved.id);
      emit(userId, { type: "task.updated", data: { task: saved } });
      return saved;
    });
  };

  const captureRuntimeTimer = (
    userId: UserId,
    taskId: TaskId,
    timerInput: RuntimeTimerCapture,
  ): Task | null => {
    if (!isFeatureEnabled() || !options.isOwner(userId)) return null;
    if (!Number.isFinite(timerInput.delaySeconds)) return null;
    const delaySeconds = Math.min(
      TASK_CHECKIN_MAX_SECONDS,
      Math.max(TASK_CHECKIN_MIN_SECONDS, Math.round(timerInput.delaySeconds)),
    );
    const rawNote = timerInput.note?.trim().slice(0, TASK_NOTE_MAX);
    const parsedNote = rawNote
      ? taskProse(TASK_NOTE_MAX).safeParse(rawNote)
      : null;
    const candidateNote = parsedNote?.success ? parsedNote.data : undefined;
    const noteText =
      candidateNote !== undefined &&
      (candidateNote.trim() === RESTART_RECOVERY_PROMPT ||
        candidateNote.trim() === STALL_RECOVERY_PROMPT)
        ? undefined
        : candidateNote;

    return options.stream.commit((emit) => {
      const current = repo.get(userId, taskId);
      if (!current) return null;
      if (
        current.state !== "working" ||
        current.checkinAt !== undefined ||
        (current.checkinCount ?? 0) >= MAX_TASK_CHECKINS
      ) {
        return null;
      }
      const at = now();
      const next: Task = {
        ...current,
        checkinAt: at + delaySeconds * 1000,
        updatedAt: at,
      };
      if (noteText !== undefined) {
        next.checkinPrompt = noteText;
      } else {
        delete next.checkinPrompt;
      }
      const saved = repo.update(userId, next);
      if (saved) {
        emit(userId, { type: "task.updated", data: { task: saved } });
      }
      return saved;
    });
  };

  const hasPendingCheckin = (userId: UserId, taskId: TaskId): boolean => {
    const current = repo.get(userId, taskId);
    return current?.state === "working" && current.checkinAt !== undefined;
  };

  const removeTask = (current: Task): boolean => {
    stopTaskWork(current);
    const deleted = options.stream.deleteConversation(
      current.userId,
      current.conversationId,
    );
    if (!deleted) return false;
    options.stream.commit((emit) => {
      emit(current.userId, {
        type: "task.deleted",
        data: { taskId: current.id, userId: current.userId },
      });
    });
    return true;
  };

  const deleteTask = (
    userId: UserId,
    actor: TaskAuthor,
    taskId: TaskId,
  ): { ok: true; taskId: TaskId } => {
    assertAuthorizedActor(userId, actor);
    const current = repo.get(userId, taskId);
    if (!current) throw new RpcError(ErrorCode.NotFound, "Task not found");
    removeTask(current);
    return { ok: true, taskId: current.id };
  };

  const onRunSettled = (run: Run): void => {
    const t = pendingTimers.get(run.id);
    if (t) {
      clearTimeout(t);
      pendingTimers.delete(run.id);
    }

    const waiters = conversationWaiters.get(run.conversationId);
    if (waiters) {
      for (const notify of [...waiters]) notify();
    }

    const handoff = pendingHandoffStarts.get(run.id);
    if (!handoff) return;
    pendingHandoffStarts.delete(run.id);
    if (closed || run.status !== "succeeded") return;
    const task = repo.get(handoff.userId, handoff.taskId);
    if (!task) return;
    const p = startTaskRun(
      handoff.userId,
      task,
      handoff.prompt,
      handoff.originDeviceId
        ? { originDeviceId: handoff.originDeviceId }
        : undefined,
    ).then(() => undefined);
    track(p);
  };

  const processRunEvent = (event: RunLifecycleEvent): void => {
    const run = event.data.run;
    if (event.type === "run.finished") {
      if (
        pendingHandoffStarts.has(run.id) ||
        conversationWaiters.has(run.conversationId)
      ) {
        const handle = setTimeout(() => onRunSettled(run), 0);
        handle.unref?.();
        pendingTimers.set(run.id, handle);
      }
    }
    if (run.trigger !== "task" && run.trigger !== "user") return;
    const current = repo.getByConversation(run.userId, run.conversationId);
    if (!current) return;

    if (event.type === "run.started") {
      if (run.trigger === "user") {
        checkinTransientRetries.delete(current.id);
      } else {
        const pendingCheckin = pendingCheckinStarts.get(current.id);
        if (pendingCheckin) {
          pendingCheckinStarts.delete(current.id);
          checkinRuns.set(run.id, {
            taskId: current.id,
            ...(pendingCheckin.note !== undefined
              ? { note: pendingCheckin.note }
              : {}),
            ...(pendingCheckin.isRestartRecovery
              ? { isRestartRecovery: true }
              : {}),
          });
        }
      }
    }

    if (
      event.type !== "run.started" &&
      current.lastRunId !== undefined &&
      current.lastRunId !== run.id
    ) {
      return;
    }

    // Keep working while a handoff, future schedule, check-in (feat/task-anti-stall-checkins),
    // or explicit keep-open opt-out is active.
    const shouldAutoSettle = (task: Task): boolean =>
      event.type === "run.finished" &&
      run.status === "succeeded" &&
      task.state === "working" &&
      task.scheduledAt === undefined &&
      task.checkinAt === undefined &&
      !(task.lastRunId === run.id && task.lastRunStatus === run.status) &&
      !pendingHandoffStarts.has(run.id) &&
      !keepOpenRuns.has(run.id);

    const nextState: TaskState =
      event.type === "run.started" && current.state === "settled"
        ? "working"
        : shouldAutoSettle(current)
          ? "settled"
          : current.state;
    const nextTaint = mergeTaskTaint(current, run);
    const prevSources = current.taintSources ?? [];
    const taintChanged =
      Boolean(current.tainted) !== nextTaint.tainted ||
      (nextTaint.tainted &&
        (prevSources.length !== nextTaint.taintSources.length ||
          nextTaint.taintSources.some((s, idx) => prevSources[idx] !== s)));
    const clearsStallOnGracefulRestart =
      !inOrphanSweep &&
      event.type === "run.finished" &&
      run.status === "cancelled" &&
      run.error?.code === HUB_RESTART_ERROR_CODE &&
      (current.stallRecoveries ?? 0) > 0;
    const changed =
      current.lastRunId !== run.id ||
      current.lastRunStatus !== run.status ||
      current.state !== nextState ||
      taintChanged ||
      clearsStallOnGracefulRestart;
    if (!changed) return;

    let reportedRunId: RunId | undefined;
    options.stream.commit((emit) => {
      const latest = repo.get(run.userId, current.id);
      if (!latest) return;
      if (
        event.type !== "run.started" &&
        latest.lastRunId !== undefined &&
        latest.lastRunId !== run.id
      ) {
        return;
      }
      const reopened =
        event.type === "run.started" && latest.state === "settled";
      const autoSettled = shouldAutoSettle(latest);
      const settledAt = now();
      const mergedTaint = mergeTaskTaint(latest, run);
      const next: Task = {
        ...latest,
        lastRunId: run.id,
        lastRunStatus: run.status,
        state: reopened ? "working" : autoSettled ? "settled" : latest.state,
        ...(mergedTaint.tainted
          ? { tainted: true, taintSources: mergedTaint.taintSources }
          : {}),
        updatedAt: settledAt,
      };
      if (reopened) {
        delete next.settledAt;
      } else if (autoSettled) {
        next.settledAt = settledAt;
      }
      if (event.type === "run.started") {
        if (latest.scheduledAt !== undefined) {
          delete next.scheduledAt;
        }
        clearCheckinFields(next, run.trigger === "user");
      }
      let autoRecovering = false;
      let clearTransientRetries = false;
      let nextCheckinRetryCount: number | undefined;
      const checkinRun =
        event.type === "run.finished" ? checkinRuns.get(run.id) : undefined;
      if (event.type === "run.finished") {
        if (run.status === "succeeded") {
          clearTransientRetries = true;
          // Any succeeded turn breaks a streak of consecutive stalls/restarts, even when
          // it scheduled the next check-in.
          delete next.stallRecoveries;
          if (next.state === "settled") {
            clearCheckinFields(next);
          }
        } else if (
          run.status === "cancelled" &&
          run.error?.code === HUB_RESTART_ERROR_CODE
        ) {
          // Graceful Hub shutdown: preserve any armed check-in and clear crash-loop streak.
          if (!inOrphanSweep) {
            delete next.stallRecoveries;
          }
        } else if (
          run.status === "cancelled" &&
          run.error?.code !== HUB_RESTART_ERROR_CODE
        ) {
          // Explicit Stop clears any check-in armed earlier in the cancelled turn so Stop
          // isn't silently undone; Hub-restart cancellations preserve pending check-ins.
          clearCheckinFields(next, false);
        } else if (
          run.status === "failed" &&
          run.error?.code === "stall_timeout" &&
          latest.state === "working" &&
          latest.checkinAt === undefined &&
          (latest.checkinCount ?? 0) < MAX_TASK_CHECKINS
        ) {
          const prevErrorCode = repo.previousTopLevelRunErrorCode(
            run.userId,
            latest.conversationId,
            run.id,
          );
          const prevStall =
            prevErrorCode === HUB_RESTART_ERROR_CODE
              ? 0
              : (latest.stallRecoveries ?? 0);
          if (prevStall < MAX_TASK_STALL_RECOVERIES) {
            const at = next.updatedAt;
            next.stallRecoveries = prevStall + 1;
            next.checkinAt = at + STALL_RECOVERY_DELAY_MS;
            next.checkinPrompt = STALL_RECOVERY_PROMPT;
            autoRecovering = true;
          }
        } else if (
          run.status === "failed" &&
          checkinRun !== undefined &&
          checkinRun.taskId === latest.id &&
          isTransientSessionOpenError(run.error) &&
          latest.state === "working" &&
          latest.checkinAt === undefined &&
          (checkinTransientRetries.get(latest.id) ?? 0) <
            MAX_CHECKIN_TRANSIENT_RETRIES &&
          (checkinRun.isRestartRecovery === true ||
            (latest.checkinCount ?? 0) < MAX_TASK_CHECKINS)
        ) {
          const at = next.updatedAt;
          nextCheckinRetryCount =
            (checkinTransientRetries.get(latest.id) ?? 0) + 1;
          next.checkinAt = at + CHECKIN_TRANSIENT_RETRY_DELAY_MS;
          next.checkinPrompt = checkinRun.isRestartRecovery
            ? RESTART_RECOVERY_PROMPT
            : (checkinRun.note ?? CHECKIN_TRANSIENT_RETRY_PROMPT);
          autoRecovering = true;
        }
      }
      const saved = repo.update(run.userId, next);
      if (!saved) return;
      if (clearTransientRetries) {
        checkinTransientRetries.delete(saved.id);
      } else if (nextCheckinRetryCount !== undefined) {
        checkinTransientRetries.set(saved.id, nextCheckinRetryCount);
        options.logger?.warn(
          "deferring scheduled check-in after transient session-open failure",
          {
            taskId: saved.id,
            runId: run.id,
            retryAttempt: nextCheckinRetryCount,
            maxRetries: MAX_CHECKIN_TRANSIENT_RETRIES,
            checkinAt: saved.checkinAt,
            checkinCount: saved.checkinCount ?? 0,
          },
        );
      }
      emit(run.userId, { type: "task.updated", data: { task: saved } });

      const waitingForCheckin =
        run.status === "succeeded" &&
        saved.state === "working" &&
        saved.checkinAt !== undefined;
      if (
        event.type === "run.finished" &&
        (run.status === "succeeded" || run.status === "failed") &&
        latest.lastRunStatus !== run.status &&
        !pendingHandoffStarts.has(run.id) &&
        !reportedRuns.has(run.id) &&
        !waitingForCheckin &&
        !autoRecovering
      ) {
        const at = saved.updatedAt;
        const assignedBot = options.bots.get(run.userId, saved.botId);
        const resolved = ensureTaskTargetConversation(
          targetEnsurer,
          emit,
          run.userId,
          saved,
          at,
        );
        const targetConv = resolved?.conversation ?? null;
        if (targetConv && targetConv.id !== saved.conversationId) {
          const finalMsg = options.messages.finalForRun(
            run.userId,
            saved.conversationId,
            run.id,
          );
          const reportText = formatTaskReport({
            title: saved.title,
            state: saved.state,
            status: run.status,
            botName: assignedBot?.name,
            includeBotName: saved.botId !== targetConv.botId,
            answerText: finalMsg?.text,
            errorMessage: run.error?.message,
          });
          const reportMsg = options.messages.create(run.userId, {
            id: newId("message"),
            conversationId: targetConv.id,
            role: "assistant",
            text: reportText,
            final: true,
            runId: run.id,
            ...(finalMsg?.attachments && finalMsg.attachments.length > 0
              ? { attachments: finalMsg.attachments }
              : {}),
            createdAt: at,
          });
          emit(run.userId, {
            type: "message.created",
            data: { message: reportMsg },
          });
          const touched = options.conversations.update(
            run.userId,
            targetConv.id,
            { updatedAt: at },
          );
          if (touched) {
            emit(run.userId, {
              type: "conversation.updated",
              data: { conversation: touched },
            });
          }
          reportedRunId = run.id;
        }
      }
    });
    if (reportedRunId !== undefined) rememberReported(reportedRunId);
  };

  const onRunEvent = (event: RunLifecycleEvent): void => {
    try {
      processRunEvent(event);
    } finally {
      if (event.type === "run.finished") {
        keepOpenRuns.delete(event.data.run.id);
        checkinRuns.delete(event.data.run.id);
      }
    }
  };

  /**
   * Resets any active crash-loop backoff streak once the task's current run (or a direct
   * child subagent run) completes a tool call (not `cancelled` or `denied`) after surviving
   * at least `restartProgressMinRuntimeMs`, provided the streak is not from `stall_timeout`.
   */
  const onTraceStep = (step: TraceStep): void => {
    if (
      closed ||
      step.kind !== "tool_result" ||
      step.status === "cancelled" ||
      step.status === "denied"
    ) {
      return;
    }
    const current = repo.getByConversation(step.userId, step.conversationId);
    if (
      current?.state !== "working" ||
      (current.stallRecoveries ?? 0) === 0 ||
      current.lastRunId === undefined
    ) {
      return;
    }
    const currentRun = options.runs?.get(step.userId, current.lastRunId);
    if (!currentRun) {
      return;
    }
    if (
      step.runId !== current.lastRunId &&
      options.runs?.get(step.userId, step.runId)?.parentRunId !==
        current.lastRunId
    ) {
      return;
    }
    if (now() - currentRun.startedAt < restartProgressMinRuntimeMs) {
      return;
    }
    if (
      repo.previousTopLevelRunErrorCode(
        step.userId,
        current.conversationId,
        current.lastRunId,
      ) === "stall_timeout"
    ) {
      return;
    }
    options.stream.commit((emit) => {
      const latest = repo.get(step.userId, current.id);
      if (
        latest?.state !== "working" ||
        (latest.stallRecoveries ?? 0) === 0 ||
        latest.lastRunId !== current.lastRunId
      ) {
        return;
      }
      const next: Task = {
        ...latest,
        updatedAt: now(),
      };
      delete next.stallRecoveries;
      const saved = repo.update(step.userId, next);
      if (saved) {
        emit(step.userId, { type: "task.updated", data: { task: saved } });
      }
    });
  };

  /**
   * Clean Hub shutdown hook: clears crash-loop backoff (`stallRecoveries`) on all working
   * tasks (except those currently in a `stall_timeout` recovery streak) while leaving any
   * armed `checkinAt` / `checkinPrompt` untouched. Kept separate from `close()` so test
   * crashes calling `close()` preserve crash streaks.
   */
  const onCleanShutdown = (): void => {
    if (closed) return;
    const tasksWithStreak = repo.workingWithStallRecoveries();
    if (tasksWithStreak.length === 0) return;
    options.stream.commit((emit) => {
      for (const task of tasksWithStreak) {
        const latest = repo.get(task.userId, task.id);
        if (
          latest?.state !== "working" ||
          (latest.stallRecoveries ?? 0) === 0
        ) {
          continue;
        }
        if (latest.lastRunId !== undefined && options.runs) {
          const lastRun = options.runs.get(latest.userId, latest.lastRunId);
          if (
            lastRun?.status === "failed" &&
            lastRun.error?.code === "stall_timeout"
          ) {
            continue;
          }
        }
        const next: Task = {
          ...latest,
        };
        delete next.stallRecoveries;
        const saved = repo.update(latest.userId, next);
        if (saved) {
          emit(latest.userId, { type: "task.updated", data: { task: saved } });
        }
      }
    });
  };

  const interactiveTaskConversation = (
    userId: UserId,
    event: Event | EventInput,
  ): ConversationId | undefined => {
    switch (event.type) {
      case "approval.requested": {
        const a = event.data.approval;
        if (
          a.status !== "pending" ||
          a.userId !== userId ||
          (a.deciderId !== undefined && a.deciderId !== a.userId)
        ) {
          return undefined;
        }
        return a.conversationId;
      }
      case "secret.requested": {
        const r = event.data.request;
        if (r.status !== "pending" || r.userId !== userId) {
          return undefined;
        }
        return r.conversationId;
      }
      case "browser.help": {
        const h = event.data.help;
        if (h.status !== "waiting" || h.userId !== userId) {
          return undefined;
        }
        return h.conversationId;
      }
      case "desktop.help": {
        const h = event.data.help;
        if (h.status !== "waiting" || h.userId !== userId) {
          return undefined;
        }
        return h.conversationId;
      }
      case "secret.quarantined": {
        const q = event.data.quarantine;
        if (q.status !== "pending" || q.userId !== userId) {
          return undefined;
        }
        let runId: string | undefined = q.runId;
        if (runId === undefined) {
          runId =
            options.db
              .query<{ run_id: string | null }, [string, string]>(
                "SELECT run_id FROM secret_quarantines WHERE id = ? AND user_id = ?",
              )
              .get(q.id, userId)?.run_id ?? undefined;
        }
        const run = runId
          ? options.runs?.get(userId, runId as RunId)
          : undefined;
        return run?.conversationId;
      }
      default:
        return undefined;
    }
  };

  /**
   * Ensures the target bot chat exists and touches its `updatedAt` when a background
   * task emits a pending interactive card so it surfaces promptly in the client list.
   */
  const onInteractiveEvent = (
    userId: UserId,
    event: Event | EventInput,
  ): Conversation | null => {
    if (closed || !isFeatureEnabled()) return null;
    const taskConvId = interactiveTaskConversation(userId, event);
    if (!taskConvId) return null;
    const task = repo.getByConversation(userId, taskConvId);
    if (!task) return null;

    return options.stream.commit((emit) => {
      const latest = repo.get(userId, task.id);
      if (!latest) return null;
      const at = now();
      const resolved = ensureTaskTargetConversation(
        targetEnsurer,
        emit,
        userId,
        latest,
        at,
      );
      if (!resolved) return null;
      if (!resolved.created) {
        const touched = options.conversations.update(
          userId,
          resolved.conversation.id,
          { updatedAt: Math.max(at, resolved.conversation.updatedAt) },
        );
        if (touched) {
          emit(userId, {
            type: "conversation.updated",
            data: { conversation: touched },
          });
          return touched;
        }
      }
      return resolved.conversation;
    });
  };

  const conversationBusy = (task: Task): boolean =>
    (options.hasActiveRun?.(task.conversationId) ?? false) ||
    repo.hasPendingInteractive(task.userId, task.conversationId);

  /** The task's user is enabled and its bot is live, so a recovery may run at all. */
  const canResume = (task: Task): boolean => {
    const user = options.users.get(task.userId);
    if (!user || user.disabled) return false;
    const bot = options.bots.get(task.userId, task.botId);
    return !!bot && bot.archivedAt === undefined;
  };

  const handoffPendingTasks = (): Set<TaskId> => {
    const ids = new Set<TaskId>();
    for (const entry of pendingHandoffStarts.values()) ids.add(entry.taskId);
    return ids;
  };

  /**
   * Points a task whose last run the Hub just ended (`ended`) at that run's terminal status.
   * Leaves `updatedAt` alone, so recovery still takes the oldest task first. When the run
   * ended as an explicit Stop (`cancelled` without `hub_restart`), also clears any armed
   * check-in so Stop is never undone by an old check-in.
   */
  const syncEndedRun = (emit: Emit, ended: Run): void => {
    const task = repo.getByConversation(ended.userId, ended.conversationId);
    if (!task || task.lastRunId !== ended.id) {
      return;
    }
    const clearCheckin =
      ended.status === "cancelled" &&
      ended.error?.code !== HUB_RESTART_ERROR_CODE &&
      (task.checkinAt !== undefined || task.checkinPrompt !== undefined);
    if (task.lastRunStatus === ended.status && !clearCheckin) {
      return;
    }
    const next: Task = {
      ...task,
      lastRunStatus: ended.status,
    };
    if (clearCheckin) {
      clearCheckinFields(next, false);
    }
    const saved = repo.update(ended.userId, next);
    if (saved) {
      emit(ended.userId, { type: "task.updated", data: { task: saved } });
    }
  };

  /**
   * Startup only: ends every unfinished run the last process left behind (a crash, an OOM
   * kill), except those in a conversation with a run going now or a person being asked,
   * as `cancelled` with `HUB_RESTART_ERROR` (or clean `cancelled` with no error if the run
   * recorded explicit `user_stopped` intent). Returns the set of run ids it ended.
   */
  const sweepOrphanedRuns = (at: number): ReadonlySet<RunId> => {
    const runs = options.runs;
    if (!runs?.abortOrphaned) return new Set();
    const abort = runs.abortOrphaned;
    inOrphanSweep = true;
    try {
      return options.stream.commit((emit) => {
        const ended = abort(
          at,
          HUB_RESTART_ERROR,
          (run) =>
            !(options.hasActiveRun?.(run.conversationId) ?? false) &&
            !repo.hasPendingInteractive(run.userId, run.conversationId),
          USER_STOPPED_ERROR_CODE,
        );
        const swept = new Set<RunId>();
        for (const run of ended) {
          swept.add(run.id);
          emit(run.userId, { type: "run.finished", data: { run } });
          syncEndedRun(emit, run);
        }
        return swept;
      });
    } finally {
      inOrphanSweep = false;
    }
  };

  /**
   * Returns true if pre-upgrade Hub code already paused this task and posted a
   * `"**Task paused..."` notice in its target chat for `task.lastRunId`, so upgraded boot
   * recovery does not unexpectedly fire old paused tasks.
   */
  const hasLegacyPauseNotice = (task: Task): boolean => {
    if (task.lastRunId === undefined) return false;
    const target = resolveTaskTargetConversation(
      targetEnsurer,
      task.userId,
      task,
    );
    if (!target || target.id === task.conversationId) return false;
    const notice = options.messages.finalForRun(
      task.userId,
      target.id,
      task.lastRunId,
    );
    return Boolean(notice?.text.startsWith("**Task paused"));
  };

  /**
   * Resumes a working task whose last run a Hub restart or orphan crash interrupted by
   * scheduling a durable `RESTART_RECOVERY_PROMPT` check-in. Never permanently pauses the
   * task and never touches `checkinCount`. Clean restarts resume with `0ms` backoff and
   * clear `stallRecoveries`; rapid zero-progress crashes apply gentle bounded backoff
   * (`30s -> 2m -> 5m` cap) that resets on sustained tool-call progress, turn success,
   * non-rapid crashes, or clean Hub shutdown.
   */
  const applyRestartRecovery = (
    task: Task,
    at: number,
    baseDelayMs: number,
    slot: number,
    { wasCrashOrOrphan }: { wasCrashOrOrphan: boolean },
  ): "scheduled" | "skipped" => {
    // Assigned inside the commit callback, so TypeScript can't follow it.
    let outcome = "skipped" as "scheduled" | "skipped";
    let scheduledAt = 0;
    let appliedBackoffMs = 0;
    options.stream.commit((emit) => {
      const cur = repo.get(task.userId, task.id);
      if (
        cur?.state !== "working" ||
        cur.scheduledAt !== undefined ||
        cur.checkinAt !== undefined ||
        cur.lastRunId !== task.lastRunId ||
        hasLegacyPauseNotice(cur)
      ) {
        return;
      }
      let backoffMs = 0;
      const next: Task = {
        ...cur,
        lastRunStatus: "cancelled",
        checkinPrompt: RESTART_RECOVERY_PROMPT,
        updatedAt: at,
      };
      if (!wasCrashOrOrphan) {
        delete next.stallRecoveries;
      } else {
        const lastRun =
          cur.lastRunId !== undefined && options.runs
            ? options.runs.get(cur.userId, cur.lastRunId)
            : null;
        const runDurationMs =
          lastRun !== null && lastRun !== undefined
            ? (lastRun.finishedAt ?? at) - lastRun.startedAt
            : 0;
        const madeProgress =
          cur.lastRunId !== undefined &&
          runDurationMs >= restartProgressMinRuntimeMs &&
          repo.hasCompletedToolCall(cur.userId, cur.lastRunId);
        const notRapid =
          lastRun !== null &&
          lastRun !== undefined &&
          at - lastRun.startedAt >= restartRapidWindowMs;
        const prevErrorCode =
          cur.lastRunId !== undefined
            ? repo.previousTopLevelRunErrorCode(
                cur.userId,
                cur.conversationId,
                cur.lastRunId,
              )
            : null;
        const prevCrashStreak =
          prevErrorCode === "stall_timeout" ? 0 : (cur.stallRecoveries ?? 0);
        const crashStreak = madeProgress || notRapid ? 1 : prevCrashStreak + 1;
        backoffMs = restartCrashBackoffMs(crashStreak, crashBackoffStepsMs);
        next.stallRecoveries = crashStreak;
      }
      const checkinAt = at + baseDelayMs + slot * startupStaggerMs + backoffMs;
      next.checkinAt = checkinAt;
      const saved = repo.update(cur.userId, next);
      if (saved) {
        emit(cur.userId, { type: "task.updated", data: { task: saved } });
        outcome = "scheduled";
        scheduledAt = checkinAt;
        appliedBackoffMs = backoffMs;
      }
    });
    if (outcome === "scheduled") {
      options.logger?.info("resuming a task a Hub restart interrupted", {
        taskId: task.id,
        runId: task.lastRunId,
        checkinAt: scheduledAt,
        backoffMs: appliedBackoffMs,
      });
    }
    return outcome;
  };

  /** Whether `task`'s last run is a stored run a Hub restart cancelled. */
  const lastRunInterruptedByRestart = (task: Task): boolean => {
    if (task.lastRunId === undefined || !options.runs) return false;
    const run = options.runs.get(task.userId, task.lastRunId);
    return (
      run?.status === "cancelled" && run.error?.code === HUB_RESTART_ERROR_CODE
    );
  };

  /**
   * At startup: ends runs the last process left unfinished, then schedules a staggered
   * recovery check-in for every working task a Hub restart interrupted. A task a person or
   * bot stopped, one kept open after success, a failure, a task waiting on a person, and
   * any task with a schedule or check-in of its own are left alone.
   */
  const recoverInterruptedTasks = (): {
    sweptRuns: number;
    scheduled: number;
    paused: number;
  } => {
    const result = { sweptRuns: 0, scheduled: 0, paused: 0 };
    if (closed || !isFeatureEnabled()) return result;
    const at = now();
    let sweptRunIds: ReadonlySet<RunId> = new Set();
    if (!orphanRunSweepDone) {
      orphanRunSweepDone = true;
      sweptRunIds = sweepOrphanedRuns(at);
      result.sweptRuns = sweptRunIds.size;
    }
    // Reconcile any working task (including ones with an armed checkinAt) whose last run
    // already committed a terminal status right before a crash (before `onRunEvent` ran),
    // so `dueCheckins` and restart recovery see the accurate terminal status immediately.
    if (options.runs) {
      const staleTasks = repo.workingWithUnfinishedStatus();
      if (staleTasks.length > 0) {
        options.stream.commit((emit) => {
          for (const task of staleTasks) {
            if (task.lastRunId === undefined) continue;
            const run = options.runs?.get(task.userId, task.lastRunId);
            if (run && TERMINAL.has(run.status)) {
              syncEndedRun(emit, run);
            }
          }
        });
      }
    }
    const handoffTasks = handoffPendingTasks();
    let slot = 0;
    for (const task of repo.workingUnscheduled()) {
      if (
        task.lastRunStatus !== "cancelled" ||
        firing.has(task.id) ||
        handoffTasks.has(task.id) ||
        !canResume(task) ||
        conversationBusy(task) ||
        !lastRunInterruptedByRestart(task)
      ) {
        continue;
      }
      const wasCrashOrOrphan =
        task.lastRunId !== undefined && sweptRunIds.has(task.lastRunId);
      const outcome = applyRestartRecovery(task, at, startupBaseDelayMs, slot, {
        wasCrashOrOrphan,
      });
      if (outcome === "scheduled") {
        result.scheduled += 1;
        slot += 1;
      }
    }
    if (result.sweptRuns > 0 || result.scheduled > 0) {
      options.logger?.info("recovered tasks after a Hub restart", result);
    }
    return result;
  };

  /**
   * Stall prevention while the Hub runs: a working task with no schedule, no check-in, no
   * run going and nobody being asked, untouched for `orphanGraceMs`, whose last run is
   * still marked unfinished (its run was lost) or was cancelled by a Hub restart, gets
   * resumed via `applyRestartRecovery`. Stopped, kept-open and failed tasks are skipped.
   */
  const sweepOrphanedWorkingTasks = (at: number): number => {
    const hasActiveRun = options.hasActiveRun;
    const runs = options.runs;
    if (!hasActiveRun || !runs) return 0;
    const cutoff = at - orphanGraceMs;
    const handoffTasks = handoffPendingTasks();
    let slot = 0;
    for (const task of repo.workingUnscheduled()) {
      if (
        task.updatedAt > cutoff ||
        task.lastRunId === undefined ||
        firing.has(task.id) ||
        handoffTasks.has(task.id) ||
        hasActiveRun(task.conversationId) ||
        repo.hasPendingInteractive(task.userId, task.conversationId) ||
        !canResume(task)
      ) {
        continue;
      }
      const lastRunId = task.lastRunId;
      let wasCrashOrOrphan = false;
      if (
        task.lastRunStatus === "queued" ||
        task.lastRunStatus === "running" ||
        task.lastRunStatus === "awaiting_approval"
      ) {
        const run = runs.get(task.userId, lastRunId);
        if (run && TERMINAL.has(run.status)) {
          if (
            !(
              run.status === "cancelled" &&
              run.error?.code === HUB_RESTART_ERROR_CODE
            )
          ) {
            // The run ended and its event was missed: record the outcome, nothing more.
            options.stream.commit((emit) => syncEndedRun(emit, run));
            continue;
          }
        } else if (run) {
          const update = runs.update;
          if (!update) continue;
          const wasUserStopped = run.error?.code === USER_STOPPED_ERROR_CODE;
          inOrphanSweep = true;
          try {
            options.stream.commit((emit) => {
              const ended = update(task.userId, lastRunId, {
                status: "cancelled",
                error: wasUserStopped ? null : HUB_RESTART_ERROR,
                finishedAt: at,
                waiting: null,
              });
              if (!ended) return;
              emit(task.userId, { type: "run.finished", data: { run: ended } });
              syncEndedRun(emit, ended);
            });
          } finally {
            inOrphanSweep = false;
          }
          if (wasUserStopped) continue;
          wasCrashOrOrphan = true;
          options.logger?.warn("ended an orphaned task run with no live turn", {
            taskId: task.id,
            runId: lastRunId,
          });
        } else {
          wasCrashOrOrphan = true;
        }
      } else if (
        task.lastRunStatus !== "cancelled" ||
        !lastRunInterruptedByRestart(task)
      ) {
        continue;
      }
      const outcome = applyRestartRecovery(task, at, 0, slot, {
        wasCrashOrOrphan,
      });
      if (outcome === "scheduled") slot += 1;
    }
    return slot;
  };

  const tick = (): void => {
    if (closed || !isFeatureEnabled()) return;
    const at = now();
    for (const task of repo.dueScheduled(at)) {
      if (firing.has(task.id)) continue;
      const user = options.users.get(task.userId);
      if (!user || user.disabled) continue;
      const bot = options.bots.get(task.userId, task.botId);
      if (!bot || bot.archivedAt !== undefined) continue;
      firing.add(task.id);
      const p = startTaskRun(task.userId, task, task.prompt, undefined, true, {
        kind: "scheduled",
      })
        .then(() => undefined)
        .finally(() => {
          firing.delete(task.id);
        });
      track(p);
    }
    try {
      sweepOrphanedWorkingTasks(at);
    } catch (err) {
      options.logger?.warn("orphaned task sweep failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
    let checkinsDispatched = 0;
    for (const task of repo.dueCheckins(at)) {
      // Bounded per tick: the rest go on the next tick, so a burst of recoveries can't
      // start every task at once.
      if (checkinsDispatched >= MAX_CHECKINS_PER_TICK) break;
      if (firing.has(task.id)) continue;
      if (repo.hasPendingInteractive(task.userId, task.conversationId))
        continue;
      const user = options.users.get(task.userId);
      if (!user || user.disabled) continue;
      const bot = options.bots.get(task.userId, task.botId);
      if (!bot || bot.archivedAt !== undefined) continue;
      let dispatchPrompt: string | undefined;
      let checkinNote: string | undefined;
      let isRestartRecovery = false;
      const updatedTask = options.stream.commit((emit) => {
        const cur = repo.get(task.userId, task.id);
        if (!cur) return null;
        if (
          cur.state !== "working" ||
          cur.checkinAt === undefined ||
          cur.checkinAt > at ||
          cur.lastRunStatus === "queued" ||
          cur.lastRunStatus === "running" ||
          cur.lastRunStatus === "awaiting_approval" ||
          repo.hasPendingInteractive(task.userId, cur.conversationId)
        ) {
          return null;
        }
        isRestartRecovery = cur.checkinPrompt === RESTART_RECOVERY_PROMPT;
        const next: Task = {
          ...cur,
          updatedAt: at,
        };
        if (isRestartRecovery) {
          checkinNote = RESTART_RECOVERY_PROMPT;
          dispatchPrompt = RESTART_RECOVERY_PROMPT;
        } else {
          const nextCount = (cur.checkinCount ?? 0) + 1;
          checkinNote = cur.checkinPrompt;
          dispatchPrompt = formatCheckinPrompt(nextCount, cur.checkinPrompt);
          next.checkinCount = nextCount;
        }
        delete next.checkinAt;
        delete next.checkinPrompt;
        const saved = repo.update(task.userId, next);
        if (saved) {
          emit(task.userId, { type: "task.updated", data: { task: saved } });
        }
        return saved;
      });
      if (!updatedTask || dispatchPrompt === undefined) continue;
      checkinsDispatched += 1;
      firing.add(task.id);
      pendingCheckinStarts.set(task.id, {
        ...(checkinNote !== undefined ? { note: checkinNote } : {}),
        ...(isRestartRecovery ? { isRestartRecovery: true } : {}),
      });
      const p = startTaskRun(
        task.userId,
        updatedTask,
        dispatchPrompt,
        undefined,
        false,
        isRestartRecovery
          ? { kind: "restart_recovery" }
          : { kind: "checkin", note: checkinNote },
      )
        .then(() => undefined)
        .finally(() => {
          firing.delete(task.id);
        });
      track(p);
    }
  };

  const pruneSettled = (): Task[] => {
    if (closed || !isFeatureEnabled()) return [];
    const cutoff = now() - SETTLED_TASK_TTL_MS;
    const pruned: Task[] = [];
    const attempted = new Set<TaskId>();
    const pendingHandoffTasks = new Set<TaskId>();
    for (const entry of pendingHandoffStarts.values()) {
      pendingHandoffTasks.add(entry.taskId);
    }
    try {
      while (!closed && isFeatureEnabled()) {
        const batch = repo.expiredSettled(cutoff, PRUNE_BATCH_SIZE);
        if (batch.length === 0) break;
        let deletedInBatch = 0;
        for (const task of batch) {
          if (closed || !isFeatureEnabled()) break;
          if (
            attempted.has(task.id) ||
            firing.has(task.id) ||
            pendingHandoffTasks.has(task.id)
          ) {
            continue;
          }
          attempted.add(task.id);
          try {
            if (removeTask(task)) {
              pruned.push(task);
              deletedInBatch += 1;
            }
          } catch (err) {
            options.logger?.warn("failed to prune settled task", {
              taskId: task.id,
              error: err instanceof Error ? err.name : "unknown",
            });
          }
        }
        if (deletedInBatch === 0 || batch.length < PRUNE_BATCH_SIZE) break;
      }
    } catch (err) {
      options.logger?.warn("settled task prune sweep failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
    return pruned;
  };

  const start = (): void => {
    if (timer || pruneTimer || closed || !isFeatureEnabled()) return;
    timer = setInterval(tick, TASK_TICK_MS);
    timer.unref?.();
    pruneTimer = setInterval(pruneSettled, settledSweepMs);
    pruneTimer.unref?.();
    try {
      recoverInterruptedTasks();
    } catch (err) {
      options.logger?.warn("task recovery after a Hub restart failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
    tick();
    pruneSettled();
  };

  const stop = (): void => {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (pruneTimer) clearInterval(pruneTimer);
    pruneTimer = undefined;
  };

  const close = (): Promise<void> => {
    closed = true;
    stop();
    for (const handle of pendingTimers.values()) clearTimeout(handle);
    pendingTimers.clear();
    keepOpenRuns.clear();
    pendingCheckinStarts.clear();
    checkinRuns.clear();
    checkinTransientRetries.clear();
    scheduledBusyRetries.clear();
    checkinBusyRetries.clear();
    return Promise.allSettled([...pending]).then(() => undefined);
  };

  const beforeBotDelete = (botId: BotId): void => {
    for (const task of repo.listByBot(botId)) {
      stopTaskWork(task);
    }
  };

  const userActor: TaskAuthor = { kind: "user" };

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "task.list": (conn, params) => ({
          tasks: listTasks(conn.identity.userId, userActor, params),
        }),
        "task.get": (conn, params) => ({
          task: getTask(conn.identity.userId, userActor, params.taskId),
        }),
        "task.create": async (conn, params) => ({
          task: await createTask(conn.identity.userId, userActor, params),
        }),
        "task.update": (conn, params) => ({
          task: updateTask(conn.identity.userId, userActor, params),
        }),
        "task.handoff": async (conn, params) => ({
          task: await handoffTask(conn.identity.userId, userActor, params),
        }),
        "task.run": async (conn, params) => ({
          task: await runTaskNow(conn.identity.userId, userActor, params),
        }),
        "task.delete": (conn, params) =>
          deleteTask(conn.identity.userId, userActor, params.taskId),
      },
    },
  };

  return {
    repo,
    handler,
    listTasks,
    getTask,
    createTask,
    updateTask,
    updateTaskWithResult,
    cancelTask,
    handoffTask,
    runTaskNow,
    scheduleCheckin,
    captureRuntimeTimer,
    hasPendingCheckin,
    deleteTask,
    onRunEvent,
    onTraceStep,
    onInteractiveEvent,
    onRunSettled,
    onCleanShutdown,
    tick,
    recoverInterruptedTasks,
    pruneSettled,
    start,
    stop,
    close,
    beforeBotDelete,
    getByConversation: (userId: UserId, conversationId: ConversationId) =>
      repo.getByConversation(userId, conversationId),
    listBotsForUser: (userId: UserId) => options.bots.list(userId),
    canSwarm,
  };
}

export { createProjectService as createTaskService };
export type ProjectService = ReturnType<typeof createProjectService>;
export type TaskService = ProjectService;

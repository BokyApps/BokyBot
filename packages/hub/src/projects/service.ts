import type { Database } from "bun:sqlite";
import {
  type Bot,
  BotBrain,
  type BotId,
  type BrainView,
  brainId,
  type Conversation,
  type ConversationId,
  type DeviceId,
  ErrorCode,
  type Event,
  LIMITS,
  MAX_COORDINATOR_CHECKINS,
  MAX_TASK_BACKUP_ERROR_RETRIES,
  MAX_TASK_CHECKINS,
  MAX_TASK_ERROR_RECOVERIES,
  MAX_TASK_PRIMARY_ERROR_RETRIES,
  MAX_TASK_STALL_RECOVERIES,
  type ManagedRuntimeId,
  newId,
  normalizeBrain,
  type ProviderId,
  RpcError,
  type Run,
  type RunId,
  TASK_CHECKIN_DEFAULT_SECONDS,
  TASK_CHECKIN_MAX_SECONDS,
  TASK_CHECKIN_MIN_SECONDS,
  TASK_NOTE_MAX,
  TASK_TITLE_MAX,
  TASK_WATCH_MAX_WAIT_DEFAULT_SECONDS,
  TASKS_MAX,
  Task,
  type TaskAuthor,
  type TaskCheckinWatchInput,
  type TaskCheckinWatchState,
  type TaskCheckinWatchStoredSpec,
  type TaskId,
  TaskLane,
  TaskOutcome,
  type TaskState,
  Timestamp,
  type TraceStep,
  TrustSource,
  taskBrainModelRejectionReason,
  taskProse,
  type Usage,
  type UserId,
} from "@bokybot/protocol";
import {
  applyBrainOverride,
  BACKUP_FAILOVER_DELAY_MS,
  BACKUP_RETRY_DELAY_MS,
  brainDisplayLabel,
  buildRecoveryContinuationPrompt,
  classifyRunError,
  detectRunBloatSignals,
  ERROR_RECOVERY_BACKOFF_MS,
  effectivePrimaryBrain,
  isAutoRecoveryPrompt,
  isQuotaError,
  isSessionResetRecoveryPrompt,
  recoveryBackoffMs,
  sameBotBrain,
} from "../agent/error-recovery.ts";
import type { PriceTable } from "../agent/prices.ts";
import {
  createQuotaNoticePoster,
  type QuotaNoticeKind,
  type QuotaNoticePoster,
  type RuntimeLimitUntilFn,
} from "../agent/quota-notice.ts";
import {
  HUB_RESTART_ERROR,
  HUB_RESTART_ERROR_CODE,
  USER_STOPPED_ERROR_CODE,
} from "../agent/runs/shared.ts";
import type { AgentLoop, RunOrigin, SendParams } from "../agent/runs/types.ts";
import type { Approvals } from "../approvals/service.ts";
import { classifyShellCommand } from "../approvals/shell-risk.ts";
import { effectiveBrainId } from "../bots/brain.ts";
import { turnedOff } from "../features.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { ANTIGRAVITY_AUTH_TRANSIENT } from "../runtimes/antigravity.ts";
import type { BotsRepo } from "../storage/bots.ts";
import type { ConversationsRepo } from "../storage/conversations.ts";
import type { MessagesRepo } from "../storage/messages.ts";
import type {
  PermissionGrantsRepo,
  RemovedRepoGrant,
} from "../storage/permission-grants.ts";
import type { Storage } from "../storage/repos.ts";
import type { RuntimeSessionsRepo } from "../storage/runtime-sessions.ts";
import type { UsersRepo } from "../storage/users.ts";
import type { Clock } from "../storage/util.ts";
import type { Emit, EventInput, EventStream } from "../stream/event-stream.ts";
import type { TodoItem } from "../tools/todo.ts";
import {
  computeTaskAgentSummary,
  type TaskAgentRunInfo,
  TaskAgentTracker,
  type TaskChildInfo,
  taskAgentSummarySignature,
} from "./agents.ts";
import {
  evaluateTaskBrainGuardrail,
  formatTaskBrainsToolPayload,
  resolvePrimaryBrainForGuardrail,
  resolveTaskBrainOverride,
  type TaskBrainGuardrailDecision,
  type TaskBrainOverrideInput,
} from "./brain-override.ts";
import {
  type BrowserHelpLookup,
  type DesktopHelpLookup,
  inspectTaskSnapshot,
  type TaskInspection,
  type TaskListSummary,
} from "./inspect.ts";
import { checkPostMergeIntegration } from "./post-merge-guard.ts";
import {
  computeTaskProgress,
  describeApprovalWaitingDetail,
  describePersonWaitingDetail,
  formatTaskProgressTag,
  mapInspectLiveStateToProgress,
  TaskProgressTracker,
} from "./progress.ts";
import {
  type ActiveSlotCounts,
  canLaneStart,
  classifyTaskLane,
  computeLaneCaps,
  createActiveSlotCounts,
  effectiveTaskLane,
  pickNextDispatchable,
  queuePositions,
  queueRetryBackoffMs,
  recordActiveLane,
  resolveMaxConcurrentTasks,
  TASK_QUEUE_AGING_STEP_MS,
} from "./queue.ts";
import { checkTaskReadability } from "./readability-guard.ts";
import { type QueuedTaskKind, type QueuedTaskMeta, tasksRepo } from "./repo.ts";
import { validateSafeRegex } from "./safe-regex.ts";
import {
  ensureTaskTargetConversation,
  resolveTaskTargetConversation,
  type TaskTargetEnsurer,
} from "./target-chat.ts";
import {
  buildT3NudgeCommand,
  buildT3ShowCommand,
  evaluateCommandWatchPoll,
  evaluateT3WatchPoll,
  evaluateTasksWatch,
  formatWatchWakeupPrompt,
  MAX_CONCURRENT_WATCH_PROBES,
  MAX_WATCH_POLLS,
  MAX_WATCH_PROBE_ERRORS,
  parseT3ThreadShowOutput,
  WATCH_NUDGE_VERIFY_DELAY_MS,
  WATCH_PROBE_TIMEOUT_MS,
  type WatchCommandOutput,
  type WatchedChildTaskSnapshot,
  type WatchWakeReason,
} from "./watch.ts";

export const TASK_TICK_MS = 15_000;
export const STALL_RECOVERY_DELAY_MS = 15_000;
export const STALL_RECOVERY_PROMPT =
  "[BokyBot stall recovery] The previous turn stalled with no runtime activity. Check current state, continue with a different approach, call task_checkin if waiting on a background job, or call task_settle when done.";
export const CHECKIN_TRANSIENT_RETRY_DELAY_MS = 120_000;
export const MAX_CHECKIN_TRANSIENT_RETRIES = 2;
export const CHECKIN_TRANSIENT_RETRY_PROMPT =
  "[BokyBot check-in retry] The previous check-in could not start a runtime session due to a temporary runtime error. Check current state, continue if ready, call task_checkin if still waiting on a background job, or call task_settle when done.";
export const STARTUP_RECOVERY_BASE_DELAY_MS = 10_000;
export const STARTUP_RECOVERY_STAGGER_MS = 8_000;
export const RESTART_CRASH_BACKOFF_MS = [30_000, 120_000, 300_000] as const;
export const RESTART_RAPID_WINDOW_MS = 15 * 60_000;
export const RESTART_PROGRESS_MIN_RUNTIME_MS = 60_000;
export const MAX_CHECKINS_PER_TICK = 3;
export const ORPHAN_TASK_GRACE_MS = 60_000;
export const RESTART_RECOVERY_PROMPT =
  "[BokyBot restart recovery] The Hub restarted while this background task was running. Check current state and workspace progress first so you do not duplicate completed work, continue from where you left off, call task_checkin if waiting on a background job, or call task_settle when done.";
export const SETTLED_TASK_TTL_MS = 180 * 24 * 60 * 60 * 1000;
export const SETTLED_TASK_SWEEP_MS = 60 * 60 * 1000;
export const TASK_DISPATCH_RETRY_BASE_MS = 30_000;
export const TASK_DISPATCH_RETRY_MAX_MS = 15 * 60_000;
export const MAX_TASK_DISPATCH_RETRIES = 8;

const PRUNE_BATCH_SIZE = 50;
const TERMINAL = new Set<Run["status"]>(["succeeded", "failed", "cancelled"]);
const isActiveStatus = (s: Task["lastRunStatus"]) =>
  s === "queued" || s === "running" || s === "awaiting_approval";

export function restartCrashBackoffMs(
  streak: number,
  steps: readonly number[] = RESTART_CRASH_BACKOFF_MS,
): number {
  if (streak <= 1 || steps.length === 0) return 0;
  return steps[Math.min(streak - 2, steps.length - 1)] ?? 0;
}

export interface SwarmBrainStorage {
  modelPresets?: Pick<Storage["modelPresets"], "getUsable">;
  runtimeSettings?: Pick<
    Storage["runtimeSettings"],
    "allowSwarm" | "listAllowSwarm"
  >;
}

export function resolveBrainSwarm(
  storage: SwarmBrainStorage,
  bot: Bot,
): boolean {
  const id = effectiveBrainId(storage, bot.userId, bot);
  return id && storage.runtimeSettings
    ? storage.runtimeSettings.allowSwarm(id)
    : false;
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
  hasActiveRun?: (conversationId: ConversationId) => boolean;
  /** Hub-wide set of conversation IDs currently executing a background task run. */
  activeTaskConversations?: () => ReadonlySet<ConversationId>;
  /** Hub-wide maximum concurrent active background tasks across all bots (default 8). */
  maxConcurrentTasks?: number | undefined;
  /** Optional override for max concurrent `long` lane tasks. */
  maxLongTasks?: number | undefined;
  /** Optional override for dedicated `quick` fast-lane slots. */
  quickReserveSlots?: number | undefined;
  /** Optional override for queue aging interval in ms (default 60s). */
  queueAgingStepMs?: number | undefined;
  desktopHelp?: DesktopHelpLookup | undefined;
  browserHelp?: BrowserHelpLookup | undefined;
  stallThresholdMs?: number | undefined;
  toolStallThresholdMs?: number | undefined;
  startupRecoveryBaseDelayMs?: number | undefined;
  startupRecoveryStaggerMs?: number | undefined;
  orphanGraceMs?: number | undefined;
  restartCrashBackoffMs?: readonly number[] | undefined;
  restartRapidWindowMs?: number | undefined;
  restartProgressMinRuntimeMs?: number | undefined;
  /** Resolve an eligible Backup Brain (per-bot or Hub default) for automatic task failover. */
  resolveBackupBrain?: (
    userId: UserId,
    bot: Bot,
    currentBrain: BotBrain | undefined,
    triedBrains?: readonly BotBrain[],
  ) => BotBrain | null;
  /** Shared user-facing quota & failover chat notice poster (deduplicated per conversation + cooldown). */
  quotaNotice?: QuotaNoticePoster | undefined;
  /** Active rate-limit reset timestamp lookup for harness runtimes. */
  runtimeLimitUntil?: RuntimeLimitUntilFn | undefined;
  /** Optional test overrides for auto-recovery delays (ms). */
  errorRecoveryBackoffMs?: readonly number[] | undefined;
  backupFailoverDelayMs?: number | undefined;
  backupRetryDelayMs?: number | undefined;
  runtimeSessions: Pick<RuntimeSessionsRepo, "clear">;
  users: Pick<UsersRepo, "get">;
  runtimeSettings?: Pick<
    Storage["runtimeSettings"],
    "allowSwarm" | "listAllowSwarm"
  >;
  /** Operator-configured model prices used for downgrade vs upgrade classification. */
  prices?: PriceTable | undefined;
  modelPresets?: Pick<Storage["modelPresets"], "getUsable">;
  runtimeAccounts?:
    | (Pick<Storage["runtimeAccounts"], "list"> &
        Partial<Pick<Storage["runtimeAccounts"], "getForUser">>)
    | undefined;
  send: (
    userId: UserId,
    params: SendParams,
    origin?: RunOrigin,
  ) => ReturnType<AgentLoop["send"]>;
  stopConversation: AgentLoop["stopConversation"];
  cancelApprovalsForConversation?: Approvals["cancelForConversation"];
  permissionGrants?: Pick<
    PermissionGrantsRepo,
    "deleteForTask" | "deleteForTaskBot"
  >;
  onRemovedRepoGrants?: (removed: readonly RemovedRepoGrant[]) => void;
  isOwner: (userId: UserId) => boolean;
  /** Lists all configured Hub brains (harness + API) for `task_spawn` override resolution & `task_brains` discovery. */
  listBrains?: ((userId: UserId) => Promise<BrainView[]>) | undefined;
  /** Synchronous dispatch-time & creation-time validation for a concrete per-task `brainOverride`. */
  validateBrainOverride?:
    | ((
        userId: UserId,
        bot: Bot,
        brain: BotBrain,
      ) => { ok: true; brain: BotBrain } | { ok: false; error: string })
    | undefined;
  /** Resolves a safe display name for an API provider ID (never secrets/URLs). */
  resolveProviderName?:
    | ((userId: UserId, providerId: ProviderId) => string | undefined)
    | undefined;
  /** Returns whether a managed harness runtime is currently enabled in Settings. */
  runtimeEnabled?: ((runtimeId: ManagedRuntimeId) => boolean) | undefined;
  /** Resolves a bot's model preset into a concrete API brain for brain-kind checks. */
  resolvePresetBrain?: ((bot: Bot) => BotBrain | undefined) | undefined;
  /** Resolves and authorizes a target device handle/ID for a deterministic check-in watch. */
  resolveWatchDevice?:
    | ((
        userId: UserId,
        bot: Bot,
        deviceRef: string,
      ) =>
        | { ok: true; deviceId: DeviceId }
        | { ok: false; code: "invalid_params" | "forbidden"; message: string })
    | undefined;
  /** Runs a bounded deterministic watch probe or static nudge on a connected owned device (0 LLM tokens). */
  runWatchCommand?:
    | ((input: {
        userId: UserId;
        bot: Bot;
        deviceId: DeviceId;
        command: string;
        cwd?: string | undefined;
        risk: "read" | "write";
        timeoutMs: number;
      }) => Promise<WatchCommandOutput>)
    | undefined;
  /** Optional reconciled transcript/runtime usage lookup when ending an orphaned run after restart. */
  reconcileOrphanedRunUsage?:
    | ((run: Run, at: number) => Usage | undefined)
    | undefined;
  isFeatureEnabled?: () => boolean;
  settledTaskTtlMs?: number | (() => number) | undefined;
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
  lane?: TaskLane | undefined;
  brainOverride?: BotBrain | undefined;
}
export interface UpdateTaskInput {
  taskId: TaskId;
  title?: string | undefined;
  state?: TaskState | undefined;
  outcome?: TaskOutcome | undefined;
  scheduledAt?: number | null | undefined;
  lane?: TaskLane | undefined;
  /** Bot-only escape hatch for documented non-code tasks that ran a git merge without tests. */
  skipIntegrationCheck?: boolean | undefined;
  /** Bot-only escape hatch for documented generated/fixture exceptions to the readability guard. */
  skipReadabilityCheck?: boolean | undefined;
}
export interface CancelTaskResult {
  task: Task;
  cancelledRun: boolean;
  cancelledApprovals: number;
  cancelledCheckins: number;
  cancelledQueued?: boolean | undefined;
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
export interface SteerTaskInput {
  taskId: TaskId;
  message: string;
  restart?: boolean | undefined;
}
export interface SteerTaskCallerMeta {
  conversationId?: ConversationId | undefined;
  runId?: RunId | undefined;
  originDeviceId?: DeviceId | undefined;
  tainted?: boolean | undefined;
  taintSources?: readonly TrustSource[] | undefined;
}
export interface SteerTaskResult {
  task: Task;
  runId: RunId;
  delivery: "steer" | "started" | "restarted";
  cancelledRun: boolean;
  cancelledApprovals: number;
  cancelledCheckins: number;
}
export interface InspectTaskOptions {
  traceLimit?: number | undefined;
}
export interface ScheduleCheckinInput {
  taskId: TaskId;
  delayMs?: number | undefined;
  note?: string | undefined;
  watch?: TaskCheckinWatchInput | undefined;
  tainted?: boolean | undefined;
  taintSources?: readonly TrustSource[] | undefined;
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
  resetRuntimeSession?: true | undefined;
}
export interface HandoffCallerMeta {
  inTaskConversation?: boolean | undefined;
  runId?: RunId | undefined;
  originDeviceId?: DeviceId | undefined;
  tainted?: boolean | undefined;
  taintSources?: readonly TrustSource[] | undefined;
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

const isTransientDispatchError = (err: unknown) =>
  err instanceof RpcError &&
  (err.code === ErrorCode.Conflict || err.code === ErrorCode.RateLimited);
const dispatchRetryDelayMs = (attempt: number) =>
  Math.min(
    TASK_DISPATCH_RETRY_BASE_MS * 2 ** Math.min(attempt, 30),
    TASK_DISPATCH_RETRY_MAX_MS,
  );

function normalizeTrustSources(
  sources?: readonly string[] | undefined,
): TrustSource[] {
  if (!sources?.length) return [];
  const seen = new Set<TrustSource>();
  for (const s of sources) {
    const parsed = TrustSource.safeParse(s);
    if (parsed.success) seen.add(parsed.data);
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

const TRANSIENT_SESSION_OPEN_ERROR = /^[a-z0-9_-]+ did not start a session$/;
const isTransientSessionOpenError = (error: Run["error"]) => {
  if (error?.code !== "runtime_error") return false;
  const msg = error.message.trim();
  return (
    TRANSIENT_SESSION_OPEN_ERROR.test(msg) ||
    msg === ANTIGRAVITY_AUTH_TRANSIENT ||
    msg.startsWith("Antigravity authentication timed out")
  );
};

const SPOOFING_CHARS =
  /\p{Cf}|[\u{E0100}-\u{E01EF}]|[\uFE00-\uFE0D]|[\uFE0E\uFE0F]{2,}/gu;

function sanitizeSingleLine(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    out +=
      c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029
        ? " "
        : ch;
  }
  return out
    .replace(SPOOFING_CHARS, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
}

function titleFromPrompt(prompt: string): string {
  for (const raw of [prompt.split(/\r?\n/, 1)[0] ?? prompt, prompt]) {
    const c = sanitizeSingleLine(raw, TASK_TITLE_MAX);
    if (c && Task.shape.title.safeParse(c).success) return c;
  }
  return "New task";
}

const BLOCKED_REPLY_OPENER_RE =
  /^(?:(?:i(?:'m|\s+am)?\s+)?sorry[,.!:\s]+|unfortunately[,.!:\s]+)?(?:(?:this\s+)?task\s+(?:could\s+not|couldn't|cannot|can't)\s+be\s+(?:completed|finished|done)\b|(?:i\s+)?(?:could\s+not|couldn't|cannot|can't|was\s+not\s+able\s+to|wasn't\s+able\s+to|was\s+unable\s+to|am\s+unable\s+to|i'm\s+unable\s+to|unable\s+to)\s+(?:complete|finish|fulfill|carry\s+out|perform|execute|run|do\s+(?:this|that|the\s+task)|open|launch|start|install|deploy|update|access|reach|connect\s+to|proceed)\b)/i;

const BLOCKED_REPLY_RECOVERY_RE =
  /\b(?:worked\s+around|fixed\s+(?:it|the\s+issue|that)|resolved\s+(?:it|the\s+issue|that)|is\s+now\s+(?:working|running|fixed|ready|healthy|up)|now\s+works|all\s+\d+\s+\w*\s*passed|tests?\s+passed|succeeded\s+instead|completed\s+(?:it|the\s+task)\s+(?:instead|using|via))\b/i;

/**
 * Conservative fallback for auto-settled turns where the bot did not call
 * `task_settle` explicitly: only flags replies that open with an unmistakable
 * inability to carry out the request and contain no recovery/completion pivot.
 */
export function inferAutoSettledOutcome(
  answerText?: string,
): TaskOutcome | undefined {
  const trimmed = answerText?.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed
    .replace(/^[#>*\s_~`-]+/, "")
    .replace(/\u2019/g, "'");
  if (!BLOCKED_REPLY_OPENER_RE.test(normalized)) return undefined;
  if (BLOCKED_REPLY_RECOVERY_RE.test(normalized)) return undefined;
  return "not_completed";
}

function formatTaskReport(opts: {
  title: string;
  state: TaskState;
  outcome?: TaskOutcome | undefined;
  status: "succeeded" | "failed";
  botName?: string | undefined;
  includeBotName: boolean;
  answerText?: string | undefined;
  errorMessage?: string | undefined;
  backupBrainLabel?: string | undefined;
}): string {
  const label =
    opts.status === "failed"
      ? "Task failed"
      : opts.state === "settled"
        ? opts.outcome === "not_completed"
          ? "Task could not be completed"
          : "Task completed"
        : "Task update";
  const bot =
    opts.includeBotName && opts.botName
      ? sanitizeSingleLine(opts.botName, 80)
      : "";
  const header = `**${label}${bot ? ` (${bot})` : ""}:** ${sanitizeSingleLine(opts.title, 200) || "Background task"}`;
  const rawBody =
    opts.answerText?.trim() ||
    (opts.status === "failed"
      ? opts.errorMessage?.trim() || "The background task failed."
      : opts.state === "settled" && opts.outcome === "not_completed"
        ? "The background task could not be completed. Open the Tasks tab for full details."
        : "Finished. Open the Tasks tab for full details.");
  const backupNote =
    opts.backupBrainLabel && opts.status === "succeeded"
      ? `\n\n_Recovered automatically using backup brain: ${sanitizeSingleLine(opts.backupBrainLabel, 80)}._`
      : "";
  const body = `${rawBody}${backupNote}`;
  const combined = `${header}\n\n${body}`;
  return combined.length <= LIMITS.messageText
    ? combined
    : `${combined.slice(0, LIMITS.messageText - 1)}…`;
}

const formatCheckinPrompt = (
  attempt: number,
  note?: string,
  maxCheckins = MAX_TASK_CHECKINS,
) =>
  `[Check-in ${attempt}/${maxCheckins}] ${note?.trim() || "Check progress on this task and continue."}\nVerify current state briefly: continue if ready, call task_checkin if still waiting on a background job, or call task_settle and finish with a brief, plain-English summary of the outcome when complete.`;

function clearCheckinFields(task: Task, clearCounters = true): void {
  delete task.checkinAt;
  delete task.checkinPrompt;
  delete task.checkinWatch;
  if (clearCounters) {
    delete task.checkinCount;
    delete task.stallRecoveries;
    delete task.crashRecoveries;
    delete task.errorRecoveries;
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

const isHubRestart = (run: Pick<Run, "status" | "error"> | null | undefined) =>
  run?.status === "cancelled" && run.error?.code === HUB_RESTART_ERROR_CODE;

export function createProjectService(options: TaskServiceOptions) {
  const repo = tasksRepo(options.db);
  const now = options.now ?? Date.now;
  const isFeatureEnabled = options.isFeatureEnabled ?? (() => true);
  const settledSweepMs = options.settledSweepMs ?? SETTLED_TASK_SWEEP_MS;
  const resolveSettledTaskTtlMs = (): number => {
    const raw =
      typeof options.settledTaskTtlMs === "function"
        ? options.settledTaskTtlMs()
        : options.settledTaskTtlMs;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return Math.trunc(raw);
    }
    return SETTLED_TASK_TTL_MS;
  };
  const startupBaseDelayMs =
    options.startupRecoveryBaseDelayMs ?? STARTUP_RECOVERY_BASE_DELAY_MS;
  const startupStaggerMs =
    options.startupRecoveryStaggerMs ?? STARTUP_RECOVERY_STAGGER_MS;
  const orphanGraceMs = options.orphanGraceMs ?? ORPHAN_TASK_GRACE_MS;
  const crashBackoffStepsMs =
    options.restartCrashBackoffMs ?? RESTART_CRASH_BACKOFF_MS;
  const errorBackoffStepsMs =
    options.errorRecoveryBackoffMs ?? ERROR_RECOVERY_BACKOFF_MS;
  const backupFailoverDelayMs =
    options.backupFailoverDelayMs ?? BACKUP_FAILOVER_DELAY_MS;
  const backupRetryDelayMs =
    options.backupRetryDelayMs ?? BACKUP_RETRY_DELAY_MS;
  const restartRapidWindowMs =
    options.restartRapidWindowMs ?? RESTART_RAPID_WINDOW_MS;
  const restartProgressMinRuntimeMs =
    options.restartProgressMinRuntimeMs ?? RESTART_PROGRESS_MIN_RUNTIME_MS;
  const maxConcurrentTasks = resolveMaxConcurrentTasks(
    options.maxConcurrentTasks,
  );
  const laneCaps = computeLaneCaps(maxConcurrentTasks, {
    maxLong: options.maxLongTasks,
    quickReserve: options.quickReserveSlots,
  });
  const queueAgingStepMs = options.queueAgingStepMs ?? TASK_QUEUE_AGING_STEP_MS;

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
  const dispatchingSlots = new Map<
    TaskId,
    { conversationId: ConversationId; lane: TaskLane; isCoordinator: boolean }
  >();
  const trackedActiveTasks = new Map<
    TaskId,
    { conversationId: ConversationId; lane: TaskLane; isCoordinator: boolean }
  >();
  const queuedRetryAfter = new Map<
    TaskId,
    { retryAt: number; attempts: number }
  >();
  const pendingHandoffStarts = new Map<RunId, PendingHandoffStart>();
  const keepOpenRuns = new Map<RunId, TaskId>();
  const pendingCheckinStarts = new Map<
    TaskId,
    { note?: string | undefined; isRestartRecovery?: boolean | undefined }
  >();
  const checkinRuns = new Map<RunId, CheckinRunMeta>();
  const checkinTransientRetries = new Map<TaskId, number>();
  const backupErrorRetries = new Map<TaskId, number>();
  const scheduledBusyRetries = new Map<TaskId, number>();
  const checkinBusyRetries = new Map<TaskId, number>();
  const probingWatches = new Set<TaskId>();
  /** Reverse index: watched child taskId -> set of watching parent coordinator taskIds (0-token event delivery). */
  const taskWatchers = new Map<TaskId, Set<TaskId>>();
  const watchedChildrenByParent = new Map<TaskId, readonly TaskId[]>();
  const pendingTimers = new Map<RunId, ReturnType<typeof setTimeout>>();
  const conversationWaiters = new Map<
    ConversationId,
    Set<(cancelled?: boolean) => void>
  >();
  const reportedRuns = new Set<RunId>();
  const progressTracker = new TaskProgressTracker();
  const agentTracker = new TaskAgentTracker();
  const notifyingParents = new Set<TaskId>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let orphanRunSweepDone = false;
  let inOrphanSweep = false;
  let drainScheduled = false;
  let drainingQueue = false;
  let drainAgain = false;

  const track = (p: Promise<void>) => {
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };
  const rememberReported = (runId: RunId) => {
    reportedRuns.add(runId);
    if (reportedRuns.size > 1000) {
      const oldest = reportedRuns.values().next().value;
      if (oldest !== undefined) reportedRuns.delete(oldest);
    }
  };
  const clearKeepOpenForTask = (taskId: TaskId) => {
    for (const [rid, tid] of keepOpenRuns) {
      if (tid === taskId) keepOpenRuns.delete(rid);
    }
  };
  const isCoordinatorTask = (task: Task): boolean =>
    task.checkinWatch?.spec.kind === "tasks" ||
    watchedChildrenByParent.has(task.id) ||
    repo.hasChildTasks(task.userId, task.conversationId);

  const maxCheckinsFor = (
    task: Task,
    hasWatch = task.checkinWatch !== undefined,
  ): number =>
    isCoordinatorTask(task) || hasWatch
      ? MAX_COORDINATOR_CHECKINS
      : MAX_TASK_CHECKINS;

  const unregisterTasksWatch = (parentTaskId: TaskId): void => {
    const prev = watchedChildrenByParent.get(parentTaskId);
    if (!prev) return;
    for (const childId of prev) {
      const set = taskWatchers.get(childId);
      set?.delete(parentTaskId);
      if (set && set.size === 0) taskWatchers.delete(childId);
    }
    watchedChildrenByParent.delete(parentTaskId);
  };

  const registerTasksWatch = (parentTask: Task): void => {
    unregisterTasksWatch(parentTask.id);
    if (
      parentTask.state !== "working" ||
      parentTask.checkinWatch?.spec.kind !== "tasks"
    ) {
      return;
    }
    const childIds = [...parentTask.checkinWatch.spec.taskIds];
    watchedChildrenByParent.set(parentTask.id, childIds);
    for (const childId of childIds) {
      let set = taskWatchers.get(childId);
      if (!set) {
        set = new Set();
        taskWatchers.set(childId, set);
      }
      set.add(parentTask.id);
    }
  };

  const rebuildTasksWatchIndex = (): void => {
    taskWatchers.clear();
    watchedChildrenByParent.clear();
    for (const task of repo.workingWithTasksWatch()) {
      registerTasksWatch(task);
    }
  };

  const clearCheckinTrackingForTask = (taskId: TaskId) => {
    unregisterTasksWatch(taskId);
    pendingCheckinStarts.delete(taskId);
    checkinTransientRetries.delete(taskId);
    checkinBusyRetries.delete(taskId);
    for (const [rid, meta] of checkinRuns) {
      if (meta.taskId === taskId) checkinRuns.delete(rid);
    }
  };
  const inspectDeps = (at = now()) => ({
    repo,
    hasActiveRun: options.hasActiveRun,
    desktopHelp: options.desktopHelp,
    browserHelp: options.browserHelp,
    stallThresholdMs: options.stallThresholdMs,
    toolStallThresholdMs: options.toolStallThresholdMs,
    ...(options.resolveProviderName
      ? { resolveProviderName: options.resolveProviderName }
      : {}),
    now: at,
  });

  const toAgentRunInfo = (run: Run): TaskAgentRunInfo => ({
    id: run.id,
    botId: run.botId,
    status: run.status,
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    ...(run.resolvedModel ? { resolvedModel: run.resolvedModel } : {}),
    ...(run.brain ? { brain: run.brain } : {}),
    ...(run.model?.model ? { modelId: run.model.model } : {}),
    startedAt: run.startedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
  });

  const buildBotMaps = (
    userId: UserId,
  ): {
    namesById: Map<BotId, string>;
    brainsById: Map<BotId, BotBrain>;
  } => {
    const namesById = new Map<BotId, string>();
    const brainsById = new Map<BotId, BotBrain>();
    for (const b of options.bots.list(userId)) {
      if (b.userId !== userId) continue;
      namesById.set(b.id, b.name);
      const primary = effectivePrimaryBrain(b, options.resolvePresetBrain);
      if (primary) brainsById.set(b.id, primary);
    }
    return { namesById, brainsById };
  };

  interface PreloadedAgentBatch {
    readonly childTasksBySourceConv: Map<ConversationId, Task[]>;
    readonly tasksById: Map<TaskId, Task>;
    readonly runsByConv: Map<ConversationId, TaskAgentRunInfo[]>;
    readonly stepsByRun: Map<RunId, import("./repo.ts").TaskTraceStepRow[]>;
    readonly botMaps: {
      namesById: Map<BotId, string>;
      brainsById: Map<BotId, BotBrain>;
    };
  }

  const preloadAgentBatch = (
    userId: UserId,
    tasks: readonly Task[],
  ): PreloadedAgentBatch => {
    const allUserChildren = repo.listChildTasksForUser(userId);
    const childTasksBySourceConv = new Map<ConversationId, Task[]>();
    const tasksById = new Map<TaskId, Task>();
    for (const t of tasks) tasksById.set(t.id, t);
    for (const c of allUserChildren) {
      tasksById.set(c.id, c);
      if (c.sourceConversationId) {
        const list = childTasksBySourceConv.get(c.sourceConversationId) ?? [];
        list.push(c);
        childTasksBySourceConv.set(c.sourceConversationId, list);
      }
    }

    const convSet = new Set<ConversationId>();
    const watchedMissingIds = new Set<TaskId>();
    for (const t of tasks) {
      convSet.add(t.conversationId);
      if (t.checkinWatch?.spec.kind === "tasks") {
        for (const cid of t.checkinWatch.spec.taskIds) {
          if (!tasksById.has(cid)) watchedMissingIds.add(cid);
        }
      }
    }
    for (const cid of watchedMissingIds) {
      const child = repo.get(userId, cid);
      if (child) tasksById.set(child.id, child);
    }
    for (const t of tasksById.values()) convSet.add(t.conversationId);

    const runsByConv = repo.listRunsForConversations(userId, [...convSet]);
    const unhydratedRunIds: RunId[] = [];
    for (const t of tasks) {
      if (agentTracker.get(t.id)?.hydrated) continue;
      for (const r of runsByConv.get(t.conversationId) ?? []) {
        unhydratedRunIds.push(r.id);
      }
    }
    const stepsByRun = repo.listAgentTraceStepsForRuns(
      userId,
      unhydratedRunIds,
    );
    return {
      childTasksBySourceConv,
      tasksById,
      runsByConv,
      stepsByRun,
      botMaps: buildBotMaps(userId),
    };
  };

  const ensureAgentsHydrated = (
    task: Task,
    batch?: PreloadedAgentBatch,
  ): {
    steps: import("./repo.ts").TaskTraceStepRow[];
    runs: TaskAgentRunInfo[];
  } => {
    const existing = agentTracker.get(task.id);
    if (existing?.hydrated) {
      return {
        steps: agentTracker.getSteps(task.id),
        runs: agentTracker.getRuns(task.id),
      };
    }
    const convRuns = batch
      ? (batch.runsByConv.get(task.conversationId) ?? [])
      : (repo
          .listRunsForConversations(task.userId, [task.conversationId])
          .get(task.conversationId) ?? []);
    const steps: import("./repo.ts").TaskTraceStepRow[] = [];
    if (batch) {
      for (const r of convRuns) {
        const list = batch.stepsByRun.get(r.id);
        if (list) steps.push(...list);
      }
    } else if (convRuns.length > 0) {
      const byRun = repo.listAgentTraceStepsForRuns(
        task.userId,
        convRuns.map((r) => r.id),
      );
      for (const r of convRuns) {
        const list = byRun.get(r.id);
        if (list) steps.push(...list);
      }
    }
    agentTracker.hydrate(task.id, steps, convRuns);
    return {
      steps: agentTracker.getSteps(task.id),
      runs: agentTracker.getRuns(task.id),
    };
  };

  const computeAgentsForTask = (
    task: Task,
    at: number,
    batch?: PreloadedAgentBatch,
  ): Task["agents"] => {
    const { steps, runs } = ensureAgentsHydrated(task, batch);
    const botMaps = batch?.botMaps ?? buildBotMaps(task.userId);

    const directChildren = batch
      ? (batch.childTasksBySourceConv.get(task.conversationId) ?? [])
      : repo.listChildTasks(task.userId, task.conversationId);
    const childMap = new Map<TaskId, Task>();
    for (const c of directChildren) childMap.set(c.id, c);
    if (task.checkinWatch?.spec.kind === "tasks") {
      for (const watchedId of task.checkinWatch.spec.taskIds) {
        if (watchedId === task.id || childMap.has(watchedId)) continue;
        const found = batch
          ? batch.tasksById.get(watchedId)
          : (repo.get(task.userId, watchedId) ?? undefined);
        if (found) childMap.set(found.id, found);
      }
    }

    const childConvs = [...childMap.values()].map((c) => c.conversationId);
    const childRunsByConv =
      childConvs.length === 0
        ? new Map<ConversationId, TaskAgentRunInfo[]>()
        : batch
          ? batch.runsByConv
          : repo.listRunsForConversations(task.userId, childConvs);

    const childInfos: TaskChildInfo[] = [];
    for (const child of childMap.values()) {
      const childRuns = childRunsByConv.get(child.conversationId) ?? [];
      const latestChildRun =
        childRuns.find((r) => !r.parentRunId) ?? childRuns[0];
      const liveRun =
        child.lastRunId && options.runs
          ? options.runs.get(task.userId, child.lastRunId)
          : undefined;
      childInfos.push({
        task: child,
        botName: botMaps.namesById.get(child.botId),
        botBrain: botMaps.brainsById.get(child.botId),
        latestRun: liveRun ? toAgentRunInfo(liveRun) : latestChildRun,
      });
    }

    return computeTaskAgentSummary({
      task,
      traceSteps: steps,
      runs,
      childTasks: childInfos,
      botBrain: botMaps.brainsById.get(task.botId),
      botNamesById: botMaps.namesById,
      botBrainsById: botMaps.brainsById,
      now: at,
    });
  };

  const ensureHydrated = (task: Task) => {
    const existing = progressTracker.get(task.id);
    if (existing?.hydrated) return existing;
    const { rows, latestRunId } = repo.recentConversationTraceSteps(
      task.userId,
      task.conversationId,
      120,
    );
    return progressTracker.hydrateFromTraceSteps(
      task.id,
      rows,
      task.createdAt,
      latestRunId,
    );
  };

  const decorateTaskProgress = (
    task: Task,
    opts?: {
      at?: number | undefined;
      skipColdSettledHydration?: boolean | undefined;
      existingSnap?: ReturnType<typeof inspectTaskSnapshot> | undefined;
      agentBatch?: PreloadedAgentBatch | undefined;
    },
  ): Task => {
    const at = opts?.at ?? now();
    const cached = progressTracker.get(task.id);
    const entry =
      opts?.skipColdSettledHydration && task.state === "settled" && !cached
        ? undefined
        : ensureHydrated(task);

    let liveState = mapInspectLiveStateToProgress(task, "settled");
    let activeDetail: string | undefined;
    let startedAt = entry?.startedAt ?? task.createdAt;
    let updatedAt = task.settledAt ?? task.updatedAt;
    let nextCheckinAt: number | undefined;
    let stalled = false;

    if (task.state === "working") {
      const snap =
        opts?.existingSnap ??
        inspectTaskSnapshot(task, "", inspectDeps(at), {
          includeDetails: false,
        });
      liveState = mapInspectLiveStateToProgress(task, snap.summary.liveState);
      stalled = liveState === "stalled";
      if (snap.inspection.run?.startedAt) {
        const parsedStart = Date.parse(snap.inspection.run.startedAt);
        if (Number.isFinite(parsedStart) && parsedStart > 0) {
          startedAt = entry?.startedAt
            ? Math.min(entry.startedAt, parsedStart)
            : parsedStart;
        }
      }
      const parsedLast = Date.parse(snap.inspection.lastActivityAt);
      updatedAt = Math.max(
        entry?.updatedAt ?? 0,
        Number.isFinite(parsedLast) ? parsedLast : 0,
        task.updatedAt,
      );
      if (liveState === "waiting_checkin" && task.checkinAt !== undefined) {
        nextCheckinAt = task.checkinAt;
      }
      if (liveState === "waiting_approval") {
        activeDetail = describeApprovalWaitingDetail(
          snap.inspection.pendingApprovals.map((a) => a.tool),
        );
      } else if (liveState === "waiting_person") {
        activeDetail = describePersonWaitingDetail(
          snap.inspection.pendingPrompts.map((p) => p.kind),
        );
      } else if (liveState === "stalled") {
        activeDetail = "No recent activity";
      } else if (liveState === "running") {
        activeDetail = entry?.activeDetail;
      }
    }

    const computed = computeTaskProgress({
      task,
      liveState,
      steps: entry?.steps ?? [],
      stepActivityCount: entry?.stepActivityCount ?? 0,
      activityCount: entry?.activityCount ?? 0,
      activeDetail,
      previous: entry
        ? {
            percent: entry.lastPercent,
            structureKey: entry.structureKey,
            completedSteps: entry.lastCompletedSteps,
          }
        : undefined,
      startedAt,
      updatedAt,
      nextCheckinAt,
      stalled,
    });
    if (entry) progressTracker.rememberComputed(task.id, computed);
    const agents = computeAgentsForTask(task, at, opts?.agentBatch);
    return {
      ...task,
      progress: computed.progress,
      ...(agents ? { agents } : {}),
    };
  };

  const emitDecoratedTask = (
    emit: Emit,
    userId: UserId,
    task: Task,
    opts?: { at?: number | undefined },
  ): Task => {
    const decorated = decorateTaskProgress(task, opts);
    if (decorated.progress) {
      progressTracker.markEmitted(
        decorated.id,
        decorated.progress,
        opts?.at ?? now(),
        taskAgentSummarySignature(decorated.agents),
      );
    }
    emit(userId, { type: "task.updated", data: { task: decorated } });
    return decorated;
  };

  const broadcastLiveProgress = (
    userId: UserId,
    task: Task,
    opts: {
      immediate?: boolean | undefined;
      force?: boolean | undefined;
    } = {},
  ): void => {
    if (closed || !isFeatureEnabled()) return;
    const at = now();
    const withPos = attachQueuePosition(task);
    const decorated = decorateTaskProgress(withPos, { at });
    if (!decorated.progress) return;
    if (
      !progressTracker.shouldEmitLive(decorated.id, decorated.progress, at, {
        immediate: opts.immediate === true,
        force: opts.force === true,
        extraSignature: taskAgentSummarySignature(decorated.agents),
      })
    ) {
      return;
    }
    options.stream.commit((emit) => {
      emit(userId, { type: "task.updated", data: { task: decorated } });
    });
  };

  const notifyParentTaskAgents = (
    userId: UserId,
    childTask: Pick<Task, "id" | "sourceConversationId">,
  ): void => {
    if (closed || !isFeatureEnabled()) return;
    const parentIds = new Set<TaskId>();
    if (childTask.sourceConversationId) {
      const sourceParent = repo.getByConversation(
        userId,
        childTask.sourceConversationId,
      );
      if (sourceParent && sourceParent.id !== childTask.id) {
        parentIds.add(sourceParent.id);
      }
    }
    const watchers = taskWatchers.get(childTask.id);
    if (watchers) {
      for (const pid of watchers) {
        if (pid !== childTask.id) parentIds.add(pid);
      }
    }
    for (const parentId of parentIds) {
      if (notifyingParents.has(parentId)) continue;
      notifyingParents.add(parentId);
      try {
        const parent = repo.get(userId, parentId);
        if (parent) {
          broadcastLiveProgress(userId, parent, {
            immediate: true,
            force: true,
          });
        }
      } finally {
        notifyingParents.delete(parentId);
      }
    }
  };

  const commitTask = (
    userId: UserId,
    taskId: TaskId,
    mutate: (cur: Task) => Task | null,
  ): Task | null =>
    options.stream.commit((emit) => {
      const cur = repo.get(userId, taskId);
      if (!cur) return null;
      const next = mutate(cur);
      if (!next) return null;
      const saved = repo.update(userId, next);
      if (saved)
        return emitDecoratedTask(emit, userId, attachQueuePosition(saved));
      return saved;
    });

  const assertAuthorizedActor = (userId: UserId, actor: TaskAuthor): void => {
    if (!options.isOwner(userId)) {
      throw new RpcError(ErrorCode.Forbidden, "owner only");
    }
    if (!isFeatureEnabled()) throw turnedOff("projects");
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

  const canSwarm = (bot: Bot) =>
    resolveBrainSwarm(
      {
        ...(options.modelPresets ? { modelPresets: options.modelPresets } : {}),
        ...(options.runtimeSettings
          ? { runtimeSettings: options.runtimeSettings }
          : {}),
      },
      bot,
    );

  const attachQueuePositions = (tasks: readonly Task[]): Task[] => {
    if (!tasks.some((t) => t.queuedAt !== undefined)) return [...tasks];
    const positions = queuePositions(
      repo.listQueuedHubWide().map((r) => ({
        id: r.task.id,
        lane: r.task.lane,
        isCoordinator: isCoordinatorTask(r.task),
        queuedAt: r.queuedAt,
        createdAt: r.task.createdAt,
      })),
      now(),
      queueAgingStepMs,
    );
    return tasks.map((t) => {
      if (t.queuedAt === undefined) return t;
      const pos = positions.get(t.id);
      return pos !== undefined ? { ...t, queuePosition: pos } : t;
    });
  };
  const attachQueuePosition = (task: Task): Task =>
    task.queuedAt !== undefined
      ? (attachQueuePositions([task])[0] ?? task)
      : task;

  const getActiveSlotState = (): {
    counts: ActiveSlotCounts;
    activeConversations: Set<ConversationId>;
  } => {
    const counts: ActiveSlotCounts = createActiveSlotCounts();
    const activeConversations = new Set<ConversationId>();
    if (options.activeTaskConversations) {
      const live = options.activeTaskConversations();
      const slotByConv = new Map<
        ConversationId,
        { lane: TaskLane; isCoordinator: boolean }
      >();
      for (const entry of trackedActiveTasks.values()) {
        slotByConv.set(entry.conversationId, {
          lane: entry.lane,
          isCoordinator: entry.isCoordinator,
        });
      }
      for (const entry of dispatchingSlots.values()) {
        slotByConv.set(entry.conversationId, {
          lane: entry.lane,
          isCoordinator: entry.isCoordinator,
        });
      }
      let missing = false;
      for (const convId of live) {
        if (!slotByConv.has(convId)) {
          missing = true;
          break;
        }
      }
      if (missing) {
        for (const activeTask of repo.listActiveHubWide()) {
          if (!slotByConv.has(activeTask.conversationId)) {
            slotByConv.set(activeTask.conversationId, {
              lane: effectiveTaskLane(activeTask),
              isCoordinator: isCoordinatorTask(activeTask),
            });
          }
        }
      }
      for (const convId of live) {
        activeConversations.add(convId);
        const slot = slotByConv.get(convId);
        recordActiveLane(
          counts,
          slot?.lane ?? "normal",
          slot?.isCoordinator ?? false,
        );
      }
      for (const entry of dispatchingSlots.values()) {
        if (activeConversations.has(entry.conversationId)) continue;
        activeConversations.add(entry.conversationId);
        recordActiveLane(counts, entry.lane, entry.isCoordinator);
      }
      return { counts, activeConversations };
    }
    for (const [taskId, entry] of trackedActiveTasks) {
      if (
        options.hasActiveRun &&
        !options.hasActiveRun(entry.conversationId) &&
        !dispatchingSlots.has(taskId)
      ) {
        trackedActiveTasks.delete(taskId);
        continue;
      }
      if (activeConversations.has(entry.conversationId)) continue;
      activeConversations.add(entry.conversationId);
      recordActiveLane(counts, entry.lane, entry.isCoordinator);
    }
    for (const entry of dispatchingSlots.values()) {
      if (activeConversations.has(entry.conversationId)) continue;
      activeConversations.add(entry.conversationId);
      recordActiveLane(counts, entry.lane, entry.isCoordinator);
    }
    return { counts, activeConversations };
  };

  const clearTrackedConversation = (conversationId: ConversationId) => {
    for (const [taskId, entry] of trackedActiveTasks) {
      if (entry.conversationId === conversationId) {
        trackedActiveTasks.delete(taskId);
      }
    }
  };

  const enqueueTask = (
    userId: UserId,
    taskId: TaskId,
    input: {
      prompt: string;
      kind: QueuedTaskKind;
      note?: string | undefined;
      meta?: QueuedTaskMeta | undefined;
      clearSchedule?: boolean | undefined;
      clearCheckin?: boolean | undefined;
      incrementCheckinCount?: boolean | undefined;
    },
  ): Task | null => {
    dispatchingSlots.delete(taskId);
    return options.stream.commit((emit) => {
      const queued = repo.enqueue(userId, taskId, {
        at: now(),
        ...input,
      });
      if (!queued) return null;
      const withPos = attachQueuePosition(queued);
      return emitDecoratedTask(emit, userId, withPos);
    });
  };

  const markRunFailed = (
    userId: UserId,
    taskId: TaskId,
    clearSchedule = false,
  ) =>
    commitTask(userId, taskId, (cur) => {
      const next: Task = { ...cur, lastRunStatus: "failed", updatedAt: now() };
      delete next.queuedAt;
      if (clearSchedule) delete next.scheduledAt;
      return next;
    });

  const formatBrainLabel = (userId: UserId, brain: BotBrain): string => {
    const providerName =
      brain.kind === "api" && brain.providerId && options.resolveProviderName
        ? options.resolveProviderName(userId, brain.providerId)
        : undefined;
    return brainDisplayLabel(brain, {
      providerName,
      includeReasoning: true,
    });
  };

  const quotaNotice =
    options.quotaNotice ??
    createQuotaNoticePoster({
      storage: {
        messages: options.messages,
        users: options.users,
        ...(options.runtimeAccounts
          ? { runtimeAccounts: options.runtimeAccounts }
          : {}),
      },
      stream: options.stream,
      ...(options.resolveProviderName
        ? {
            resolvers: {
              resolveProviderName: options.resolveProviderName,
            },
          }
        : {}),
      logger: options.logger,
      now,
    });

  const validateTaskBrain = (
    userId: UserId,
    bot: Bot,
    raw: BotBrain,
  ): BotBrain => {
    const parsed = parseField(BotBrain, raw, "brainOverride");
    const norm = normalizeBrain(parsed);
    if (norm.model !== undefined) {
      const reject = taskBrainModelRejectionReason(norm.model);
      if (reject) {
        throw new RpcError(ErrorCode.InvalidParams, `brainOverride: ${reject}`);
      }
    }
    // Enforce API-only bot non-escalation even in minimal harnesses without validateBrainOverride wired.
    const primary = effectivePrimaryBrain(bot, options.resolvePresetBrain);
    if (
      norm.kind === "harness" &&
      (primary === undefined || normalizeBrain(primary).kind !== "harness")
    ) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "Cannot override an API bot to a harness runtime brain; use a configured API brain/model instead",
      );
    }
    if (options.validateBrainOverride) {
      const check = options.validateBrainOverride(userId, bot, norm);
      if (!check.ok) {
        throw new RpcError(ErrorCode.InvalidParams, check.error);
      }
      return check.brain;
    }
    return norm;
  };

  const resolveActiveBackupBrain = (
    userId: UserId,
    persisted: Task,
  ): BotBrain | undefined => {
    const active = persisted.activeBackupBrain;
    if (!active) return undefined;
    const assignedBot = options.bots.get(userId, persisted.botId);
    const failedPrimary =
      persisted.brainOverride ??
      (assignedBot
        ? effectivePrimaryBrain(assignedBot, options.resolvePresetBrain)
        : undefined);
    const currentAllowed =
      assignedBot && options.resolveBackupBrain
        ? options.resolveBackupBrain(userId, assignedBot, failedPrimary)
        : null;
    if (!currentAllowed || !sameBotBrain(currentAllowed, active)) {
      commitTask(userId, persisted.id, (cur) => {
        if (!cur.activeBackupBrain) return null;
        const next: Task = { ...cur, updatedAt: now() };
        delete next.activeBackupBrain;
        return next;
      });
      backupErrorRetries.delete(persisted.id);
      return undefined;
    }
    return active;
  };

  const resolveEffectiveTaskBrain = (
    userId: UserId,
    persisted: Task,
  ): BotBrain | undefined => {
    const validatedBackup = resolveActiveBackupBrain(userId, persisted);
    if (validatedBackup) return validatedBackup;
    if (!persisted.brainOverride) return undefined;
    const assignedBot = options.bots.get(userId, persisted.botId);
    if (!assignedBot) return undefined;
    return validateTaskBrain(userId, assignedBot, persisted.brainOverride);
  };

  /**
   * Restart-proof count of consecutive backup-brain retries since the most
   * recent backup failover prompt (Carbon C8).
   */
  const countPersistedBackupRetries = (
    userId: UserId,
    conversationId: ConversationId,
  ): number => {
    try {
      const rows = options.db
        .query<{ text: string }, [string, string]>(
          "SELECT text FROM messages WHERE user_id = ? AND conversation_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 10",
        )
        .all(userId, conversationId);
      let count = 0;
      for (const row of rows) {
        if (!isAutoRecoveryPrompt(row.text)) break;
        if (row.text.includes("Switched to backup brain:")) break;
        count += 1;
      }
      return count;
    } catch {
      return 0;
    }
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
      | { kind: "restart_recovery" }
      | { kind: "error_recovery"; resetSession?: boolean | undefined },
    queueContext?: {
      kind: QueuedTaskKind;
      note?: string | undefined;
      fromQueue?: boolean | undefined;
    },
  ): Promise<Task> => {
    const persisted = repo.get(userId, task.id);
    if (!persisted || persisted.state === "settled") {
      dispatchingSlots.delete(task.id);
      pendingCheckinStarts.delete(task.id);
      return persisted ?? task;
    }
    const lane = effectiveTaskLane(persisted);
    const isCoordinator = isCoordinatorTask(persisted);
    dispatchingSlots.set(task.id, {
      conversationId: persisted.conversationId,
      lane,
      isCoordinator,
    });
    const mergedTaint = mergeTaskTaint(persisted, runMeta);
    // Re-validate any persisted activeBackupBrain or task brainOverride before dispatch (Opus M2):
    // drop stale backup overrides if settings changed, and fail closed if an explicit brainOverride became invalid.
    let validatedBrainOverride: BotBrain | undefined;
    try {
      validatedBrainOverride = resolveEffectiveTaskBrain(userId, persisted);
    } catch (err) {
      dispatchingSlots.delete(task.id);
      pendingCheckinStarts.delete(task.id);
      const updated = markRunFailed(userId, task.id, clearScheduleOnFail);
      options.logger?.warn(
        "background task brain override is no longer valid",
        {
          taskId: task.id,
          error: err instanceof Error ? err.message : "invalid brain override",
        },
      );
      if (retryContext === undefined && queueContext?.fromQueue !== true) {
        throw err;
      }
      return updated ?? persisted;
    }
    const shouldResetSession =
      (retryContext?.kind === "error_recovery" &&
        retryContext.resetSession === true) ||
      runMeta?.resetRuntimeSession === true;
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
              ? { tainted: true, taintSources: mergedTaint.taintSources }
              : {}),
            ...(runMeta?.originDeviceId
              ? { originDeviceId: runMeta.originDeviceId }
              : {}),
            ...(validatedBrainOverride
              ? { brainOverride: validatedBrainOverride }
              : {}),
            ...(task.queuedAt !== undefined ? { queuedAt: task.queuedAt } : {}),
            ...(shouldResetSession
              ? { resetRuntimeSession: true as const }
              : {}),
            ...(isCoordinator ? { isCoordinator: true as const } : {}),
          },
        },
      );
      dispatchingSlots.delete(task.id);
      trackedActiveTasks.set(task.id, {
        conversationId: task.conversationId,
        lane,
        isCoordinator,
      });
      void sent.done.finally(() => {
        const cur = trackedActiveTasks.get(task.id);
        if (cur && cur.conversationId === task.conversationId) {
          trackedActiveTasks.delete(task.id);
          if (!closed) {
            queuedRetryAfter.clear();
            scheduleDrain();
          }
        }
      });
      const latest = repo.get(userId, task.id);
      if (!latest || latest.state === "settled") return latest ?? task;
      scheduledBusyRetries.delete(task.id);
      checkinBusyRetries.delete(task.id);
      queuedRetryAfter.delete(task.id);
      const pc = pendingCheckinStarts.get(task.id);
      if (pc) {
        pendingCheckinStarts.delete(task.id);
        checkinRuns.set(sent.runId, {
          taskId: task.id,
          ...(pc.note !== undefined ? { note: pc.note } : {}),
          ...(pc.isRestartRecovery ? { isRestartRecovery: true } : {}),
        });
      }
      if (latest.lastRunId !== sent.runId || latest.queuedAt !== undefined) {
        return (
          commitTask(userId, task.id, (cur) => {
            if (cur.lastRunId === sent.runId && cur.queuedAt === undefined) {
              return null;
            }
            const next: Task = {
              ...cur,
              lastRunId: sent.runId,
              lastRunStatus: "running",
              updatedAt: now(),
            };
            delete next.scheduledAt;
            delete next.queuedAt;
            return next;
          }) ?? latest
        );
      }
      return latest;
    } catch (err) {
      dispatchingSlots.delete(task.id);
      pendingCheckinStarts.delete(task.id);
      const latest = repo.get(userId, task.id);
      if (!latest || latest.state === "settled") return latest ?? task;
      if (isTransientDispatchError(err)) {
        if (retryContext && !queueContext?.fromQueue) {
          const retryMap =
            retryContext.kind === "scheduled"
              ? scheduledBusyRetries
              : checkinBusyRetries;
          const attempt = retryMap.get(task.id) ?? 0;
          if (
            retryContext.kind === "restart_recovery" ||
            attempt < MAX_TASK_DISPATCH_RETRIES
          ) {
            retryMap.set(task.id, attempt + 1);
            const delayMs = dispatchRetryDelayMs(attempt);
            const deferred = commitTask(userId, task.id, (cur) => {
              if (cur.state !== "working") return null;
              const at = now();
              const next: Task = { ...cur, updatedAt: at };
              if (retryContext.kind === "scheduled") {
                next.scheduledAt = at + delayMs;
              } else if (retryContext.kind === "restart_recovery") {
                next.checkinAt = at + delayMs;
                next.checkinPrompt = RESTART_RECOVERY_PROMPT;
              } else if (retryContext.kind === "error_recovery") {
                next.checkinAt = at + delayMs;
                next.checkinPrompt = text;
              } else {
                next.checkinAt = at + delayMs;
                if (retryContext.note !== undefined)
                  next.checkinPrompt = retryContext.note;
                else delete next.checkinPrompt;
                const rolledBack = Math.max(0, (cur.checkinCount ?? 1) - 1);
                if (rolledBack > 0) next.checkinCount = rolledBack;
                else delete next.checkinCount;
              }
              return next;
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
        const prevRetry = queuedRetryAfter.get(task.id);
        const attempts = (prevRetry?.attempts ?? 0) + 1;
        queuedRetryAfter.set(task.id, {
          attempts,
          retryAt: now() + queueRetryBackoffMs(attempts - 1),
        });
        const queued = enqueueTask(userId, task.id, {
          prompt: text,
          kind: queueContext?.kind ?? retryContext?.kind ?? "initial",
          ...(queueContext?.note !== undefined
            ? { note: queueContext.note }
            : {}),
          ...(runMeta !== undefined ? { meta: runMeta } : {}),
          clearSchedule: clearScheduleOnFail,
        });
        options.logger?.info("queued task after transient capacity limit", {
          taskId: task.id,
          lane,
          queuePosition: queued?.queuePosition,
        });
        return queued ?? latest;
      }
      options.logger?.warn("a task run could not start", {
        taskId: task.id,
        error: err instanceof Error ? err.name : "unknown",
      });
      return markRunFailed(userId, task.id, clearScheduleOnFail) ?? task;
    }
  };

  const requestTaskRun = async (
    userId: UserId,
    task: Task,
    text: string,
    opts: {
      kind: QueuedTaskKind;
      runMeta?: TaskRunMeta | undefined;
      clearScheduleOnFail?: boolean | undefined;
      note?: string | undefined;
    },
  ): Promise<Task> => {
    const persisted = repo.get(userId, task.id);
    if (!persisted || persisted.state === "settled") return persisted ?? task;
    const lane = effectiveTaskLane(persisted);
    const isCoordinator = isCoordinatorTask(persisted);
    const activeState = getActiveSlotState();
    if (
      !canLaneStart(lane, activeState.counts, laneCaps, isCoordinator) ||
      activeState.activeConversations.has(persisted.conversationId)
    ) {
      const queued = enqueueTask(userId, persisted.id, {
        prompt: text,
        kind: opts.kind,
        ...(opts.note !== undefined ? { note: opts.note } : {}),
        ...(opts.runMeta !== undefined ? { meta: opts.runMeta } : {}),
        clearSchedule: opts.clearScheduleOnFail,
      });
      options.logger?.info("queued task in Hub-wide scheduler", {
        taskId: persisted.id,
        lane,
        queuePosition: queued?.queuePosition,
        activeTotal: activeState.counts.total,
        maxConcurrent: laneCaps.maxConcurrent,
      });
      return queued ?? persisted;
    }
    dispatchingSlots.set(persisted.id, {
      conversationId: persisted.conversationId,
      lane,
      isCoordinator,
    });
    return startTaskRun(
      userId,
      persisted,
      text,
      opts.runMeta,
      opts.clearScheduleOnFail ?? false,
      undefined,
      {
        kind: opts.kind,
        ...(opts.note !== undefined ? { note: opts.note } : {}),
      },
    );
  };

  const drainQueue = (): void => {
    if (closed || !isFeatureEnabled()) return;
    if (drainingQueue) {
      drainAgain = true;
      return;
    }
    drainingQueue = true;
    try {
      do {
        drainAgain = false;
        const at = now();
        const queued = repo.listQueuedHubWide();
        if (queued.length === 0) break;
        const activeState = getActiveSlotState();
        const remaining = queued.map((rec) => ({
          id: rec.task.id,
          lane: rec.task.lane,
          isCoordinator: isCoordinatorTask(rec.task),
          queuedAt: rec.queuedAt,
          createdAt: rec.task.createdAt,
          rec,
        }));
        while (
          !closed &&
          isFeatureEnabled() &&
          activeState.counts.total < laneCaps.maxConcurrent
        ) {
          const picked = pickNextDispatchable(
            remaining,
            activeState.counts,
            laneCaps,
            at,
            {
              agingStepMs: queueAgingStepMs,
              isBlocked: (item) =>
                firing.has(item.id) ||
                dispatchingSlots.has(item.id) ||
                activeState.activeConversations.has(
                  item.rec.task.conversationId,
                ) ||
                (queuedRetryAfter.get(item.id)?.retryAt ?? 0) > at,
            },
          );
          if (!picked) break;
          const idx = remaining.indexOf(picked);
          if (idx >= 0) remaining.splice(idx, 1);
          const { rec } = picked;
          const lane = effectiveTaskLane(rec.task);
          dispatchingSlots.set(rec.task.id, {
            conversationId: rec.task.conversationId,
            lane,
            isCoordinator: picked.isCoordinator,
          });
          activeState.activeConversations.add(rec.task.conversationId);
          recordActiveLane(activeState.counts, lane, picked.isCoordinator);
          firing.add(rec.task.id);
          if (rec.kind === "checkin" || rec.kind === "restart_recovery") {
            pendingCheckinStarts.set(rec.task.id, {
              ...(rec.note !== undefined ? { note: rec.note } : {}),
              ...(rec.kind === "restart_recovery"
                ? { isRestartRecovery: true }
                : {}),
            });
          }
          track(
            startTaskRun(
              rec.task.userId,
              rec.task,
              rec.prompt,
              rec.meta,
              rec.kind === "initial" || rec.kind === "scheduled",
              undefined,
              {
                kind: rec.kind,
                ...(rec.note !== undefined ? { note: rec.note } : {}),
                fromQueue: true,
              },
            )
              .then(() => undefined)
              .finally(() => firing.delete(rec.task.id)),
          );
        }
      } while (drainAgain && !closed && isFeatureEnabled());
    } finally {
      drainingQueue = false;
    }
  };

  const scheduleDrain = (): void => {
    if (closed || !isFeatureEnabled() || drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      drainQueue();
    });
  };

  const stopAndAwaitConversation = (
    userId: UserId,
    conversationId: ConversationId,
    dropWaiting = false,
  ): Promise<void> | undefined => {
    if (
      options.stopConversation(
        userId,
        conversationId,
        dropWaiting ? { dropWaiting: true } : undefined,
      ) <= 0
    ) {
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const done = (cancelled = false) => {
        clearTimeout(timeout);
        const set = conversationWaiters.get(conversationId);
        set?.delete(done);
        if (!set?.size) conversationWaiters.delete(conversationId);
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
    const rawTasks = attachQueuePositions(
      repo.list(userId, {
        ...(state !== undefined ? { state } : {}),
        ...(botId !== undefined ? { botId } : {}),
      }),
    );
    const agentBatch = preloadAgentBatch(userId, rawTasks);
    return rawTasks.map((t) =>
      decorateTaskProgress(t, {
        skipColdSettledHydration: true,
        agentBatch,
      }),
    );
  };

  const getTask = (userId: UserId, actor: TaskAuthor, taskId: TaskId): Task => {
    assertAuthorizedActor(userId, actor);
    const task = repo.get(userId, taskId);
    if (!task) throw new RpcError(ErrorCode.NotFound, "Task not found");
    return decorateTaskProgress(attachQueuePosition(task));
  };

  const inspectTask = (
    userId: UserId,
    actor: TaskAuthor,
    taskId: TaskId,
    opts?: InspectTaskOptions,
  ): TaskInspection => {
    const task = getTask(userId, actor, taskId);
    const botName = options.bots.get(userId, task.botId)?.name ?? task.botId;
    return inspectTaskSnapshot(task, botName, inspectDeps(), {
      ...(opts?.traceLimit !== undefined
        ? { traceLimit: opts.traceLimit }
        : {}),
      includeDetails: true,
    }).inspection;
  };

  const listTaskSummaries = (
    userId: UserId,
    actor: TaskAuthor,
    input: ListTasksInput = {},
  ): Array<{ task: Task; summary: TaskListSummary }> => {
    assertAuthorizedActor(userId, actor);
    const state =
      input.state === undefined
        ? undefined
        : parseField(Task.shape.state, input.state, "task state");
    const botId =
      input.botId === undefined
        ? undefined
        : parseField(Task.shape.botId, input.botId, "botId");
    const rawTasks = attachQueuePositions(
      repo.list(userId, {
        ...(state !== undefined ? { state } : {}),
        ...(botId !== undefined ? { botId } : {}),
      }),
    );
    if (rawTasks.length === 0) return [];
    const at = now();
    const deps = inspectDeps(at);
    const botNames = new Map(
      options.bots.list(userId).map((b) => [b.id, b.name]),
    );
    return rawTasks.map((rawTask) => {
      const snap = inspectTaskSnapshot(
        rawTask,
        botNames.get(rawTask.botId) ?? rawTask.botId,
        deps,
        { includeDetails: false },
      );
      const task = decorateTaskProgress(rawTask, {
        at,
        skipColdSettledHydration: true,
        existingSnap: snap,
      });
      const summary = {
        ...snap.summary,
        ...(task.progress
          ? (() => {
              const tag = formatTaskProgressTag(task.progress);
              return tag ? { progressSummary: tag } : {};
            })()
          : {}),
      };
      return { task, summary };
    });
  };

  const assertActiveTaskCapacity = (userId: UserId): void => {
    if (repo.countActive(userId) >= TASKS_MAX) {
      throw new RpcError(
        ErrorCode.Conflict,
        `Maximum of ${TASKS_MAX} active tasks reached`,
      );
    }
  };

  const createTask = async (
    userId: UserId,
    actor: TaskAuthor,
    input: CreateTaskInput,
    runMeta?: TaskRunMeta,
  ): Promise<Task> => {
    assertAuthorizedActor(userId, actor);
    const prompt = parseField(Task.shape.prompt, input.prompt, "task prompt");
    const title = input.title?.trim()
      ? parseField(Task.shape.title, input.title, "task title")
      : titleFromPrompt(prompt);
    const bot = requireValidBot(userId, input.botId);
    const brainOverride =
      input.brainOverride !== undefined
        ? validateTaskBrain(userId, bot, input.brainOverride)
        : undefined;
    if (brainOverride?.kind === "harness" && options.listBrains) {
      const brains = await options.listBrains(userId);
      const match = brains.find(
        (b) =>
          b.ref.kind === "harness" &&
          b.ref.runtimeId === brainOverride.runtimeId &&
          b.ref.accountId === brainOverride.accountId,
      );
      if (!match?.ready) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          `Harness brain "${brainOverride.runtimeId}" is not ready (${match?.reason ?? "unavailable"})`,
        );
      }
    }
    const lane =
      input.lane !== undefined
        ? parseField(TaskLane, input.lane, "task lane")
        : classifyTaskLane({ title, prompt });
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
      assertActiveTaskCapacity(userId);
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
      emit(userId, { type: "conversation.created", data: { conversation } });
      const taint = mergeTaskTaint(undefined, runMeta);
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
        lane,
        ...(brainOverride !== undefined ? { brainOverride } : {}),
        ...(scheduledAt !== undefined ? { scheduledAt } : {}),
        ...(taint.tainted
          ? { tainted: true, taintSources: taint.taintSources }
          : {}),
        createdBy: actor,
        createdAt: at,
        updatedAt: at,
      });
      return emitDecoratedTask(emit, userId, task, { at });
    });
    notifyParentTaskAgents(userId, saved);
    return scheduledAt === undefined || scheduledAt <= now()
      ? requestTaskRun(userId, saved, saved.prompt, {
          kind: "initial",
          runMeta,
          clearScheduleOnFail: true,
        })
      : saved;
  };

  const stopTaskWork = (
    current: Task,
    callerMeta?: UpdateTaskCallerMeta,
  ): Omit<CancelTaskResult, "task"> => {
    const { userId, conversationId } = current;
    const removedRepos =
      options.permissionGrants?.deleteForTask(userId, current.id) ?? [];
    if (removedRepos.length > 0) {
      options.onRemovedRepoGrants?.(removedRepos);
    }
    const hadCheckin =
      current.checkinAt !== undefined || pendingCheckinStarts.has(current.id);
    const wasQueued = current.queuedAt !== undefined;
    const exclusion =
      callerMeta?.runId !== undefined &&
      callerMeta?.conversationId === conversationId
        ? { excludeRunId: callerMeta.runId }
        : undefined;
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
      if (entry.taskId !== current.id) continue;
      pendingHandoffStarts.delete(runId);
      const t = pendingTimers.get(runId);
      if (t) {
        clearTimeout(t);
        pendingTimers.delete(runId);
      }
    }
    dispatchingSlots.delete(current.id);
    trackedActiveTasks.delete(current.id);
    clearTrackedConversation(conversationId);
    queuedRetryAfter.delete(current.id);
    clearKeepOpenForTask(current.id);
    clearCheckinTrackingForTask(current.id);
    backupErrorRetries.delete(current.id);
    scheduledBusyRetries.delete(current.id);
    for (const notify of [...(conversationWaiters.get(conversationId) ?? [])]) {
      notify(true);
    }
    if (stoppedRuns > 0 || wasQueued) {
      queuedRetryAfter.clear();
      scheduleDrain();
    }
    return {
      cancelledRun: stoppedRuns > 0,
      cancelledApprovals,
      cancelledCheckins: hadCheckin ? 1 : 0,
      ...(wasQueued ? { cancelledQueued: true } : {}),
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
    const nextOutcome =
      input.outcome === undefined
        ? undefined
        : parseField(TaskOutcome, input.outcome, "task outcome");
    const nextLane =
      input.lane === undefined
        ? undefined
        : parseField(TaskLane, input.lane, "task lane");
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
      if (nextOutcome !== undefined && resolvedState !== "settled") {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "Task outcome can only be set when settling a task",
        );
      }
      if (
        actor.kind === "bot" &&
        resolvedState === "settled" &&
        nextOutcome !== "not_completed" &&
        (input.skipIntegrationCheck !== true ||
          input.skipReadabilityCheck !== true)
      ) {
        const { rows: steps } = repo.recentConversationTraceSteps(
          userId,
          current.conversationId,
          200,
        );
        if (input.skipIntegrationCheck !== true) {
          const guard = checkPostMergeIntegration(steps);
          if (guard.blocked && guard.reason) {
            throw new RpcError(ErrorCode.Conflict, guard.reason);
          }
        }
        if (input.skipReadabilityCheck !== true) {
          const readability = checkTaskReadability(steps);
          if (readability.blocked && readability.reason) {
            throw new RpcError(ErrorCode.Conflict, readability.reason);
          }
        }
      }
      if (current.state !== "working" && resolvedState === "working") {
        assertActiveTaskCapacity(userId);
      }
      const next: Task = {
        ...current,
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        ...(nextLane !== undefined ? { lane: nextLane } : {}),
        state: resolvedState,
        updatedAt: at,
      };
      if (resolvedState === "settled") {
        next.settledAt =
          current.state === "settled" && current.settledAt !== undefined
            ? current.settledAt
            : at;
        if (nextOutcome !== undefined) {
          next.outcome = nextOutcome;
        } else if (nextState === "settled" && current.state !== "settled") {
          delete next.outcome;
        }
        delete next.queuedAt;
        delete next.activeBackupBrain;
        if (current.queuedAt !== undefined && next.lastRunStatus === "queued") {
          next.lastRunStatus = "cancelled";
        }
        clearCheckinFields(next);
      } else {
        delete next.settledAt;
        delete next.outcome;
      }
      if (nextState === "settled" || nextScheduledAt === null) {
        delete next.scheduledAt;
      } else if (nextScheduledAt !== undefined) {
        next.scheduledAt = nextScheduledAt;
      }
      if (nextTitle !== undefined && nextTitle !== current.title) {
        const conv = options.conversations.update(
          userId,
          current.conversationId,
          {
            title: nextTitle,
          },
        );
        if (conv)
          emit(userId, {
            type: "conversation.updated",
            data: { conversation: conv },
          });
      }
      const persisted = repo.update(userId, next);
      if (!persisted) throw new RpcError(ErrorCode.NotFound, "Task not found");
      const decorated = emitDecoratedTask(
        emit,
        userId,
        attachQueuePosition(persisted),
      );
      return { current, saved: decorated };
    });
    if (nextState === "settled") {
      const stopResult = stopTaskWork(current, callerMeta);
      notifyTaskWatchers(userId, saved.id, now());
      notifyParentTaskAgents(userId, saved);
      return { task: saved, ...stopResult };
    }
    notifyParentTaskAgents(userId, saved);
    if (
      nextLane !== undefined &&
      nextLane !== current.lane &&
      saved.queuedAt !== undefined
    ) {
      scheduleDrain();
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
    updateTaskWithResult(userId, actor, {
      taskId,
      state: "settled",
      skipIntegrationCheck: true,
      skipReadabilityCheck: true,
    });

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
    if (preCheck.state !== "working") {
      assertActiveTaskCapacity(userId);
    }
    if (!inTaskThread) {
      const wait = stopAndAwaitConversation(userId, preCheck.conversationId);
      if (wait) await wait;
      if (closed) throw new RpcError(ErrorCode.Conflict, "hub is stopping");
    }
    const updated = options.stream.commit((emit) => {
      const cur = repo.get(userId, input.taskId);
      if (!cur) throw new RpcError(ErrorCode.NotFound, "Task not found");
      if (cur.botId === targetBot.id) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "Task is already assigned to that bot",
        );
      }
      if (cur.state !== "working") {
        assertActiveTaskCapacity(userId);
      }
      const oldBotName = options.bots.get(userId, cur.botId)?.name ?? cur.botId;
      const updatedConv = options.conversations.reassignLead(
        userId,
        cur.conversationId,
        targetBot.id,
      );
      if (!updatedConv) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "Failed to reassign task conversation",
        );
      }
      options.runtimeSessions.clear(userId, cur.conversationId);
      const removedRepos =
        options.permissionGrants?.deleteForTaskBot(userId, cur.id, cur.botId) ??
        [];
      if (removedRepos.length > 0) {
        options.onRemovedRepoGrants?.(removedRepos);
      }
      const at = now();
      const label = sanitizeSingleLine(
        `Handed off from ${sanitizeSingleLine(oldBotName, 80) || "Bot"} to ${sanitizeSingleLine(targetBot.name, 80) || "Bot"}`,
        200,
      );
      const boundaryMsg = options.messages.create(userId, {
        id: newId("message"),
        conversationId: cur.conversationId,
        role: "system",
        text: "",
        final: true,
        boundary: { kind: "brain", label: label || "Handed off" },
        createdAt: at,
      });
      const taint = mergeTaskTaint(cur, callerMeta);
      const next: Task = {
        ...cur,
        botId: targetBot.id,
        handedOffFromBotId: cur.botId,
        state: "working",
        ...(taint.tainted
          ? { tainted: true, taintSources: taint.taintSources }
          : {}),
        updatedAt: at,
      };
      delete next.settledAt;
      delete next.outcome;
      delete next.scheduledAt;
      delete next.queuedAt;
      delete next.brainOverride;
      delete next.activeBackupBrain;
      clearCheckinFields(next);
      const saved = repo.update(userId, next);
      if (!saved) throw new RpcError(ErrorCode.NotFound, "Task not found");
      emit(userId, {
        type: "conversation.updated",
        data: { conversation: updatedConv },
      });
      emit(userId, { type: "message.created", data: { message: boundaryMsg } });
      return emitDecoratedTask(emit, userId, saved, { at });
    });
    clearKeepOpenForTask(updated.id);
    clearCheckinTrackingForTask(updated.id);
    backupErrorRetries.delete(updated.id);
    const prompt =
      noteText?.trim() ||
      "Continue working on this task based on the conversation history above.";
    if (inTaskThread && callerMeta?.runId) {
      pendingHandoffStarts.set(callerMeta.runId, {
        userId,
        taskId: updated.id,
        prompt,
        ...(callerMeta.originDeviceId
          ? { originDeviceId: callerMeta.originDeviceId }
          : {}),
      });
      return updated;
    }
    return requestTaskRun(userId, updated, prompt, {
      kind: "handoff",
      ...(callerMeta?.originDeviceId
        ? { runMeta: { originDeviceId: callerMeta.originDeviceId } }
        : {}),
    });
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
    const preBot = requireValidBot(userId, preCheck.botId);
    // Fail closed before stopping runs or mutating task state if brainOverride became invalid.
    if (preCheck.brainOverride) {
      validateTaskBrain(userId, preBot, preCheck.brainOverride);
    }
    if (preCheck.state !== "working") {
      assertActiveTaskCapacity(userId);
    }
    const hadBackupBrain = preCheck.activeBackupBrain !== undefined;
    const wait = stopAndAwaitConversation(userId, preCheck.conversationId);
    if (wait) await wait;
    if (closed) throw new RpcError(ErrorCode.Conflict, "hub is stopping");
    if (hadBackupBrain) {
      options.runtimeSessions.clear(userId, preCheck.conversationId);
    }
    const updated = commitTask(userId, input.taskId, (cur) => {
      requireValidBot(userId, cur.botId);
      if (cur.state !== "working") {
        assertActiveTaskCapacity(userId);
      }
      const next: Task = {
        ...cur,
        ...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
        state: "working",
        updatedAt: now(),
      };
      delete next.scheduledAt;
      delete next.settledAt;
      delete next.outcome;
      delete next.queuedAt;
      delete next.activeBackupBrain;
      clearCheckinFields(next);
      return next;
    });
    if (!updated) throw new RpcError(ErrorCode.NotFound, "Task not found");
    clearCheckinTrackingForTask(updated.id);
    backupErrorRetries.delete(updated.id);
    return requestTaskRun(userId, updated, nextPrompt ?? updated.prompt, {
      kind: "manual",
    });
  };

  const steerTask = async (
    userId: UserId,
    actor: TaskAuthor,
    input: SteerTaskInput,
    callerMeta?: SteerTaskCallerMeta,
  ): Promise<SteerTaskResult> => {
    assertAuthorizedActor(userId, actor);
    const message = parseField(
      taskProse(TASK_NOTE_MAX),
      input.message,
      "steer message",
    );
    const preCheck = repo.get(userId, input.taskId);
    if (!preCheck) throw new RpcError(ErrorCode.NotFound, "Task not found");
    if (
      callerMeta?.conversationId !== undefined &&
      callerMeta.conversationId === preCheck.conversationId
    ) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "Cannot steer or restart a background task from inside its own thread",
      );
    }
    requireValidBot(userId, preCheck.botId);

    const runMeta: TaskRunMeta | undefined =
      callerMeta?.runId || callerMeta?.originDeviceId || callerMeta?.tainted
        ? {
            ...(callerMeta.runId ? { sourceRunId: callerMeta.runId } : {}),
            ...(callerMeta.originDeviceId
              ? { originDeviceId: callerMeta.originDeviceId }
              : {}),
            ...(callerMeta.tainted
              ? {
                  tainted: true,
                  taintSources: callerMeta.taintSources ?? [],
                }
              : {}),
          }
        : undefined;

    if (input.restart === true) {
      const preBot = requireValidBot(userId, preCheck.botId);
      // Fail closed before stopping runs/approvals or mutating task state.
      if (preCheck.brainOverride) {
        validateTaskBrain(userId, preBot, preCheck.brainOverride);
      }
      if (preCheck.state !== "working") {
        assertActiveTaskCapacity(userId);
      }
      const hadBackupBrain = preCheck.activeBackupBrain !== undefined;
      const hadCheckin =
        preCheck.checkinAt !== undefined ||
        pendingCheckinStarts.has(preCheck.id);
      const cancelledApprovals =
        options.cancelApprovalsForConversation?.(
          userId,
          preCheck.conversationId,
        ) ?? 0;
      const wait = stopAndAwaitConversation(
        userId,
        preCheck.conversationId,
        true,
      );
      const cancelledRun = wait !== undefined;
      if (wait) await wait;
      if (closed) throw new RpcError(ErrorCode.Conflict, "hub is stopping");
      if (hadBackupBrain) {
        options.runtimeSessions.clear(userId, preCheck.conversationId);
      }
      for (const [runId, entry] of pendingHandoffStarts) {
        if (entry.taskId !== preCheck.id) continue;
        pendingHandoffStarts.delete(runId);
        const t = pendingTimers.get(runId);
        if (t) {
          clearTimeout(t);
          pendingTimers.delete(runId);
        }
      }
      clearKeepOpenForTask(preCheck.id);
      clearCheckinTrackingForTask(preCheck.id);
      scheduledBusyRetries.delete(preCheck.id);
      const reopened = commitTask(userId, preCheck.id, (cur) => {
        requireValidBot(userId, cur.botId);
        if (cur.state !== "working") {
          assertActiveTaskCapacity(userId);
        }
        const taint = mergeTaskTaint(cur, runMeta);
        const next: Task = {
          ...cur,
          state: "working",
          ...(taint.tainted
            ? { tainted: true, taintSources: taint.taintSources }
            : {}),
          updatedAt: now(),
        };
        delete next.scheduledAt;
        delete next.settledAt;
        delete next.outcome;
        delete next.activeBackupBrain;
        clearCheckinFields(next);
        return next;
      });
      backupErrorRetries.delete(preCheck.id);
      if (!reopened) throw new RpcError(ErrorCode.NotFound, "Task not found");
      const mergedTaint = mergeTaskTaint(reopened, runMeta);
      const restartBrain = resolveEffectiveTaskBrain(userId, reopened);
      const sent = await options.send(
        userId,
        {
          conversationId: reopened.conversationId,
          text: message,
          ...(runMeta?.originDeviceId
            ? { originDeviceId: runMeta.originDeviceId }
            : {}),
        },
        {
          task: {
            taskId: reopened.id,
            ...(runMeta?.sourceRunId
              ? { sourceRunId: runMeta.sourceRunId }
              : {}),
            ...(mergedTaint.tainted
              ? { tainted: true, taintSources: mergedTaint.taintSources }
              : {}),
            ...(runMeta?.originDeviceId
              ? { originDeviceId: runMeta.originDeviceId }
              : {}),
            ...(restartBrain ? { brainOverride: restartBrain } : {}),
          },
        },
      );
      const latest = repo.get(userId, reopened.id) ?? reopened;
      const synced =
        latest.lastRunId !== sent.runId
          ? (commitTask(userId, latest.id, (cur) => {
              if (cur.lastRunId === sent.runId) return null;
              const next: Task = {
                ...cur,
                lastRunId: sent.runId,
                lastRunStatus: "running",
                updatedAt: now(),
              };
              delete next.scheduledAt;
              return next;
            }) ?? latest)
          : latest;
      return {
        task: synced,
        runId: sent.runId,
        delivery: "restarted",
        cancelledRun,
        cancelledApprovals,
        cancelledCheckins: hadCheckin ? 1 : 0,
      };
    }

    const activeNow =
      options.hasActiveRun?.(preCheck.conversationId) ??
      isActiveStatus(preCheck.lastRunStatus);
    // Validate effective brain override BEFORE mutating task state, and always pass it
    // on options.send so a steer-to-start race preserves both activeBackupBrain and brainOverride.
    const steerBrain = resolveEffectiveTaskBrain(userId, preCheck);
    const mergedTaint = mergeTaskTaint(preCheck, runMeta);
    const prepared = commitTask(userId, preCheck.id, (cur) => {
      requireValidBot(userId, cur.botId);
      if (cur.state !== "working") {
        assertActiveTaskCapacity(userId);
      }
      const taint = mergeTaskTaint(cur, runMeta);
      const next: Task = {
        ...cur,
        state: "working",
        ...(taint.tainted
          ? { tainted: true, taintSources: taint.taintSources }
          : {}),
        updatedAt: now(),
      };
      delete next.settledAt;
      delete next.outcome;
      if (!activeNow) {
        delete next.scheduledAt;
        clearCheckinFields(next, false);
      }
      return next;
    });
    if (!prepared) throw new RpcError(ErrorCode.NotFound, "Task not found");
    if (!activeNow) clearCheckinTrackingForTask(prepared.id);

    const sent = await options.send(
      userId,
      {
        conversationId: prepared.conversationId,
        text: message,
        ...(runMeta?.originDeviceId
          ? { originDeviceId: runMeta.originDeviceId }
          : {}),
      },
      {
        task: {
          taskId: prepared.id,
          allowSteer: true,
          ...(runMeta?.sourceRunId ? { sourceRunId: runMeta.sourceRunId } : {}),
          ...(mergedTaint.tainted
            ? { tainted: true, taintSources: mergedTaint.taintSources }
            : {}),
          ...(runMeta?.originDeviceId
            ? { originDeviceId: runMeta.originDeviceId }
            : {}),
          ...(steerBrain ? { brainOverride: steerBrain } : {}),
        },
      },
    );
    const latest = repo.get(userId, prepared.id) ?? prepared;
    if (sent.delivery === "steer") {
      return {
        task: latest,
        runId: sent.runId,
        delivery: "steer",
        cancelledRun: false,
        cancelledApprovals: 0,
        cancelledCheckins: 0,
      };
    }
    const synced =
      latest.lastRunId !== sent.runId
        ? (commitTask(userId, latest.id, (cur) => {
            if (cur.lastRunId === sent.runId) return null;
            const next: Task = {
              ...cur,
              lastRunId: sent.runId,
              lastRunStatus: "running",
              updatedAt: now(),
            };
            delete next.scheduledAt;
            return next;
          }) ?? latest)
        : latest;
    return {
      task: synced,
      runId: sent.runId,
      delivery: "started",
      cancelledRun: false,
      cancelledApprovals: 0,
      cancelledCheckins: 0,
    };
  };

  const scheduleCheckin = (
    userId: UserId,
    actor: TaskAuthor,
    input: ScheduleCheckinInput,
  ): Task => {
    assertAuthorizedActor(userId, actor);
    const delayMs = input.delayMs ?? TASK_CHECKIN_DEFAULT_SECONDS * 1000;
    if (
      !Number.isInteger(delayMs) ||
      delayMs < TASK_CHECKIN_MIN_SECONDS * 1000 ||
      delayMs > TASK_CHECKIN_MAX_SECONDS * 1000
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
        noteText.trim() === STALL_RECOVERY_PROMPT ||
        isAutoRecoveryPrompt(noteText))
    ) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "Check-in note cannot match an internal Hub recovery prompt",
      );
    }
    const saved = commitTask(userId, input.taskId, (cur) => {
      if (cur.state !== "working") {
        assertActiveTaskCapacity(userId);
      }
      const maxCheckins = maxCheckinsFor(cur, input.watch !== undefined);
      if ((cur.checkinCount ?? 0) >= maxCheckins) {
        throw new RpcError(
          ErrorCode.Conflict,
          "Maximum automatic check-ins reached; report current status to the user instead.",
        );
      }
      const at = now();
      let checkinWatch: TaskCheckinWatchState | undefined;
      if (input.watch !== undefined) {
        const w = input.watch;
        const taskBot = options.bots.get(userId, cur.botId);
        if (!taskBot || taskBot.archivedAt !== undefined) {
          throw new RpcError(
            ErrorCode.Conflict,
            "Task bot is archived or missing",
          );
        }
        let storedSpec: TaskCheckinWatchStoredSpec;
        if (w.kind === "tasks") {
          const uniqueIds = [...new Set(w.taskIds)];
          if (uniqueIds.includes(cur.id)) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "A task cannot watch itself",
            );
          }
          for (const childId of uniqueIds) {
            const child = repo.get(userId, childId);
            if (!child) {
              throw new RpcError(
                ErrorCode.NotFound,
                `Watched child task not found: ${childId}`,
              );
            }
          }
          storedSpec = {
            kind: "tasks",
            taskIds: uniqueIds,
            ...(w.mode !== undefined ? { mode: w.mode } : {}),
            ...(w.wakeOnFailure !== undefined
              ? { wakeOnFailure: w.wakeOnFailure }
              : {}),
            ...(w.wakeOnApproval !== undefined
              ? { wakeOnApproval: w.wakeOnApproval }
              : {}),
            ...(w.wakeOnStall !== undefined
              ? { wakeOnStall: w.wakeOnStall }
              : {}),
            ...(w.maxWaitSeconds !== undefined
              ? { maxWaitSeconds: w.maxWaitSeconds }
              : {}),
          };
        } else {
          if (w.doneRegex !== undefined) {
            const check = validateSafeRegex(w.doneRegex);
            if (!check.ok) {
              throw new RpcError(
                ErrorCode.InvalidParams,
                `Invalid watch doneRegex: ${check.error}`,
              );
            }
          }
          if (w.errorRegex !== undefined) {
            const check = validateSafeRegex(w.errorRegex);
            if (!check.ok) {
              throw new RpcError(
                ErrorCode.InvalidParams,
                `Invalid watch errorRegex: ${check.error}`,
              );
            }
          }
          if (w.kind === "command") {
            if (classifyShellCommand(w.command) === "destructive") {
              throw new RpcError(
                ErrorCode.InvalidParams,
                "Watch probe command cannot be destructive",
              );
            }
            if (
              w.nudge?.kind === "command" &&
              classifyShellCommand(w.nudge.command) === "destructive"
            ) {
              throw new RpcError(
                ErrorCode.InvalidParams,
                "Watch nudge command cannot be destructive",
              );
            }
          }
          let resolvedDeviceId: DeviceId;
          if (options.resolveWatchDevice) {
            const dev = options.resolveWatchDevice(userId, taskBot, w.device);
            if (!dev.ok) {
              throw new RpcError(
                dev.code === "forbidden"
                  ? ErrorCode.Forbidden
                  : ErrorCode.InvalidParams,
                dev.message,
              );
            }
            resolvedDeviceId = dev.deviceId;
          } else {
            resolvedDeviceId = w.device as DeviceId;
          }
          storedSpec =
            w.kind === "t3_thread"
              ? {
                  kind: "t3_thread",
                  deviceId: resolvedDeviceId,
                  threadId: w.threadId,
                  ...(w.messages !== undefined ? { messages: w.messages } : {}),
                  ...(w.nudgeOnStall !== undefined
                    ? { nudgeOnStall: w.nudgeOnStall }
                    : {}),
                  ...(w.stallSeconds !== undefined
                    ? { stallSeconds: w.stallSeconds }
                    : {}),
                  ...(w.maxNudges !== undefined
                    ? { maxNudges: w.maxNudges }
                    : {}),
                  ...(w.maxWaitSeconds !== undefined
                    ? { maxWaitSeconds: w.maxWaitSeconds }
                    : {}),
                  ...(w.doneRegex !== undefined
                    ? { doneRegex: w.doneRegex }
                    : {}),
                  ...(w.errorRegex !== undefined
                    ? { errorRegex: w.errorRegex }
                    : {}),
                }
              : {
                  kind: "command",
                  deviceId: resolvedDeviceId,
                  command: w.command,
                  ...(w.cwd !== undefined ? { cwd: w.cwd } : {}),
                  ...(w.doneExitCodes !== undefined
                    ? { doneExitCodes: w.doneExitCodes }
                    : {}),
                  ...(w.errorExitCodes !== undefined
                    ? { errorExitCodes: w.errorExitCodes }
                    : {}),
                  ...(w.nudge !== undefined ? { nudge: w.nudge } : {}),
                  ...(w.stallSeconds !== undefined
                    ? { stallSeconds: w.stallSeconds }
                    : {}),
                  ...(w.maxNudges !== undefined
                    ? { maxNudges: w.maxNudges }
                    : {}),
                  ...(w.maxWaitSeconds !== undefined
                    ? { maxWaitSeconds: w.maxWaitSeconds }
                    : {}),
                  ...(w.doneRegex !== undefined
                    ? { doneRegex: w.doneRegex }
                    : {}),
                  ...(w.errorRegex !== undefined
                    ? { errorRegex: w.errorRegex }
                    : {}),
                };
        }
        const maxWaitSeconds =
          w.maxWaitSeconds ?? TASK_WATCH_MAX_WAIT_DEFAULT_SECONDS;
        checkinWatch = {
          version: 1,
          spec: storedSpec,
          pollIntervalMs: delayMs,
          startedAt: at,
          maxWaitAt: at + maxWaitSeconds * 1000,
          pollCount: 0,
          nudgesSent: 0,
          totalNudgesSent: 0,
          consecutiveProbeErrors: 0,
        };
      }
      const taint = mergeTaskTaint(cur, input);
      const nextCheckinAt =
        checkinWatch?.spec.kind === "tasks"
          ? checkinWatch.maxWaitAt
          : at + delayMs;
      const next: Task = {
        ...cur,
        state: "working",
        checkinAt: nextCheckinAt,
        updatedAt: at,
        ...(taint.tainted
          ? { tainted: true, taintSources: taint.taintSources }
          : {}),
      };
      if (noteText !== undefined) next.checkinPrompt = noteText;
      else delete next.checkinPrompt;
      if (checkinWatch !== undefined) next.checkinWatch = checkinWatch;
      else delete next.checkinWatch;
      delete next.settledAt;
      delete next.outcome;
      return next;
    });
    if (!saved) throw new RpcError(ErrorCode.NotFound, "Task not found");
    checkinTransientRetries.delete(saved.id);
    registerTasksWatch(saved);
    if (saved.checkinWatch?.spec.kind === "tasks") {
      // Check immediately on the next microtask so children that already settled/failed/need approval
      // before `task_checkin` returned wake the coordinator with zero lost-wakeup race.
      queueMicrotask(() => {
        if (!closed && isFeatureEnabled()) {
          evaluateTasksWatchForParent(saved.userId, saved.id, now());
        }
      });
    }
    return saved;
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
    const candidate = parsedNote?.success ? parsedNote.data : undefined;
    const noteText =
      candidate !== undefined &&
      (candidate.trim() === RESTART_RECOVERY_PROMPT ||
        candidate.trim() === STALL_RECOVERY_PROMPT ||
        isAutoRecoveryPrompt(candidate))
        ? undefined
        : candidate;
    return commitTask(userId, taskId, (cur) => {
      if (
        cur.state !== "working" ||
        cur.checkinAt !== undefined ||
        (cur.checkinCount ?? 0) >= MAX_TASK_CHECKINS
      ) {
        return null;
      }
      const at = now();
      const next: Task = {
        ...cur,
        checkinAt: at + delaySeconds * 1000,
        updatedAt: at,
      };
      if (noteText !== undefined) next.checkinPrompt = noteText;
      else delete next.checkinPrompt;
      return next;
    });
  };

  const hasPendingCheckin = (userId: UserId, taskId: TaskId): boolean => {
    const cur = repo.get(userId, taskId);
    return cur?.state === "working" && cur.checkinAt !== undefined;
  };

  const removeTask = (current: Task): boolean => {
    stopTaskWork(current);
    progressTracker.delete(current.id);
    agentTracker.delete(current.id);
    if (
      !options.stream.deleteConversation(current.userId, current.conversationId)
    )
      return false;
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
    const cur = repo.get(userId, taskId);
    if (!cur) throw new RpcError(ErrorCode.NotFound, "Task not found");
    unregisterTasksWatch(cur.id);
    removeTask(cur);
    notifyTaskWatchers(cur.userId, cur.id, now());
    notifyParentTaskAgents(cur.userId, cur);
    return { ok: true, taskId: cur.id };
  };

  const onRunSettled = (run: Run): void => {
    const t = pendingTimers.get(run.id);
    if (t) {
      clearTimeout(t);
      pendingTimers.delete(run.id);
    }
    clearTrackedConversation(run.conversationId);
    queuedRetryAfter.clear();
    const waiters = conversationWaiters.get(run.conversationId);
    if (waiters) for (const notify of [...waiters]) notify();
    const handoff = pendingHandoffStarts.get(run.id);
    if (handoff) {
      pendingHandoffStarts.delete(run.id);
      if (!closed && run.status === "succeeded") {
        const task = repo.get(handoff.userId, handoff.taskId);
        if (task) {
          track(
            requestTaskRun(handoff.userId, task, handoff.prompt, {
              kind: "handoff",
              ...(handoff.originDeviceId
                ? { runMeta: { originDeviceId: handoff.originDeviceId } }
                : {}),
            }).then(() => {
              if (!closed) scheduleDrain();
            }),
          );
          return;
        }
      }
    }
    if (!closed) scheduleDrain();
  };

  const processRunEvent = (event: RunLifecycleEvent): void => {
    const run = event.data.run;
    if (
      event.type === "run.finished" &&
      (pendingHandoffStarts.has(run.id) ||
        conversationWaiters.has(run.conversationId))
    ) {
      const handle = setTimeout(() => onRunSettled(run), 0);
      handle.unref?.();
      pendingTimers.set(run.id, handle);
    }
    if (run.parentRunId !== undefined) {
      const parentConvTask = repo.getByConversation(
        run.userId,
        run.conversationId,
      );
      if (parentConvTask) {
        ensureAgentsHydrated(parentConvTask);
        const changed = agentTracker.recordRun(
          parentConvTask.id,
          toAgentRunInfo(run),
        );
        if (changed) {
          broadcastLiveProgress(run.userId, parentConvTask, {
            immediate: true,
          });
        }
      }
      return;
    }
    if (run.trigger !== "task" && run.trigger !== "user") return;
    const current = repo.getByConversation(run.userId, run.conversationId);
    if (!current) return;
    const runModelOrStatusChanged = agentTracker.recordRun(
      current.id,
      toAgentRunInfo(run),
    );

    if (event.type === "run.started") {
      if (run.trigger === "user") {
        checkinTransientRetries.delete(current.id);
        backupErrorRetries.delete(current.id);
      } else {
        const pc = pendingCheckinStarts.get(current.id);
        if (pc) {
          pendingCheckinStarts.delete(current.id);
          checkinRuns.set(run.id, {
            taskId: current.id,
            ...(pc.note !== undefined ? { note: pc.note } : {}),
            ...(pc.isRestartRecovery ? { isRestartRecovery: true } : {}),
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

    const shouldAutoSettle = (task: Task) =>
      event.type === "run.finished" &&
      run.status === "succeeded" &&
      task.state === "working" &&
      task.scheduledAt === undefined &&
      task.queuedAt === undefined &&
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
    const prevSrc = current.taintSources ?? [];
    const taintChanged =
      Boolean(current.tainted) !== nextTaint.tainted ||
      (nextTaint.tainted &&
        (prevSrc.length !== nextTaint.taintSources.length ||
          nextTaint.taintSources.some((s, i) => prevSrc[i] !== s)));
    const clearsCrash =
      !inOrphanSweep &&
      event.type === "run.finished" &&
      isHubRestart(run) &&
      (current.crashRecoveries ?? 0) > 0;
    const clearsQueue =
      event.type === "run.started" && current.queuedAt !== undefined;
    if (
      current.lastRunId === run.id &&
      current.lastRunStatus === run.status &&
      current.state === nextState &&
      !taintChanged &&
      !clearsCrash &&
      !clearsQueue
    ) {
      if (event.type === "run.finished") {
        trackedActiveTasks.delete(current.id);
        queuedRetryAfter.clear();
        scheduleDrain();
      }
      if (runModelOrStatusChanged) {
        broadcastLiveProgress(run.userId, current, { immediate: true });
        notifyParentTaskAgents(run.userId, current);
      }
      return;
    }

    let reportedRunId: RunId | undefined;
    let clearSessionForConv:
      | { userId: UserId; conversationId: ConversationId }
      | undefined;
    let pendingQuotaNotice:
      | {
          userId: UserId;
          taskId: TaskId;
          taskConversationId: ConversationId;
          targetConversationId?: ConversationId | undefined;
          taskTitle: string;
          bot?: Bot | undefined;
          kind: "failover" | "failed";
          primaryBrain?: BotBrain | undefined;
          backupBrain?: BotBrain | undefined;
          resetsAt?: number | undefined;
          errorMessage?: string | undefined;
        }
      | undefined;
    options.stream.commit((emit) => {
      const latest = repo.get(run.userId, current.id);
      if (
        !latest ||
        (event.type !== "run.started" &&
          latest.lastRunId !== undefined &&
          latest.lastRunId !== run.id)
      ) {
        return;
      }
      const reopened =
        event.type === "run.started" && latest.state === "settled";
      const autoSettled = shouldAutoSettle(latest);
      const settledAt = now();
      const finalMsg =
        event.type === "run.finished" &&
        (run.status === "succeeded" || run.status === "failed")
          ? options.messages.finalForRun(
              run.userId,
              latest.conversationId,
              run.id,
            )
          : null;
      const inferredOutcome = autoSettled
        ? inferAutoSettledOutcome(finalMsg?.text)
        : undefined;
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
        delete next.outcome;
      } else if (autoSettled) {
        next.settledAt = settledAt;
        if (inferredOutcome !== undefined) next.outcome = inferredOutcome;
        else delete next.outcome;
      }
      if (event.type === "run.started") {
        if (reopened) {
          progressTracker.resetForReopen(latest.id, run.startedAt);
        } else {
          ensureHydrated(latest);
          progressTracker.recordRunStarted(latest.id, run.startedAt);
        }
        delete next.scheduledAt;
        delete next.queuedAt;
        clearCheckinFields(next, run.trigger === "user");
        if (run.trigger === "user") {
          if (latest.activeBackupBrain) {
            clearSessionForConv = {
              userId: run.userId,
              conversationId: latest.conversationId,
            };
          }
          delete next.activeBackupBrain;
          backupErrorRetries.delete(latest.id);
        }
      }
      let autoRecovering = false;
      let clearTransientRetries = false;
      let nextCheckinRetryCount: number | undefined;
      let nextBackupRetryCount: number | undefined;
      let quotaFailureReportText: string | undefined;
      const reportBackupBrainLabel =
        event.type === "run.finished" &&
        run.status === "succeeded" &&
        latest.activeBackupBrain
          ? formatBrainLabel(run.userId, latest.activeBackupBrain)
          : undefined;
      const checkinRun =
        event.type === "run.finished" ? checkinRuns.get(run.id) : undefined;
      if (event.type === "run.finished") {
        if (run.status === "succeeded") {
          clearTransientRetries = true;
          delete next.stallRecoveries;
          delete next.crashRecoveries;
          delete next.errorRecoveries;
          if (next.state === "settled") {
            clearCheckinFields(next);
            delete next.activeBackupBrain;
          }
        } else if (isHubRestart(run)) {
          if (!inOrphanSweep) delete next.crashRecoveries;
        } else if (run.status === "cancelled") {
          clearCheckinFields(next, false);
        } else if (
          run.status === "failed" &&
          run.error?.code === "stall_timeout" &&
          latest.state === "working" &&
          latest.checkinAt === undefined &&
          (latest.checkinCount ?? 0) < MAX_TASK_CHECKINS
        ) {
          const prevStall = latest.stallRecoveries ?? 0;
          if (prevStall < MAX_TASK_STALL_RECOVERIES) {
            next.stallRecoveries = prevStall + 1;
            next.checkinAt = next.updatedAt + STALL_RECOVERY_DELAY_MS;
            next.checkinPrompt = STALL_RECOVERY_PROMPT;
            if (prevStall >= 1) {
              clearSessionForConv = {
                userId: run.userId,
                conversationId: latest.conversationId,
              };
            }
            autoRecovering = true;
          }
        } else if (
          run.status === "failed" &&
          checkinRun?.taskId === latest.id &&
          isTransientSessionOpenError(run.error) &&
          latest.state === "working" &&
          latest.checkinAt === undefined &&
          (checkinTransientRetries.get(latest.id) ?? 0) <
            MAX_CHECKIN_TRANSIENT_RETRIES &&
          (checkinRun.isRestartRecovery === true ||
            (latest.checkinCount ?? 0) < MAX_TASK_CHECKINS)
        ) {
          nextCheckinRetryCount =
            (checkinTransientRetries.get(latest.id) ?? 0) + 1;
          next.checkinAt = next.updatedAt + CHECKIN_TRANSIENT_RETRY_DELAY_MS;
          next.checkinPrompt = checkinRun.isRestartRecovery
            ? RESTART_RECOVERY_PROMPT
            : (checkinRun.note ?? CHECKIN_TRANSIENT_RETRY_PROMPT);
          autoRecovering = true;
        } else if (
          run.status === "failed" &&
          latest.state === "working" &&
          (latest.errorRecoveries ?? 0) < MAX_TASK_ERROR_RECOVERIES
        ) {
          const rawSteps = repo.recentTraceSteps(run.userId, run.id, 40);
          const bloat = detectRunBloatSignals(run, rawSteps);
          const prevRecoveries = latest.errorRecoveries ?? 0;
          const classification = classifyRunError({
            status: run.status,
            error: run.error,
            stepCount: bloat.stepCount,
            inputTokens: bloat.inputTokens,
            hadImageRead: bloat.hadImageRead,
            attempt: prevRecoveries,
            isTask: true,
          });
          // If the run already armed a check-in before crashing, only let a big_error
          // supersede it so the next turn fails over to Backup Brain instead of retrying a dead primary (Carbon C6).
          const canRecoverWithCheckin =
            latest.checkinAt === undefined ||
            (classification.immediateBackupFailover &&
              !latest.activeBackupBrain);
          if (
            canRecoverWithCheckin &&
            classification.category !== "non_retryable"
          ) {
            // Keep only structured tool names and status/error codes (never lift untrusted tool prose out of fences; Opus M3).
            const recentSteps: string[] = [];
            for (const s of rawSteps) {
              if (s.kind === "tool_call") {
                const rawTool =
                  typeof s.data.tool === "string" ? s.data.tool : "tool";
                const safeTool = sanitizeSingleLine(rawTool, 80) || "tool";
                recentSteps.push(`Called ${safeTool}`);
              } else if (s.kind === "tool_result") {
                const status =
                  typeof s.data.status === "string" ? s.data.status : "done";
                const exitCode =
                  typeof s.data.exitCode === "number"
                    ? ` (exit ${s.data.exitCode})`
                    : "";
                const errObj =
                  s.data.error &&
                  typeof s.data.error === "object" &&
                  !Array.isArray(s.data.error)
                    ? (s.data.error as Record<string, unknown>)
                    : undefined;
                const errCode =
                  typeof errObj?.code === "string"
                    ? ` (${sanitizeSingleLine(errObj.code, 40)})`
                    : "";
                recentSteps.push(
                  status === "ok"
                    ? `Tool succeeded${exitCode}`
                    : `Tool ${sanitizeSingleLine(status, 24)}${errCode}`,
                );
              }
            }
            const assignedBot = options.bots.get(run.userId, latest.botId);

            if (!latest.activeBackupBrain) {
              const exhaustedPrimary =
                prevRecoveries >= MAX_TASK_PRIMARY_ERROR_RETRIES;
              const checkInSessionOpenExhausted =
                checkinRun?.taskId === latest.id &&
                isTransientSessionOpenError(run.error);
              const wantBackupFailover =
                classification.immediateBackupFailover ||
                exhaustedPrimary ||
                checkInSessionOpenExhausted;
              if (wantBackupFailover) {
                const primaryOrOverride =
                  latest.brainOverride ??
                  (assignedBot
                    ? effectivePrimaryBrain(
                        assignedBot,
                        options.resolvePresetBrain,
                      )
                    : undefined);
                const failedBrain = run.brain ?? primaryOrOverride;
                const triedBrains: BotBrain[] = [];
                if (primaryOrOverride) triedBrains.push(primaryOrOverride);
                if (
                  failedBrain &&
                  !sameBotBrain(failedBrain, primaryOrOverride)
                ) {
                  triedBrains.push(failedBrain);
                }
                const backup =
                  assignedBot && options.resolveBackupBrain
                    ? options.resolveBackupBrain(
                        run.userId,
                        assignedBot,
                        failedBrain,
                        triedBrains.length > 0 ? triedBrains : undefined,
                      )
                    : null;
                if (backup) {
                  next.activeBackupBrain = backup;
                  next.errorRecoveries = prevRecoveries + 1;
                  next.checkinAt = next.updatedAt + backupFailoverDelayMs;
                  next.checkinPrompt = buildRecoveryContinuationPrompt({
                    errorReason: classification.reason,
                    sessionReset: true,
                    switchedToBackup: backup,
                    recentSteps,
                    isTask: true,
                  });
                  clearSessionForConv = {
                    userId: run.userId,
                    conversationId: latest.conversationId,
                  };
                  autoRecovering = true;
                  if (
                    classification.isQuota === true ||
                    isQuotaError(run.error)
                  ) {
                    const failedResetsAt =
                      failedBrain?.kind === "harness"
                        ? options.runtimeLimitUntil?.(
                            failedBrain.runtimeId,
                            failedBrain.accountId,
                          )
                        : undefined;
                    const targetConv = resolveTaskTargetConversation(
                      targetEnsurer,
                      run.userId,
                      next,
                    );
                    pendingQuotaNotice = {
                      userId: run.userId,
                      taskId: latest.id,
                      taskConversationId: latest.conversationId,
                      ...(targetConv && targetConv.id !== latest.conversationId
                        ? { targetConversationId: targetConv.id }
                        : {}),
                      taskTitle: latest.title,
                      ...(assignedBot ? { bot: assignedBot } : {}),
                      kind: "failover",
                      primaryBrain: failedBrain,
                      backupBrain: backup,
                      resetsAt: failedResetsAt,
                      errorMessage: run.error?.message,
                    };
                  }
                  options.logger?.warn(
                    "failing over background task to backup brain",
                    {
                      taskId: latest.id,
                      runId: run.id,
                      category: classification.category,
                      backupBrain: brainDisplayLabel(backup),
                      errorRecoveries: next.errorRecoveries,
                    },
                  );
                }
              } else {
                const delayMs =
                  errorBackoffStepsMs[
                    Math.min(prevRecoveries, errorBackoffStepsMs.length - 1)
                  ] ?? recoveryBackoffMs(prevRecoveries);
                next.errorRecoveries = prevRecoveries + 1;
                next.checkinAt = next.updatedAt + delayMs;
                next.checkinPrompt = buildRecoveryContinuationPrompt({
                  errorReason: classification.reason,
                  sessionReset: classification.shouldResetSession,
                  recentSteps,
                  isTask: true,
                });
                if (classification.shouldResetSession) {
                  clearSessionForConv = {
                    userId: run.userId,
                    conversationId: latest.conversationId,
                  };
                }
                autoRecovering = true;
                options.logger?.warn(
                  "scheduling automatic error recovery for background task",
                  {
                    taskId: latest.id,
                    runId: run.id,
                    category: classification.category,
                    resetSession: classification.shouldResetSession,
                    attempt: next.errorRecoveries,
                    delayMs,
                  },
                );
              }
            } else {
              const backupAttempts = Math.max(
                backupErrorRetries.get(latest.id) ?? 0,
                countPersistedBackupRetries(run.userId, latest.conversationId),
              );
              if (
                classification.category !== "big_error" &&
                backupAttempts < MAX_TASK_BACKUP_ERROR_RETRIES
              ) {
                nextBackupRetryCount = backupAttempts + 1;
                next.errorRecoveries = prevRecoveries + 1;
                next.checkinAt = next.updatedAt + backupRetryDelayMs;
                next.checkinPrompt = buildRecoveryContinuationPrompt({
                  errorReason: classification.reason,
                  sessionReset: true,
                  recentSteps,
                  isTask: true,
                });
                clearSessionForConv = {
                  userId: run.userId,
                  conversationId: latest.conversationId,
                };
                autoRecovering = true;
                options.logger?.warn(
                  "scheduling bounded backup-brain retry for background task",
                  {
                    taskId: latest.id,
                    runId: run.id,
                    category: classification.category,
                    backupRetry: nextBackupRetryCount,
                    delayMs: backupRetryDelayMs,
                  },
                );
              }
            }
          }
        }
      }
      if (
        event.type === "run.finished" &&
        run.status === "failed" &&
        !autoRecovering &&
        isQuotaError(run.error)
      ) {
        const assignedBot = options.bots.get(run.userId, latest.botId);
        const failedBrain =
          run.brain ??
          latest.activeBackupBrain ??
          latest.brainOverride ??
          (assignedBot
            ? effectivePrimaryBrain(assignedBot, options.resolvePresetBrain)
            : undefined);
        const failedResetsAt =
          failedBrain?.kind === "harness"
            ? options.runtimeLimitUntil?.(
                failedBrain.runtimeId,
                failedBrain.accountId,
              )
            : undefined;
        quotaFailureReportText = quotaNotice.formatNotice({
          userId: run.userId,
          ...(assignedBot ? { bot: assignedBot } : {}),
          kind: "failed",
          primaryBrain: failedBrain,
          resetsAt: failedResetsAt,
          errorMessage: run.error?.message,
          subject: "task",
        });
        pendingQuotaNotice = {
          userId: run.userId,
          taskId: latest.id,
          taskConversationId: latest.conversationId,
          taskTitle: latest.title,
          ...(assignedBot ? { bot: assignedBot } : {}),
          kind: "failed",
          primaryBrain: failedBrain,
          resetsAt: failedResetsAt,
          errorMessage: run.error?.message,
        };
      }
      const saved = repo.update(run.userId, next);
      if (!saved) return;
      if (autoSettled) {
        const removedRepos =
          options.permissionGrants?.deleteForTask(run.userId, saved.id) ?? [];
        if (removedRepos.length > 0) {
          options.onRemovedRepoGrants?.(removedRepos);
        }
      }
      if (clearTransientRetries) {
        checkinTransientRetries.delete(saved.id);
        backupErrorRetries.delete(saved.id);
      } else {
        if (nextCheckinRetryCount !== undefined) {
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
        if (nextBackupRetryCount !== undefined) {
          backupErrorRetries.set(saved.id, nextBackupRetryCount);
        }
      }
      emitDecoratedTask(emit, run.userId, saved, { at: saved.updatedAt });
      const waitingForCheckin =
        (run.status === "succeeded" || run.status === "failed") &&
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
          const reportMsg = options.messages.create(run.userId, {
            id: newId("message"),
            conversationId: targetConv.id,
            role: "assistant",
            text: formatTaskReport({
              title: saved.title,
              state: saved.state,
              outcome: saved.outcome,
              status: run.status,
              botName: assignedBot?.name,
              includeBotName: saved.botId !== targetConv.botId,
              answerText: finalMsg?.text,
              errorMessage: quotaFailureReportText ?? run.error?.message,
              ...(reportBackupBrainLabel
                ? { backupBrainLabel: reportBackupBrainLabel }
                : {}),
            }),
            final: true,
            runId: run.id,
            ...(finalMsg?.attachments?.length
              ? { attachments: finalMsg.attachments }
              : {}),
            ...(finalMsg?.desktops?.length
              ? { desktops: finalMsg.desktops }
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
    if (clearSessionForConv) {
      options.runtimeSessions.clear(
        clearSessionForConv.userId,
        clearSessionForConv.conversationId,
      );
    }
    if (pendingQuotaNotice) {
      quotaNotice.post({
        userId: pendingQuotaNotice.userId,
        conversationId: pendingQuotaNotice.taskConversationId,
        ...(pendingQuotaNotice.bot ? { bot: pendingQuotaNotice.bot } : {}),
        kind: pendingQuotaNotice.kind,
        primaryBrain: pendingQuotaNotice.primaryBrain,
        backupBrain: pendingQuotaNotice.backupBrain,
        resetsAt: pendingQuotaNotice.resetsAt,
        errorMessage: pendingQuotaNotice.errorMessage,
        subject: "task",
      });
      if (
        pendingQuotaNotice.kind === "failover" &&
        pendingQuotaNotice.targetConversationId &&
        pendingQuotaNotice.targetConversationId !==
          pendingQuotaNotice.taskConversationId
      ) {
        quotaNotice.post({
          userId: pendingQuotaNotice.userId,
          conversationId: pendingQuotaNotice.targetConversationId,
          ...(pendingQuotaNotice.bot ? { bot: pendingQuotaNotice.bot } : {}),
          kind: "failover",
          primaryBrain: pendingQuotaNotice.primaryBrain,
          backupBrain: pendingQuotaNotice.backupBrain,
          resetsAt: pendingQuotaNotice.resetsAt,
          errorMessage: pendingQuotaNotice.errorMessage,
          taskTitle: pendingQuotaNotice.taskTitle,
          scopeKey: `${pendingQuotaNotice.targetConversationId}:task:${pendingQuotaNotice.taskId}`,
        });
      }
    }
    if (reportedRunId !== undefined) rememberReported(reportedRunId);
    if (event.type === "run.finished") {
      trackedActiveTasks.delete(current.id);
      queuedRetryAfter.clear();
      scheduleDrain();
    }
    if (
      event.type === "run.finished" ||
      (event.type === "run.updated" && run.status === "awaiting_approval")
    ) {
      notifyTaskWatchers(run.userId, current.id, now());
    }
    if (runModelOrStatusChanged) {
      const latestAfter = repo.get(run.userId, current.id) ?? current;
      broadcastLiveProgress(run.userId, latestAfter, { immediate: true });
      notifyParentTaskAgents(run.userId, latestAfter);
    }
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

  const onTodoWrite = (
    userId: UserId,
    conversationId: ConversationId,
    items: readonly TodoItem[],
  ): void => {
    if (closed || !isFeatureEnabled()) return;
    const cur = repo.getByConversation(userId, conversationId);
    if (cur?.state !== "working") return;
    ensureHydrated(cur);
    const at = now();
    const res = progressTracker.recordChecklist(cur.id, items, at);
    if (res.changed) {
      broadcastLiveProgress(userId, cur, { immediate: true });
    }
  };

  const onTraceStep = (step: TraceStep): void => {
    if (closed || !isFeatureEnabled()) return;
    const cur = repo.getByConversation(step.userId, step.conversationId);
    if (!cur) return;

    if (cur.state === "working") {
      const at = now();
      const entryBefore = ensureHydrated(cur);
      ensureAgentsHydrated(cur);
      const wasFirstActivity = entryBefore.activityCount === 0;
      const recorded = progressTracker.recordTraceStep(cur.id, step, at);
      const agentsChanged = agentTracker.recordTraceStep(cur.id, step);
      if (recorded.checklistChanged || agentsChanged) {
        broadcastLiveProgress(step.userId, cur, { immediate: true });
      } else if (recorded.activityChanged) {
        broadcastLiveProgress(step.userId, cur, {
          immediate: wasFirstActivity,
        });
      }
    }

    if (
      step.kind !== "tool_result" ||
      step.status === "cancelled" ||
      step.status === "denied"
    ) {
      return;
    }
    if (
      cur.state !== "working" ||
      (cur.crashRecoveries ?? 0) === 0 ||
      cur.lastRunId === undefined
    ) {
      return;
    }
    const currentRun = options.runs?.get(step.userId, cur.lastRunId);
    if (!currentRun) return;
    if (
      step.runId !== cur.lastRunId &&
      options.runs?.get(step.userId, step.runId)?.parentRunId !== cur.lastRunId
    ) {
      return;
    }
    if (now() - currentRun.startedAt < restartProgressMinRuntimeMs) return;
    commitTask(step.userId, cur.id, (latest) => {
      if (
        latest.state !== "working" ||
        (latest.crashRecoveries ?? 0) === 0 ||
        latest.lastRunId !== cur.lastRunId
      ) {
        return null;
      }
      const next: Task = { ...latest, updatedAt: now() };
      delete next.crashRecoveries;
      return next;
    });
  };

  const onCleanShutdown = (): void => {
    if (closed) return;
    const tasksWithStreak = repo.workingWithCrashRecoveries();
    if (!tasksWithStreak.length) return;
    options.stream.commit((emit) => {
      for (const task of tasksWithStreak) {
        const latest = repo.get(task.userId, task.id);
        if (
          latest?.state !== "working" ||
          (latest.crashRecoveries ?? 0) === 0
        ) {
          continue;
        }
        const next: Task = { ...latest };
        delete next.crashRecoveries;
        const saved = repo.update(latest.userId, next);
        if (saved) emitDecoratedTask(emit, latest.userId, saved);
      }
    });
  };

  const interactiveTaskConversation = (
    userId: UserId,
    event: Event | EventInput,
  ): ConversationId | undefined => {
    if (event.type === "approval.requested") {
      const a = event.data.approval;
      return a.status === "pending" &&
        a.userId === userId &&
        (a.deciderId === undefined || a.deciderId === a.userId)
        ? a.conversationId
        : undefined;
    }
    if (event.type === "secret.requested") {
      const r = event.data.request;
      return r.status === "pending" && r.userId === userId
        ? r.conversationId
        : undefined;
    }
    if (event.type === "browser.help" || event.type === "desktop.help") {
      const h = event.data.help;
      return h.status === "waiting" && h.userId === userId
        ? h.conversationId
        : undefined;
    }
    if (event.type === "secret.quarantined") {
      const q = event.data.quarantine;
      if (q.status !== "pending" || q.userId !== userId) return undefined;
      const runId =
        q.runId ??
        options.db
          .query<{ run_id: string | null }, [string, string]>(
            "SELECT run_id FROM secret_quarantines WHERE id = ? AND user_id = ?",
          )
          .get(q.id, userId)?.run_id ??
        undefined;
      return runId
        ? options.runs?.get(userId, runId as RunId)?.conversationId
        : undefined;
    }
    return undefined;
  };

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

  const onTaskStateHint = (event: Event | EventInput): void => {
    if (closed || !isFeatureEnabled()) return;
    let userId: UserId | undefined;
    let conversationId: ConversationId | undefined;
    if (
      event.type === "approval.requested" ||
      event.type === "approval.resolved"
    ) {
      userId = event.data.approval.userId;
      conversationId = event.data.approval.conversationId;
    } else if (
      event.type === "secret.requested" ||
      event.type === "secret.resolved"
    ) {
      userId = event.data.request.userId;
      conversationId = event.data.request.conversationId;
    } else if (event.type === "browser.help" || event.type === "desktop.help") {
      userId = event.data.help.userId;
      conversationId = event.data.help.conversationId;
    } else {
      return;
    }
    const cur = repo.getByConversation(userId, conversationId);
    if (cur?.state !== "working") return;
    broadcastLiveProgress(userId, cur, { force: true });
    if (
      event.type === "approval.requested" ||
      event.type === "secret.requested" ||
      event.type === "browser.help" ||
      event.type === "desktop.help"
    ) {
      notifyTaskWatchers(userId, cur.id, now());
    }
  };

  const canResume = (task: Task): boolean => {
    const user = options.users.get(task.userId);
    if (!user || user.disabled) return false;
    const bot = options.bots.get(task.userId, task.botId);
    return !!bot && bot.archivedAt === undefined;
  };
  const handoffPendingTasks = () =>
    new Set([...pendingHandoffStarts.values()].map((e) => e.taskId));

  const syncEndedRun = (emit: Emit, ended: Run): void => {
    const task = repo.getByConversation(ended.userId, ended.conversationId);
    if (!task || task.lastRunId !== ended.id) return;
    const clearCheckin =
      ended.status === "cancelled" &&
      ended.error?.code !== HUB_RESTART_ERROR_CODE &&
      (task.checkinAt !== undefined || task.checkinPrompt !== undefined);
    if (task.lastRunStatus === ended.status && !clearCheckin) return;
    const next: Task = { ...task, lastRunStatus: ended.status };
    if (clearCheckin) clearCheckinFields(next, false);
    const saved = repo.update(ended.userId, next);
    if (saved) emitDecoratedTask(emit, ended.userId, saved);
  };

  const sweepOrphanedRuns = (at: number): ReadonlySet<RunId> => {
    const abort = options.runs?.abortOrphaned;
    if (!abort) return new Set();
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
          options.reconcileOrphanedRunUsage
            ? (run) => options.reconcileOrphanedRunUsage?.(run, at)
            : undefined,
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

  const hasLegacyPauseNotice = (task: Task): boolean => {
    if (task.lastRunId === undefined) return false;
    const target = resolveTaskTargetConversation(
      targetEnsurer,
      task.userId,
      task,
    );
    if (!target || target.id === task.conversationId) return false;
    return Boolean(
      options.messages
        .finalForRun(task.userId, target.id, task.lastRunId)
        ?.text.startsWith("**Task paused"),
    );
  };

  const applyRestartRecovery = (
    task: Task,
    at: number,
    baseDelayMs: number,
    slot: number,
    wasCrashOrOrphan: boolean,
  ): "scheduled" | "skipped" => {
    let outcome = "skipped" as "scheduled" | "skipped";
    let scheduledAt = 0;
    let appliedBackoffMs = 0;
    commitTask(task.userId, task.id, (cur) => {
      if (
        cur.state !== "working" ||
        cur.scheduledAt !== undefined ||
        cur.checkinAt !== undefined ||
        cur.lastRunId !== task.lastRunId ||
        hasLegacyPauseNotice(cur)
      ) {
        return null;
      }
      let backoffMs = 0;
      const next: Task = {
        ...cur,
        lastRunStatus: "cancelled",
        checkinPrompt: RESTART_RECOVERY_PROMPT,
        updatedAt: at,
      };
      if (!wasCrashOrOrphan) {
        delete next.crashRecoveries;
      } else {
        const lastRun =
          cur.lastRunId !== undefined && options.runs
            ? options.runs.get(cur.userId, cur.lastRunId)
            : null;
        const durationMs = lastRun
          ? (lastRun.finishedAt ?? at) - lastRun.startedAt
          : 0;
        const madeProgress =
          cur.lastRunId !== undefined &&
          durationMs >= restartProgressMinRuntimeMs &&
          repo.hasCompletedToolCall(cur.userId, cur.lastRunId);
        const notRapid =
          lastRun !== null &&
          lastRun !== undefined &&
          at - lastRun.startedAt >= restartRapidWindowMs;
        const prevStreak = cur.crashRecoveries ?? 0;
        const streak = madeProgress || notRapid ? 1 : prevStreak + 1;
        backoffMs = restartCrashBackoffMs(streak, crashBackoffStepsMs);
        next.crashRecoveries = streak;
      }
      next.checkinAt = at + baseDelayMs + slot * startupStaggerMs + backoffMs;
      outcome = "scheduled";
      scheduledAt = next.checkinAt;
      appliedBackoffMs = backoffMs;
      return next;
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

  const lastRunInterruptedByRestart = (task: Task): boolean =>
    task.lastRunId !== undefined &&
    isHubRestart(options.runs?.get(task.userId, task.lastRunId));

  const recoverInterruptedTasks = () => {
    const result = { sweptRuns: 0, scheduled: 0, paused: 0 };
    if (closed || !isFeatureEnabled()) return result;
    const at = now();
    let sweptRunIds: ReadonlySet<RunId> = new Set();
    if (!orphanRunSweepDone) {
      orphanRunSweepDone = true;
      sweptRunIds = sweepOrphanedRuns(at);
      result.sweptRuns = sweptRunIds.size;
    }
    if (options.runs) {
      const stale = repo.workingWithUnfinishedStatus();
      if (stale.length) {
        options.stream.commit((emit) => {
          for (const task of stale) {
            if (task.lastRunId === undefined) continue;
            const run = options.runs?.get(task.userId, task.lastRunId);
            if (run && TERMINAL.has(run.status)) syncEndedRun(emit, run);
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
        (options.hasActiveRun?.(task.conversationId) ?? false) ||
        repo.hasPendingInteractive(task.userId, task.conversationId) ||
        !lastRunInterruptedByRestart(task)
      ) {
        continue;
      }
      if (
        applyRestartRecovery(
          task,
          at,
          startupBaseDelayMs,
          slot,
          task.lastRunId !== undefined && sweptRunIds.has(task.lastRunId),
        ) === "scheduled"
      ) {
        result.scheduled += 1;
        slot += 1;
      }
    }
    if (result.sweptRuns > 0 || result.scheduled > 0) {
      options.logger?.info("recovered tasks after a Hub restart", result);
    }
    return result;
  };

  const sweepOrphanedWorkingTasks = (at: number): number => {
    const { hasActiveRun, runs } = options;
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
      let wasCrashOrOrphan = false;
      if (isActiveStatus(task.lastRunStatus)) {
        const run = runs.get(task.userId, task.lastRunId);
        if (run && TERMINAL.has(run.status)) {
          if (!isHubRestart(run)) {
            options.stream.commit((emit) => syncEndedRun(emit, run));
            continue;
          }
        } else if (run) {
          if (!runs.update) continue;
          const update = runs.update;
          const wasUserStopped = run.error?.code === USER_STOPPED_ERROR_CODE;
          const runId = task.lastRunId;
          inOrphanSweep = true;
          try {
            options.stream.commit((emit) => {
              const reconciledUsage = options.reconcileOrphanedRunUsage?.(
                run,
                at,
              );
              const ended = update(task.userId, runId, {
                status: "cancelled",
                error: wasUserStopped ? null : HUB_RESTART_ERROR,
                ...(reconciledUsage ? { usage: reconciledUsage } : {}),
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
            runId,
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
      if (
        applyRestartRecovery(task, at, 0, slot, wasCrashOrOrphan) ===
        "scheduled"
      ) {
        slot += 1;
      }
    }
    return slot;
  };

  const dispatchTask = (
    task: Task,
    prompt: string,
    clearScheduleOnFail: boolean,
    retryContext:
      | { kind: "scheduled" }
      | { kind: "checkin"; note?: string | undefined }
      | { kind: "restart_recovery" }
      | { kind: "error_recovery"; resetSession?: boolean | undefined },
  ) => {
    firing.add(task.id);
    track(
      startTaskRun(
        task.userId,
        task,
        prompt,
        undefined,
        clearScheduleOnFail,
        retryContext,
      )
        .then(() => undefined)
        .finally(() => firing.delete(task.id)),
    );
  };

  const wakeTaskFromWatch = (
    task: Task,
    watch: TaskCheckinWatchState,
    wake: {
      reason: WatchWakeReason;
      summary: string;
      snippet?: string | undefined;
      taintedOutput: boolean;
    },
    atMs: number,
  ): void => {
    if (closed || !isFeatureEnabled()) return;
    const activeState = getActiveSlotState();
    const lane = effectiveTaskLane(task);
    const coordinator = isCoordinatorTask(task);
    const maxCheckins = maxCheckinsFor(task, true);
    const canStartNow =
      canLaneStart(lane, activeState.counts, laneCaps, coordinator) &&
      !activeState.activeConversations.has(task.conversationId);
    const nextCount = (task.checkinCount ?? 0) + 1;
    const isEventDriven = watch.spec.kind === "tasks";
    const dispatchPrompt = formatWatchWakeupPrompt({
      attempt: nextCount,
      maxCheckins,
      reason: wake.reason,
      summary: wake.summary,
      pollCount: watch.pollCount,
      nudgesSent: watch.nudgesSent,
      note: task.checkinPrompt,
      snippet: wake.snippet,
      eventDriven: isEventDriven,
    });
    const wakeTaint = wake.taintedOutput
      ? { tainted: true, taintSources: ["shell" as const] }
      : undefined;
    if (!canStartNow) {
      const latest = repo.get(task.userId, task.id);
      if (
        latest?.state !== "working" ||
        latest.checkinWatch?.startedAt !== watch.startedAt ||
        isActiveStatus(latest.lastRunStatus) ||
        repo.hasPendingInteractive(task.userId, latest.conversationId) ||
        (latest.checkinCount ?? 0) >= maxCheckins
      ) {
        return;
      }
      unregisterTasksWatch(task.id);
      enqueueTask(task.userId, task.id, {
        prompt: dispatchPrompt,
        kind: "checkin",
        ...(latest.checkinPrompt !== undefined
          ? { note: latest.checkinPrompt }
          : {}),
        ...(wakeTaint ? { meta: wakeTaint } : {}),
        clearCheckin: true,
        incrementCheckinCount: true,
      });
      return;
    }
    let checkinNote: string | undefined;
    const updated = commitTask(task.userId, task.id, (cur) => {
      if (
        cur.state !== "working" ||
        cur.checkinWatch === undefined ||
        cur.checkinWatch.startedAt !== watch.startedAt ||
        isActiveStatus(cur.lastRunStatus) ||
        repo.hasPendingInteractive(task.userId, cur.conversationId) ||
        (cur.checkinCount ?? 0) >= maxCheckins
      ) {
        return null;
      }
      checkinNote = cur.checkinPrompt;
      const taint = wakeTaint ? mergeTaskTaint(cur, wakeTaint) : undefined;
      const next: Task = {
        ...cur,
        checkinCount: (cur.checkinCount ?? 0) + 1,
        updatedAt: atMs,
        ...(taint?.tainted
          ? { tainted: true, taintSources: taint.taintSources }
          : {}),
      };
      delete next.checkinAt;
      delete next.checkinPrompt;
      delete next.checkinWatch;
      return next;
    });
    if (!updated) return;
    unregisterTasksWatch(task.id);
    dispatchingSlots.set(task.id, {
      conversationId: task.conversationId,
      lane,
      isCoordinator: coordinator,
    });
    pendingCheckinStarts.set(task.id, {
      ...(checkinNote !== undefined ? { note: checkinNote } : {}),
    });
    dispatchTask(updated, dispatchPrompt, false, {
      kind: "checkin",
      note: checkinNote,
    });
  };

  const evaluateTasksWatchForParent = (
    userId: UserId,
    parentTaskId: TaskId,
    atMs: number,
  ): boolean => {
    if (closed || !isFeatureEnabled()) return false;
    if (firing.has(parentTaskId)) return false;
    const parent = repo.get(userId, parentTaskId);
    if (
      parent?.state !== "working" ||
      parent.checkinWatch?.spec.kind !== "tasks" ||
      isActiveStatus(parent.lastRunStatus) ||
      repo.hasPendingInteractive(userId, parent.conversationId)
    ) {
      return false;
    }
    const watch = parent.checkinWatch;
    if (watch?.spec.kind !== "tasks") return false;
    const spec = watch.spec;
    const children: WatchedChildTaskSnapshot[] = spec.taskIds.map((childId) => {
      const child = repo.get(userId, childId);
      if (!child) {
        return {
          id: childId,
          title: childId,
          exists: false,
          state: "missing",
        };
      }
      const snap = inspectTaskSnapshot(child, "", inspectDeps(atMs), {
        includeDetails: false,
      });
      const liveState = snap.summary.liveState;
      const autoRecovering =
        child.state === "working" &&
        child.checkinAt !== undefined &&
        (child.checkinPrompt === RESTART_RECOVERY_PROMPT ||
          child.checkinPrompt === STALL_RECOVERY_PROMPT ||
          isAutoRecoveryPrompt(child.checkinPrompt));
      const detail =
        snap.summary.blockerSummary ??
        snap.summary.stallDetail ??
        snap.inspection.run?.error;
      return {
        id: child.id,
        title: child.title,
        exists: true,
        state: child.state,
        ...(child.outcome !== undefined ? { outcome: child.outcome } : {}),
        ...(child.lastRunStatus !== undefined
          ? { lastRunStatus: child.lastRunStatus }
          : {}),
        liveState,
        ...(autoRecovering ? { autoRecovering: true } : {}),
        ...(detail ? { detail } : {}),
        ...(child.tainted ? { tainted: true } : {}),
      };
    });
    const decision = evaluateTasksWatch({
      state: watch,
      children,
      now: atMs,
    });
    if (decision.action !== "wake") return false;
    wakeTaskFromWatch(parent, watch, decision, atMs);
    return true;
  };

  const notifyTaskWatchers = (
    userId: UserId,
    childTaskId: TaskId,
    atMs: number,
  ): void => {
    if (closed || !isFeatureEnabled()) return;
    if (taskWatchers.size === 0) {
      rebuildTasksWatchIndex();
    }
    const watchers = taskWatchers.get(childTaskId);
    if (!watchers || watchers.size === 0) return;
    for (const parentId of [...watchers]) {
      evaluateTasksWatchForParent(userId, parentId, atMs);
    }
  };

  const tick = (): void => {
    if (closed || !isFeatureEnabled()) return;
    const at = now();
    const activeState = getActiveSlotState();
    for (const task of repo.dueScheduled(at)) {
      if (firing.has(task.id)) continue;
      const lane = effectiveTaskLane(task);
      const coordinator = isCoordinatorTask(task);
      if (
        !canLaneStart(lane, activeState.counts, laneCaps, coordinator) ||
        activeState.activeConversations.has(task.conversationId)
      ) {
        enqueueTask(task.userId, task.id, {
          prompt: task.prompt,
          kind: "scheduled",
          clearSchedule: true,
        });
        continue;
      }
      dispatchingSlots.set(task.id, {
        conversationId: task.conversationId,
        lane,
        isCoordinator: coordinator,
      });
      activeState.activeConversations.add(task.conversationId);
      recordActiveLane(activeState.counts, lane, coordinator);
      dispatchTask(task, task.prompt, true, { kind: "scheduled" });
    }
    try {
      sweepOrphanedWorkingTasks(at);
    } catch (err) {
      options.logger?.warn("orphaned task sweep failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
    // Check event-driven `kind: "tasks"` watchers for child stalls or maxWaitAt expiry (0 tokens, 0 shell calls).
    for (const watcher of repo.workingWithTasksWatch()) {
      registerTasksWatch(watcher);
      evaluateTasksWatchForParent(watcher.userId, watcher.id, at);
    }

    const rearmCheckinWatch = (
      task: Task,
      expectedStartedAt: number,
      nextWatch: TaskCheckinWatchState,
      delayMs: number,
      atMs: number,
    ): boolean => {
      const saved = commitTask(task.userId, task.id, (cur) => {
        if (
          cur.state !== "working" ||
          cur.checkinWatch === undefined ||
          cur.checkinWatch.startedAt !== expectedStartedAt ||
          isActiveStatus(cur.lastRunStatus) ||
          repo.hasPendingInteractive(task.userId, cur.conversationId)
        ) {
          return null;
        }
        return {
          ...cur,
          checkinWatch: nextWatch,
          checkinAt: atMs + Math.max(1_000, delayMs),
          updatedAt: atMs,
        };
      });
      return saved !== null;
    };

    const pollCheckinWatch = async (
      initialTask: Task,
      firedAt: number,
    ): Promise<void> => {
      if (closed || !isFeatureEnabled() || !options.runWatchCommand) return;
      const cur = repo.get(initialTask.userId, initialTask.id);
      if (
        cur?.state !== "working" ||
        cur.checkinWatch === undefined ||
        cur.checkinAt === undefined ||
        cur.checkinAt > firedAt ||
        isActiveStatus(cur.lastRunStatus) ||
        repo.hasPendingInteractive(cur.userId, cur.conversationId)
      ) {
        return;
      }
      const watch = cur.checkinWatch;
      const bot = options.bots.get(cur.userId, cur.botId);
      if (!bot || bot.archivedAt !== undefined) return;
      const spec = watch.spec;
      if (spec.kind === "tasks") return;

      let probeCommand: string;
      try {
        probeCommand =
          spec.kind === "t3_thread"
            ? buildT3ShowCommand(spec.threadId, spec.messages ?? 5)
            : spec.command;
      } catch (err) {
        wakeTaskFromWatch(
          cur,
          watch,
          {
            reason: "error",
            summary: `Invalid watch probe configuration: ${err instanceof Error ? err.message : "invalid spec"}`,
            taintedOutput: false,
          },
          now(),
        );
        return;
      }

      let probeRes: WatchCommandOutput;
      try {
        probeRes = await options.runWatchCommand({
          userId: cur.userId,
          bot,
          deviceId: spec.deviceId,
          command: probeCommand,
          ...(spec.kind === "command" && spec.cwd !== undefined
            ? { cwd: spec.cwd }
            : {}),
          risk: "read",
          timeoutMs: WATCH_PROBE_TIMEOUT_MS,
        });
      } catch (err) {
        probeRes = {
          ok: false,
          output: "",
          errorCode: "probe_exception",
          errorMessage:
            err instanceof Error ? err.message : "watch probe threw an error",
        };
      }

      const pollAt = now();
      if (closed || !isFeatureEnabled()) return;
      if (
        !probeRes.ok &&
        (probeRes.errorCode === "permission_revoked" ||
          probeRes.errorCode === "device_not_found" ||
          probeRes.errorCode === "forbidden")
      ) {
        wakeTaskFromWatch(
          cur,
          watch,
          {
            reason: "permission_revoked",
            summary: `Watch device access is no longer authorized (${probeRes.errorMessage ?? probeRes.errorCode}).`,
            taintedOutput: false,
          },
          pollAt,
        );
        return;
      }

      const recordProbeFailure = (detail: string): void => {
        const nextErrors = watch.consecutiveProbeErrors + 1;
        if (nextErrors >= MAX_WATCH_PROBE_ERRORS) {
          wakeTaskFromWatch(
            cur,
            {
              ...watch,
              pollCount: watch.pollCount + 1,
              consecutiveProbeErrors: nextErrors,
            },
            {
              reason: "probe_errors",
              summary: `Watch probe failed ${nextErrors} consecutive times (${detail}).`,
              taintedOutput: false,
            },
            pollAt,
          );
          return;
        }
        rearmCheckinWatch(
          cur,
          watch.startedAt,
          {
            ...watch,
            pollCount: watch.pollCount + 1,
            lastPollAt: pollAt,
            consecutiveProbeErrors: nextErrors,
            lastOutcome: `probe error ${nextErrors}/${MAX_WATCH_PROBE_ERRORS}: ${detail.slice(0, 120)}`,
          },
          watch.pollIntervalMs,
          pollAt,
        );
      };

      if (!probeRes.ok && probeRes.exitCode === undefined) {
        recordProbeFailure(
          probeRes.errorMessage ?? probeRes.errorCode ?? "device offline",
        );
        return;
      }

      let decision: ReturnType<typeof evaluateT3WatchPoll>;
      if (spec.kind === "t3_thread") {
        if (!probeRes.ok && probeRes.exitCode !== 0) {
          recordProbeFailure(
            `t3 thread show exited ${probeRes.exitCode ?? "?"}`,
          );
          return;
        }
        const parsed = parseT3ThreadShowOutput(probeRes.output);
        if (!parsed.ok) {
          recordProbeFailure(parsed.error);
          return;
        }
        decision = evaluateT3WatchPoll({
          state: watch,
          snapshot: parsed.snapshot,
          now: pollAt,
        });
      } else {
        decision = evaluateCommandWatchPoll({
          state: watch,
          output: probeRes.output,
          exitCode: probeRes.exitCode,
          now: pollAt,
        });
      }

      if (decision.action === "rearm") {
        rearmCheckinWatch(
          cur,
          watch.startedAt,
          decision.nextState,
          decision.delayMs ?? watch.pollIntervalMs,
          pollAt,
        );
        return;
      }

      if (decision.action === "nudge") {
        // Re-validate task state & persist nudge intent BEFORE sending so a crash or concurrent cancel/steer never double-nudges (H3 + M2).
        const persistedIntent = rearmCheckinWatch(
          cur,
          watch.startedAt,
          decision.nextState,
          Math.min(watch.pollIntervalMs, WATCH_NUDGE_VERIFY_DELAY_MS),
          pollAt,
        );
        if (!persistedIntent || closed || !isFeatureEnabled()) return;
        let nudgeCmd: string;
        try {
          nudgeCmd =
            decision.target.kind === "t3_thread"
              ? buildT3NudgeCommand(
                  decision.target.threadId,
                  decision.attempt,
                  decision.maxNudges,
                )
              : decision.target.command;
        } catch (err) {
          wakeTaskFromWatch(
            cur,
            decision.nextState,
            {
              reason: "error",
              summary: `Invalid static nudge target: ${err instanceof Error ? err.message : "invalid target"}`,
              taintedOutput: false,
            },
            pollAt,
          );
          return;
        }
        let nudgeRes: WatchCommandOutput;
        try {
          nudgeRes = await options.runWatchCommand({
            userId: cur.userId,
            bot,
            deviceId: spec.deviceId,
            command: nudgeCmd,
            ...(spec.kind === "command" && spec.cwd !== undefined
              ? { cwd: spec.cwd }
              : {}),
            risk: "write",
            timeoutMs: WATCH_PROBE_TIMEOUT_MS,
          });
        } catch (err) {
          nudgeRes = {
            ok: false,
            output: "",
            errorCode: "nudge_exception",
            errorMessage:
              err instanceof Error ? err.message : "static nudge threw error",
          };
        }
        const afterNudgeAt = now();
        if (closed || !isFeatureEnabled()) return;
        if (!nudgeRes.ok || (nudgeRes.exitCode ?? 0) !== 0) {
          wakeTaskFromWatch(
            cur,
            decision.nextState,
            {
              reason: "error",
              summary: `Automated static nudge ${decision.attempt}/${decision.maxNudges} could not be delivered (${nudgeRes.errorMessage ?? `exit ${nudgeRes.exitCode ?? "?"}`}).`,
              snippet: nudgeRes.output.slice(-400),
              taintedOutput: true,
            },
            afterNudgeAt,
          );
          return;
        }
        return;
      }

      wakeTaskFromWatch(
        cur,
        {
          ...watch,
          pollCount: watch.pollCount + 1,
        },
        decision,
        pollAt,
      );
    };

    let dispatched = 0;
    for (const task of repo.dueCheckins(at)) {
      if (dispatched >= MAX_CHECKINS_PER_TICK) break;
      if (firing.has(task.id)) continue;
      if (
        task.checkinWatch !== undefined &&
        task.checkinPrompt !== RESTART_RECOVERY_PROMPT &&
        !isAutoRecoveryPrompt(task.checkinPrompt)
      ) {
        if (task.checkinWatch.spec.kind === "tasks") {
          evaluateTasksWatchForParent(task.userId, task.id, at);
          continue;
        }
        if (probingWatches.has(task.id)) continue;
        const watch = task.checkinWatch;
        if (at >= watch.maxWaitAt || watch.pollCount >= MAX_WATCH_POLLS) {
          wakeTaskFromWatch(
            task,
            watch,
            {
              reason: "max_wait_expired",
              summary:
                watch.pollCount >= MAX_WATCH_POLLS
                  ? `Watch reached maximum poll limit (${MAX_WATCH_POLLS}).`
                  : "Watch hard max-wait deadline expired.",
              taintedOutput: false,
            },
            at,
          );
          dispatched += 1;
          continue;
        }
        if (options.runWatchCommand) {
          if (probingWatches.size >= MAX_CONCURRENT_WATCH_PROBES) continue;
          probingWatches.add(task.id);
          track(
            pollCheckinWatch(task, at).finally(() => {
              probingWatches.delete(task.id);
            }),
          );
          continue;
        }
      }
      const lane = effectiveTaskLane(task);
      const coordinator = isCoordinatorTask(task);
      const maxCheckins = maxCheckinsFor(task, false);
      const canStartNow =
        canLaneStart(lane, activeState.counts, laneCaps, coordinator) &&
        !activeState.activeConversations.has(task.conversationId);
      if (!canStartNow) {
        const isRestartRecovery =
          task.checkinPrompt === RESTART_RECOVERY_PROMPT;
        const isErrorRecovery = isAutoRecoveryPrompt(task.checkinPrompt);
        const skipCheckinCount = isRestartRecovery || isErrorRecovery;
        const nextCount = skipCheckinCount
          ? (task.checkinCount ?? 0)
          : (task.checkinCount ?? 0) + 1;
        const dispatchPrompt = isRestartRecovery
          ? RESTART_RECOVERY_PROMPT
          : isErrorRecovery && task.checkinPrompt
            ? task.checkinPrompt
            : formatCheckinPrompt(nextCount, task.checkinPrompt, maxCheckins);
        const resetSession =
          isErrorRecovery && isSessionResetRecoveryPrompt(task.checkinPrompt);
        const queued = enqueueTask(task.userId, task.id, {
          prompt: dispatchPrompt,
          kind: isRestartRecovery
            ? "restart_recovery"
            : isErrorRecovery
              ? "error_recovery"
              : "checkin",
          ...(isRestartRecovery
            ? { note: RESTART_RECOVERY_PROMPT }
            : task.checkinPrompt !== undefined
              ? { note: task.checkinPrompt }
              : {}),
          ...(resetSession ? { meta: { resetRuntimeSession: true } } : {}),
          clearCheckin: true,
          incrementCheckinCount: !skipCheckinCount,
        });
        if (queued) dispatched += 1;
        continue;
      }
      let dispatchPrompt: string | undefined;
      let checkinNote: string | undefined;
      let isRestartRecovery = false;
      let isErrorRecovery = false;
      let resetSession = false;
      const updated = commitTask(task.userId, task.id, (cur) => {
        if (
          cur.state !== "working" ||
          cur.checkinAt === undefined ||
          cur.checkinAt > at ||
          isActiveStatus(cur.lastRunStatus) ||
          repo.hasPendingInteractive(task.userId, cur.conversationId)
        ) {
          return null;
        }
        isRestartRecovery = cur.checkinPrompt === RESTART_RECOVERY_PROMPT;
        isErrorRecovery = isAutoRecoveryPrompt(cur.checkinPrompt);
        resetSession =
          isErrorRecovery && isSessionResetRecoveryPrompt(cur.checkinPrompt);
        const next: Task = { ...cur, updatedAt: at };
        if (isRestartRecovery) {
          checkinNote = RESTART_RECOVERY_PROMPT;
          dispatchPrompt = RESTART_RECOVERY_PROMPT;
        } else if (isErrorRecovery && cur.checkinPrompt) {
          checkinNote = cur.checkinPrompt;
          dispatchPrompt = cur.checkinPrompt;
        } else {
          const nextCount = (cur.checkinCount ?? 0) + 1;
          checkinNote = cur.checkinPrompt;
          dispatchPrompt = formatCheckinPrompt(
            nextCount,
            cur.checkinPrompt,
            maxCheckinsFor(cur, false),
          );
          next.checkinCount = nextCount;
        }
        delete next.checkinAt;
        delete next.checkinPrompt;
        delete next.checkinWatch;
        return next;
      });
      if (!updated || dispatchPrompt === undefined) continue;
      dispatched += 1;
      dispatchingSlots.set(task.id, {
        conversationId: task.conversationId,
        lane,
        isCoordinator: coordinator,
      });
      activeState.activeConversations.add(task.conversationId);
      recordActiveLane(activeState.counts, lane, coordinator);
      if (!isErrorRecovery) {
        pendingCheckinStarts.set(task.id, {
          ...(checkinNote !== undefined ? { note: checkinNote } : {}),
          ...(isRestartRecovery ? { isRestartRecovery: true } : {}),
        });
      }
      dispatchTask(
        updated,
        dispatchPrompt,
        false,
        isRestartRecovery
          ? { kind: "restart_recovery" }
          : isErrorRecovery
            ? { kind: "error_recovery", resetSession }
            : { kind: "checkin", note: checkinNote },
      );
    }
    drainQueue();
    // Emit live stalled progress transitions for running tasks so the UI never looks silently frozen.
    try {
      for (const activeTask of repo.listActiveHubWide()) {
        if (activeTask.state !== "working") continue;
        const prevEmittedStalled =
          progressTracker.get(activeTask.id)?.lastEmittedStalled === true;
        const decorated = decorateTaskProgress(activeTask, { at });
        const nowStalled = decorated.progress?.stalled === true;
        if (decorated.progress && nowStalled !== prevEmittedStalled) {
          progressTracker.markEmitted(activeTask.id, decorated.progress, at);
          options.stream.commit((emit) => {
            emit(activeTask.userId, {
              type: "task.updated",
              data: { task: decorated },
            });
          });
        }
      }
    } catch (err) {
      options.logger?.warn("task stall progress check failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
  };

  const pruneSettled = (): Task[] => {
    if (closed || !isFeatureEnabled()) return [];
    const cutoff = now() - resolveSettledTaskTtlMs();
    const pruned: Task[] = [];
    const attempted = new Set<TaskId>();
    const handoffTasks = handoffPendingTasks();
    try {
      while (!closed && isFeatureEnabled()) {
        const batch = repo.expiredSettled(cutoff, PRUNE_BATCH_SIZE);
        if (!batch.length) break;
        let deleted = 0;
        for (const task of batch) {
          if (closed || !isFeatureEnabled()) break;
          if (
            attempted.has(task.id) ||
            firing.has(task.id) ||
            handoffTasks.has(task.id)
          ) {
            continue;
          }
          attempted.add(task.id);
          try {
            if (removeTask(task)) {
              pruned.push(task);
              deleted += 1;
            }
          } catch (err) {
            options.logger?.warn("failed to prune settled task", {
              taskId: task.id,
              error: err instanceof Error ? err.name : "unknown",
            });
          }
        }
        if (deleted === 0 || batch.length < PRUNE_BATCH_SIZE) break;
      }
    } catch (err) {
      options.logger?.warn("settled task prune sweep failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
    return pruned;
  };

  const stop = (): void => {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (pruneTimer) clearInterval(pruneTimer);
    pruneTimer = undefined;
  };

  const userActor: TaskAuthor = { kind: "user" };
  const handler: ConnectionHandler = {
    client: {
      methods: {
        "task.list": (conn, p) => ({
          tasks: listTasks(conn.identity.userId, userActor, p),
        }),
        "task.get": (conn, p) => ({
          task: getTask(conn.identity.userId, userActor, p.taskId),
        }),
        "task.create": async (conn, p) => ({
          task: await createTask(conn.identity.userId, userActor, p),
        }),
        "task.update": (conn, p) => ({
          task: updateTask(conn.identity.userId, userActor, p),
        }),
        "task.handoff": async (conn, p) => ({
          task: await handoffTask(conn.identity.userId, userActor, p),
        }),
        "task.run": async (conn, p) => ({
          task: await runTaskNow(conn.identity.userId, userActor, p),
        }),
        "task.delete": (conn, p) =>
          deleteTask(conn.identity.userId, userActor, p.taskId),
      },
    },
  };

  const evaluateBrainOverrideInternal = async (
    userId: UserId,
    targetBot: Bot,
    input: TaskBrainOverrideInput,
    taskTitle: string | undefined,
    callerBot: Bot | undefined,
    includeGuardrail: boolean,
  ): Promise<
    | {
        ok: true;
        brain: BotBrain | undefined;
        displayLabel?: string | undefined;
        guardrail: TaskBrainGuardrailDecision | null;
      }
    | { ok: false; error: string }
  > => {
    const hasAny =
      input.brain?.trim() || input.model?.trim() || input.reasoning?.trim();
    if (!hasAny) {
      return { ok: true, brain: undefined, guardrail: null };
    }
    if (!options.listBrains) {
      return {
        ok: false,
        error:
          "Per-task brain overrides are not available in this Hub configuration",
      };
    }
    const brains = await options.listBrains(userId);
    const resolved = resolveTaskBrainOverride(input, targetBot, brains, {
      ...(options.resolvePresetBrain
        ? { resolvePresetBrain: options.resolvePresetBrain }
        : {}),
      ...(options.runtimeEnabled
        ? { runtimeEnabled: options.runtimeEnabled }
        : {}),
    });
    if (!resolved.ok) return resolved;
    if (!resolved.brain) {
      return { ok: true, brain: undefined, guardrail: null };
    }
    let validated: BotBrain;
    try {
      validated = validateTaskBrain(userId, targetBot, resolved.brain);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid brain override",
      };
    }
    const displayLabel =
      resolved.displayLabel ?? formatBrainLabel(userId, validated);
    if (!includeGuardrail) {
      return { ok: true, brain: validated, displayLabel, guardrail: null };
    }
    const targetBrainId = brainId(normalizeBrain(validated));
    const targetBrainLabel = targetBrainId
      ? brains.find((b) => b.id === targetBrainId)?.label
      : undefined;
    const evalForBot = (bot: Bot): TaskBrainGuardrailDecision => {
      const sourceBrain = resolvePrimaryBrainForGuardrail(
        bot,
        options.resolvePresetBrain,
      );
      const sourceBrainId = sourceBrain
        ? brainId(normalizeBrain(sourceBrain))
        : undefined;
      const guardrails = {
        allowSubtaskModels: bot.allowSubtaskModels === true,
        allowOtherBrains: bot.allowOtherBrains === true,
      };
      const sourceBrainLabel = sourceBrainId
        ? brains.find((b) => b.id === sourceBrainId)?.label
        : undefined;
      return evaluateTaskBrainGuardrail(sourceBrain, validated, guardrails, {
        ...(options.prices ? { priceTable: options.prices } : {}),
        ...(sourceBrainLabel ? { sourceBrainLabel } : {}),
        ...(targetBrainLabel ? { targetBrainLabel } : {}),
        ...(taskTitle ? { taskTitle } : {}),
      });
    };
    // Enforce BOTH callerBot and targetBot guardrails when spawning an override on another bot
    // so a locked-down caller cannot launder an upgrade or cross-brain hop through a permissive bot.
    const targetDecision = evalForBot(targetBot);
    let guardrail: TaskBrainGuardrailDecision = targetDecision;
    if (callerBot && callerBot.id !== targetBot.id) {
      const callerDecision = evalForBot(callerBot);
      if (
        callerDecision.action === "require_approval" &&
        targetDecision.action !== "require_approval"
      ) {
        guardrail = callerDecision;
      }
    }
    return {
      ok: true,
      brain: validated,
      displayLabel,
      guardrail,
    };
  };

  return {
    repo,
    handler,
    listTasks,
    listTaskSummaries,
    getTask,
    inspectTask,
    createTask,
    updateTask,
    updateTaskWithResult,
    cancelTask,
    handoffTask,
    runTaskNow,
    steerTask,
    scheduleCheckin,
    maxCheckinsFor,
    captureRuntimeTimer,
    hasPendingCheckin,
    deleteTask,
    onRunEvent,
    onTraceStep,
    onTodoWrite,
    onInteractiveEvent,
    onTaskStateHint,
    onRunSettled,
    onCleanShutdown,
    tick,
    drainQueue,
    laneCaps,
    recoverInterruptedTasks,
    pruneSettled,
    start() {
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
      rebuildTasksWatchIndex();
      tick();
      pruneSettled();
    },
    stop,
    close() {
      closed = true;
      stop();
      for (const h of pendingTimers.values()) clearTimeout(h);
      pendingTimers.clear();
      keepOpenRuns.clear();
      pendingCheckinStarts.clear();
      checkinRuns.clear();
      checkinTransientRetries.clear();
      backupErrorRetries.clear();
      scheduledBusyRetries.clear();
      checkinBusyRetries.clear();
      probingWatches.clear();
      taskWatchers.clear();
      watchedChildrenByParent.clear();
      dispatchingSlots.clear();
      trackedActiveTasks.clear();
      queuedRetryAfter.clear();
      progressTracker.clear();
      agentTracker.clear();
      notifyingParents.clear();
      return Promise.allSettled([...pending]).then(() => undefined);
    },
    beforeBotDelete(botId: BotId) {
      for (const task of repo.listByBot(botId)) stopTaskWork(task);
    },
    getByConversation: (userId: UserId, conversationId: ConversationId) =>
      repo.getByConversation(userId, conversationId),
    listBotsForUser: (userId: UserId) => options.bots.list(userId),
    canSwarm,
    canSwarmWithOverride(bot: Bot, brainOverride?: BotBrain): boolean {
      return canSwarm(
        brainOverride ? applyBrainOverride(bot, brainOverride) : bot,
      );
    },
    formatBrainLabel,
    notifyTaskQuota(input: {
      userId: UserId;
      taskId: TaskId;
      bot: Bot;
      kind: QuotaNoticeKind;
      primaryBrain?: BotBrain | undefined;
      backupBrain?: BotBrain | undefined;
      resetsAt?: number | undefined;
      errorMessage?: string | undefined;
    }): void {
      const task = repo.get(input.userId, input.taskId);
      if (!task) return;
      const targetConv = resolveTaskTargetConversation(
        targetEnsurer,
        input.userId,
        task,
      );
      if (!targetConv || targetConv.id === task.conversationId) return;
      quotaNotice.post({
        userId: input.userId,
        conversationId: targetConv.id,
        bot: input.bot,
        kind: input.kind,
        primaryBrain: input.primaryBrain,
        backupBrain: input.backupBrain,
        resetsAt: input.resetsAt,
        errorMessage: input.errorMessage,
        taskTitle: task.title,
        subject: "task",
        scopeKey: `${targetConv.id}:task:${task.id}`,
      });
    },
    async resolveBrainOverrideInput(
      userId: UserId,
      bot: Bot,
      input: TaskBrainOverrideInput,
    ) {
      const evaluated = await evaluateBrainOverrideInternal(
        userId,
        bot,
        input,
        undefined,
        undefined,
        false,
      );
      if (!evaluated.ok) return evaluated;
      return {
        ok: true as const,
        brain: evaluated.brain,
        ...(evaluated.displayLabel
          ? { displayLabel: evaluated.displayLabel }
          : {}),
      };
    },
    async evaluateBrainOverrideGuardrail(
      userId: UserId,
      targetBot: Bot,
      input: TaskBrainOverrideInput,
      taskTitle?: string,
      callerBot?: Bot,
    ) {
      return evaluateBrainOverrideInternal(
        userId,
        targetBot,
        input,
        taskTitle,
        callerBot,
        true,
      );
    },
    async listTaskBrains(userId: UserId, bot: Bot) {
      const brains = options.listBrains ? await options.listBrains(userId) : [];
      return formatTaskBrainsToolPayload(brains, bot, {
        ...(options.resolvePresetBrain
          ? { resolvePresetBrain: options.resolvePresetBrain }
          : {}),
        ...(options.runtimeEnabled
          ? { runtimeEnabled: options.runtimeEnabled }
          : {}),
      });
    },
  };
}

export { createProjectService as createTaskService };
export type ProjectService = ReturnType<typeof createProjectService>;
export type TaskService = ProjectService;

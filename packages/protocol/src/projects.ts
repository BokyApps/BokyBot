import { z } from "zod";
import {
  hasControlChars,
  modelTextLine,
  noSpoofing,
  SPOOF_MESSAGE,
  Timestamp,
} from "./common.ts";
import { BotBrain, RunStatus } from "./domain.ts";
import {
  BotId,
  ConversationId,
  DeviceId,
  RunId,
  TaskId,
  UserId,
} from "./ids.ts";

/*
 * Tasks (background task threads, mini T3 Code).
 *
 * Each task owns a dedicated conversation thread (`conversationId`) where an
 * assigned bot works asynchronously in the background using its own brain,
 * keeping the user's main chat free. Tasks can be Working or Settled, optionally
 * scheduled for a future timestamp, observed live, steered, or handed off to
 * another bot.
 */

export const TASKS_MAX = 200;
export const TASK_TITLE_MAX = 200;
export const TASK_PROMPT_MAX = 8_000;
export const TASK_NOTE_MAX = 4_000;
export const TASK_PROGRESS_STEPS_MAX = 20;
export const TASK_PROGRESS_TEXT_MAX = 200;
export const TASK_AGENTS_MAX = 64;
export const TASK_AGENT_MODELS_MAX = 32;
export const TASK_AGENT_NAME_MAX = 120;
export const TASK_AGENT_ROLE_MAX = 120;
export const TASK_AGENT_MODEL_MAX = 128;
export const TASK_CHECKIN_MIN_SECONDS = 30;
export const TASK_CHECKIN_DEFAULT_SECONDS = 300;
export const TASK_CHECKIN_MAX_SECONDS = 86_400;
export const MAX_TASK_CHECKINS = 12;
export const MAX_COORDINATOR_CHECKINS = 40;
export const MAX_TASK_STALL_RECOVERIES = 2;
export const MAX_TASK_PRIMARY_ERROR_RETRIES = 2;
export const MAX_TASK_BACKUP_ERROR_RETRIES = 1;
export const MAX_TASK_ERROR_RECOVERIES = 4;

export const TASK_WATCH_STALL_MIN_SECONDS = 60;
export const TASK_WATCH_STALL_DEFAULT_SECONDS = 600;
export const TASK_WATCH_STALL_MAX_SECONDS = 7_200;
export const TASK_WATCH_MAX_WAIT_MIN_SECONDS = 60;
export const TASK_WATCH_MAX_WAIT_DEFAULT_SECONDS = 3_600;
export const TASK_WATCH_MAX_WAIT_MAX_SECONDS = 86_400;
export const TASK_WATCH_MAX_NUDGES_DEFAULT = 2;
export const TASK_WATCH_MAX_NUDGES_CAP = 3;
export const TASK_WATCH_REGEX_MAX = 256;
export const TASK_WATCH_COMMAND_MAX = 2_000;
export const TASK_WATCH_CWD_MAX = 512;
export const TASK_WATCH_THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

/**
 * Multi-line prose for task prompts and handoff notes.
 * Allows LF (`\n`) and TAB (`\t`) while rejecting all other control/bidi
 * characters and prompt-injection spoofing markers.
 */
export const taskProse = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (s) => !hasControlChars(s.replace(/[\n\t]/g, "")),
      "Contains disallowed control characters",
    )
    .refine(noSpoofing, SPOOF_MESSAGE);

export const TaskState = z.enum(["working", "settled"]);
export type TaskState = z.infer<typeof TaskState>;

/**
 * Settlement outcome for a settled background task:
 * - `completed`: finished normally (also the default when omitted for legacy rows)
 * - `not_completed`: settled without completing the request (blocker, missing
 *   tool/permission, refusal, or unsupported environment)
 */
export const TaskOutcome = z.enum(["completed", "not_completed"]);
export type TaskOutcome = z.infer<typeof TaskOutcome>;

/**
 * Scheduling lane for the Hub-wide task queue:
 * - `quick`: fast-lane quick wins (checks, merges, small edits, lookups)
 * - `normal`: standard background work
 * - `long`: slow long-horizon jobs (swarms, refactors, benchmarks, full builds)
 */
export const TaskLane = z.enum(["quick", "normal", "long"]);
export type TaskLane = z.infer<typeof TaskLane>;

export const TaskAuthor = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user") }),
  z.object({ kind: z.literal("bot"), botId: BotId }),
]);
export type TaskAuthor = z.infer<typeof TaskAuthor>;

export const TaskProgressMode = z.enum(["determinate", "indeterminate"]);
export type TaskProgressMode = z.infer<typeof TaskProgressMode>;

export const TaskProgressStepStatus = z.enum([
  "pending",
  "in_progress",
  "done",
]);
export type TaskProgressStepStatus = z.infer<typeof TaskProgressStepStatus>;

export const TaskProgressStep = z.object({
  label: modelTextLine(TASK_PROGRESS_TEXT_MAX),
  status: TaskProgressStepStatus,
});
export type TaskProgressStep = z.infer<typeof TaskProgressStep>;

export const TaskProgressLiveState = z.enum([
  "running",
  "queued",
  "waiting_approval",
  "waiting_person",
  "waiting_checkin",
  "scheduled",
  "stalled",
  "completed",
  "not_completed",
  "failed",
  "cancelled",
  "idle",
]);
export type TaskProgressLiveState = z.infer<typeof TaskProgressLiveState>;

/**
 * Live, truthful progress telemetry for a background task.
 * - `mode: "determinate"` when structured checklist steps exist (or on crisp 100% completion).
 * - `mode: "indeterminate"` when no checklist exists yet (omits `percent` — never fabricated).
 */
export const TaskProgress = z.object({
  mode: TaskProgressMode,
  percent: z.number().int().min(0).max(100).optional(),
  completedSteps: z.number().int().nonnegative(),
  totalSteps: z.number().int().nonnegative(),
  currentStepLabel: modelTextLine(TASK_PROGRESS_TEXT_MAX).optional(),
  activeDetail: modelTextLine(TASK_PROGRESS_TEXT_MAX).optional(),
  activityCount: z.number().int().nonnegative().optional(),
  liveState: TaskProgressLiveState,
  startedAt: Timestamp,
  updatedAt: Timestamp,
  nextCheckinAt: Timestamp.optional(),
  stalled: z.boolean().optional(),
  steps: z.array(TaskProgressStep).max(TASK_PROGRESS_STEPS_MAX).optional(),
});
export type TaskProgress = z.infer<typeof TaskProgress>;

const watchSafeLine = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (s) => !hasControlChars(s),
      "Contains disallowed control characters",
    )
    .refine(noSpoofing, SPOOF_MESSAGE);

export const TaskWatchThreadId = z
  .string()
  .regex(
    TASK_WATCH_THREAD_ID_RE,
    "Thread ID must start with an alphanumeric character and contain only letters, digits, :, ., _, or -",
  );

export const TaskWatchNudgeTarget = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("t3_thread"),
    threadId: TaskWatchThreadId,
  }),
  z.object({
    kind: z.literal("command"),
    command: watchSafeLine(TASK_WATCH_COMMAND_MAX),
  }),
]);
export type TaskWatchNudgeTarget = z.infer<typeof TaskWatchNudgeTarget>;

const watchCommonFields = {
  stallSeconds: z
    .number()
    .int()
    .min(TASK_WATCH_STALL_MIN_SECONDS)
    .max(TASK_WATCH_STALL_MAX_SECONDS)
    .optional(),
  maxNudges: z.number().int().min(0).max(TASK_WATCH_MAX_NUDGES_CAP).optional(),
  maxWaitSeconds: z
    .number()
    .int()
    .min(TASK_WATCH_MAX_WAIT_MIN_SECONDS)
    .max(TASK_WATCH_MAX_WAIT_MAX_SECONDS)
    .optional(),
  doneRegex: watchSafeLine(TASK_WATCH_REGEX_MAX).optional(),
  errorRegex: watchSafeLine(TASK_WATCH_REGEX_MAX).optional(),
};

export const TASK_WATCH_TASKS_MAX = 32;
export const TaskWatchTasksMode = z.enum(["all_settled", "any_settled"]);
export type TaskWatchTasksMode = z.infer<typeof TaskWatchTasksMode>;

export const TaskCheckinWatchInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("t3_thread"),
    device: watchSafeLine(120),
    threadId: TaskWatchThreadId,
    messages: z.number().int().min(1).max(20).optional(),
    nudgeOnStall: z.boolean().optional(),
    ...watchCommonFields,
  }),
  z.object({
    kind: z.literal("command"),
    device: watchSafeLine(120),
    command: watchSafeLine(TASK_WATCH_COMMAND_MAX),
    cwd: watchSafeLine(TASK_WATCH_CWD_MAX).optional(),
    doneExitCodes: z
      .array(z.number().int().min(0).max(255))
      .min(1)
      .max(16)
      .optional(),
    errorExitCodes: z
      .array(z.number().int().min(0).max(255))
      .min(1)
      .max(16)
      .optional(),
    nudge: TaskWatchNudgeTarget.optional(),
    ...watchCommonFields,
  }),
  z.object({
    kind: z.literal("tasks"),
    taskIds: z.array(TaskId).min(1).max(TASK_WATCH_TASKS_MAX),
    mode: TaskWatchTasksMode.optional(),
    wakeOnFailure: z.boolean().optional(),
    wakeOnApproval: z.boolean().optional(),
    wakeOnStall: z.boolean().optional(),
    maxWaitSeconds: z
      .number()
      .int()
      .min(TASK_WATCH_MAX_WAIT_MIN_SECONDS)
      .max(TASK_WATCH_MAX_WAIT_MAX_SECONDS)
      .optional(),
  }),
]);
export type TaskCheckinWatchInput = z.infer<typeof TaskCheckinWatchInput>;

export const TaskCheckinWatchStoredSpec = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("t3_thread"),
    deviceId: DeviceId,
    threadId: TaskWatchThreadId,
    messages: z.number().int().min(1).max(20).optional(),
    nudgeOnStall: z.boolean().optional(),
    ...watchCommonFields,
  }),
  z.object({
    kind: z.literal("command"),
    deviceId: DeviceId,
    command: watchSafeLine(TASK_WATCH_COMMAND_MAX),
    cwd: watchSafeLine(TASK_WATCH_CWD_MAX).optional(),
    doneExitCodes: z
      .array(z.number().int().min(0).max(255))
      .min(1)
      .max(16)
      .optional(),
    errorExitCodes: z
      .array(z.number().int().min(0).max(255))
      .min(1)
      .max(16)
      .optional(),
    nudge: TaskWatchNudgeTarget.optional(),
    ...watchCommonFields,
  }),
  z.object({
    kind: z.literal("tasks"),
    taskIds: z.array(TaskId).min(1).max(TASK_WATCH_TASKS_MAX),
    mode: TaskWatchTasksMode.optional(),
    wakeOnFailure: z.boolean().optional(),
    wakeOnApproval: z.boolean().optional(),
    wakeOnStall: z.boolean().optional(),
    maxWaitSeconds: z
      .number()
      .int()
      .min(TASK_WATCH_MAX_WAIT_MIN_SECONDS)
      .max(TASK_WATCH_MAX_WAIT_MAX_SECONDS)
      .optional(),
  }),
]);
export type TaskCheckinWatchStoredSpec = z.infer<
  typeof TaskCheckinWatchStoredSpec
>;

export const TaskCheckinWatchState = z.object({
  version: z.literal(1),
  spec: TaskCheckinWatchStoredSpec,
  pollIntervalMs: z.number().int().positive(),
  startedAt: Timestamp,
  maxWaitAt: Timestamp,
  pollCount: z.number().int().nonnegative(),
  lastPollAt: Timestamp.optional(),
  lastTailHash: z.string().max(128).optional(),
  tailUnchangedSince: Timestamp.optional(),
  nudgesSent: z.number().int().nonnegative(),
  totalNudgesSent: z.number().int().nonnegative().optional(),
  lastNudgeAt: Timestamp.optional(),
  preNudgeItemCount: z.number().int().nonnegative().optional(),
  preNudgeAssistantHash: z.string().max(128).optional(),
  consecutiveProbeErrors: z.number().int().nonnegative(),
  lastOutcome: z.string().max(200).optional(),
});
export type TaskCheckinWatchState = z.infer<typeof TaskCheckinWatchState>;

export const TaskAgentStatus = z.enum([
  "running",
  "queued",
  "completed",
  "failed",
  "cancelled",
]);
export type TaskAgentStatus = z.infer<typeof TaskAgentStatus>;

export const TaskAgentKind = z.enum([
  "subagent",
  "swarm",
  "child_task",
  "delegated",
]);
export type TaskAgentKind = z.infer<typeof TaskAgentKind>;

export const TaskAgentEntry = z.object({
  id: z.string().min(1).max(160),
  name: modelTextLine(TASK_AGENT_NAME_MAX),
  role: modelTextLine(TASK_AGENT_ROLE_MAX).optional(),
  kind: TaskAgentKind,
  status: TaskAgentStatus,
  /** Human-readable resolved model name (e.g. "Claude Sonnet 4.6", "Gemini 2.5 Flash"). */
  model: modelTextLine(TASK_AGENT_MODEL_MAX).optional(),
  /** Canonical upstream/runtime model ID when known. */
  modelId: z.string().min(1).max(TASK_AGENT_MODEL_MAX).optional(),
  /** True when this agent inherited its parent's model rather than specifying a distinct one. */
  inheritedModel: z.boolean().optional(),
  /** Linked child task ID when kind === "child_task". */
  taskId: TaskId.optional(),
  startedAt: Timestamp.optional(),
  endedAt: Timestamp.optional(),
});
export type TaskAgentEntry = z.infer<typeof TaskAgentEntry>;

export const TaskAgentModelSummary = z.object({
  /** Human-readable model label (e.g. "Claude Opus 4.6", "Gemini 2.5 Flash"). */
  model: modelTextLine(TASK_AGENT_MODEL_MAX),
  modelId: z.string().min(1).max(TASK_AGENT_MODEL_MAX).optional(),
  totalCount: z.number().int().positive(),
  activeCount: z.number().int().nonnegative(),
});
export type TaskAgentModelSummary = z.infer<typeof TaskAgentModelSummary>;

/**
 * Live and persisted summary of subagents, swarm workers, delegated bots, or child tasks
 * involved in a background task. Omitted on ordinary single-agent tasks.
 */
export const TaskAgentSummary = z.object({
  totalCount: z.number().int().positive(),
  activeCount: z.number().int().nonnegative(),
  isSwarm: z.boolean(),
  models: z.array(TaskAgentModelSummary).max(TASK_AGENT_MODELS_MAX),
  agents: z.array(TaskAgentEntry).max(TASK_AGENTS_MAX),
  updatedAt: Timestamp,
});
export type TaskAgentSummary = z.infer<typeof TaskAgentSummary>;

export const Task = z.object({
  tainted: z.boolean().optional(),
  taintSources: z.array(z.string()).optional(),
  id: TaskId,
  userId: UserId,
  botId: BotId,
  conversationId: ConversationId,
  sourceConversationId: ConversationId.optional(),
  title: modelTextLine(TASK_TITLE_MAX),
  prompt: taskProse(TASK_PROMPT_MAX),
  state: TaskState,
  outcome: TaskOutcome.optional(),
  lane: TaskLane.optional(),
  queuedAt: Timestamp.optional(),
  queuePosition: z.number().int().positive().optional(),
  scheduledAt: Timestamp.optional(),
  checkinAt: Timestamp.optional(),
  checkinPrompt: taskProse(TASK_NOTE_MAX).optional(),
  checkinWatch: TaskCheckinWatchState.optional(),
  checkinCount: z.number().int().nonnegative().optional(),
  stallRecoveries: z.number().int().nonnegative().optional(),
  crashRecoveries: z.number().int().nonnegative().optional(),
  errorRecoveries: z.number().int().nonnegative().optional(),
  brainOverride: BotBrain.optional(),
  activeBackupBrain: BotBrain.optional(),
  lastRunId: RunId.optional(),
  lastRunStatus: RunStatus.optional(),
  progress: TaskProgress.optional(),
  agents: TaskAgentSummary.optional(),
  createdBy: TaskAuthor,
  handedOffFromBotId: BotId.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  settledAt: Timestamp.optional(),
});
export type Task = z.infer<typeof Task>;

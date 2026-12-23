import { z } from "zod";
import {
  hasControlChars,
  modelTextLine,
  noSpoofing,
  SPOOF_MESSAGE,
  Timestamp,
} from "./common.ts";
import { BotBrain, RunStatus } from "./domain.ts";
import { BotId, ConversationId, RunId, TaskId, UserId } from "./ids.ts";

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
export const TASK_CHECKIN_MIN_SECONDS = 30;
export const TASK_CHECKIN_DEFAULT_SECONDS = 300;
export const TASK_CHECKIN_MAX_SECONDS = 86_400;
export const MAX_TASK_CHECKINS = 12;
export const MAX_TASK_STALL_RECOVERIES = 2;
export const MAX_TASK_PRIMARY_ERROR_RETRIES = 2;
export const MAX_TASK_BACKUP_ERROR_RETRIES = 1;
export const MAX_TASK_ERROR_RECOVERIES = 4;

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
  checkinCount: z.number().int().nonnegative().optional(),
  stallRecoveries: z.number().int().nonnegative().optional(),
  errorRecoveries: z.number().int().nonnegative().optional(),
  brainOverride: BotBrain.optional(),
  activeBackupBrain: BotBrain.optional(),
  lastRunId: RunId.optional(),
  lastRunStatus: RunStatus.optional(),
  progress: TaskProgress.optional(),
  createdBy: TaskAuthor,
  handedOffFromBotId: BotId.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  settledAt: Timestamp.optional(),
});
export type Task = z.infer<typeof Task>;

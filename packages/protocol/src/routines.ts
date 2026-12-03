import { z } from "zod";
import { LIMITS, Timestamp, untrustedText } from "./common.ts";
import { BotId, ConversationId, RoutineId, RunId, UserId } from "./ids.ts";
import { ToolName } from "./tools.ts";

/**
 * Routines (H-30): a prompt the Hub runs as a bot on a schedule, posting each result to a
 * conversation. The schedule is a 5-field cron expression read in an IANA timezone; turning
 * natural language into one is the bot's job (its `routines` tool), so the wire only ever
 * carries the cron form. The Hub checks both fully and says which field is wrong.
 */

/** Longest prompt a routine runs. Longer instructions belong in a skill. */
export const ROUTINE_PROMPT_MAX = 4000;
/** Most routines one user may hold. */
export const ROUTINE_MAX_PER_USER = 50;
/** Longest cron expression a routine runs; also the cap on the screen that edits it. */
export const CRON_MAX = 100;
/** Longest IANA timezone name; also the cap on the screen that edits it. */
export const TIMEZONE_MAX = 64;

/**
 * `minute hour day-of-month month day-of-week`: numbers, `*`, ranges, steps, lists, and
 * three-letter month and weekday names. No `@reboot` or seconds field.
 */
export const CronExpression = z
  .string()
  .trim()
  .max(CRON_MAX)
  .regex(
    /^[0-9A-Za-z*,/-]+( +[0-9A-Za-z*,/-]+){4}$/,
    "expected five cron fields",
  );
export type CronExpression = z.infer<typeof CronExpression>;

/** An IANA timezone name (`Europe/Amsterdam`, `UTC`). The Hub checks that it exists. */
export const TimeZone = z
  .string()
  .max(TIMEZONE_MAX)
  .regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/, "expected an IANA timezone name");
export type TimeZone = z.infer<typeof TimeZone>;

/** How a routine's latest run ended, or why it didn't run (`skipped`, `missed`). */
export const RoutineRunStatus = z.enum([
  "succeeded",
  "failed",
  "cancelled",
  /** The previous run was still going, or the user had too many runs at once. */
  "skipped",
  /** The Hub was down at the scheduled time; the routine waits for its next one. */
  "missed",
]);
export type RoutineRunStatus = z.infer<typeof RoutineRunStatus>;

export const RoutinePrompt = z.string().trim().min(1).max(ROUTINE_PROMPT_MAX);

export const Routine = z.object({
  id: RoutineId,
  userId: UserId,
  botId: BotId,
  /** Where each run posts the prompt and its answer. */
  conversationId: ConversationId,
  /** Model text when a bot created it: render as text. */
  title: untrustedText(LIMITS.name).pipe(z.string().min(1)),
  /** Posted as the user's words at each run. Model text when a bot created it. */
  prompt: RoutinePrompt,
  cron: CronExpression,
  timezone: TimeZone,
  /** False: paused. A paused routine has no `nextRunAt`. */
  enabled: z.boolean(),
  nextRunAt: Timestamp.optional(),
  lastRunAt: Timestamp.optional(),
  lastRunId: RunId.optional(),
  lastStatus: RoutineRunStatus.optional(),
  /** The run whose bot created it, when one did (SEC-33 G4). Absent: made by the user. */
  createdInRunId: RunId.optional(),
  /**
   * The bot's tool set when the routine was created (SEC-33): an unattended run offers at
   * most these, so a tool added to the bot later is never silently gained. Absent on a
   * routine made before this field existed: it runs with the bot's current tools.
   */
  tools: z.array(ToolName).max(LIMITS.list).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Routine = z.infer<typeof Routine>;

/** What a client sends to create a routine; every field is checked again by the Hub. */
export const RoutineFields = z.object({
  botId: BotId,
  /** Omitted: the Hub starts a new conversation with the bot for it. */
  conversationId: ConversationId.optional(),
  title: untrustedText(LIMITS.name).pipe(z.string().trim().min(1)),
  prompt: RoutinePrompt,
  cron: CronExpression,
  timezone: TimeZone,
  /** Default true. */
  enabled: z.boolean().optional(),
});
export type RoutineFields = z.infer<typeof RoutineFields>;

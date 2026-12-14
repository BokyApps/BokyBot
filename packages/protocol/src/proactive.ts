import { z } from "zod";
import { LIMITS, Timestamp, untrustedText } from "./common.ts";
import { BotId, ConversationId, FollowupId, RunId, UserId } from "./ids.ts";
import { TimeZone } from "./routines.ts";
import { ToolName } from "./tools.ts";

/** Maximum pending/stored follow-ups one user may hold. */
export const FOLLOWUP_MAX_PER_USER = 30;
/** Maximum delay (in minutes) a bot may schedule a one-shot follow-up ahead (30 days). */
export const FOLLOWUP_MAX_DELAY_MINUTES = 43_200;
/** Maximum length of a scheduled follow-up prompt. */
export const FOLLOWUP_PROMPT_MAX = 2000;
/** Default interval (in minutes) between autonomous proactive check-ins when enabled. */
export const PROACTIVE_DEFAULT_INTERVAL_MINUTES = 180;
/** Default maximum number of visible proactive messages one bot may send in 24 hours. */
export const PROACTIVE_DEFAULT_MAX_PER_DAY = 3;
/** Minimum minutes of conversation inactivity required before an autonomous check-in runs. */
export const PROACTIVE_MIN_IDLE_MINUTES = 15;

export const ProactiveMode = z.enum(["off", "follow_ups", "proactive"]);
export type ProactiveMode = z.infer<typeof ProactiveMode>;

export const QuietHourMinute = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "expected HH:MM (24-hour)");
export type QuietHourMinute = z.infer<typeof QuietHourMinute>;

export const BotProactive = z
  .object({
    mode: ProactiveMode,
    checkInIntervalMinutes: z.number().int().min(30).max(1440).optional(),
    maxPerDay: z.number().int().min(1).max(12).optional(),
    quietHoursStart: QuietHourMinute.optional(),
    quietHoursEnd: QuietHourMinute.optional(),
    timezone: TimeZone.optional(),
    guidance: z.string().trim().max(500).optional(),
  })
  .strict();
export type BotProactive = z.infer<typeof BotProactive>;

export const FollowupStatus = z.enum([
  "pending",
  "fired",
  "cancelled",
  "failed",
  "skipped",
  "missed",
]);
export type FollowupStatus = z.infer<typeof FollowupStatus>;

export const BotFollowup = z.object({
  id: FollowupId,
  userId: UserId,
  botId: BotId,
  conversationId: ConversationId,
  title: untrustedText(LIMITS.name).pipe(z.string().min(1)),
  prompt: z.string().trim().min(1).max(FOLLOWUP_PROMPT_MAX),
  runAt: Timestamp,
  status: FollowupStatus,
  tools: z.array(ToolName).max(LIMITS.list).optional(),
  createdInRunId: RunId.optional(),
  firedRunId: RunId.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type BotFollowup = z.infer<typeof BotFollowup>;

import { z } from "zod";

/**
 * Per-user notification categories controlling which Hub events trigger Web Push / mobile wake-ups.
 */
export const NotificationCategory = z.enum([
  "messages",
  "approvals",
  "errors",
  "routines",
  "tasks",
]);
export type NotificationCategory = z.infer<typeof NotificationCategory>;

/**
 * Per-user notification delivery preferences.
 */
export const NotificationPreferences = z
  .object({
    /** Bot replies in chats. */
    messages: z.boolean(),
    /** Tool approvals, secret requests, and browser/desktop help prompts. */
    approvals: z.boolean(),
    /** Failed runs, Hub delivery/handoff notices, and broken recipes. */
    errors: z.boolean(),
    /** Scheduled routine results. */
    routines: z.boolean(),
    /** Completed background tasks in the Tasks section. */
    tasks: z.boolean(),
  })
  .strict();
export type NotificationPreferences = z.infer<typeof NotificationPreferences>;

/**
 * Partial update payload for `push.preferences.set`.
 */
export const NotificationPreferencesPatch = z
  .object({
    messages: z.boolean().optional(),
    approvals: z.boolean().optional(),
    errors: z.boolean().optional(),
    routines: z.boolean().optional(),
    tasks: z.boolean().optional(),
  })
  .strict();
export type NotificationPreferencesPatch = z.infer<
  typeof NotificationPreferencesPatch
>;

/**
 * Default per-user notification preferences: completed background tasks are silent by default,
 * while bot messages, approvals, errors, and routines notify.
 */
export const DEFAULT_NOTIFICATION_PREFERENCES: Readonly<NotificationPreferences> =
  Object.freeze({
    messages: true,
    approvals: true,
    errors: true,
    routines: true,
    tasks: false,
  });

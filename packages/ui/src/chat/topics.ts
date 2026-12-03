/**
 * OB-61: the topical-chat vocabulary both the column and the chat header use. Sarel:
 * "These chats are to discuss or handle one-off things. They have fresh context, and can
 * expire after no interaction (default 1 week but make adjustable up to indefinite)."
 */
import type { Conversation } from "@bokybot/protocol";

/** What the "Expires after no activity" select offers, shortest first. */
export const TOPIC_EXPIRY_CHOICES: readonly {
  days: number | null;
  label: string;
}[] = [
  { days: 1, label: "1 day" },
  { days: 3, label: "3 days" },
  { days: 7, label: "1 week" },
  { days: 30, label: "1 month" },
  { days: null, label: "Never" },
];

/** The protocol's default for a new topic (also what an absent `expiryDays` reads as). */
export const DEFAULT_TOPIC_DAYS = 7;

/** A topic's idle days, reading an absent value as the 7-day default. */
export function topicExpiryDays(
  conversation: Pick<Conversation, "expiryDays">,
): number | null {
  return conversation.expiryDays === undefined
    ? DEFAULT_TOPIC_DAYS
    : conversation.expiryDays;
}

/** How a number of days reads in a row, e.g. "1 week" or "Never". */
export function expiryLabel(days: number | null): string {
  const known = TOPIC_EXPIRY_CHOICES.find((choice) => choice.days === days);
  if (known) return known.label;
  if (days === null) return "Never";
  return days === 1 ? "1 day" : `${days} days`;
}

/**
 * OB-70: how a row says when the chat goes. Sarel: "1 week limit" read as a cap on use;
 * "expires after 1 week idle" says what actually happens.
 */
export function expiryNote(days: number | null): string {
  return days === null
    ? "never expires"
    : `expires after ${expiryLabel(days)} idle`;
}

/**
 * "just now", "5 min ago", "3 h ago", "yesterday", "4 days ago": enough to see which
 * topical chat is which without a date that needs reading. `now` is injected by the view.
 */
export function relativeActivity(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

/** A topic's title as the UI shows it: the stored title, or the Hub's own fallback. */
export function topicTitle(
  conversation: Pick<Conversation, "title"> | undefined,
): string {
  return conversation?.title || "New topic";
}

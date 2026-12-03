/**
 * OB-61/OB-66: the topical-chat sweep. Sarel: "They have fresh context, and can expire after
 * no interaction (default 1 week but make adjustable up to indefinite)", then OB-66: "I
 * don't want to see archived bots or chats … just delete outright." A topical chat whose
 * last activity is older than its own `expiryDays` is deleted, not archived: its messages,
 * runs, traces and sessions go with it. A main chat never expires, a `null` expiry never
 * does, and a chat with a run going or an approval waiting is skipped until a later sweep
 * (the storage query enforces it).
 */
import type { Conversation } from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/index.ts";

export interface TopicSweepOptions {
  storage: Pick<Storage, "conversations">;
  /** Deleting through the stream purges the chat's events and sends its tombstone. */
  stream: Pick<EventStream, "deleteConversation">;
  /** Injected so a test never depends on the wall clock. */
  now: () => number;
}

/**
 * Deletes every expired topical chat, telling each owner with `conversation.deleted`.
 * Returns the conversations it deleted, so a caller (or a test) can see what it did.
 */
export function sweepExpiredTopics(options: TopicSweepOptions): Conversation[] {
  const expired = options.storage.conversations.expiredTopics(options.now());
  for (const conversation of expired) {
    options.stream.deleteConversation(conversation.userId, conversation.id);
  }
  return expired;
}

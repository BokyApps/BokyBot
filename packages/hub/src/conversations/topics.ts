/** OB-61/OB-66: deletes expired topical chats through the event stream. */
import type { Conversation } from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/index.ts";

export interface TopicSweepOptions {
  storage: Pick<Storage, "conversations">;
  stream: Pick<EventStream, "deleteConversation">;
  now: () => number;
}

export function sweepExpiredTopics(options: TopicSweepOptions): Conversation[] {
  const expired = options.storage.conversations.expiredTopics(options.now());
  for (const conversation of expired) {
    options.stream.deleteConversation(conversation.userId, conversation.id);
  }
  return expired;
}

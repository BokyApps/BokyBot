import type { Migration } from "./legacy-v0-v99.ts";

// Snapshots survive removal of the original, so the pointer is not a cascading FK.
export const v129MessageReplies: Migration = {
  version: 129,
  name: "message_replies",
  sql: `ALTER TABLE messages ADD COLUMN reply_to_message_id TEXT;
        ALTER TABLE messages ADD COLUMN reply_to TEXT;`,
};

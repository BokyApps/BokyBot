import type { Migration } from "./legacy-v0-v99.ts";

export const v132MessageReplies: Migration = {
  version: 132,
  name: "message_replies",
  sql: "ALTER TABLE messages ADD COLUMN reply_to_message_id TEXT;\n        ALTER TABLE messages ADD COLUMN reply_to TEXT CHECK (reply_to IS NULL OR json_valid(reply_to));",
};

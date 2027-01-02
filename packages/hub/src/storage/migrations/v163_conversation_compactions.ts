import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds `conversation_compactions` to persist cache-stable rolling LLM summaries
 * for built-in API-brain conversations. Each row anchors the compacted prefix to
 * a specific persisted message (`up_to_message_id` / `up_to_rowid`) and carries
 * accumulated taint metadata fail-closed across compaction boundaries.
 */
export const v163ConversationCompactions: Migration = {
  version: 163,
  name: "conversation_compactions",
  sql: `CREATE TABLE conversation_compactions (
    conversation_id  TEXT PRIMARY KEY,
    user_id          TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    summary_text     TEXT NOT NULL,
    up_to_message_id TEXT NOT NULL,
    up_to_rowid      INTEGER NOT NULL CHECK (up_to_rowid > 0),
    compacted_count  INTEGER NOT NULL CHECK (compacted_count >= 0),
    tainted          INTEGER NOT NULL CHECK (tainted IN (0, 1)),
    taint_sources    TEXT NOT NULL CHECK (json_valid(taint_sources)),
    model            TEXT,
    updated_at       INTEGER NOT NULL,
    FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX idx_conversation_compactions_user
    ON conversation_compactions (user_id, updated_at DESC);`,
};

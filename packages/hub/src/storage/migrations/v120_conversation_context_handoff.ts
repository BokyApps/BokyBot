import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Context Window Visibility, Smart Threshold/Idle Autocompact, and Seamless Handoff + Session Rotation:
 *
 * 1. Widens `messages.boundary_kind` CHECK constraint to permit `'handoff'` dividers alongside
 *    `'restart'` and `'brain'`, preserving rowids and all rows/constraints/indexes.
 * 2. Adds `conversation_context_state` for persistent per-conversation token usage and compaction state.
 * 3. Adds `conversation_handoffs` for structured handoff summaries, taint metadata, and consumption tracking.
 */
export const v120ConversationContextHandoff: Migration = {
  version: 120,
  name: "conversation_context_handoff",
  sql: `CREATE TABLE messages_v120 (
    id              TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL,
    role            TEXT NOT NULL,
    text            TEXT NOT NULL,
    is_final        INTEGER NOT NULL CHECK (is_final IN (0, 1)),
    run_id          TEXT,
    device_id       TEXT,
    created_at      INTEGER NOT NULL,
    attachments     TEXT CHECK (attachments IS NULL OR json_valid(attachments)),
    requested_by    TEXT CHECK (requested_by IS NULL OR json_valid(requested_by)),
    boundary        TEXT CHECK (boundary IS NULL OR json_valid(boundary)),
    boundary_kind   TEXT CHECK (boundary_kind IS NULL OR boundary_kind IN ('restart', 'brain', 'handoff')),
    email           TEXT CHECK (email IS NULL OR json_valid(email)),
    FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
  ) STRICT;

  INSERT INTO messages_v120 (
    rowid, id, user_id, conversation_id, role, text, is_final,
    run_id, device_id, created_at, attachments, requested_by,
    boundary, boundary_kind, email
  )
  SELECT
    rowid, id, user_id, conversation_id, role, text, is_final,
    run_id, device_id, created_at, attachments, requested_by,
    boundary, boundary_kind, email
  FROM messages
  ORDER BY rowid;

  DROP TABLE messages;
  ALTER TABLE messages_v120 RENAME TO messages;

  CREATE INDEX idx_messages_user_conversation ON messages (user_id, conversation_id, created_at);
  CREATE INDEX idx_messages_boundary ON messages (user_id, conversation_id, boundary_kind, created_at)
    WHERE boundary_kind IS NOT NULL;

  CREATE TABLE conversation_context_state (
    conversation_id         TEXT PRIMARY KEY,
    user_id                 TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    used_tokens             INTEGER NOT NULL CHECK (used_tokens >= 0),
    window_tokens           INTEGER NOT NULL CHECK (window_tokens > 0),
    threshold_tokens        INTEGER NOT NULL CHECK (threshold_tokens > 0),
    strategy                TEXT NOT NULL CHECK (strategy IN ('handoff_rotate', 'native_compact')),
    last_turn_input_tokens  INTEGER NOT NULL CHECK (last_turn_input_tokens >= 0),
    last_turn_cached_tokens INTEGER NOT NULL CHECK (last_turn_cached_tokens >= 0),
    last_turn_output_tokens INTEGER NOT NULL CHECK (last_turn_output_tokens >= 0),
    last_activity_at        INTEGER NOT NULL,
    last_compacted_at       INTEGER,
    last_compaction_kind    TEXT CHECK (last_compaction_kind IS NULL OR last_compaction_kind IN ('manual', 'threshold', 'idle')),
    handoff_id              TEXT,
    updated_at              INTEGER NOT NULL,
    FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX idx_conversation_context_state_user_activity
    ON conversation_context_state (user_id, last_activity_at);
  CREATE INDEX idx_conversation_context_state_idle_scan
    ON conversation_context_state (used_tokens, last_activity_at);

  CREATE TABLE conversation_handoffs (
    id                  TEXT PRIMARY KEY,
    user_id             TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    conversation_id     TEXT NOT NULL,
    bot_id              TEXT NOT NULL,
    summary_text        TEXT NOT NULL,
    source_tokens       INTEGER NOT NULL CHECK (source_tokens >= 0),
    tainted             INTEGER NOT NULL CHECK (tainted IN (0, 1)),
    taint_sources       TEXT NOT NULL CHECK (json_valid(taint_sources)),
    trigger_kind        TEXT NOT NULL CHECK (trigger_kind IN ('manual', 'threshold', 'idle')),
    created_at          INTEGER NOT NULL,
    consumed_session_id TEXT,
    consumed_at         INTEGER,
    boundary_message_id TEXT,
    FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX idx_conversation_handoffs_user_conv_created
    ON conversation_handoffs (user_id, conversation_id, created_at DESC);`,
};

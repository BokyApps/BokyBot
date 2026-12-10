import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Removes the autocompaction / conversation context handoff feature completely:
 *
 * 1. Purges `conversation.context.updated` and handoff-divider `message.created` /
 *    `message.updated` events from `events` without touching `event_seq`.
 * 2. Drops `conversation_context_state` and `conversation_handoffs`.
 * 3. Rebuilds `messages` via `messages_v122` preserving exact `rowid`s and all non-handoff
 *    rows, restoring the `boundary_kind IN ('restart', 'brain')` CHECK constraint, and
 *    recreating `idx_messages_user_conversation` and `idx_messages_boundary`.
 */
export const v122RemoveConversationContextHandoff: Migration = {
  version: 122,
  name: "remove_conversation_context_handoff",
  sql: `DELETE FROM events
  WHERE type = 'conversation.context.updated'
     OR (
       type IN ('message.created', 'message.updated')
       AND json_extract(data, '$.message.boundary.kind') = 'handoff'
     );

  DROP TABLE IF EXISTS conversation_context_state;
  DROP TABLE IF EXISTS conversation_handoffs;

  CREATE TABLE messages_v122 (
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
    boundary_kind   TEXT CHECK (boundary_kind IS NULL OR boundary_kind IN ('restart', 'brain')),
    email           TEXT CHECK (email IS NULL OR json_valid(email)),
    FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
  ) STRICT;

  INSERT INTO messages_v122 (
    rowid, id, user_id, conversation_id, role, text, is_final,
    run_id, device_id, created_at, attachments, requested_by,
    boundary, boundary_kind, email
  )
  SELECT
    rowid, id, user_id, conversation_id, role, text, is_final,
    run_id, device_id, created_at, attachments, requested_by,
    boundary, boundary_kind, email
  FROM messages
  WHERE COALESCE(boundary_kind, '') != 'handoff'
    AND COALESCE(json_extract(boundary, '$.kind'), '') != 'handoff'
  ORDER BY rowid;

  DROP TABLE messages;
  ALTER TABLE messages_v122 RENAME TO messages;

  CREATE INDEX idx_messages_user_conversation ON messages (user_id, conversation_id, created_at);
  CREATE INDEX idx_messages_boundary ON messages (user_id, conversation_id, boundary_kind, created_at)
    WHERE boundary_kind IS NOT NULL;`,
};

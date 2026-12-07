import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Rebuilds `card_notes` with nullable `card_id` so Live Room chat messages and Lead
 * replies can be persisted at the project level (`card_id IS NULL`) while preserving
 * card-scoped notes (`card_id IS NOT NULL`).
 */
export const v109ProjectRoomNotes: Migration = {
  version: 109,
  name: "project_room_notes",
  sql: `
    CREATE TABLE card_notes_v109 (
      id         TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
      card_id    TEXT REFERENCES cards (id) ON DELETE CASCADE,
      user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      author     TEXT NOT NULL CHECK (author IN ('orchestrator', 'reviewer', 'owner', 'planner', 'lead')),
      bot_id     TEXT,
      model      TEXT CHECK (model IS NULL OR json_valid(model)),
      text       TEXT NOT NULL,
      reason     TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    INSERT INTO card_notes_v109 (id, project_id, card_id, user_id, author, bot_id, model, text, reason, created_at)
      SELECT id, project_id, card_id, user_id, author, bot_id, model, text, reason, created_at FROM card_notes;
    DROP TABLE card_notes;
    ALTER TABLE card_notes_v109 RENAME TO card_notes;
    CREATE INDEX idx_card_notes_project ON card_notes (user_id, project_id, created_at DESC);
    CREATE INDEX idx_card_notes_card ON card_notes (user_id, card_id, created_at DESC);
  `,
};

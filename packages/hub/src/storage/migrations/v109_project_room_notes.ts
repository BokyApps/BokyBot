import type { Migration } from "./legacy-v0-v99.ts";

export const v109ProjectRoomNotes: Migration = {
  version: 109,
  name: "project_room_notes",
  sql: "\n    CREATE TABLE card_notes_v109 (\n      id         TEXT PRIMARY KEY,\n      project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,\n      card_id    TEXT REFERENCES cards (id) ON DELETE CASCADE,\n      user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,\n      author     TEXT NOT NULL CHECK (author IN ('orchestrator', 'reviewer', 'owner', 'planner', 'lead')),\n      bot_id     TEXT,\n      model      TEXT CHECK (model IS NULL OR json_valid(model)),\n      text       TEXT NOT NULL,\n      reason     TEXT NOT NULL,\n      created_at INTEGER NOT NULL\n    ) STRICT;\n    INSERT INTO card_notes_v109 (id, project_id, card_id, user_id, author, bot_id, model, text, reason, created_at)\n      SELECT id, project_id, card_id, user_id, author, bot_id, model, text, reason, created_at FROM card_notes;\n    DROP TABLE card_notes;\n    ALTER TABLE card_notes_v109 RENAME TO card_notes;\n    CREATE INDEX idx_card_notes_project ON card_notes (user_id, project_id, created_at DESC);\n    CREATE INDEX idx_card_notes_card ON card_notes (user_id, card_id, created_at DESC);\n  ",
};

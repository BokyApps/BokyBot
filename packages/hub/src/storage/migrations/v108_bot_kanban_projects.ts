import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Bot-Collaborative Kanban Projects:
 * - `bots`: owner-managed `description`, `specialties_json`, and `project_role` for suitability matching.
 * - `projects`: `mode` (`'devteam' | 'bots'`) and `bot_team_json` (`ProjectBotTeam`).
 * - `cards`: bot assignment (`assignee_bot_id`, `pinned_bot_id`, `preferred_bot_id`, `author_bot_id`,
 *   `reviewer_bot_id`), owner parking (`parked`), board-mode deliverables (`output_preview`, `output`,
 *   `output_digest`, `board_review_json`), split lineage (`parent_card_id`), and persisted `diff`.
 * - `card_notes`: durable card/project notes so decisions and match explanations survive restarts.
 */
export const v108BotKanbanProjects: Migration = {
  version: 108,
  name: "bot_kanban_projects",
  sql: `ALTER TABLE bots ADD COLUMN description TEXT;
    ALTER TABLE bots ADD COLUMN specialties_json TEXT CHECK (specialties_json IS NULL OR json_valid(specialties_json));
    ALTER TABLE bots ADD COLUMN project_role TEXT CHECK (project_role IS NULL OR project_role IN ('lead', 'planner', 'worker', 'reviewer'));

    ALTER TABLE projects ADD COLUMN mode TEXT CHECK (mode IS NULL OR mode IN ('devteam', 'bots'));
    ALTER TABLE projects ADD COLUMN bot_team_json TEXT CHECK (bot_team_json IS NULL OR json_valid(bot_team_json));

    ALTER TABLE cards ADD COLUMN assignee_bot_id TEXT;
    ALTER TABLE cards ADD COLUMN pinned_bot_id TEXT;
    ALTER TABLE cards ADD COLUMN preferred_bot_id TEXT;
    ALTER TABLE cards ADD COLUMN author_bot_id TEXT;
    ALTER TABLE cards ADD COLUMN reviewer_bot_id TEXT;
    ALTER TABLE cards ADD COLUMN parked INTEGER CHECK (parked IS NULL OR parked = 1);
    ALTER TABLE cards ADD COLUMN output_preview TEXT;
    ALTER TABLE cards ADD COLUMN output TEXT;
    ALTER TABLE cards ADD COLUMN output_digest TEXT;
    ALTER TABLE cards ADD COLUMN board_review_json TEXT CHECK (board_review_json IS NULL OR json_valid(board_review_json));
    ALTER TABLE cards ADD COLUMN parent_card_id TEXT;
    ALTER TABLE cards ADD COLUMN diff TEXT;

    CREATE TABLE card_notes (
      id         TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
      card_id    TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
      user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      author     TEXT NOT NULL CHECK (author IN ('orchestrator', 'reviewer', 'owner', 'planner', 'lead')),
      bot_id     TEXT,
      model      TEXT CHECK (model IS NULL OR json_valid(model)),
      text       TEXT NOT NULL,
      reason     TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX idx_card_notes_project ON card_notes (user_id, project_id, created_at DESC);
    CREATE INDEX idx_card_notes_card ON card_notes (user_id, card_id, created_at DESC);`,
};

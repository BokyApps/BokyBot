import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds per-bot proactive settings (`bots.proactive`) plus tables for scheduled one-shot
 * bot follow-ups (`bot_followups`) and proactive check-in cooldown/rate-limit state
 * (`bot_proactive_state`).
 */
export const v123BotProactive: Migration = {
  version: 123,
  name: "bot_proactive",
  sql: `
    ALTER TABLE bots ADD COLUMN proactive TEXT;

    CREATE TABLE bot_followups (
      id                TEXT PRIMARY KEY,
      user_id           TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      bot_id            TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
      conversation_id   TEXT NOT NULL,
      title             TEXT NOT NULL,
      prompt            TEXT NOT NULL,
      run_at            INTEGER NOT NULL,
      status            TEXT NOT NULL CHECK (status IN ('pending', 'fired', 'cancelled', 'failed', 'skipped', 'missed')),
      tools             TEXT,
      created_in_run_id TEXT,
      fired_run_id      TEXT,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX idx_bot_followups_due ON bot_followups (status, run_at);
    CREATE INDEX idx_bot_followups_user_bot ON bot_followups (user_id, bot_id, status);

    CREATE TABLE bot_proactive_state (
      bot_id          TEXT PRIMARY KEY REFERENCES bots (id) ON DELETE CASCADE,
      user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      last_checkin_at INTEGER,
      last_sent_at    INTEGER,
      sent_timestamps TEXT NOT NULL DEFAULT '[]',
      updated_at      INTEGER NOT NULL
    ) STRICT;
  `,
};

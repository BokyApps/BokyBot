import type { Migration } from "./legacy-v0-v99.ts";

export const v139BotPermissionGrants: Migration = {
  version: 139,
  name: "bot_permission_grants",
  sql: `
    ALTER TABLE approvals ADD COLUMN permission_grant TEXT
      CHECK (permission_grant IS NULL OR json_valid(permission_grant));

    CREATE TABLE bot_permission_grants (
      id              TEXT PRIMARY KEY,
      user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      bot_id          TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL,
      task_id         TEXT REFERENCES tasks (id) ON DELETE CASCADE,
      run_id          TEXT,
      kind            TEXT NOT NULL CHECK (kind IN ('device', 'tool', 'repo')),
      target_key      TEXT NOT NULL,
      git_account_id  TEXT,
      payload         TEXT NOT NULL CHECK (json_valid(payload)),
      approval_id     TEXT NOT NULL,
      created_at      INTEGER NOT NULL,
      CHECK ((task_id IS NULL) <> (run_id IS NULL)),
      FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
    ) STRICT;

    CREATE UNIQUE INDEX idx_bot_permission_grants_scope_target
      ON bot_permission_grants (user_id, bot_id, conversation_id, kind, target_key);
    CREATE INDEX idx_bot_permission_grants_task
      ON bot_permission_grants (user_id, task_id) WHERE task_id IS NOT NULL;
    CREATE INDEX idx_bot_permission_grants_run
      ON bot_permission_grants (user_id, run_id) WHERE run_id IS NOT NULL;
  `,
};

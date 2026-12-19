import type { Migration } from "./legacy-v0-v99.ts";

export const v112GitAccountUnverified: Migration = {
  version: 112,
  name: "git_account_unverified",
  sql: "CREATE TABLE git_accounts_v112 (\n      id           TEXT PRIMARY KEY,\n      user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,\n      provider     TEXT NOT NULL CHECK (provider IN ('github', 'forgejo')),\n      label        TEXT NOT NULL,\n      base_url     TEXT NOT NULL,\n      username     TEXT,\n      email        TEXT,\n      vault_ref    TEXT NOT NULL,\n      status       TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'unverified', 'error')),\n      last_error   TEXT,\n      created_at   INTEGER NOT NULL,\n      updated_at   INTEGER NOT NULL,\n      last_used_at INTEGER\n    ) STRICT;\n    INSERT INTO git_accounts_v112 (id, user_id, provider, label, base_url, username, email,\n        vault_ref, status, last_error, created_at, updated_at, last_used_at)\n      SELECT id, user_id, provider, label, base_url, username, email,\n        vault_ref, status, last_error, created_at, updated_at, last_used_at\n      FROM git_accounts;\n    DROP TABLE git_accounts;\n    ALTER TABLE git_accounts_v112 RENAME TO git_accounts;\n    CREATE INDEX idx_git_accounts_user ON git_accounts (user_id);",
};

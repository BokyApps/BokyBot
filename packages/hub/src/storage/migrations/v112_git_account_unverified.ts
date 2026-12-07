import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Widens `git_accounts.status` CHECK constraint to accept `'unverified'` so
 * credentials for private or Node-only Git servers can be saved without Hub-side
 * API verification, preserving every existing row and index.
 */
export const v112GitAccountUnverified: Migration = {
  version: 112,
  name: "git_account_unverified",
  sql: `CREATE TABLE git_accounts_v112 (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      provider     TEXT NOT NULL CHECK (provider IN ('github', 'forgejo')),
      label        TEXT NOT NULL,
      base_url     TEXT NOT NULL,
      username     TEXT,
      email        TEXT,
      vault_ref    TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'unverified', 'error')),
      last_error   TEXT,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT;
    INSERT INTO git_accounts_v112 (id, user_id, provider, label, base_url, username, email,
        vault_ref, status, last_error, created_at, updated_at, last_used_at)
      SELECT id, user_id, provider, label, base_url, username, email,
        vault_ref, status, last_error, created_at, updated_at, last_used_at
      FROM git_accounts;
    DROP TABLE git_accounts;
    ALTER TABLE git_accounts_v112 RENAME TO git_accounts;
    CREATE INDEX idx_git_accounts_user ON git_accounts (user_id);`,
};

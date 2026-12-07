import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds `git_accounts` for connected GitHub / Forgejo PAT accounts and `bots.repos` for
 * per-bot repository grants (`read` | `branch_pr` | `write`).
 */
export const v110GitRepos: Migration = {
  version: 110,
  name: "git_repos",
  sql: `
    CREATE TABLE git_accounts (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      provider     TEXT NOT NULL CHECK (provider IN ('github', 'forgejo')),
      label        TEXT NOT NULL,
      base_url     TEXT NOT NULL,
      username     TEXT,
      email        TEXT,
      vault_ref    TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'error')),
      last_error   TEXT,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT;
    CREATE INDEX idx_git_accounts_user ON git_accounts (user_id);
    ALTER TABLE bots ADD COLUMN repos TEXT CHECK (repos IS NULL OR json_valid(repos));
  `,
};

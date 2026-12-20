import type { Migration } from "./legacy-v0-v99.ts";

export const v110GitRepos: Migration = {
  version: 110,
  name: "git_repos",
  sql: "\n    CREATE TABLE git_accounts (\n      id           TEXT PRIMARY KEY,\n      user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,\n      provider     TEXT NOT NULL CHECK (provider IN ('github', 'forgejo')),\n      label        TEXT NOT NULL,\n      base_url     TEXT NOT NULL,\n      username     TEXT,\n      email        TEXT,\n      vault_ref    TEXT NOT NULL,\n      status       TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'error')),\n      last_error   TEXT,\n      created_at   INTEGER NOT NULL,\n      updated_at   INTEGER NOT NULL,\n      last_used_at INTEGER\n    ) STRICT;\n    CREATE INDEX idx_git_accounts_user ON git_accounts (user_id);\n    ALTER TABLE bots ADD COLUMN repos TEXT CHECK (repos IS NULL OR json_valid(repos));\n  ",
};

import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds per-user ownership (`owner_user_id`) to `runtime_accounts` so each Hub
 * user can sign in to and isolate their own CLI/harness accounts (including
 * Antigravity, Claude Code, Codex, and Grok) under separate per-account homes.
 * Existing accounts are backfilled to the Hub owner when an owner row exists.
 */
export const v152MultiuserRuntimeAccounts: Migration = {
  version: 152,
  name: "multiuser_runtime_accounts",
  sql: `
    ALTER TABLE runtime_accounts
      ADD COLUMN owner_user_id TEXT REFERENCES users (id) ON DELETE CASCADE;
    UPDATE runtime_accounts
    SET owner_user_id = (
      SELECT id FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1
    )
    WHERE owner_user_id IS NULL
      AND EXISTS (SELECT 1 FROM users WHERE role = 'owner');
    CREATE INDEX idx_runtime_accounts_owner
      ON runtime_accounts (owner_user_id, runtime_id);
  `,
};

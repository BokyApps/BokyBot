import type { Migration } from "./legacy-v0-v99.ts";

/**
 * OB-99: Google Antigravity (`antigravity`) joins the `runtime_settings` and `runtime_accounts`
 * CHECK constraints, both tables rebuilt verbatim as v79 (`runtime_commandcode`) did.
 */
export const v106RuntimeAntigravity: Migration = {
  version: 106,
  name: "runtime_antigravity",
  sql: `
    CREATE TABLE runtime_settings_v106 (
      runtime_id TEXT PRIMARY KEY CHECK (runtime_id IN ('claude-code', 'codex', 'grok', 'opencode', 'commandcode', 'antigravity')),
      enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1))
    ) STRICT;
    INSERT INTO runtime_settings_v106 (runtime_id, enabled)
      SELECT runtime_id, enabled FROM runtime_settings;
    DROP TABLE runtime_settings;
    ALTER TABLE runtime_settings_v106 RENAME TO runtime_settings;
    CREATE TABLE runtime_accounts_v106 (
      id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 32 AND id NOT GLOB '*[^a-z0-9-]*'),
      runtime_id TEXT NOT NULL CHECK (runtime_id IN ('claude-code', 'codex', 'grok', 'opencode', 'commandcode', 'antigravity')),
      label TEXT NOT NULL DEFAULT '',
      email TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (runtime_id, id)
    ) STRICT;
    INSERT INTO runtime_accounts_v106 (id, runtime_id, label, email, created_at)
      SELECT id, runtime_id, label, email, created_at FROM runtime_accounts;
    DROP TABLE runtime_accounts;
    ALTER TABLE runtime_accounts_v106 RENAME TO runtime_accounts;
  `,
};

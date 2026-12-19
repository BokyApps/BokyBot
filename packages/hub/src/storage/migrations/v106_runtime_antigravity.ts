import type { Migration } from "./legacy-v0-v99.ts";

export const v106RuntimeAntigravity: Migration = {
  version: 106,
  name: "runtime_antigravity",
  sql: "\n    CREATE TABLE runtime_settings_v106 (\n      runtime_id TEXT PRIMARY KEY CHECK (runtime_id IN ('claude-code', 'codex', 'grok', 'opencode', 'commandcode', 'antigravity')),\n      enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1))\n    ) STRICT;\n    INSERT INTO runtime_settings_v106 (runtime_id, enabled)\n      SELECT runtime_id, enabled FROM runtime_settings;\n    DROP TABLE runtime_settings;\n    ALTER TABLE runtime_settings_v106 RENAME TO runtime_settings;\n    CREATE TABLE runtime_accounts_v106 (\n      id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 32 AND id NOT GLOB '*[^a-z0-9-]*'),\n      runtime_id TEXT NOT NULL CHECK (runtime_id IN ('claude-code', 'codex', 'grok', 'opencode', 'commandcode', 'antigravity')),\n      label TEXT NOT NULL DEFAULT '',\n      email TEXT,\n      created_at INTEGER NOT NULL,\n      PRIMARY KEY (runtime_id, id)\n    ) STRICT;\n    INSERT INTO runtime_accounts_v106 (id, runtime_id, label, email, created_at)\n      SELECT id, runtime_id, label, email, created_at FROM runtime_accounts;\n    DROP TABLE runtime_accounts;\n    ALTER TABLE runtime_accounts_v106 RENAME TO runtime_accounts;\n  ",
};

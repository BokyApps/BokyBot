import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds `antigravityMaxConcurrent` to the `hub_config_settings` CHECK allowlist
 * so Hub owners can configure Antigravity concurrent session limits (1..16,
 * default 6) via Settings/RPC with `env > settings > default` precedence.
 */
export const v148AntigravityConcurrency: Migration = {
  version: 148,
  name: "antigravity_concurrency",
  sql: `
    CREATE TABLE hub_config_settings_new (
      key TEXT PRIMARY KEY CHECK (key IN (
        'logLevel',
        'xaiClientId',
        'subscriptionsOff',
        'memoryProvider',
        'cliProxy',
        'hindsightLlmProvider',
        'hindsightLlmModel',
        'memoryWriteApproval',
        'claudeCodeAuth',
        'codexAuth',
        'runtimeDenyAccounts',
        'webSearchUrl',
        'pushSubject',
        'sessionTokenBudget',
        'modelPrices',
        'projectMaxWorkers',
        'antigravityMaxConcurrent',
        'fileMaxBytes',
        'uploadMaxBytes',
        'projectHostDevice'
      )),
      value TEXT NOT NULL CHECK (json_valid(value)),
      updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
      updated_by TEXT NOT NULL CHECK (length(updated_by) >= 1 AND length(updated_by) <= 64)
    ) STRICT;
    INSERT INTO hub_config_settings_new (key, value, updated_at, updated_by)
    SELECT key, value, updated_at, updated_by FROM hub_config_settings;
    DROP TABLE hub_config_settings;
    ALTER TABLE hub_config_settings_new RENAME TO hub_config_settings;
  `,
};

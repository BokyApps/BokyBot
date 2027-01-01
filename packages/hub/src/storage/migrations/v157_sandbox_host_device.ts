import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds `sandboxHostDevice` to `hub_config_settings` so operators can optionally pin
 * which container-capable device powers isolated bot sandboxes (`sandbox`, `browser`,
 * `desktop`, and scratch `files_*`), overriding automatic Sandbox Host selection.
 */
export const v157SandboxHostDevice: Migration = {
  version: 157,
  name: "sandbox_host_device",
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
        'historyRetentionDays',
        'fileMaxBytes',
        'uploadMaxBytes',
        'projectHostDevice',
        'sandboxHostDevice'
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

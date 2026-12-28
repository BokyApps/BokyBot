import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds `historyRetentionDays` to `hub_config_settings` (default 180 days,
 * range 7..3650 via `BOKY_HISTORY_RETENTION_DAYS` or Settings/RPC) and creates
 * zero-token, user-scoped `tool_telemetry` and `run_telemetry` tables for
 * lightweight per-tool duration, outcome/error-category, and run queue-wait
 * auditing without storing raw secrets or oversized payloads.
 */
export const v149HistoryRetentionAndToolTelemetry: Migration = {
  version: 149,
  name: "history_retention_and_tool_telemetry",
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

    CREATE TABLE tool_telemetry (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      bot_id          TEXT,
      run_id          TEXT,
      conversation_id TEXT,
      tool            TEXT NOT NULL CHECK (length(tool) >= 1 AND length(tool) <= 128),
      source          TEXT NOT NULL CHECK (source IN ('hub', 'device', 'runtime', 'special')),
      outcome         TEXT NOT NULL CHECK (outcome IN ('ok', 'error', 'cancelled', 'timeout', 'denied')),
      error_category  TEXT CHECK (error_category IS NULL OR (length(error_category) >= 1 AND length(error_category) <= 64)),
      duration_ms     INTEGER NOT NULL CHECK (duration_ms >= 0),
      queue_wait_ms   INTEGER CHECK (queue_wait_ms IS NULL OR queue_wait_ms >= 0),
      started_at      INTEGER NOT NULL CHECK (started_at >= 0),
      ended_at        INTEGER NOT NULL CHECK (ended_at >= 0)
    ) STRICT;
    CREATE INDEX idx_tool_telemetry_user_started
      ON tool_telemetry (user_id, started_at DESC);
    CREATE INDEX idx_tool_telemetry_user_tool_started
      ON tool_telemetry (user_id, tool, started_at DESC);
    CREATE INDEX idx_tool_telemetry_user_bot_started
      ON tool_telemetry (user_id, bot_id, started_at DESC);
    CREATE INDEX idx_tool_telemetry_ended
      ON tool_telemetry (ended_at);

    CREATE TABLE run_telemetry (
      run_id          TEXT PRIMARY KEY,
      user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      bot_id          TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      trigger_kind    TEXT NOT NULL CHECK (length(trigger_kind) >= 1 AND length(trigger_kind) <= 32),
      queue_wait_ms   INTEGER NOT NULL CHECK (queue_wait_ms >= 0),
      duration_ms     INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
      status          TEXT NOT NULL CHECK (length(status) >= 1 AND length(status) <= 32),
      error_category  TEXT CHECK (error_category IS NULL OR (length(error_category) >= 1 AND length(error_category) <= 64)),
      started_at      INTEGER NOT NULL CHECK (started_at >= 0),
      finished_at     INTEGER CHECK (finished_at IS NULL OR finished_at >= 0)
    ) STRICT;
    CREATE INDEX idx_run_telemetry_user_started
      ON run_telemetry (user_id, started_at DESC);
    CREATE INDEX idx_run_telemetry_user_bot_started
      ON run_telemetry (user_id, bot_id, started_at DESC);
    CREATE INDEX idx_run_telemetry_started
      ON run_telemetry (started_at);
  `,
};

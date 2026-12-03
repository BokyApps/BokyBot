import type { Migration } from "./legacy-v0-v99.ts";

/**
 * RF-14: DB-backed Layer 2 runtime policy configuration (`hub_config_settings`).
 *
 * Kept separate from `hub_settings` (DF-65 boolean feature switches) so feature toggles stay
 * isolated and runtime policy values can store typed JSON values with audit attribution
 * (`updated_at`, `updated_by`).
 *
 * Layer 1 bootstrap / network / storage / secret-ref / binary keys are strictly excluded by
 * the SQLite CHECK constraint (defense-in-depth alongside Zod validation in `resolveConfig`
 * and the RPC handler): even direct SQLite writes cannot persist a bootstrap key here.
 */
export const v100HubConfigSettings: Migration = {
  version: 100,
  name: "hub_config_settings",
  sql: `
    CREATE TABLE hub_config_settings (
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
        'fileMaxBytes',
        'uploadMaxBytes',
        'projectHostDevice'
      )),
      value TEXT NOT NULL CHECK (json_valid(value)),
      updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
      updated_by TEXT NOT NULL CHECK (length(updated_by) >= 1 AND length(updated_by) <= 64)
    ) STRICT;
  `,
};

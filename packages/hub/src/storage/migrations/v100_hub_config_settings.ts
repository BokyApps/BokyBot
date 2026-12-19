import type { Migration } from "./legacy-v0-v99.ts";

export const v100HubConfigSettings: Migration = {
  version: 100,
  name: "hub_config_settings",
  sql: "\n    CREATE TABLE hub_config_settings (\n      key TEXT PRIMARY KEY CHECK (key IN (\n        'logLevel',\n        'xaiClientId',\n        'subscriptionsOff',\n        'memoryProvider',\n        'cliProxy',\n        'hindsightLlmProvider',\n        'hindsightLlmModel',\n        'memoryWriteApproval',\n        'claudeCodeAuth',\n        'codexAuth',\n        'runtimeDenyAccounts',\n        'webSearchUrl',\n        'pushSubject',\n        'sessionTokenBudget',\n        'modelPrices',\n        'projectMaxWorkers',\n        'fileMaxBytes',\n        'uploadMaxBytes',\n        'projectHostDevice'\n      )),\n      value TEXT NOT NULL CHECK (json_valid(value)),\n      updated_at INTEGER NOT NULL CHECK (updated_at >= 0),\n      updated_by TEXT NOT NULL CHECK (length(updated_by) >= 1 AND length(updated_by) <= 64)\n    ) STRICT;\n  ",
};

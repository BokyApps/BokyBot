import type { Migration } from "./legacy-v0-v99.ts";

export const v142ErrorRecoveryAndBackupBrain: Migration = {
  version: 142,
  name: "error_recovery_and_backup_brain",
  sql: `
    CREATE TABLE backup_brain (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      brain TEXT NOT NULL CHECK (json_valid(brain))
    ) STRICT;
    ALTER TABLE tasks ADD COLUMN error_recoveries INTEGER CHECK (error_recoveries IS NULL OR error_recoveries >= 0);
    ALTER TABLE tasks ADD COLUMN active_backup_brain TEXT CHECK (active_backup_brain IS NULL OR json_valid(active_backup_brain));
  `,
};

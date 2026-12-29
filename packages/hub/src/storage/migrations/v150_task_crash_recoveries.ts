import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Splits Hub crash/orphan restart recovery streaks (`crash_recoveries`) out of
 * `tasks.stall_recoveries` so silent `stall_timeout` retries and Hub crash
 * backoff streaks remain strictly independent.
 */
export const v150TaskCrashRecoveries: Migration = {
  version: 150,
  name: "task_crash_recoveries",
  sql: "ALTER TABLE tasks ADD COLUMN crash_recoveries INTEGER NOT NULL DEFAULT 0 CHECK (crash_recoveries >= 0);",
};

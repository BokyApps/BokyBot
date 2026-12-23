import type { Migration } from "./legacy-v0-v99.ts";

/** Persists deterministic zero-token Hub watch conditions and poll/nudge state on background task check-ins. */
export const v146TaskCheckinWatch: Migration = {
  version: 146,
  name: "task_checkin_watch",
  sql: "ALTER TABLE tasks ADD COLUMN checkin_watch TEXT CHECK (checkin_watch IS NULL OR json_valid(checkin_watch));",
};

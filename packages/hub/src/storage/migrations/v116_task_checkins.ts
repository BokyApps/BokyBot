import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds durable check-in scheduling and silent-stall recovery counters to `tasks`,
 * and grants `task_checkin` to active bots that already hold task tools.
 */
export const v116TaskCheckins: Migration = {
  version: 116,
  name: "task_checkins",
  sql: `ALTER TABLE tasks ADD COLUMN checkin_at INTEGER;
ALTER TABLE tasks ADD COLUMN checkin_prompt TEXT;
ALTER TABLE tasks ADD COLUMN checkin_count INTEGER NOT NULL DEFAULT 0 CHECK (checkin_count >= 0);
ALTER TABLE tasks ADD COLUMN stall_recoveries INTEGER NOT NULL DEFAULT 0 CHECK (stall_recoveries >= 0);
CREATE INDEX idx_tasks_checkin_due ON tasks (checkin_at)
  WHERE checkin_at IS NOT NULL AND state = 'working';

UPDATE bots SET tools = json_insert(tools, '$[#]', 'task_checkin')
  WHERE archived_at IS NULL
    AND EXISTS (
      SELECT 1 FROM json_each(tools)
      WHERE value IN ('task_spawn', 'task_settle')
    )
    AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'task_checkin');`,
};

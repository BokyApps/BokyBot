import type { Migration } from "./legacy-v0-v99.ts";

export const v116TaskCheckins: Migration = {
  version: 116,
  name: "task_checkins",
  sql: "ALTER TABLE tasks ADD COLUMN checkin_at INTEGER;\nALTER TABLE tasks ADD COLUMN checkin_prompt TEXT;\nALTER TABLE tasks ADD COLUMN checkin_count INTEGER NOT NULL DEFAULT 0 CHECK (checkin_count >= 0);\nALTER TABLE tasks ADD COLUMN stall_recoveries INTEGER NOT NULL DEFAULT 0 CHECK (stall_recoveries >= 0);\nCREATE INDEX idx_tasks_checkin_due ON tasks (checkin_at)\n  WHERE checkin_at IS NOT NULL AND state = 'working';\n\nUPDATE bots SET tools = json_insert(tools, '$[#]', 'task_checkin')\n  WHERE archived_at IS NULL\n    AND EXISTS (\n      SELECT 1 FROM json_each(tools)\n      WHERE value IN ('task_spawn', 'task_settle')\n    )\n    AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'task_checkin');",
};

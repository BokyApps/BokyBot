import type { Migration } from "./legacy-v0-v99.ts";

export const v131TaskCancelTool: Migration = {
  version: 131,
  name: "task_cancel_tool",
  sql: "UPDATE bots SET tools = json_insert(tools, '$[#]', 'task_cancel')\n  WHERE archived_at IS NULL\n    AND EXISTS (\n      SELECT 1 FROM json_each(tools)\n      WHERE value IN ('task_spawn', 'task_settle')\n    )\n    AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'task_cancel');",
};

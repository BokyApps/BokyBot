import type { Migration } from "./legacy-v0-v99.ts";

/** Grant explicit cancellation to active bots already able to start or settle tasks. */
export const v131TaskCancelTool: Migration = {
  version: 131,
  name: "task_cancel_tool",
  sql: `UPDATE bots SET tools = json_insert(tools, '$[#]', 'task_cancel')
  WHERE archived_at IS NULL
    AND EXISTS (
      SELECT 1 FROM json_each(tools)
      WHERE value IN ('task_spawn', 'task_settle')
    )
    AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'task_cancel');`,
};

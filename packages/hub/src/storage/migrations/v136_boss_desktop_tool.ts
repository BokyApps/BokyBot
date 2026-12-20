import type { Migration } from "./legacy-v0-v99.ts";

export const v136BossDesktopTool: Migration = {
  version: 136,
  name: "boss_desktop_tool",
  sql: "UPDATE bots SET tools = json_insert(tools, '$[#]', 'desktop')\n  WHERE is_primary = 1\n    AND archived_at IS NULL\n    AND user_id IN (SELECT id FROM users WHERE role = 'owner')\n    AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'desktop');",
};

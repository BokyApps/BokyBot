import type { Migration } from "./legacy-v0-v99.ts";

export const v105WikiDeleteTool: Migration = {
  version: 105,
  name: "wiki_delete_tool",
  sql: "UPDATE bots SET tools = json_insert(tools, '$[#]', 'wiki_delete')\n    WHERE EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'wiki_write')\n      AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'wiki_delete');",
};

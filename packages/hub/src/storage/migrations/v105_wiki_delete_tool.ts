import type { Migration } from "./legacy-v0-v99.ts";

/**
 * OB-97 (Sarel 2026-11-27): bots add, edit and remove wiki pages without asking, so every
 * bot that can write the wiki also gets `wiki_delete`, as version 78 gave them the wiki. A
 * bot whose owner took `wiki_write` off gets nothing new.
 */
export const v105WikiDeleteTool: Migration = {
  version: 105,
  name: "wiki_delete_tool",
  sql: `UPDATE bots SET tools = json_insert(tools, '$[#]', 'wiki_delete')
    WHERE EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'wiki_write')
      AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'wiki_delete');`,
};

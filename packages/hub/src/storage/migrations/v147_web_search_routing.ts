import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds an opt-in Hub web search override flag (`web_search_override_native`, default 0 / OFF)
 * so harnesses with native web search use their built-in search directly unless explicitly
 * overridden by the Hub owner.
 */
export const v147WebSearchRouting: Migration = {
  version: 147,
  name: "web_search_routing",
  sql: "ALTER TABLE capability_settings ADD COLUMN web_search_override_native INTEGER NOT NULL DEFAULT 0 CHECK (web_search_override_native IN (0, 1));",
};

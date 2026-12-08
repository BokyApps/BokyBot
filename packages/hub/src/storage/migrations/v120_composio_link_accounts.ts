import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Stores multiple connected/pending accounts per `(user_id, toolkit_slug)` link row as a
 * bounded JSON array while keeping `connected_account_id` synced with the primary/default
 * account for backwards compatibility.
 */
export const v120ComposioLinkAccounts: Migration = {
  version: 120,
  name: "composio_link_accounts",
  sql: `ALTER TABLE composio_links ADD COLUMN accounts TEXT NOT NULL DEFAULT '[]';`,
};

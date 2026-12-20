import type { Migration } from "./legacy-v0-v99.ts";

export const v120ComposioLinkAccounts: Migration = {
  version: 120,
  name: "composio_link_accounts",
  sql: "ALTER TABLE composio_links ADD COLUMN accounts TEXT NOT NULL DEFAULT '[]';",
};

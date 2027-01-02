import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds `must_change_password` to `accounts` so newly admin-created accounts (and
 * admin-reset accounts) issued a temporary 3-word passphrase must set their own
 * password before accessing Hub APIs, WebSockets, chats, tools, connectors, or wiki.
 * Also adds nullable `deleted_at` to `users` so deleting a member who has immutable
 * `audit_log` history cleanly tombstones the user row while purging all personal data
 * and freeing their login name.
 */
export const v161UserMustChangePassword: Migration = {
  version: 161,
  name: "user_must_change_password",
  sql: `ALTER TABLE accounts
    ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0
    CHECK (must_change_password IN (0, 1));
  ALTER TABLE users
    ADD COLUMN deleted_at INTEGER;`,
};

import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Per-user granular notification preferences. Completed background tasks (`tasks`) are
 * disabled by default (0), while bot messages, approval requests, errors, and routines
 * default to enabled (1).
 */
export const v119NotificationPreferences: Migration = {
  version: 119,
  name: "notification_preferences",
  sql: `CREATE TABLE user_notification_preferences (
    user_id    TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    messages   INTEGER NOT NULL DEFAULT 1 CHECK (messages IN (0, 1)),
    approvals  INTEGER NOT NULL DEFAULT 1 CHECK (approvals IN (0, 1)),
    errors     INTEGER NOT NULL DEFAULT 1 CHECK (errors IN (0, 1)),
    routines   INTEGER NOT NULL DEFAULT 1 CHECK (routines IN (0, 1)),
    tasks      INTEGER NOT NULL DEFAULT 0 CHECK (tasks IN (0, 1)),
    updated_at INTEGER NOT NULL
  ) STRICT;`,
};

import type { Migration } from "./legacy-v0-v99.ts";

export const v119NotificationPreferences: Migration = {
  version: 119,
  name: "notification_preferences",
  sql: "CREATE TABLE user_notification_preferences (\n    user_id    TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,\n    messages   INTEGER NOT NULL DEFAULT 1 CHECK (messages IN (0, 1)),\n    approvals  INTEGER NOT NULL DEFAULT 1 CHECK (approvals IN (0, 1)),\n    errors     INTEGER NOT NULL DEFAULT 1 CHECK (errors IN (0, 1)),\n    routines   INTEGER NOT NULL DEFAULT 1 CHECK (routines IN (0, 1)),\n    tasks      INTEGER NOT NULL DEFAULT 0 CHECK (tasks IN (0, 1)),\n    updated_at INTEGER NOT NULL\n  ) STRICT;",
};

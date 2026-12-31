import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Persists queued remote node updates in SQLite so offline devices automatically
 * pull and apply updates on reconnect (surviving Hub restarts) with bounded
 * retry tracking and durable failure state.
 */
export const v151DevicePendingUpdates: Migration = {
  version: 151,
  name: "device_pending_updates",
  sql: `
    CREATE TABLE device_pending_updates (
      user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      device_id       TEXT NOT NULL,
      target_version  TEXT,
      target_commit   TEXT,
      target_sha256   TEXT,
      target_tag      TEXT,
      requested_at    INTEGER NOT NULL CHECK (requested_at >= 0),
      attempt_count   INTEGER NOT NULL CHECK (attempt_count >= 0),
      last_attempt_at INTEGER CHECK (last_attempt_at IS NULL OR last_attempt_at >= 0),
      last_error_code TEXT,
      updated_at      INTEGER NOT NULL CHECK (updated_at >= 0),
      PRIMARY KEY (device_id),
      FOREIGN KEY (device_id, user_id) REFERENCES devices (id, user_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX idx_device_pending_updates_user
      ON device_pending_updates (user_id, requested_at);
  `,
};

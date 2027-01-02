import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Upgrades `device_shares` with per-recipient access levels (`read_only` | `trusted`),
 * scope (`whole` | `folders`), optional `allowed_folders` JSON array, stable share IDs,
 * and timestamps. Existing rows migrate fail-closed as `read_only` + `whole`.
 */
export const v164DeviceSharePermissions: Migration = {
  version: 164,
  name: "device_share_permissions",
  sql: `
    CREATE TABLE device_shares_new (
      id                  TEXT PRIMARY KEY,
      user_id             TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      device_id           TEXT NOT NULL,
      shared_with_user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      level               TEXT NOT NULL DEFAULT 'read_only' CHECK (level IN ('read_only', 'trusted')),
      scope               TEXT NOT NULL DEFAULT 'whole' CHECK (scope IN ('whole', 'folders')),
      allowed_folders     TEXT CHECK (allowed_folders IS NULL OR json_valid(allowed_folders)),
      created_at          INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at          INTEGER NOT NULL CHECK (updated_at >= 0),
      UNIQUE (device_id, shared_with_user_id),
      CHECK (shared_with_user_id <> user_id),
      CHECK (
        (scope = 'whole' AND allowed_folders IS NULL) OR
        (scope = 'folders' AND allowed_folders IS NOT NULL)
      ),
      FOREIGN KEY (device_id, user_id) REFERENCES devices (id, user_id) ON DELETE CASCADE
    ) STRICT;
    INSERT INTO device_shares_new
      (id, user_id, device_id, shared_with_user_id, level, scope, allowed_folders, created_at, updated_at)
    SELECT
      'dsh_' || lower(hex(randomblob(12))),
      user_id,
      device_id,
      shared_with_user_id,
      'read_only',
      'whole',
      NULL,
      0,
      0
    FROM device_shares;
    DROP TABLE device_shares;
    ALTER TABLE device_shares_new RENAME TO device_shares;
    CREATE INDEX idx_device_shares_user ON device_shares (user_id, device_id);
    CREATE INDEX idx_device_shares_shared_with ON device_shares (shared_with_user_id);
  `,
};

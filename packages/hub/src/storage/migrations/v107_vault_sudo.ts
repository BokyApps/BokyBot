import type { Migration } from "./legacy-v0-v99.ts";

/**
 * SV-12: the Vault keeps a device's sudo password as a `sudo` item. SQLite can't widen a
 * CHECK in place, so `vault_items` is rebuilt with every row and both indexes kept as they
 * were; only the `type` CHECK gains `'sudo'`. No other table references it.
 */
export const v107VaultSudo: Migration = {
  version: 107,
  name: "vault_sudo",
  sql: `CREATE TABLE vault_items_v107 (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      type         TEXT NOT NULL CHECK (type IN ('api_key', 'login', 'passkey', 'card', 'sudo')),
      name         TEXT NOT NULL,
      fields       TEXT NOT NULL CHECK (json_valid(fields)),
      bots         TEXT NOT NULL CHECK (json_valid(bots)),
      status       TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
      source       TEXT NOT NULL CHECK (source IN ('settings', 'chat', 'quarantine', 'import')),
      bot_id       TEXT,
      has_username INTEGER NOT NULL CHECK (has_username IN (0, 1)),
      has_password INTEGER NOT NULL CHECK (has_password IN (0, 1)),
      has_totp     INTEGER NOT NULL CHECK (has_totp IN (0, 1)),
      has_note     INTEGER NOT NULL CHECK (has_note IN (0, 1)),
      rp_id        TEXT,
      brand        TEXT,
      last4        TEXT CHECK (last4 IS NULL OR (length(last4) = 4 AND last4 NOT GLOB '*[^0-9]*')),
      expires_at   INTEGER,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      last_used_at INTEGER,
      UNIQUE (id, user_id)
    ) STRICT;
    INSERT INTO vault_items_v107 (id, user_id, type, name, fields, bots, status, source, bot_id,
        has_username, has_password, has_totp, has_note, rp_id, brand, last4, expires_at,
        created_at, updated_at, last_used_at)
      SELECT id, user_id, type, name, fields, bots, status, source, bot_id,
        has_username, has_password, has_totp, has_note, rp_id, brand, last4, expires_at,
        created_at, updated_at, last_used_at
      FROM vault_items;
    DROP TABLE vault_items;
    ALTER TABLE vault_items_v107 RENAME TO vault_items;
    CREATE INDEX idx_vault_items_user ON vault_items (user_id, created_at);
    CREATE INDEX idx_vault_items_expires ON vault_items (expires_at);`,
};

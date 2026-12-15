import type { Migration } from "./legacy-v0-v99.ts";

/**
 * External Bot Bridge: external programs an owner links to some of their bots.
 *
 * - `external_apps`: one app per row, owned by one user. `token_hash` is the SHA-256 (hex) of
 *   the bearer token, never the token; `token_prefix` is its first characters for display;
 *   `webhook_secret_enc` is a vault ref (`vlt_…`) to the sealed webhook signing secret.
 * - `external_app_bots`: the per-app bot allowlist, both ways (inbound and outbound).
 * - `external_app_threads`: the dedicated, never-expiring conversation of each (app, bot).
 * - `external_app_outbox`: bot → app messages (`outbound`) and run replies (`reply`), in
 *   `seq` order, for the inbox, the SSE stream and the webhook.
 */
export const v124ExternalApps: Migration = {
  version: 124,
  name: "external_apps",
  sql: `
    CREATE TABLE external_apps (
      id                    TEXT PRIMARY KEY,
      user_id               TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      name                  TEXT NOT NULL,
      slug                  TEXT NOT NULL,
      token_hash            TEXT NOT NULL UNIQUE,
      token_prefix          TEXT NOT NULL,
      enabled               INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      webhook_url           TEXT,
      webhook_secret_enc    TEXT,
      allow_private_webhook INTEGER NOT NULL CHECK (allow_private_webhook IN (0, 1)),
      created_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL,
      last_seen_at          INTEGER,
      UNIQUE (user_id, slug)
    ) STRICT;

    CREATE TABLE external_app_bots (
      app_id TEXT NOT NULL REFERENCES external_apps (id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
      PRIMARY KEY (app_id, bot_id)
    ) STRICT;
    CREATE INDEX idx_external_app_bots_bot ON external_app_bots (bot_id);

    CREATE TABLE external_app_threads (
      app_id          TEXT NOT NULL REFERENCES external_apps (id) ON DELETE CASCADE,
      bot_id          TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations (id) ON DELETE CASCADE,
      PRIMARY KEY (app_id, bot_id)
    ) STRICT;
    CREATE INDEX idx_external_app_threads_bot ON external_app_threads (bot_id);

    CREATE TABLE external_app_outbox (
      seq               INTEGER PRIMARY KEY AUTOINCREMENT,
      id                TEXT NOT NULL UNIQUE,
      app_id            TEXT NOT NULL REFERENCES external_apps (id) ON DELETE CASCADE,
      bot_id            TEXT NOT NULL,
      conversation_id   TEXT NOT NULL,
      message_id        TEXT,
      direction         TEXT NOT NULL CHECK (direction IN ('outbound', 'reply')),
      text              TEXT NOT NULL,
      metadata_json     TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
      created_at        INTEGER NOT NULL,
      delivered_at      INTEGER,
      acked_at          INTEGER,
      delivery_attempts INTEGER NOT NULL CHECK (delivery_attempts >= 0),
      last_error        TEXT
    ) STRICT;
    CREATE INDEX idx_external_app_outbox_app ON external_app_outbox (app_id, seq);
  `,
};

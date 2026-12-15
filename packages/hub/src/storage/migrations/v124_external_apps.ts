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
 *   `seq` order, for the inbox, the SSE stream and the webhook. A run's reply is queued at
 *   most once per app (`run_id`).
 * - `external_app_messages`: immutable provenance of each message an external app posted.
 *   History reads it to attribute and fence the app's words; it has no foreign key to the
 *   app, so the record outlives the app's deletion (and goes with its message).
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
      run_id            TEXT,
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
    CREATE UNIQUE INDEX idx_external_app_outbox_run ON external_app_outbox (app_id, run_id)
      WHERE run_id IS NOT NULL;

    CREATE TABLE external_app_messages (
      message_id TEXT PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
      user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      app_id     TEXT NOT NULL,
      app_name   TEXT NOT NULL,
      app_slug   TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX idx_external_app_messages_user ON external_app_messages (user_id, message_id);
  `,
};

import type { Migration } from "./legacy-v0-v99.ts";

export const v137BotGateways: Migration = {
  version: 137,
  name: "bot_gateways",
  sql: `
    CREATE TABLE bot_gateways (
      id                     TEXT PRIMARY KEY,
      user_id                TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      bot_id                 TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
      platform               TEXT NOT NULL CHECK (platform IN ('telegram', 'discord', 'slack', 'whatsapp', 'matrix', 'ntfy')),
      label                  TEXT NOT NULL,
      enabled                INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      vault_ref              TEXT,
      auth_hint              TEXT,
      config_json            TEXT NOT NULL CHECK (json_valid(config_json)),
      chat_mode              TEXT NOT NULL CHECK (chat_mode IN ('dm_only', 'allowed_groups')),
      group_trigger_mode     TEXT NOT NULL CHECK (group_trigger_mode IN ('mention_or_reply', 'all_messages')),
      allowed_senders_json   TEXT NOT NULL CHECK (json_valid(allowed_senders_json)),
      approver_senders_json  TEXT NOT NULL CHECK (json_valid(approver_senders_json)),
      allowed_groups_json    TEXT NOT NULL CHECK (json_valid(allowed_groups_json)),
      read_scopes_json       TEXT NOT NULL CHECK (json_valid(read_scopes_json)),
      forward_owner_replies  INTEGER NOT NULL CHECK (forward_owner_replies IN (0, 1)),
      allow_private_host     INTEGER NOT NULL CHECK (allow_private_host IN (0, 1)),
      cursor_text            TEXT,
      account_label          TEXT,
      last_connected_at      INTEGER,
      last_message_at        INTEGER,
      last_error             TEXT,
      created_at             INTEGER NOT NULL,
      updated_at             INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX idx_bot_gateways_user_bot ON bot_gateways (user_id, bot_id, created_at);
    CREATE INDEX idx_bot_gateways_bot ON bot_gateways (bot_id);

    CREATE TABLE bot_gateway_auth_state (
      user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      gateway_id  TEXT NOT NULL REFERENCES bot_gateways (id) ON DELETE CASCADE,
      category    TEXT NOT NULL,
      entry_id    TEXT NOT NULL,
      nonce       BLOB NOT NULL,
      ciphertext  BLOB NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (user_id, gateway_id, category, entry_id)
    ) STRICT;
    CREATE INDEX idx_bot_gateway_auth_gateway ON bot_gateway_auth_state (gateway_id, category);

    CREATE TABLE bot_gateway_threads (
      user_id             TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      gateway_id          TEXT NOT NULL REFERENCES bot_gateways (id) ON DELETE CASCADE,
      bot_id              TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
      external_chat_id    TEXT NOT NULL,
      external_thread_id  TEXT NOT NULL,
      chat_kind           TEXT NOT NULL CHECK (chat_kind IN ('dm', 'group')),
      chat_title          TEXT,
      conversation_id     TEXT NOT NULL UNIQUE REFERENCES conversations (id) ON DELETE CASCADE,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL,
      PRIMARY KEY (user_id, gateway_id, external_chat_id, external_thread_id)
    ) STRICT;
    CREATE INDEX idx_bot_gateway_threads_conv ON bot_gateway_threads (conversation_id);

    CREATE TABLE bot_gateway_dedupe (
      user_id           TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      gateway_id        TEXT NOT NULL REFERENCES bot_gateways (id) ON DELETE CASCADE,
      external_event_id TEXT NOT NULL,
      seen_at           INTEGER NOT NULL,
      PRIMARY KEY (user_id, gateway_id, external_event_id)
    ) STRICT;
    CREATE INDEX idx_bot_gateway_dedupe_seen ON bot_gateway_dedupe (gateway_id, seen_at);

    CREATE TABLE bot_gateway_approvals (
      approval_id          TEXT PRIMARY KEY REFERENCES approvals (id) ON DELETE CASCADE,
      user_id              TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      gateway_id           TEXT NOT NULL REFERENCES bot_gateways (id) ON DELETE CASCADE,
      bot_id               TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
      conversation_id      TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      run_id               TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
      external_chat_id     TEXT NOT NULL,
      external_thread_id   TEXT NOT NULL,
      external_message_id  TEXT,
      short_code           TEXT NOT NULL,
      callback_mac         TEXT NOT NULL,
      status               TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled')),
      created_at           INTEGER NOT NULL,
      expires_at           INTEGER NOT NULL,
      resolved_at          INTEGER
    ) STRICT;
    CREATE INDEX idx_bot_gateway_approvals_user ON bot_gateway_approvals (user_id, gateway_id, status);
    CREATE UNIQUE INDEX idx_bot_gateway_approvals_code ON bot_gateway_approvals (gateway_id, short_code)
      WHERE status = 'pending';

    CREATE TABLE bot_gateway_blocked (
      id                  TEXT PRIMARY KEY,
      user_id             TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      gateway_id          TEXT NOT NULL REFERENCES bot_gateways (id) ON DELETE CASCADE,
      sender_id           TEXT NOT NULL,
      sender_label        TEXT,
      external_chat_id    TEXT NOT NULL,
      chat_label          TEXT,
      chat_kind           TEXT NOT NULL CHECK (chat_kind IN ('dm', 'group')),
      reason              TEXT NOT NULL CHECK (reason IN ('sender_not_allowed', 'groups_disabled', 'group_not_allowed', 'approver_not_allowed')),
      attempt_count       INTEGER NOT NULL CHECK (attempt_count >= 1),
      last_seen_at        INTEGER NOT NULL,
      UNIQUE (gateway_id, sender_id, external_chat_id, reason)
    ) STRICT;
    CREATE INDEX idx_bot_gateway_blocked_user ON bot_gateway_blocked (user_id, gateway_id, last_seen_at DESC);
  `,
};

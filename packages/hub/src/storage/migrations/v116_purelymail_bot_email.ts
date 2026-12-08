import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Purelymail bot email (SMTP + configurable POP3/IMAP): stores per-bot Purelymail inbox
 * configuration (vault_ref pointer only, never credentials), canonical RFC 5322 threads,
 * normalized inbound/outbound messages, and POP3 UIDL / IMAP UID / RFC Message-ID seen
 * tracking. Keeps all `agentmail_*` tables intact for per-bot provider choice.
 */
export const v116PurelymailBotEmail: Migration = {
  version: 116,
  name: "purelymail_bot_email",
  sql: `CREATE TABLE purelymail_inboxes (
    bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    address TEXT NOT NULL,
    display_name TEXT NOT NULL,
    username TEXT NOT NULL,
    vault_ref TEXT NOT NULL,
    protocol TEXT NOT NULL DEFAULT 'pop3' CHECK (protocol IN ('pop3', 'imap')),
    delete_after_fetch INTEGER NOT NULL DEFAULT 1 CHECK (delete_after_fetch IN (0, 1)),
    imap_folder TEXT NOT NULL DEFAULT 'INBOX',
    poll_interval_sec INTEGER NOT NULL DEFAULT 60 CHECK (poll_interval_sec >= 30 AND poll_interval_sec <= 3600),
    smtp_host TEXT NOT NULL DEFAULT 'smtp.purelymail.com',
    smtp_port INTEGER NOT NULL DEFAULT 465 CHECK (smtp_port >= 1 AND smtp_port <= 65535),
    inbound_host TEXT NOT NULL DEFAULT 'pop3.purelymail.com',
    inbound_port INTEGER NOT NULL DEFAULT 995 CHECK (inbound_port >= 1 AND inbound_port <= 65535),
    status TEXT NOT NULL CHECK (status IN ('connected', 'error')),
    last_error TEXT,
    last_checked_at INTEGER,
    last_seen_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (user_id, address)
  ) STRICT;
  CREATE INDEX idx_purelymail_inboxes_user ON purelymail_inboxes (user_id);

  CREATE TABLE purelymail_threads (
    bot_id TEXT NOT NULL REFERENCES purelymail_inboxes(bot_id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    owner_started INTEGER NOT NULL CHECK (owner_started IN (0, 1)),
    subject TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, thread_id)
  ) STRICT;
  CREATE INDEX idx_purelymail_threads_user ON purelymail_threads (user_id);
  CREATE INDEX idx_purelymail_threads_conversation ON purelymail_threads (conversation_id);

  CREATE TABLE purelymail_messages (
    bot_id TEXT NOT NULL REFERENCES purelymail_inboxes(bot_id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    rfc_message_id TEXT,
    thread_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
    from_address TEXT NOT NULL,
    from_display TEXT,
    to_addresses TEXT NOT NULL,
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    in_reply_to TEXT,
    references_header TEXT,
    received_at INTEGER NOT NULL,
    verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
    PRIMARY KEY (bot_id, message_id)
  ) STRICT;
  CREATE INDEX idx_purelymail_messages_user ON purelymail_messages (user_id);
  CREATE INDEX idx_purelymail_messages_rfc ON purelymail_messages (bot_id, rfc_message_id);
  CREATE INDEX idx_purelymail_messages_thread ON purelymail_messages (bot_id, thread_id);

  CREATE TABLE purelymail_seen (
    bot_id TEXT NOT NULL REFERENCES purelymail_inboxes(bot_id) ON DELETE CASCADE,
    seen_key TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, seen_key)
  ) STRICT;
  CREATE INDEX idx_purelymail_seen_user ON purelymail_seen (user_id);`,
};

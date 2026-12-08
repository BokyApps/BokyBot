import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Allows `content = 'summary'` on `push_subscriptions` for privacy-safe detailed browser
 * notifications (event type, bot name, chat/task title, never raw message/error/arg bodies).
 * Rebuilt following v82's no-DEFAULT STRICT pattern while preserving existing rows.
 */
export const v116PushSubscriptionSummary: Migration = {
  version: 116,
  name: "push_subscription_summary",
  sql: `CREATE TABLE push_subscriptions_v116 (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    session    TEXT NOT NULL,
    endpoint   TEXT NOT NULL,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    content    TEXT NOT NULL CHECK (content IN ('none', 'summary', 'preview')),
    failures   INTEGER NOT NULL CHECK (failures >= 0),
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, endpoint)
  ) STRICT;
  INSERT INTO push_subscriptions_v116
    (id, user_id, session, endpoint, p256dh, auth, content, failures, created_at)
    SELECT id, user_id, session, endpoint, p256dh, auth, content, failures, created_at
    FROM push_subscriptions;
  DROP TABLE push_subscriptions;
  ALTER TABLE push_subscriptions_v116 RENAME TO push_subscriptions;
  CREATE INDEX idx_push_subscriptions_user ON push_subscriptions (user_id);
  CREATE INDEX idx_push_subscriptions_session ON push_subscriptions (session);`,
};

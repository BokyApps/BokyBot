import type { Migration } from "./legacy-v0-v99.ts";

export const v117PushSubscriptionSummary: Migration = {
  version: 117,
  name: "push_subscription_summary",
  sql: "CREATE TABLE push_subscriptions_v117 (\n    id         TEXT PRIMARY KEY,\n    user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,\n    session    TEXT NOT NULL,\n    endpoint   TEXT NOT NULL,\n    p256dh     TEXT NOT NULL,\n    auth       TEXT NOT NULL,\n    content    TEXT NOT NULL CHECK (content IN ('none', 'summary', 'preview')),\n    failures   INTEGER NOT NULL CHECK (failures >= 0),\n    created_at INTEGER NOT NULL,\n    UNIQUE (user_id, endpoint)\n  ) STRICT;\n  INSERT INTO push_subscriptions_v117\n    (id, user_id, session, endpoint, p256dh, auth, content, failures, created_at)\n    SELECT id, user_id, session, endpoint, p256dh, auth, content, failures, created_at\n    FROM push_subscriptions;\n  DROP TABLE push_subscriptions;\n  ALTER TABLE push_subscriptions_v117 RENAME TO push_subscriptions;\n  CREATE INDEX idx_push_subscriptions_user ON push_subscriptions (user_id);\n  CREATE INDEX idx_push_subscriptions_session ON push_subscriptions (session);",
};

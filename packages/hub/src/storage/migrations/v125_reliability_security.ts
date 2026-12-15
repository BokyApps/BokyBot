import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Branch 1 reliability & pragmatic security schema additions:
 * - `tasks`: sticky `tainted` (0/1) and `taint_sources` (JSON array) across spawn, handoff,
 *   scheduled runs, and check-ins.
 * - `external_app_outbox`: `next_attempt_at` (ISO-8601 UTC timestamp) + partial retry index
 *   for bounded outbound webhook retry backoff.
 * - `external_apps`: `read_scopes` (JSON array of granted private read scopes) and
 *   `forward_owner_replies` (0/1 opt-in for forwarding owner step-in turns).
 * - `attachments`: widens `media_type` CHECK constraint to include `audio/mp4` (C0 voice).
 */
export const v125ReliabilitySecurity: Migration = {
  version: 125,
  name: "reliability_security",
  sql: `
    ALTER TABLE tasks ADD COLUMN tainted INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0, 1));
    ALTER TABLE tasks ADD COLUMN taint_sources TEXT CHECK (taint_sources IS NULL OR json_valid(taint_sources));

    ALTER TABLE external_app_outbox ADD COLUMN next_attempt_at TEXT;
    CREATE INDEX idx_external_app_outbox_retry ON external_app_outbox (next_attempt_at)
      WHERE next_attempt_at IS NOT NULL AND delivered_at IS NULL AND acked_at IS NULL;

    ALTER TABLE external_apps ADD COLUMN read_scopes TEXT CHECK (read_scopes IS NULL OR json_valid(read_scopes));
    ALTER TABLE external_apps ADD COLUMN forward_owner_replies INTEGER NOT NULL DEFAULT 0 CHECK (forward_owner_replies IN (0, 1));

    CREATE TABLE attachments_v125 (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      call_id TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif', 'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm', 'audio/mp4', 'video/mp4', 'video/webm', 'application/pdf', 'application/zip', 'text/plain', 'application/json', 'application/octet-stream')),
      size INTEGER NOT NULL CHECK (size > 0 AND size <= 1073741824),
      name TEXT,
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      claimed_at INTEGER CHECK (claimed_at IS NULL OR claimed_at >= 0)
    ) STRICT;
    INSERT INTO attachments_v125
      (id, user_id, call_id, media_type, size, name, created_at, claimed_at)
      SELECT id, user_id, call_id, media_type, size, name, created_at, claimed_at
      FROM attachments;
    DROP TABLE attachments;
    ALTER TABLE attachments_v125 RENAME TO attachments;
    CREATE INDEX idx_attachments_user ON attachments (user_id, created_at);
    CREATE INDEX idx_attachments_unclaimed ON attachments (created_at)
      WHERE claimed_at IS NULL;
  `,
};

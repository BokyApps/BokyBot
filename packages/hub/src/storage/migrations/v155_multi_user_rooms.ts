import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds multi-user cross-user bot-to-bot collaboration rooms with strict
 * per-owner bot execution, external taint boundaries, and ToS-safe turn
 * governance (`human_gated` for personal subscription harnesses vs. bounded
 * `autonomous_api` turns for metered API brains).
 */
export const v155MultiUserRooms: Migration = {
  version: 155,
  name: "multi_user_rooms",
  sql: `
    CREATE TABLE multi_user_rooms (
      id                   TEXT PRIMARY KEY,
      title                TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
      created_by_user_id   TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      turn_policy          TEXT NOT NULL
        CHECK (turn_policy IN ('human_gated', 'autonomous_api')),
      max_autonomous_hops  INTEGER NOT NULL
        CHECK (max_autonomous_hops BETWEEN 1 AND 12),
      autonomous_hops_used INTEGER NOT NULL
        CHECK (autonomous_hops_used >= 0),
      status               TEXT NOT NULL
        CHECK (status IN ('active', 'archived')),
      created_at           INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at           INTEGER NOT NULL CHECK (updated_at >= 0)
    ) STRICT;
    CREATE INDEX idx_multi_user_rooms_creator
      ON multi_user_rooms (created_by_user_id, updated_at);

    CREATE TABLE multi_user_room_members (
      room_id   TEXT NOT NULL REFERENCES multi_user_rooms (id) ON DELETE CASCADE,
      user_id   TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      role      TEXT NOT NULL CHECK (role IN ('owner', 'member')),
      status    TEXT NOT NULL
        CHECK (status IN ('active', 'invited', 'left')),
      joined_at INTEGER NOT NULL CHECK (joined_at >= 0),
      PRIMARY KEY (room_id, user_id)
    ) STRICT;
    CREATE INDEX idx_multi_user_room_members_user
      ON multi_user_room_members (user_id, room_id);

    CREATE TABLE multi_user_room_bots (
      room_id            TEXT NOT NULL REFERENCES multi_user_rooms (id) ON DELETE CASCADE,
      bot_id             TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
      owner_user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      autonomous_consent INTEGER NOT NULL CHECK (autonomous_consent IN (0, 1)),
      added_at           INTEGER NOT NULL CHECK (added_at >= 0),
      PRIMARY KEY (room_id, bot_id),
      FOREIGN KEY (room_id, owner_user_id)
        REFERENCES multi_user_room_members (room_id, user_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX idx_multi_user_room_bots_owner
      ON multi_user_room_bots (owner_user_id, room_id);

    CREATE TABLE multi_user_room_messages (
      id             TEXT PRIMARY KEY,
      room_id        TEXT NOT NULL REFERENCES multi_user_rooms (id) ON DELETE CASCADE,
      sender_kind    TEXT NOT NULL CHECK (sender_kind IN ('user', 'bot', 'system')),
      sender_user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
      sender_bot_id  TEXT REFERENCES bots (id) ON DELETE SET NULL,
      run_id         TEXT,
      text           TEXT NOT NULL,
      metadata       TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
      created_at     INTEGER NOT NULL CHECK (created_at >= 0)
    ) STRICT;
    CREATE INDEX idx_multi_user_room_messages_room
      ON multi_user_room_messages (room_id, created_at);

    CREATE TABLE multi_user_room_turns (
      id                   TEXT PRIMARY KEY,
      room_id              TEXT NOT NULL REFERENCES multi_user_rooms (id) ON DELETE CASCADE,
      target_bot_id        TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
      target_owner_user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      requested_by_user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      source_message_id    TEXT REFERENCES multi_user_room_messages (id) ON DELETE SET NULL,
      mode                 TEXT NOT NULL CHECK (mode IN ('human_gated', 'autonomous_api')),
      hop_number           INTEGER NOT NULL CHECK (hop_number >= 0),
      status               TEXT NOT NULL
        CHECK (status IN ('pending_owner', 'running', 'completed', 'declined', 'failed', 'cancelled')),
      prompt_note          TEXT,
      run_id               TEXT,
      error                TEXT,
      created_at           INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at           INTEGER NOT NULL CHECK (updated_at >= 0),
      FOREIGN KEY (room_id, target_bot_id)
        REFERENCES multi_user_room_bots (room_id, bot_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX idx_multi_user_room_turns_room
      ON multi_user_room_turns (room_id, created_at);
    CREATE INDEX idx_multi_user_room_turns_owner_pending
      ON multi_user_room_turns (target_owner_user_id, status, updated_at);
    CREATE INDEX idx_multi_user_room_turns_run
      ON multi_user_room_turns (run_id)
      WHERE run_id IS NOT NULL;
  `,
};

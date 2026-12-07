import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Renames Projects -> Tasks (background task threads with scheduling & handoff)
 * and adds per-brain `allow_swarm` settings (`brain_settings`).
 */
export const v114TasksAndBrainSwarm: Migration = {
  version: 114,
  name: "tasks_and_brain_swarm",
  sql: `DROP TABLE IF EXISTS task_comments;
DROP TABLE IF EXISTS task_blockers;
DROP TABLE IF EXISTS tasks;
DROP TABLE IF EXISTS projects;

CREATE TABLE tasks (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id                 TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  conversation_id        TEXT NOT NULL,
  source_conversation_id TEXT,
  title                  TEXT NOT NULL,
  prompt                 TEXT NOT NULL,
  state                  TEXT NOT NULL CHECK (state IN ('working', 'settled')),
  scheduled_at           INTEGER,
  last_run_id            TEXT,
  last_run_status        TEXT CHECK (last_run_status IS NULL OR last_run_status IN ('queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled')),
  created_by_kind        TEXT NOT NULL CHECK (created_by_kind IN ('user', 'bot')),
  created_by_bot_id      TEXT,
  handed_off_from_bot_id TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  settled_at             INTEGER,
  UNIQUE (id, user_id),
  UNIQUE (conversation_id),
  CHECK (
    (created_by_kind = 'user' AND created_by_bot_id IS NULL) OR
    (created_by_kind = 'bot'  AND created_by_bot_id IS NOT NULL)
  ),
  CHECK (
    (state = 'working' AND settled_at IS NULL) OR
    (state = 'settled' AND settled_at IS NOT NULL)
  ),
  FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_tasks_user_state_updated ON tasks (user_id, state, updated_at DESC);
CREATE INDEX idx_tasks_user_bot ON tasks (user_id, bot_id);
CREATE INDEX idx_tasks_scheduled_due ON tasks (scheduled_at)
  WHERE scheduled_at IS NOT NULL AND last_run_id IS NULL AND state = 'working';

CREATE TABLE brain_settings (
  brain_id    TEXT PRIMARY KEY,
  allow_swarm INTEGER NOT NULL CHECK (allow_swarm IN (0, 1)),
  updated_at  INTEGER NOT NULL
) STRICT;

UPDATE bots SET tools = json_insert(tools, '$[#]', 'task_spawn')
  WHERE archived_at IS NULL
    AND EXISTS (
      SELECT 1 FROM json_each(tools)
      WHERE value IN ('project_list', 'project_manage', 'task_list', 'task_get', 'task_manage', 'task_comment', 'think')
    )
    AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'task_spawn');

UPDATE bots SET tools = json_insert(tools, '$[#]', 'task_list')
  WHERE archived_at IS NULL
    AND EXISTS (
      SELECT 1 FROM json_each(tools)
      WHERE value IN ('project_list', 'project_manage', 'task_list', 'task_get', 'task_manage', 'task_comment', 'think')
    )
    AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'task_list');

UPDATE bots SET tools = json_insert(tools, '$[#]', 'task_handoff')
  WHERE archived_at IS NULL
    AND EXISTS (
      SELECT 1 FROM json_each(tools)
      WHERE value IN ('project_list', 'project_manage', 'task_list', 'task_get', 'task_manage', 'task_comment', 'think')
    )
    AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'task_handoff');

UPDATE bots SET tools = json_insert(tools, '$[#]', 'task_settle')
  WHERE archived_at IS NULL
    AND EXISTS (
      SELECT 1 FROM json_each(tools)
      WHERE value IN ('project_list', 'project_manage', 'task_list', 'task_get', 'task_manage', 'task_comment', 'think')
    )
    AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'task_settle');

UPDATE bots
  SET tools = COALESCE(
    (
      SELECT json_group_array(value)
      FROM (
        SELECT value
        FROM json_each(bots.tools)
        WHERE value NOT IN ('project_list', 'project_manage', 'task_get', 'task_manage', 'task_comment')
        ORDER BY CAST(key AS INTEGER)
      )
    ),
    '[]'
  )
  WHERE EXISTS (
    SELECT 1 FROM json_each(bots.tools)
    WHERE value IN ('project_list', 'project_manage', 'task_get', 'task_manage', 'task_comment')
  );`,
};

import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Replaces the legacy Project Mode / Kanban / DevTeam / Lesson schema with
 * a clean agent-friendly project todo model (`projects`, `tasks`, `task_blockers`,
 * `task_comments`).
 */
export const v113AgentProjects: Migration = {
  version: 113,
  name: "agent_projects",
  sql: `DROP TABLE IF EXISTS card_notes;
DROP TABLE IF EXISTS card_outcomes;
DROP TABLE IF EXISTS card_runs;
DROP TABLE IF EXISTS project_lessons;
DROP TABLE IF EXISTS cards;
DROP TABLE IF EXISTS dev_teams;
DROP TABLE IF EXISTS projects;

CREATE TABLE projects (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  description       TEXT,
  status            TEXT NOT NULL CHECK (status IN ('active', 'archived')),
  created_by_kind   TEXT NOT NULL CHECK (created_by_kind IN ('user', 'bot')),
  created_by_bot_id TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (id, user_id),
  CHECK (
    (created_by_kind = 'user' AND created_by_bot_id IS NULL) OR
    (created_by_kind = 'bot'  AND created_by_bot_id IS NOT NULL)
  )
) STRICT;
CREATE INDEX idx_projects_user_updated ON projects (user_id, updated_at DESC);

CREATE TABLE tasks (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL,
  user_id            TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  parent_task_id     TEXT,
  title              TEXT NOT NULL,
  description        TEXT,
  status             TEXT NOT NULL CHECK (status IN ('todo', 'in_progress', 'blocked', 'done')),
  priority           TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  assignee_bot_id    TEXT,
  assigned_by_kind   TEXT CHECK (assigned_by_kind IS NULL OR assigned_by_kind IN ('user', 'bot')),
  assigned_by_bot_id TEXT,
  position           INTEGER NOT NULL CHECK (position >= 0),
  created_by_kind    TEXT NOT NULL CHECK (created_by_kind IN ('user', 'bot')),
  created_by_bot_id  TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  UNIQUE (id, user_id),
  UNIQUE (id, project_id, user_id),
  CHECK (parent_task_id IS NULL OR parent_task_id <> id),
  CHECK (
    (created_by_kind = 'user' AND created_by_bot_id IS NULL) OR
    (created_by_kind = 'bot'  AND created_by_bot_id IS NOT NULL)
  ),
  CHECK (
    (assignee_bot_id IS NULL AND assigned_by_kind IS NULL AND assigned_by_bot_id IS NULL) OR
    (assignee_bot_id IS NOT NULL AND (
      (assigned_by_kind = 'user' AND assigned_by_bot_id IS NULL) OR
      (assigned_by_kind = 'bot'  AND assigned_by_bot_id IS NOT NULL)
    ))
  ),
  FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (parent_task_id, project_id, user_id) REFERENCES tasks (id, project_id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_tasks_user_project ON tasks (user_id, project_id, parent_task_id, position, created_at);
CREATE INDEX idx_tasks_user_assignee ON tasks (user_id, assignee_bot_id);

CREATE TABLE task_blockers (
  project_id      TEXT NOT NULL,
  user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  task_id         TEXT NOT NULL,
  blocker_task_id TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (task_id, blocker_task_id),
  CHECK (task_id <> blocker_task_id),
  FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, project_id, user_id) REFERENCES tasks (id, project_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (blocker_task_id, project_id, user_id) REFERENCES tasks (id, project_id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_task_blockers_user ON task_blockers (user_id, project_id, task_id);
CREATE INDEX idx_task_blockers_blocker ON task_blockers (blocker_task_id);

CREATE TABLE task_comments (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL,
  task_id        TEXT NOT NULL,
  user_id        TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  author_kind    TEXT NOT NULL CHECK (author_kind IN ('user', 'bot')),
  author_bot_id  TEXT,
  body           TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  CHECK (
    (author_kind = 'user' AND author_bot_id IS NULL) OR
    (author_kind = 'bot'  AND author_bot_id IS NOT NULL)
  ),
  FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, project_id, user_id) REFERENCES tasks (id, project_id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_task_comments_user_task ON task_comments (user_id, task_id, created_at);`,
};

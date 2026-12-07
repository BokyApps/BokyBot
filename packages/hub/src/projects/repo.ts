import type { Database } from "bun:sqlite";
import {
  Project,
  type ProjectAuthor,
  type ProjectId,
  type ProjectStatus,
  Task,
  TaskComment,
  type TaskCommentId,
  type TaskId,
  type UserId,
} from "@bokybot/protocol";
import { compact, parseInput, parseStored } from "../storage/util.ts";

interface ProjectRow {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  status: string;
  created_by_kind: string;
  created_by_bot_id: string | null;
  created_at: number;
  updated_at: number;
}

interface TaskRow {
  id: string;
  project_id: string;
  user_id: string;
  parent_task_id: string | null;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assignee_bot_id: string | null;
  assigned_by_kind: string | null;
  assigned_by_bot_id: string | null;
  position: number;
  created_by_kind: string;
  created_by_bot_id: string | null;
  created_at: number;
  updated_at: number;
}

interface BlockerRow {
  task_id: string;
  blocker_task_id: string;
}

interface CommentRow {
  id: string;
  project_id: string;
  task_id: string;
  user_id: string;
  author_kind: string;
  author_bot_id: string | null;
  body: string;
  created_at: number;
}

function toAuthor(kind: string, botId: string | null): ProjectAuthor {
  return kind === "bot"
    ? {
        kind: "bot",
        botId: botId as ProjectAuthor extends { botId: infer B } ? B : never,
      }
    : { kind: "user" };
}

function rowToProject(r: ProjectRow): Project {
  return parseStored(
    Project,
    "project",
    r.id,
    compact({
      id: r.id,
      userId: r.user_id,
      name: r.name,
      description: r.description,
      status: r.status,
      createdBy: toAuthor(r.created_by_kind, r.created_by_bot_id),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }),
  );
}

function rowToTask(r: TaskRow, blockedBy: TaskId[]): Task {
  return parseStored(
    Task,
    "task",
    r.id,
    compact({
      id: r.id,
      projectId: r.project_id,
      userId: r.user_id,
      parentTaskId: r.parent_task_id,
      title: r.title,
      description: r.description,
      status: r.status,
      priority: r.priority,
      assigneeBotId: r.assignee_bot_id,
      assignedBy: r.assigned_by_kind
        ? toAuthor(r.assigned_by_kind, r.assigned_by_bot_id)
        : undefined,
      blockedBy,
      position: r.position,
      createdBy: toAuthor(r.created_by_kind, r.created_by_bot_id),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }),
  );
}

function rowToComment(r: CommentRow): TaskComment {
  return parseStored(
    TaskComment,
    "taskComment",
    r.id,
    compact({
      id: r.id,
      projectId: r.project_id,
      taskId: r.task_id,
      userId: r.user_id,
      author: toAuthor(r.author_kind, r.author_bot_id),
      body: r.body,
      createdAt: r.created_at,
    }),
  );
}

/**
 * Persistence layer for agent-friendly projects, tasks, prerequisite blocker links,
 * and task comments. Every query scopes explicitly by `user_id` and uses static SQL.
 */
export function projectsRepo(db: Database) {
  const loadBlockersForProject = (
    userId: UserId,
    projectId: ProjectId,
  ): Map<TaskId, TaskId[]> => {
    const map = new Map<TaskId, TaskId[]>();
    const rows = db
      .query<BlockerRow, [string, string]>(
        `SELECT task_id, blocker_task_id
         FROM task_blockers
         WHERE user_id = ? AND project_id = ?
         ORDER BY created_at, blocker_task_id`,
      )
      .all(userId, projectId);
    for (const r of rows) {
      const taskId = r.task_id as TaskId;
      const list = map.get(taskId) ?? [];
      list.push(r.blocker_task_id as TaskId);
      map.set(taskId, list);
    }
    return map;
  };

  const loadBlockersForTask = (userId: UserId, taskId: TaskId): TaskId[] =>
    db
      .query<{ blocker_task_id: string }, [string, string]>(
        `SELECT blocker_task_id
         FROM task_blockers
         WHERE user_id = ? AND task_id = ?
         ORDER BY created_at, blocker_task_id`,
      )
      .all(userId, taskId)
      .map((r) => r.blocker_task_id as TaskId);

  const getProject = (userId: UserId, projectId: ProjectId): Project | null => {
    const row = db
      .query<ProjectRow, [string, string]>(
        `SELECT id, user_id, name, description, status, created_by_kind, created_by_bot_id, created_at, updated_at
         FROM projects
         WHERE id = ? AND user_id = ?`,
      )
      .get(projectId, userId);
    return row ? rowToProject(row) : null;
  };

  const getTask = (userId: UserId, taskId: TaskId): Task | null => {
    const row = db
      .query<TaskRow, [string, string]>(
        `SELECT id, project_id, user_id, parent_task_id, title, description, status, priority,
                assignee_bot_id, assigned_by_kind, assigned_by_bot_id, position,
                created_by_kind, created_by_bot_id, created_at, updated_at
         FROM tasks
         WHERE id = ? AND user_id = ?`,
      )
      .get(taskId, userId);
    if (!row) return null;
    return rowToTask(row, loadBlockersForTask(userId, taskId));
  };

  const getComment = (
    userId: UserId,
    commentId: TaskCommentId,
  ): TaskComment | null => {
    const row = db
      .query<CommentRow, [string, string]>(
        `SELECT id, project_id, task_id, user_id, author_kind, author_bot_id, body, created_at
         FROM task_comments
         WHERE id = ? AND user_id = ?`,
      )
      .get(commentId, userId);
    return row ? rowToComment(row) : null;
  };

  return {
    listProjects(userId: UserId, status?: ProjectStatus): Project[] {
      const s = status ?? null;
      return db
        .query<ProjectRow, [string, string | null, string | null]>(
          `SELECT id, user_id, name, description, status, created_by_kind, created_by_bot_id, created_at, updated_at
           FROM projects
           WHERE user_id = ? AND (? IS NULL OR status = ?)
           ORDER BY updated_at DESC, created_at DESC, id`,
        )
        .all(userId, s, s)
        .map(rowToProject);
    },

    countProjects(userId: UserId): number {
      return (
        db
          .query<{ n: number }, [string]>(
            "SELECT COUNT(*) AS n FROM projects WHERE user_id = ?",
          )
          .get(userId)?.n ?? 0
      );
    },

    getProject,

    insertProject(project: Project): Project {
      const p = parseInput(Project, "project", project);
      db.query(
        `INSERT INTO projects
           (id, user_id, name, description, status, created_by_kind, created_by_bot_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        p.id,
        p.userId,
        p.name,
        p.description ?? null,
        p.status,
        p.createdBy.kind,
        p.createdBy.kind === "bot" ? p.createdBy.botId : null,
        p.createdAt,
        p.updatedAt,
      );
      return getProject(p.userId, p.id) as Project;
    },

    updateProject(userId: UserId, project: Project): Project | null {
      const p = parseInput(Project, "project", project);
      const result = db
        .query(
          `UPDATE projects
           SET name = ?, description = ?, status = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(
          p.name,
          p.description ?? null,
          p.status,
          p.updatedAt,
          p.id,
          userId,
        );
      return result.changes === 0 ? null : getProject(userId, p.id);
    },

    deleteProject(userId: UserId, projectId: ProjectId): boolean {
      return (
        db
          .query("DELETE FROM projects WHERE id = ? AND user_id = ?")
          .run(projectId, userId).changes > 0
      );
    },

    listTasks(userId: UserId, projectId: ProjectId): Task[] {
      const blockersByTask = loadBlockersForProject(userId, projectId);
      return db
        .query<TaskRow, [string, string]>(
          `SELECT id, project_id, user_id, parent_task_id, title, description, status, priority,
                  assignee_bot_id, assigned_by_kind, assigned_by_bot_id, position,
                  created_by_kind, created_by_bot_id, created_at, updated_at
           FROM tasks
           WHERE user_id = ? AND project_id = ?
           ORDER BY position, created_at, id`,
        )
        .all(userId, projectId)
        .map((r) => rowToTask(r, blockersByTask.get(r.id as TaskId) ?? []));
    },

    countTasks(userId: UserId, projectId: ProjectId): number {
      return (
        db
          .query<{ n: number }, [string, string]>(
            "SELECT COUNT(*) AS n FROM tasks WHERE user_id = ? AND project_id = ?",
          )
          .get(userId, projectId)?.n ?? 0
      );
    },

    countSiblings(
      userId: UserId,
      projectId: ProjectId,
      parentTaskId: TaskId | undefined,
    ): number {
      if (parentTaskId === undefined) {
        return (
          db
            .query<{ n: number }, [string, string]>(
              "SELECT COUNT(*) AS n FROM tasks WHERE user_id = ? AND project_id = ? AND parent_task_id IS NULL",
            )
            .get(userId, projectId)?.n ?? 0
        );
      }
      return (
        db
          .query<{ n: number }, [string, string, string]>(
            "SELECT COUNT(*) AS n FROM tasks WHERE user_id = ? AND project_id = ? AND parent_task_id = ?",
          )
          .get(userId, projectId, parentTaskId)?.n ?? 0
      );
    },

    getTask,

    insertTask(task: Task): Task {
      const t = parseInput(Task, "task", task);
      db.query(
        `INSERT INTO tasks
           (id, project_id, user_id, parent_task_id, title, description, status, priority,
            assignee_bot_id, assigned_by_kind, assigned_by_bot_id, position,
            created_by_kind, created_by_bot_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        t.id,
        t.projectId,
        t.userId,
        t.parentTaskId ?? null,
        t.title,
        t.description ?? null,
        t.status,
        t.priority,
        t.assigneeBotId ?? null,
        t.assignedBy?.kind ?? null,
        t.assignedBy?.kind === "bot" ? t.assignedBy.botId : null,
        t.position,
        t.createdBy.kind,
        t.createdBy.kind === "bot" ? t.createdBy.botId : null,
        t.createdAt,
        t.updatedAt,
      );

      if (t.blockedBy.length > 0) {
        const insertBlocker = db.query(
          `INSERT INTO task_blockers (project_id, user_id, task_id, blocker_task_id, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        );
        t.blockedBy.forEach((blockerId, index) => {
          insertBlocker.run(
            t.projectId,
            t.userId,
            t.id,
            blockerId,
            t.updatedAt + index,
          );
        });
      }

      return getTask(t.userId, t.id) as Task;
    },

    updateTask(
      userId: UserId,
      task: Task,
      replaceBlockers = false,
    ): Task | null {
      const t = parseInput(Task, "task", task);
      const result = db
        .query(
          `UPDATE tasks
           SET parent_task_id = ?, title = ?, description = ?, status = ?, priority = ?,
               assignee_bot_id = ?, assigned_by_kind = ?, assigned_by_bot_id = ?,
               position = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(
          t.parentTaskId ?? null,
          t.title,
          t.description ?? null,
          t.status,
          t.priority,
          t.assigneeBotId ?? null,
          t.assignedBy?.kind ?? null,
          t.assignedBy?.kind === "bot" ? t.assignedBy.botId : null,
          t.position,
          t.updatedAt,
          t.id,
          userId,
        );
      if (result.changes === 0) return null;

      if (replaceBlockers) {
        db.query(
          "DELETE FROM task_blockers WHERE user_id = ? AND task_id = ?",
        ).run(userId, t.id);
        if (t.blockedBy.length > 0) {
          const insertBlocker = db.query(
            `INSERT INTO task_blockers (project_id, user_id, task_id, blocker_task_id, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          );
          t.blockedBy.forEach((blockerId, index) => {
            insertBlocker.run(
              t.projectId,
              userId,
              t.id,
              blockerId,
              t.updatedAt + index,
            );
          });
        }
      }

      return getTask(userId, t.id);
    },

    findDependentTaskIds(
      userId: UserId,
      projectId: ProjectId,
      blockerIds: ReadonlySet<TaskId>,
    ): TaskId[] {
      const affected = new Set<TaskId>();
      const rows = db
        .query<BlockerRow, [string, string]>(
          "SELECT task_id, blocker_task_id FROM task_blockers WHERE user_id = ? AND project_id = ?",
        )
        .all(userId, projectId);
      for (const r of rows) {
        if (blockerIds.has(r.blocker_task_id as TaskId)) {
          affected.add(r.task_id as TaskId);
        }
      }
      return [...affected];
    },

    deleteTask(userId: UserId, taskId: TaskId): boolean {
      return (
        db
          .query("DELETE FROM tasks WHERE id = ? AND user_id = ?")
          .run(taskId, userId).changes > 0
      );
    },

    listComments(userId: UserId, taskId: TaskId): TaskComment[] {
      return db
        .query<CommentRow, [string, string]>(
          `SELECT id, project_id, task_id, user_id, author_kind, author_bot_id, body, created_at
           FROM task_comments
           WHERE user_id = ? AND task_id = ?
           ORDER BY created_at ASC, id ASC`,
        )
        .all(userId, taskId)
        .map(rowToComment);
    },

    countComments(userId: UserId, taskId: TaskId): number {
      return (
        db
          .query<{ n: number }, [string, string]>(
            "SELECT COUNT(*) AS n FROM task_comments WHERE user_id = ? AND task_id = ?",
          )
          .get(userId, taskId)?.n ?? 0
      );
    },

    getComment,

    insertComment(comment: TaskComment): TaskComment {
      const c = parseInput(TaskComment, "taskComment", comment);
      db.query(
        `INSERT INTO task_comments
           (id, project_id, task_id, user_id, author_kind, author_bot_id, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        c.id,
        c.projectId,
        c.taskId,
        c.userId,
        c.author.kind,
        c.author.kind === "bot" ? c.author.botId : null,
        c.body,
        c.createdAt,
      );
      return getComment(c.userId, c.id) as TaskComment;
    },

    deleteComment(userId: UserId, commentId: TaskCommentId): boolean {
      return (
        db
          .query("DELETE FROM task_comments WHERE id = ? AND user_id = ?")
          .run(commentId, userId).changes > 0
      );
    },
  };
}

export type ProjectsRepo = ReturnType<typeof projectsRepo>;

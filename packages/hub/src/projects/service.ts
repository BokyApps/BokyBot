import type { Database } from "bun:sqlite";
import {
  type BotId,
  ErrorCode,
  newId,
  PROJECT_TASKS_MAX,
  PROJECTS_MAX,
  Project,
  type ProjectAuthor,
  type ProjectId,
  type ProjectStatus,
  RpcError,
  TASK_COMMENTS_MAX,
  Task,
  TaskComment,
  type TaskCommentId,
  type TaskId,
  type TaskPriority,
  type TaskStatus,
  type UserId,
} from "@bokybot/protocol";
import { turnedOff } from "../features.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { BotsRepo } from "../storage/bots.ts";
import type { Clock } from "../storage/util.ts";
import type { EventStream } from "../stream/event-stream.ts";
import {
  collectSubtreeIds,
  validateBlockers,
  validateParentTask,
} from "./graph.ts";
import { projectsRepo } from "./repo.ts";

export interface ProjectServiceOptions {
  db: Database;
  stream: Pick<EventStream, "commit">;
  bots: Pick<BotsRepo, "get" | "list">;
  isOwner: (userId: UserId) => boolean;
  isFeatureEnabled?: () => boolean;
  now?: Clock;
}

export interface CreateProjectInput {
  name: string;
  description?: string | undefined;
}

export interface UpdateProjectInput {
  projectId: ProjectId;
  name?: string | undefined;
  description?: string | null | undefined;
  status?: ProjectStatus | undefined;
}

export interface ListTasksInput {
  projectId: ProjectId;
  status?: TaskStatus | undefined;
  assigneeBotId?: BotId | undefined;
  parentTaskId?: TaskId | null | undefined;
}

export interface CreateTaskInput {
  projectId: ProjectId;
  parentTaskId?: TaskId | undefined;
  title: string;
  description?: string | undefined;
  status?: TaskStatus | undefined;
  priority?: TaskPriority | undefined;
  assigneeBotId?: BotId | undefined;
  blockedBy?: readonly TaskId[] | undefined;
  position?: number | undefined;
}

export interface UpdateTaskInput {
  taskId: TaskId;
  parentTaskId?: TaskId | null | undefined;
  title?: string | undefined;
  description?: string | null | undefined;
  status?: TaskStatus | undefined;
  priority?: TaskPriority | undefined;
  assigneeBotId?: BotId | null | undefined;
  blockedBy?: readonly TaskId[] | undefined;
  position?: number | undefined;
}

export interface AddCommentInput {
  taskId: TaskId;
  body: string;
}

function parseField<T>(
  schema: {
    safeParse: (v: unknown) => { success: true; data: T } | { success: false };
  },
  value: unknown,
  label: string,
): T {
  const res = schema.safeParse(value);
  if (!res.success) {
    throw new RpcError(ErrorCode.InvalidParams, `Invalid ${label}`);
  }
  return res.data;
}

/**
 * Coordinates authorization, graph validation, atomic persistence, event emission,
 * and client RPC handling for agent-friendly project todo lists.
 */
export function createProjectService(options: ProjectServiceOptions) {
  const repo = projectsRepo(options.db);
  const now = options.now ?? Date.now;
  const isFeatureEnabled = options.isFeatureEnabled ?? (() => true);

  const assertAuthorizedActor = (
    userId: UserId,
    actor: ProjectAuthor,
  ): void => {
    if (!options.isOwner(userId)) {
      throw new RpcError(ErrorCode.Forbidden, "owner only");
    }
    if (!isFeatureEnabled()) {
      throw turnedOff("projects");
    }
    if (actor.kind === "bot") {
      const bot = options.bots.get(userId, actor.botId);
      if (!bot || bot.userId !== userId || bot.archivedAt !== undefined) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "Bot is not permitted to access owner projects",
        );
      }
    }
  };

  const assertValidAssignee = (userId: UserId, botId: BotId): void => {
    const bot = options.bots.get(userId, botId);
    if (!bot || bot.userId !== userId || bot.archivedAt !== undefined) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        `Unknown or archived bot: ${botId}`,
      );
    }
  };

  const listProjects = (
    userId: UserId,
    actor: ProjectAuthor,
    status?: ProjectStatus,
  ): Project[] => {
    assertAuthorizedActor(userId, actor);
    return repo.listProjects(userId, status);
  };

  const getProject = (
    userId: UserId,
    actor: ProjectAuthor,
    projectId: ProjectId,
  ): { project: Project; tasks: Task[] } => {
    assertAuthorizedActor(userId, actor);
    const project = repo.getProject(userId, projectId);
    if (!project) throw new RpcError(ErrorCode.NotFound, "Project not found");
    return { project, tasks: repo.listTasks(userId, projectId) };
  };

  const createProject = (
    userId: UserId,
    actor: ProjectAuthor,
    input: CreateProjectInput,
  ): Project => {
    assertAuthorizedActor(userId, actor);
    const name = parseField(Project.shape.name, input.name, "project name");
    const description =
      input.description === undefined
        ? undefined
        : parseField(
            Project.shape.description.unwrap(),
            input.description,
            "project description",
          );

    return options.stream.commit((emit) => {
      if (repo.countProjects(userId) >= PROJECTS_MAX) {
        throw new RpcError(
          ErrorCode.Conflict,
          `Maximum of ${PROJECTS_MAX} projects reached`,
        );
      }
      const at = now();
      const project: Project = {
        id: newId("project"),
        userId,
        name,
        ...(description === undefined ? {} : { description }),
        status: "active",
        createdBy: actor,
        createdAt: at,
        updatedAt: at,
      };
      const saved = repo.insertProject(project);
      emit(userId, { type: "project.updated", data: { project: saved } });
      return saved;
    });
  };

  const updateProject = (
    userId: UserId,
    actor: ProjectAuthor,
    input: UpdateProjectInput,
  ): Project => {
    assertAuthorizedActor(userId, actor);
    const nextName =
      input.name === undefined
        ? undefined
        : parseField(Project.shape.name, input.name, "project name");
    const nextDescription =
      input.description === undefined || input.description === null
        ? input.description
        : parseField(
            Project.shape.description.unwrap(),
            input.description,
            "project description",
          );

    return options.stream.commit((emit) => {
      const current = repo.getProject(userId, input.projectId);
      if (!current) {
        throw new RpcError(ErrorCode.NotFound, "Project not found");
      }
      const next: Project = {
        ...current,
        ...(nextName === undefined ? {} : { name: nextName }),
        ...(input.status === undefined ? {} : { status: input.status }),
        updatedAt: now(),
      };
      if (nextDescription === null) {
        delete next.description;
      } else if (nextDescription !== undefined) {
        next.description = nextDescription;
      }
      const saved = repo.updateProject(userId, next);
      if (!saved) {
        throw new RpcError(ErrorCode.NotFound, "Project not found");
      }
      emit(userId, { type: "project.updated", data: { project: saved } });
      return saved;
    });
  };

  const deleteProject = (
    userId: UserId,
    actor: ProjectAuthor,
    projectId: ProjectId,
  ): { ok: true; projectId: ProjectId } => {
    assertAuthorizedActor(userId, actor);
    return options.stream.commit((emit) => {
      const current = repo.getProject(userId, projectId);
      if (!current) {
        throw new RpcError(ErrorCode.NotFound, "Project not found");
      }
      repo.deleteProject(userId, projectId);
      emit(userId, {
        type: "project.deleted",
        data: { projectId, userId },
      });
      return { ok: true, projectId };
    });
  };

  const listTasks = (
    userId: UserId,
    actor: ProjectAuthor,
    input: ListTasksInput,
  ): Task[] => {
    assertAuthorizedActor(userId, actor);
    const project = repo.getProject(userId, input.projectId);
    if (!project) throw new RpcError(ErrorCode.NotFound, "Project not found");
    return repo.listTasks(userId, project.id).filter((task) => {
      if (input.status !== undefined && task.status !== input.status) {
        return false;
      }
      if (
        input.assigneeBotId !== undefined &&
        task.assigneeBotId !== input.assigneeBotId
      ) {
        return false;
      }
      if (input.parentTaskId === null && task.parentTaskId !== undefined) {
        return false;
      }
      if (
        typeof input.parentTaskId === "string" &&
        task.parentTaskId !== input.parentTaskId
      ) {
        return false;
      }
      return true;
    });
  };

  const getTask = (
    userId: UserId,
    actor: ProjectAuthor,
    taskId: TaskId,
  ): {
    task: Task;
    comments: TaskComment[];
    blockers: Task[];
    subtasks: Task[];
  } => {
    assertAuthorizedActor(userId, actor);
    const task = repo.getTask(userId, taskId);
    if (!task) throw new RpcError(ErrorCode.NotFound, "Task not found");
    const allTasks = repo.listTasks(userId, task.projectId);
    const tasksById = new Map(allTasks.map((t) => [t.id, t]));
    const blockers = task.blockedBy
      .map((id) => tasksById.get(id))
      .filter((t): t is Task => t !== undefined);
    const subtasks = allTasks.filter((t) => t.parentTaskId === task.id);
    const comments = repo.listComments(userId, task.id);
    return { task, comments, blockers, subtasks };
  };

  const createTask = (
    userId: UserId,
    actor: ProjectAuthor,
    input: CreateTaskInput,
  ): Task => {
    assertAuthorizedActor(userId, actor);
    const title = parseField(Task.shape.title, input.title, "task title");
    const description =
      input.description === undefined
        ? undefined
        : parseField(
            Task.shape.description.unwrap(),
            input.description,
            "task description",
          );

    return options.stream.commit((emit) => {
      const project = repo.getProject(userId, input.projectId);
      if (!project) throw new RpcError(ErrorCode.NotFound, "Project not found");
      if (repo.countTasks(userId, project.id) >= PROJECT_TASKS_MAX) {
        throw new RpcError(
          ErrorCode.Conflict,
          `Maximum of ${PROJECT_TASKS_MAX} tasks reached for this project`,
        );
      }

      const allTasks = repo.listTasks(userId, project.id);
      const tasksById = new Map(allTasks.map((t) => [t.id, t]));

      const parentRes = validateParentTask(
        tasksById,
        undefined,
        input.parentTaskId,
      );
      if (!parentRes.ok) {
        throw new RpcError(ErrorCode.InvalidParams, parentRes.error);
      }

      const blockersRes = validateBlockers(
        tasksById,
        undefined,
        input.blockedBy ?? [],
      );
      if (!blockersRes.ok) {
        throw new RpcError(ErrorCode.InvalidParams, blockersRes.error);
      }

      if (input.assigneeBotId !== undefined) {
        assertValidAssignee(userId, input.assigneeBotId);
      }

      const position =
        input.position ??
        repo.countSiblings(userId, project.id, parentRes.value);
      const at = now();
      const task: Task = {
        id: newId("task"),
        projectId: project.id,
        userId,
        ...(parentRes.value === undefined
          ? {}
          : { parentTaskId: parentRes.value }),
        title,
        ...(description === undefined ? {} : { description }),
        status: input.status ?? "todo",
        priority: input.priority ?? "medium",
        ...(input.assigneeBotId === undefined
          ? {}
          : {
              assigneeBotId: input.assigneeBotId,
              assignedBy: actor,
            }),
        blockedBy: blockersRes.value,
        position,
        createdBy: actor,
        createdAt: at,
        updatedAt: at,
      };
      const saved = repo.insertTask(task);
      emit(userId, { type: "task.updated", data: { task: saved } });
      return saved;
    });
  };

  const updateTask = (
    userId: UserId,
    actor: ProjectAuthor,
    input: UpdateTaskInput,
  ): Task => {
    assertAuthorizedActor(userId, actor);
    const nextTitle =
      input.title === undefined
        ? undefined
        : parseField(Task.shape.title, input.title, "task title");
    const nextDescription =
      input.description === undefined || input.description === null
        ? input.description
        : parseField(
            Task.shape.description.unwrap(),
            input.description,
            "task description",
          );

    return options.stream.commit((emit) => {
      const current = repo.getTask(userId, input.taskId);
      if (!current) throw new RpcError(ErrorCode.NotFound, "Task not found");

      const allTasks = repo.listTasks(userId, current.projectId);
      const tasksById = new Map(allTasks.map((t) => [t.id, t]));

      let nextParent = current.parentTaskId;
      if (input.parentTaskId === null) {
        nextParent = undefined;
      } else if (input.parentTaskId !== undefined) {
        const parentRes = validateParentTask(
          tasksById,
          current.id,
          input.parentTaskId,
        );
        if (!parentRes.ok) {
          throw new RpcError(ErrorCode.InvalidParams, parentRes.error);
        }
        nextParent = parentRes.value;
      }

      let nextBlockers = current.blockedBy;
      const replaceBlockers = input.blockedBy !== undefined;
      if (input.blockedBy !== undefined) {
        const blockersRes = validateBlockers(
          tasksById,
          current.id,
          input.blockedBy,
        );
        if (!blockersRes.ok) {
          throw new RpcError(ErrorCode.InvalidParams, blockersRes.error);
        }
        nextBlockers = blockersRes.value;
      }

      const next: Task = {
        ...current,
        ...(nextTitle === undefined ? {} : { title: nextTitle }),
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
        blockedBy: nextBlockers,
        ...(input.position === undefined ? {} : { position: input.position }),
        updatedAt: now(),
      };

      if (nextParent === undefined) {
        delete next.parentTaskId;
      } else {
        next.parentTaskId = nextParent;
      }

      if (nextDescription === null) {
        delete next.description;
      } else if (nextDescription !== undefined) {
        next.description = nextDescription;
      }

      if (input.assigneeBotId === null) {
        delete next.assigneeBotId;
        delete next.assignedBy;
      } else if (input.assigneeBotId !== undefined) {
        assertValidAssignee(userId, input.assigneeBotId);
        next.assigneeBotId = input.assigneeBotId;
        next.assignedBy = actor;
      }

      const saved = repo.updateTask(userId, next, replaceBlockers);
      if (!saved) throw new RpcError(ErrorCode.NotFound, "Task not found");
      emit(userId, { type: "task.updated", data: { task: saved } });
      return saved;
    });
  };

  const deleteTask = (
    userId: UserId,
    actor: ProjectAuthor,
    taskId: TaskId,
  ): { ok: true; projectId: ProjectId; taskId: TaskId } => {
    assertAuthorizedActor(userId, actor);
    return options.stream.commit((emit) => {
      const current = repo.getTask(userId, taskId);
      if (!current) throw new RpcError(ErrorCode.NotFound, "Task not found");

      const allTasks = repo.listTasks(userId, current.projectId);
      const deletedIds = collectSubtreeIds(allTasks, current.id);
      const deletedSet = new Set(deletedIds);
      const affectedIds = repo
        .findDependentTaskIds(userId, current.projectId, deletedSet)
        .filter((id) => !deletedSet.has(id));

      repo.deleteTask(userId, current.id);

      for (const id of deletedIds) {
        emit(userId, {
          type: "task.deleted",
          data: { projectId: current.projectId, taskId: id, userId },
        });
      }
      for (const affectedId of affectedIds) {
        const refreshed = repo.getTask(userId, affectedId);
        if (refreshed) {
          emit(userId, { type: "task.updated", data: { task: refreshed } });
        }
      }

      return { ok: true, projectId: current.projectId, taskId: current.id };
    });
  };

  const addComment = (
    userId: UserId,
    actor: ProjectAuthor,
    input: AddCommentInput,
  ): TaskComment => {
    assertAuthorizedActor(userId, actor);
    const body = parseField(TaskComment.shape.body, input.body, "comment body");

    return options.stream.commit((emit) => {
      const task = repo.getTask(userId, input.taskId);
      if (!task) throw new RpcError(ErrorCode.NotFound, "Task not found");
      if (repo.countComments(userId, task.id) >= TASK_COMMENTS_MAX) {
        throw new RpcError(
          ErrorCode.Conflict,
          `Maximum of ${TASK_COMMENTS_MAX} comments reached for this task`,
        );
      }
      const comment: TaskComment = {
        id: newId("taskComment"),
        projectId: task.projectId,
        taskId: task.id,
        userId,
        author: actor,
        body,
        createdAt: now(),
      };
      const saved = repo.insertComment(comment);
      emit(userId, {
        type: "task.comment.created",
        data: { comment: saved },
      });
      return saved;
    });
  };

  const deleteComment = (
    userId: UserId,
    actor: ProjectAuthor,
    commentId: TaskCommentId,
  ): {
    ok: true;
    projectId: ProjectId;
    taskId: TaskId;
    commentId: TaskCommentId;
  } => {
    assertAuthorizedActor(userId, actor);
    return options.stream.commit((emit) => {
      const comment = repo.getComment(userId, commentId);
      if (!comment) throw new RpcError(ErrorCode.NotFound, "Comment not found");
      repo.deleteComment(userId, commentId);
      emit(userId, {
        type: "task.comment.deleted",
        data: {
          projectId: comment.projectId,
          taskId: comment.taskId,
          commentId: comment.id,
          userId,
        },
      });
      return {
        ok: true,
        projectId: comment.projectId,
        taskId: comment.taskId,
        commentId: comment.id,
      };
    });
  };

  const userActor: ProjectAuthor = { kind: "user" };

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "project.list": (conn, params) => ({
          projects: listProjects(
            conn.identity.userId,
            userActor,
            params.status,
          ),
        }),
        "project.get": (conn, params) =>
          getProject(conn.identity.userId, userActor, params.projectId),
        "project.create": (conn, params) => ({
          project: createProject(conn.identity.userId, userActor, params),
        }),
        "project.update": (conn, params) => ({
          project: updateProject(conn.identity.userId, userActor, params),
        }),
        "project.delete": (conn, params) =>
          deleteProject(conn.identity.userId, userActor, params.projectId),
        "task.list": (conn, params) => ({
          tasks: listTasks(conn.identity.userId, userActor, params),
        }),
        "task.get": (conn, params) =>
          getTask(conn.identity.userId, userActor, params.taskId),
        "task.create": (conn, params) => ({
          task: createTask(conn.identity.userId, userActor, params),
        }),
        "task.update": (conn, params) => ({
          task: updateTask(conn.identity.userId, userActor, params),
        }),
        "task.delete": (conn, params) =>
          deleteTask(conn.identity.userId, userActor, params.taskId),
        "task.comment.add": (conn, params) => ({
          comment: addComment(conn.identity.userId, userActor, params),
        }),
        "task.comment.delete": (conn, params) =>
          deleteComment(conn.identity.userId, userActor, params.commentId),
      },
    },
  };

  return {
    handler,
    listProjects,
    getProject,
    createProject,
    updateProject,
    deleteProject,
    listTasks,
    getTask,
    createTask,
    updateTask,
    deleteTask,
    addComment,
    deleteComment,
    listBotsForUser: (userId: UserId) => options.bots.list(userId),
  };
}

export type ProjectService = ReturnType<typeof createProjectService>;

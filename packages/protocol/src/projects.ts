import { z } from "zod";
import {
  hasControlChars,
  modelTextLine,
  noSpoofing,
  SPOOF_MESSAGE,
  Timestamp,
} from "./common.ts";
import { BotId, ProjectId, TaskCommentId, TaskId, UserId } from "./ids.ts";

/*
 * Projects (agent-friendly todo list).
 *
 * A project holds a hierarchy of tasks (parentTaskId subtasks up to
 * TASK_SUBTASK_MAX_DEPTH), prerequisite links (blockedBy DAG), bot
 * assignments (assigneeBotId / assignedBy), and comments (TaskComment).
 */

export const PROJECTS_MAX = 100;
export const PROJECT_TASKS_MAX = 200;
export const TASK_BLOCKERS_MAX = 20;
export const TASK_COMMENTS_MAX = 500;
export const TASK_SUBTASK_MAX_DEPTH = 3;

export const PROJECT_NAME_MAX = 120;
export const PROJECT_DESCRIPTION_MAX = 4_000;
export const TASK_TITLE_MAX = 200;
export const TASK_DESCRIPTION_MAX = 8_000;
export const TASK_COMMENT_MAX = 4_000;

/**
 * Multi-line prose for project/task descriptions and task comments.
 * Allows LF (`\n`) and TAB (`\t`) while rejecting all other control/bidi
 * characters and prompt-injection spoofing markers.
 */
export const projectProse = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (s) => !hasControlChars(s.replace(/[\n\t]/g, "")),
      "Contains disallowed control characters",
    )
    .refine(noSpoofing, SPOOF_MESSAGE);

export const ProjectStatus = z.enum(["active", "archived"]);
export type ProjectStatus = z.infer<typeof ProjectStatus>;

export const TaskStatus = z.enum(["todo", "in_progress", "blocked", "done"]);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const TaskPriority = z.enum(["low", "medium", "high", "urgent"]);
export type TaskPriority = z.infer<typeof TaskPriority>;

export const ProjectAuthor = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user") }),
  z.object({ kind: z.literal("bot"), botId: BotId }),
]);
export type ProjectAuthor = z.infer<typeof ProjectAuthor>;

export const Project = z.object({
  id: ProjectId,
  userId: UserId,
  name: modelTextLine(PROJECT_NAME_MAX),
  description: projectProse(PROJECT_DESCRIPTION_MAX).optional(),
  status: ProjectStatus,
  createdBy: ProjectAuthor,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Project = z.infer<typeof Project>;

export const Task = z.object({
  id: TaskId,
  projectId: ProjectId,
  userId: UserId,
  parentTaskId: TaskId.optional(),
  title: modelTextLine(TASK_TITLE_MAX),
  description: projectProse(TASK_DESCRIPTION_MAX).optional(),
  status: TaskStatus,
  priority: TaskPriority,
  assigneeBotId: BotId.optional(),
  assignedBy: ProjectAuthor.optional(),
  blockedBy: z.array(TaskId).max(TASK_BLOCKERS_MAX),
  position: z.number().int().min(0),
  createdBy: ProjectAuthor,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Task = z.infer<typeof Task>;

export const TaskComment = z.object({
  id: TaskCommentId,
  projectId: ProjectId,
  taskId: TaskId,
  userId: UserId,
  author: ProjectAuthor,
  body: projectProse(TASK_COMMENT_MAX),
  createdAt: Timestamp,
});
export type TaskComment = z.infer<typeof TaskComment>;

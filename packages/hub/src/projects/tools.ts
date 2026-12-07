import {
  type Bot,
  BotId,
  defineTool,
  ErrorCode,
  PROJECT_DESCRIPTION_MAX,
  PROJECT_NAME_MAX,
  type ProjectAuthor,
  ProjectId,
  ProjectStatus,
  RpcError,
  TASK_BLOCKERS_MAX,
  TASK_COMMENT_MAX,
  TASK_DESCRIPTION_MAX,
  TASK_TITLE_MAX,
  type Task,
  TaskId,
  TaskPriority,
  TaskStatus,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import { featureTool } from "../features.ts";
import {
  clipOutput,
  type HubTool,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import type { ProjectService } from "./service.ts";

const OUTPUT_MAX = 16_000;

export interface ProjectToolsOptions {
  service: ProjectService;
  isOwner: (userId: UserId) => boolean;
  isFeatureEnabled: () => boolean;
}

function mapRpcError(err: unknown): ReturnType<typeof toolError> {
  if (err instanceof RpcError) {
    const code =
      err.code === ErrorCode.NotFound
        ? "not_found"
        : err.code === ErrorCode.Forbidden
          ? "forbidden"
          : err.code === ErrorCode.Conflict
            ? "conflict"
            : "invalid_params";
    return toolError(code, err.message);
  }
  return toolError(
    "internal",
    err instanceof Error ? err.message : "Project operation failed",
  );
}

function formatAuthor(
  author: ProjectAuthor,
  botNames: ReadonlyMap<BotId, string>,
): string {
  if (author.kind === "user") return "Owner";
  const name = botNames.get(author.botId);
  return name ? `${stripInvisible(name)} (${author.botId})` : author.botId;
}

function resolveBotRef(
  bots: readonly Bot[],
  assigneeBotId?: BotId | null,
  assignee?: string | null,
):
  | { ok: true; value: BotId | null | undefined }
  | { ok: false; error: string } {
  if (assigneeBotId !== undefined && assignee !== undefined) {
    if (assigneeBotId === null && assignee === null) {
      return { ok: true, value: null };
    }
    return {
      ok: false,
      error: "Provide either assigneeBotId or assignee, not both",
    };
  }
  if (assigneeBotId === null || assignee === null) {
    return { ok: true, value: null };
  }
  if (assigneeBotId !== undefined) {
    const found = bots.find((b) => b.id === assigneeBotId);
    if (!found) {
      return { ok: false, error: `Unknown or archived bot: ${assigneeBotId}` };
    }
    return { ok: true, value: found.id };
  }
  if (assignee !== undefined) {
    const trimmed = assignee.trim();
    if (trimmed.length === 0) {
      return { ok: false, error: "Bot assignee cannot be empty" };
    }
    if (BotId.safeParse(trimmed).success) {
      const byId = bots.find((b) => b.id === trimmed);
      if (byId) return { ok: true, value: byId.id };
    }
    const lower = trimmed.toLowerCase();
    const matches = bots.filter((b) => b.name.trim().toLowerCase() === lower);
    if (matches.length === 0) {
      return { ok: false, error: `No active bot found matching "${trimmed}"` };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        error: `Multiple bots named "${trimmed}"; pass assigneeBotId (${matches.map((b) => b.id).join(", ")})`,
      };
    }
    const only = matches[0];
    return only
      ? { ok: true, value: only.id }
      : { ok: false, error: "No matching bot" };
  }
  return { ok: true, value: undefined };
}

function okOutput(text: string) {
  const { output, truncated } = clipOutput(text, OUTPUT_MAX);
  return { status: "ok" as const, output, truncated };
}

export const projectListDef = defineTool({
  name: "project_list",
  description:
    "List your owner's projects with their status, description, and task progress counts.",
  params: z.object({
    status: ProjectStatus.optional(),
  }),
  targetable: false,
  risk: "read",
});

export const projectManageDef = defineTool({
  name: "project_manage",
  description:
    "Create, update, archive, unarchive, or delete a project for tracking multi-step or collaborative work.",
  params: z.object({
    action: z.enum(["create", "update", "archive", "unarchive", "delete"]),
    projectId: ProjectId.optional(),
    name: z
      .string()
      .max(PROJECT_NAME_MAX + 32)
      .optional(),
    description: z
      .string()
      .max(PROJECT_DESCRIPTION_MAX + 64)
      .nullable()
      .optional(),
  }),
  targetable: false,
  risk: "write",
});

export const taskListDef = defineTool({
  name: "task_list",
  description:
    "List tasks in a project, optionally filtered by status, assignee bot, parent task (null for top-level), or onlyUnblocked.",
  params: z.object({
    projectId: ProjectId,
    status: TaskStatus.optional(),
    assigneeBotId: BotId.optional(),
    assignee: z.string().min(1).max(200).optional(),
    parentTaskId: TaskId.nullable().optional(),
    onlyUnblocked: z.boolean().optional(),
  }),
  targetable: false,
  risk: "read",
});

export const taskGetDef = defineTool({
  name: "task_get",
  description:
    "Read full details for one task, including description, assignee, blockers, subtasks, and comments.",
  params: z.object({
    taskId: TaskId,
  }),
  targetable: false,
  risk: "read",
});

export const taskManageDef = defineTool({
  name: "task_manage",
  description:
    "Create, update, assign to a bot, or delete a task. Supports subtasks via parentTaskId and prerequisites via blockedBy/addBlockerId/removeBlockerId.",
  params: z.object({
    action: z.enum(["create", "update", "assign", "delete"]),
    projectId: ProjectId.optional(),
    taskId: TaskId.optional(),
    parentTaskId: TaskId.nullable().optional(),
    title: z
      .string()
      .max(TASK_TITLE_MAX + 32)
      .optional(),
    description: z
      .string()
      .max(TASK_DESCRIPTION_MAX + 64)
      .nullable()
      .optional(),
    status: TaskStatus.optional(),
    priority: TaskPriority.optional(),
    assigneeBotId: BotId.nullable().optional(),
    assignee: z.string().min(1).max(200).nullable().optional(),
    blockedBy: z.array(TaskId).max(TASK_BLOCKERS_MAX).optional(),
    addBlockerId: TaskId.optional(),
    removeBlockerId: TaskId.optional(),
    position: z.number().int().min(0).optional(),
  }),
  targetable: false,
  risk: "write",
});

export const taskCommentDef = defineTool({
  name: "task_comment",
  description:
    "Post a comment on a task to record findings, handoff notes, or status updates.",
  params: z.object({
    taskId: TaskId,
    body: z.string().max(TASK_COMMENT_MAX + 64),
  }),
  targetable: false,
  risk: "write",
});

/** Creates all 6 Hub tools for agent-friendly project todo lists. */
export function createProjectTools(options: ProjectToolsOptions): HubTool[] {
  const { service, isOwner, isFeatureEnabled } = options;

  const offered = (userId: UserId, bot?: Bot): boolean =>
    isOwner(userId) && (!bot || bot.userId === userId);

  const botNameMap = (userId: UserId): Map<BotId, string> => {
    const map = new Map<BotId, string>();
    for (const bot of service.listBotsForUser(userId)) {
      map.set(bot.id, bot.name);
    }
    return map;
  };

  const projectListTool: HubTool = {
    def: projectListDef,
    source: "memory",
    offeredTo: offered,
    async run(rawArgs, ctx) {
      if (!offered(ctx.userId, ctx.bot)) {
        return toolError("forbidden", "Projects are owner-only");
      }
      const parsed = projectListDef.params.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError("invalid_params", "Invalid project_list parameters");
      }
      try {
        const actor: ProjectAuthor = { kind: "bot", botId: ctx.bot.id };
        const projects = service.listProjects(
          ctx.userId,
          actor,
          parsed.data.status,
        );
        if (projects.length === 0) {
          return okOutput("No projects found.");
        }
        const lines: string[] = [];
        for (const p of projects) {
          const { tasks } = service.getProject(ctx.userId, actor, p.id);
          const doneCount = tasks.filter((t) => t.status === "done").length;
          lines.push(
            `- ${p.id} | ${stripInvisible(p.name)} [${p.status}] (${doneCount}/${tasks.length} tasks done)`,
          );
          if (p.description) {
            lines.push(`  ${stripInvisible(p.description)}`);
          }
        }
        return okOutput(lines.join("\n"));
      } catch (err) {
        return mapRpcError(err);
      }
    },
  };

  const projectManageTool: HubTool = {
    def: projectManageDef,
    source: "hub",
    taints: false,
    ownProjects: true,
    offeredTo: offered,
    summarize(rawArgs) {
      const action =
        typeof rawArgs.action === "string" ? rawArgs.action : "manage";
      const projectId =
        typeof rawArgs.projectId === "string" ? ` ${rawArgs.projectId}` : "";
      return `Project ${action}${projectId}`;
    },
    async run(rawArgs, ctx) {
      if (!offered(ctx.userId, ctx.bot)) {
        return toolError("forbidden", "Projects are owner-only");
      }
      const parsed = projectManageDef.params.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError("invalid_params", "Invalid project_manage parameters");
      }
      const args = parsed.data;
      const actor: ProjectAuthor = { kind: "bot", botId: ctx.bot.id };
      try {
        switch (args.action) {
          case "create": {
            if (args.name === undefined) {
              return toolError("invalid_params", "create requires name");
            }
            const project = service.createProject(ctx.userId, actor, {
              name: args.name,
              ...(args.description === undefined || args.description === null
                ? {}
                : { description: args.description }),
            });
            return okOutput(
              `Created project ${project.id} (status: ${project.status}).`,
            );
          }
          case "update": {
            if (!args.projectId) {
              return toolError("invalid_params", "update requires projectId");
            }
            const project = service.updateProject(ctx.userId, actor, {
              projectId: args.projectId,
              ...(args.name === undefined ? {} : { name: args.name }),
              ...(args.description === undefined
                ? {}
                : { description: args.description }),
            });
            return okOutput(
              `Updated project ${project.id} (status: ${project.status}).`,
            );
          }
          case "archive": {
            if (!args.projectId) {
              return toolError("invalid_params", "archive requires projectId");
            }
            const project = service.updateProject(ctx.userId, actor, {
              projectId: args.projectId,
              status: "archived",
            });
            return okOutput(`Archived project ${project.id}.`);
          }
          case "unarchive": {
            if (!args.projectId) {
              return toolError(
                "invalid_params",
                "unarchive requires projectId",
              );
            }
            const project = service.updateProject(ctx.userId, actor, {
              projectId: args.projectId,
              status: "active",
            });
            return okOutput(`Unarchived project ${project.id}.`);
          }
          case "delete": {
            if (!args.projectId) {
              return toolError("invalid_params", "delete requires projectId");
            }
            const res = service.deleteProject(
              ctx.userId,
              actor,
              args.projectId,
            );
            return okOutput(`Deleted project ${res.projectId}.`);
          }
        }
      } catch (err) {
        return mapRpcError(err);
      }
    },
  };

  const taskListTool: HubTool = {
    def: taskListDef,
    source: "memory",
    offeredTo: offered,
    async run(rawArgs, ctx) {
      if (!offered(ctx.userId, ctx.bot)) {
        return toolError("forbidden", "Projects are owner-only");
      }
      const parsed = taskListDef.params.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError("invalid_params", "Invalid task_list parameters");
      }
      const args = parsed.data;
      const actor: ProjectAuthor = { kind: "bot", botId: ctx.bot.id };
      try {
        const bots = service.listBotsForUser(ctx.userId);
        const resolvedBot = resolveBotRef(
          bots,
          args.assigneeBotId,
          args.assignee,
        );
        if (!resolvedBot.ok) {
          return toolError("invalid_params", resolvedBot.error);
        }
        if (resolvedBot.value === null) {
          return toolError(
            "invalid_params",
            "assigneeBotId/assignee filter cannot be null",
          );
        }
        const { project, tasks: allTasks } = service.getProject(
          ctx.userId,
          actor,
          args.projectId,
        );
        const tasksById = new Map(allTasks.map((t) => [t.id, t]));
        const childCounts = new Map<TaskId, number>();
        for (const t of allTasks) {
          if (t.parentTaskId) {
            childCounts.set(
              t.parentTaskId,
              (childCounts.get(t.parentTaskId) ?? 0) + 1,
            );
          }
        }
        const filtered = allTasks.filter((t) => {
          if (args.status !== undefined && t.status !== args.status) {
            return false;
          }
          if (
            resolvedBot.value !== undefined &&
            t.assigneeBotId !== resolvedBot.value
          ) {
            return false;
          }
          if (args.parentTaskId === null && t.parentTaskId !== undefined) {
            return false;
          }
          if (
            typeof args.parentTaskId === "string" &&
            t.parentTaskId !== args.parentTaskId
          ) {
            return false;
          }
          if (args.onlyUnblocked) {
            const hasOpenBlocker = t.blockedBy.some(
              (bId) => tasksById.get(bId)?.status !== "done",
            );
            if (hasOpenBlocker) return false;
          }
          return true;
        });

        const botNames = botNameMap(ctx.userId);
        const lines: string[] = [
          `Project ${project.id}: ${stripInvisible(project.name)} [${project.status}]`,
        ];
        if (filtered.length === 0) {
          lines.push("No matching tasks.");
          return okOutput(lines.join("\n"));
        }
        for (const t of filtered) {
          const assigneeLabel = t.assigneeBotId
            ? `@${stripInvisible(botNames.get(t.assigneeBotId) ?? t.assigneeBotId)} (${t.assigneeBotId})`
            : "unassigned";
          const parentInfo = t.parentTaskId ? ` parent:${t.parentTaskId}` : "";
          const openBlockers = t.blockedBy.filter(
            (bId) => tasksById.get(bId)?.status !== "done",
          );
          const blockerInfo =
            t.blockedBy.length > 0
              ? ` blockedBy:[${t.blockedBy.map((id) => `${id}${openBlockers.includes(id) ? "" : ":done"}`).join(", ")}]`
              : "";
          const subCount = childCounts.get(t.id) ?? 0;
          const subInfo = subCount > 0 ? ` subtasks:${subCount}` : "";
          lines.push(
            `- ${t.id} [${t.status}] [${t.priority}] ${stripInvisible(t.title)} | assignee: ${assigneeLabel}${parentInfo}${blockerInfo}${subInfo}`,
          );
        }
        return okOutput(lines.join("\n"));
      } catch (err) {
        return mapRpcError(err);
      }
    },
  };

  const taskGetTool: HubTool = {
    def: taskGetDef,
    source: "memory",
    offeredTo: offered,
    async run(rawArgs, ctx) {
      if (!offered(ctx.userId, ctx.bot)) {
        return toolError("forbidden", "Projects are owner-only");
      }
      const parsed = taskGetDef.params.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError("invalid_params", "Invalid task_get parameters");
      }
      const actor: ProjectAuthor = { kind: "bot", botId: ctx.bot.id };
      try {
        const { task, comments, blockers, subtasks } = service.getTask(
          ctx.userId,
          actor,
          parsed.data.taskId,
        );
        const botNames = botNameMap(ctx.userId);
        const lines: string[] = [
          `Task ${task.id} (Project ${task.projectId})`,
          `Title: ${stripInvisible(task.title)}`,
          `Status: ${task.status} | Priority: ${task.priority} | Position: ${task.position}`,
          `Created by: ${formatAuthor(task.createdBy, botNames)}`,
          task.parentTaskId
            ? `Parent task: ${task.parentTaskId}`
            : "Parent task: none",
          task.assigneeBotId
            ? `Assignee: ${stripInvisible(botNames.get(task.assigneeBotId) ?? task.assigneeBotId)} (${task.assigneeBotId})${
                task.assignedBy
                  ? ` (assigned by ${formatAuthor(task.assignedBy, botNames)})`
                  : ""
              }`
            : "Assignee: unassigned",
        ];
        if (task.description) {
          lines.push("", "Description:", stripInvisible(task.description));
        }
        if (blockers.length > 0) {
          lines.push("", "Blockers:");
          for (const b of blockers) {
            lines.push(`- ${b.id} [${b.status}] ${stripInvisible(b.title)}`);
          }
        }
        if (subtasks.length > 0) {
          lines.push("", "Subtasks:");
          for (const s of subtasks) {
            const subAssignee = s.assigneeBotId
              ? ` | @${stripInvisible(botNames.get(s.assigneeBotId) ?? s.assigneeBotId)}`
              : "";
            lines.push(
              `- ${s.id} [${s.status}] [${s.priority}] ${stripInvisible(s.title)}${subAssignee}`,
            );
          }
        }
        lines.push("", `Comments (${comments.length}):`);
        for (const c of comments) {
          lines.push(
            `- ${c.id} by ${formatAuthor(c.author, botNames)} at ${new Date(c.createdAt).toISOString()}: ${stripInvisible(c.body)}`,
          );
        }
        return okOutput(lines.join("\n"));
      } catch (err) {
        return mapRpcError(err);
      }
    },
  };

  const taskManageTool: HubTool = {
    def: taskManageDef,
    source: "hub",
    taints: false,
    ownProjects: true,
    offeredTo: offered,
    summarize(rawArgs) {
      const action =
        typeof rawArgs.action === "string" ? rawArgs.action : "manage";
      const id =
        typeof rawArgs.taskId === "string"
          ? ` ${rawArgs.taskId}`
          : typeof rawArgs.projectId === "string"
            ? ` in ${rawArgs.projectId}`
            : "";
      return `Task ${action}${id}`;
    },
    async run(rawArgs, ctx) {
      if (!offered(ctx.userId, ctx.bot)) {
        return toolError("forbidden", "Projects are owner-only");
      }
      const parsed = taskManageDef.params.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError("invalid_params", "Invalid task_manage parameters");
      }
      const args = parsed.data;
      const actor: ProjectAuthor = { kind: "bot", botId: ctx.bot.id };
      try {
        const bots = service.listBotsForUser(ctx.userId);
        const resolvedBot = resolveBotRef(
          bots,
          args.assigneeBotId,
          args.assignee,
        );
        if (!resolvedBot.ok) {
          return toolError("invalid_params", resolvedBot.error);
        }

        switch (args.action) {
          case "create": {
            if (!args.projectId || args.title === undefined) {
              return toolError(
                "invalid_params",
                "create requires projectId and title",
              );
            }
            if (resolvedBot.value === null) {
              return toolError(
                "invalid_params",
                "assigneeBotId/assignee cannot be null when creating a task",
              );
            }
            const task: Task = service.createTask(ctx.userId, actor, {
              projectId: args.projectId,
              ...(args.parentTaskId === undefined || args.parentTaskId === null
                ? {}
                : { parentTaskId: args.parentTaskId }),
              title: args.title,
              ...(args.description === undefined || args.description === null
                ? {}
                : { description: args.description }),
              ...(args.status === undefined ? {} : { status: args.status }),
              ...(args.priority === undefined
                ? {}
                : { priority: args.priority }),
              ...(resolvedBot.value === undefined
                ? {}
                : { assigneeBotId: resolvedBot.value }),
              ...(args.blockedBy === undefined
                ? {}
                : { blockedBy: args.blockedBy }),
              ...(args.position === undefined
                ? {}
                : { position: args.position }),
            });
            return okOutput(
              `Created task ${task.id} in ${task.projectId} (status: ${task.status}).`,
            );
          }
          case "assign": {
            if (!args.taskId) {
              return toolError("invalid_params", "assign requires taskId");
            }
            if (resolvedBot.value === undefined) {
              return toolError(
                "invalid_params",
                "assign requires assigneeBotId or assignee (or null to unassign)",
              );
            }
            const task = service.updateTask(ctx.userId, actor, {
              taskId: args.taskId,
              assigneeBotId: resolvedBot.value,
            });
            return okOutput(
              task.assigneeBotId
                ? `Assigned task ${task.id} to ${task.assigneeBotId}.`
                : `Unassigned task ${task.id}.`,
            );
          }
          case "update": {
            if (!args.taskId) {
              return toolError("invalid_params", "update requires taskId");
            }
            let nextBlockedBy = args.blockedBy;
            if (
              nextBlockedBy === undefined &&
              (args.addBlockerId !== undefined ||
                args.removeBlockerId !== undefined)
            ) {
              const existing = service.getTask(
                ctx.userId,
                actor,
                args.taskId,
              ).task;
              const set = new Set<TaskId>(existing.blockedBy);
              if (args.removeBlockerId !== undefined) {
                set.delete(args.removeBlockerId);
              }
              if (args.addBlockerId !== undefined) {
                set.add(args.addBlockerId);
              }
              nextBlockedBy = [...set];
            }
            const task = service.updateTask(ctx.userId, actor, {
              taskId: args.taskId,
              ...(args.parentTaskId === undefined
                ? {}
                : { parentTaskId: args.parentTaskId }),
              ...(args.title === undefined ? {} : { title: args.title }),
              ...(args.description === undefined
                ? {}
                : { description: args.description }),
              ...(args.status === undefined ? {} : { status: args.status }),
              ...(args.priority === undefined
                ? {}
                : { priority: args.priority }),
              ...(resolvedBot.value === undefined
                ? {}
                : { assigneeBotId: resolvedBot.value }),
              ...(nextBlockedBy === undefined
                ? {}
                : { blockedBy: nextBlockedBy }),
              ...(args.position === undefined
                ? {}
                : { position: args.position }),
            });
            return okOutput(
              `Updated task ${task.id} (status: ${task.status}).`,
            );
          }
          case "delete": {
            if (!args.taskId) {
              return toolError("invalid_params", "delete requires taskId");
            }
            const res = service.deleteTask(ctx.userId, actor, args.taskId);
            return okOutput(`Deleted task ${res.taskId}.`);
          }
        }
      } catch (err) {
        return mapRpcError(err);
      }
    },
  };

  const taskCommentTool: HubTool = {
    def: taskCommentDef,
    source: "hub",
    taints: false,
    ownProjects: true,
    offeredTo: offered,
    summarize(rawArgs) {
      const taskId =
        typeof rawArgs.taskId === "string" ? rawArgs.taskId : "task";
      return `Comment on task ${taskId}`;
    },
    async run(rawArgs, ctx) {
      if (!offered(ctx.userId, ctx.bot)) {
        return toolError("forbidden", "Projects are owner-only");
      }
      const parsed = taskCommentDef.params.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError("invalid_params", "Invalid task_comment parameters");
      }
      const actor: ProjectAuthor = { kind: "bot", botId: ctx.bot.id };
      try {
        const comment = service.addComment(ctx.userId, actor, {
          taskId: parsed.data.taskId,
          body: parsed.data.body,
        });
        return okOutput(
          `Added comment ${comment.id} on task ${comment.taskId}.`,
        );
      } catch (err) {
        return mapRpcError(err);
      }
    },
  };

  return [
    projectListTool,
    projectManageTool,
    taskListTool,
    taskGetTool,
    taskManageTool,
    taskCommentTool,
  ].map((tool) => featureTool(tool, "projects", isFeatureEnabled));
}

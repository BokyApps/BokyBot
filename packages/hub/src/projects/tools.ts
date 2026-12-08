import {
  type Bot,
  BotId,
  defineTool,
  ErrorCode,
  RpcError,
  TASK_NOTE_MAX,
  TASK_PROMPT_MAX,
  TASK_TITLE_MAX,
  type TaskAuthor,
  TaskId,
  TaskState,
  Timestamp,
  TrustSource,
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
import type { TaskService } from "./service.ts";

const OUTPUT_MAX = 16_000;

export interface TaskToolsOptions {
  service: TaskService;
  isOwner: (userId: UserId) => boolean;
  isFeatureEnabled: () => boolean;
}

export type ProjectToolsOptions = TaskToolsOptions;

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
    err instanceof Error ? err.message : "Task operation failed",
  );
}

function resolveBotRef(
  bots: readonly Bot[],
  ref: string,
): { ok: true; bot: Bot } | { ok: false; error: string } {
  const trimmed = ref.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Bot reference cannot be empty" };
  }
  if (BotId.safeParse(trimmed).success) {
    const byId = bots.find((b) => b.id === trimmed);
    if (!byId) {
      return { ok: false, error: `Unknown or archived bot: ${trimmed}` };
    }
    return { ok: true, bot: byId };
  }
  const lower = trimmed.toLowerCase();
  const matches = bots.filter((b) => b.name.trim().toLowerCase() === lower);
  if (matches.length === 0) {
    return { ok: false, error: `No active bot found matching "${trimmed}"` };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      error: `Multiple bots named "${trimmed}"; pass bot id (${matches.map((b) => b.id).join(", ")})`,
    };
  }
  const only = matches[0];
  return only
    ? { ok: true, bot: only }
    : { ok: false, error: "No matching bot" };
}

function okOutput(text: string) {
  const { output, truncated } = clipOutput(text, OUTPUT_MAX);
  return { status: "ok" as const, output, truncated };
}

export const taskSpawnDef = defineTool({
  name: "task_spawn",
  description:
    "REQUIRED for any work taking longer than ~10 seconds (system/device audits, diagnostics, troubleshooting, server setup, cleanups, deep research, multi-file edits, builds): immediately spawn a background task thread ({ title, prompt, bot?, scheduledAt? }) instead of doing the work inline in the main chat. Runs immediately unless scheduledAt (ISO timestamp) is in the future. After spawning, reply briefly with a quick summary of your plan — no task ID or boilerplate.",
  params: z.object({
    title: z.string().min(1).max(TASK_TITLE_MAX),
    prompt: z.string().min(1).max(TASK_PROMPT_MAX),
    bot: z.string().min(1).max(200).optional(),
    scheduledAt: z.string().min(1).max(64).optional(),
  }),
  targetable: false,
  risk: "write",
});

export const taskListDef = defineTool({
  name: "task_list",
  description:
    "List your owner's background tasks, optionally filtered by state ('working' or 'settled') or bot id/name.",
  params: z.object({
    state: TaskState.optional(),
    bot: z.string().min(1).max(200).optional(),
  }),
  targetable: false,
  risk: "read",
});

export const taskHandoffDef = defineTool({
  name: "task_handoff",
  description:
    "Hand off a background task thread to another active bot owned by your owner, optionally passing a note.",
  params: z.object({
    taskId: TaskId,
    bot: z.string().min(1).max(200),
    note: z.string().min(1).max(TASK_NOTE_MAX).optional(),
  }),
  targetable: false,
  risk: "write",
});

export const taskSettleDef = defineTool({
  name: "task_settle",
  description:
    "Mark a background task settled (default, state: 'settled') or reopen/keep it open (state: 'working'). Passing state: 'working' during a task turn keeps the task open after the turn ends — use only when genuinely waiting on user input.",
  params: z.object({
    taskId: TaskId,
    state: TaskState.optional(),
  }),
  targetable: false,
  risk: "write",
});

/** Creates the 4 Hub tools for background task threads. */
export function createProjectTools(options: TaskToolsOptions): HubTool[] {
  const { service, isOwner, isFeatureEnabled } = options;

  const offered = (userId: UserId, bot?: Bot): boolean =>
    isOwner(userId) && (!bot || bot.userId === userId);

  const taskSpawnTool: HubTool = {
    def: taskSpawnDef,
    source: "hub",
    taints: false,
    ownProjects: true,
    offeredTo: offered,
    summarize(rawArgs) {
      const bot =
        typeof rawArgs.bot === "string" && rawArgs.bot.trim() !== ""
          ? ` for ${stripInvisible(rawArgs.bot.trim())}`
          : "";
      return `Spawn background task${bot}`;
    },
    async run(rawArgs, ctx) {
      if (!offered(ctx.userId, ctx.bot)) {
        return toolError("forbidden", "Tasks are owner-only");
      }
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          "task_spawn cannot run from an unattended run",
        );
      }
      const parsed = taskSpawnDef.params.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError("invalid_params", "Invalid task_spawn parameters");
      }
      const args = parsed.data;
      try {
        const bots = service.listBotsForUser(ctx.userId);
        let targetBot: Bot | undefined;
        if (args.bot !== undefined) {
          const resolved = resolveBotRef(bots, args.bot);
          if (!resolved.ok) return toolError("invalid_params", resolved.error);
          targetBot = resolved.bot;
        } else {
          targetBot = bots.find((b) => b.id === ctx.bot.id) ?? ctx.bot;
        }

        let scheduledAtMs: number | undefined;
        if (args.scheduledAt !== undefined) {
          const parsedMs = Date.parse(args.scheduledAt);
          if (
            !Number.isFinite(parsedMs) ||
            !Timestamp.safeParse(Math.trunc(parsedMs)).success
          ) {
            return toolError(
              "invalid_params",
              "scheduledAt must be a valid ISO timestamp",
            );
          }
          scheduledAtMs = Math.trunc(parsedMs);
        }

        const taintSources = (ctx.taintSources ?? [])
          .map((s) => TrustSource.safeParse(s))
          .filter((r): r is { success: true; data: TrustSource } => r.success)
          .map((r) => r.data);

        const actor: TaskAuthor = { kind: "bot", botId: ctx.bot.id };
        const task = await service.createTask(
          ctx.userId,
          actor,
          {
            title: args.title,
            prompt: args.prompt,
            botId: targetBot.id,
            ...(ctx.conversationId
              ? { sourceConversationId: ctx.conversationId }
              : {}),
            ...(scheduledAtMs !== undefined
              ? { scheduledAt: scheduledAtMs }
              : {}),
          },
          {
            ...(ctx.runId ? { sourceRunId: ctx.runId } : {}),
            ...(ctx.tainted ? { tainted: true, taintSources } : {}),
          },
        );

        const allowSwarm = service.canSwarm(targetBot);
        return okOutput(
          JSON.stringify({
            taskId: task.id,
            conversationId: task.conversationId,
            botId: task.botId,
            botName: stripInvisible(targetBot.name),
            title: stripInvisible(task.title),
            state: task.state,
            ...(task.scheduledAt !== undefined
              ? { scheduledAt: new Date(task.scheduledAt).toISOString() }
              : {}),
            mode: allowSwarm ? "swarm" : "single",
            started: task.lastRunId !== undefined,
          }),
        );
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
        return toolError("forbidden", "Tasks are owner-only");
      }
      const parsed = taskListDef.params.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError("invalid_params", "Invalid task_list parameters");
      }
      const args = parsed.data;
      const actor: TaskAuthor = { kind: "bot", botId: ctx.bot.id };
      try {
        const bots = service.listBotsForUser(ctx.userId);
        const botNames = new Map(bots.map((b) => [b.id, b.name]));
        let botId: BotId | undefined;
        if (args.bot !== undefined) {
          const resolved = resolveBotRef(bots, args.bot);
          if (!resolved.ok) return toolError("invalid_params", resolved.error);
          botId = resolved.bot.id;
        }
        const tasks = service.listTasks(ctx.userId, actor, {
          ...(args.state !== undefined ? { state: args.state } : {}),
          ...(botId !== undefined ? { botId } : {}),
        });
        if (tasks.length === 0) {
          return okOutput("No tasks found.");
        }
        const lines = tasks.map((t) => {
          const botLabel = stripInvisible(botNames.get(t.botId) ?? t.botId);
          const runInfo = t.lastRunStatus
            ? `run:${t.lastRunStatus}`
            : t.scheduledAt !== undefined
              ? `scheduled:${new Date(t.scheduledAt).toISOString()}`
              : "idle";
          const handoffInfo = t.handedOffFromBotId
            ? ` from:${stripInvisible(botNames.get(t.handedOffFromBotId) ?? t.handedOffFromBotId)}`
            : "";
          return `- ${t.id} [${t.state}] (${runInfo}) ${stripInvisible(t.title)} | bot: ${botLabel} (${t.botId}) | thread: ${t.conversationId}${handoffInfo}`;
        });
        return okOutput(lines.join("\n"));
      } catch (err) {
        return mapRpcError(err);
      }
    },
  };

  const taskHandoffTool: HubTool = {
    def: taskHandoffDef,
    source: "hub",
    taints: false,
    ownProjects: true,
    offeredTo: offered,
    summarize(rawArgs) {
      const taskId =
        typeof rawArgs.taskId === "string" ? ` ${rawArgs.taskId}` : "";
      const bot =
        typeof rawArgs.bot === "string" && rawArgs.bot.trim() !== ""
          ? ` to ${stripInvisible(rawArgs.bot.trim())}`
          : "";
      return `Hand off task${taskId}${bot}`;
    },
    async run(rawArgs, ctx) {
      if (!offered(ctx.userId, ctx.bot)) {
        return toolError("forbidden", "Tasks are owner-only");
      }
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          "task_handoff cannot run from an unattended run",
        );
      }
      const parsed = taskHandoffDef.params.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError("invalid_params", "Invalid task_handoff parameters");
      }
      const args = parsed.data;
      const actor: TaskAuthor = { kind: "bot", botId: ctx.bot.id };
      try {
        const existing = service.getTask(ctx.userId, actor, args.taskId);
        const bots = service.listBotsForUser(ctx.userId);
        const resolved = resolveBotRef(bots, args.bot);
        if (!resolved.ok) return toolError("invalid_params", resolved.error);

        const inTaskConversation =
          ctx.conversationId !== undefined &&
          ctx.conversationId === existing.conversationId;
        const updated = await service.handoffTask(
          ctx.userId,
          actor,
          {
            taskId: existing.id,
            botId: resolved.bot.id,
            ...(args.note !== undefined ? { note: args.note } : {}),
          },
          {
            inTaskConversation,
            ...(ctx.runId ? { runId: ctx.runId } : {}),
          },
        );
        return okOutput(
          JSON.stringify({
            taskId: updated.id,
            conversationId: updated.conversationId,
            botId: updated.botId,
            botName: stripInvisible(resolved.bot.name),
            state: updated.state,
            deferred: inTaskConversation,
          }),
        );
      } catch (err) {
        return mapRpcError(err);
      }
    },
  };

  const taskSettleTool: HubTool = {
    def: taskSettleDef,
    source: "hub",
    taints: false,
    ownProjects: true,
    offeredTo: offered,
    summarize(rawArgs) {
      const taskId =
        typeof rawArgs.taskId === "string" ? ` ${rawArgs.taskId}` : "";
      const state =
        typeof rawArgs.state === "string" ? rawArgs.state : "settled";
      return `Mark task${taskId} ${state}`;
    },
    async run(rawArgs, ctx) {
      if (!offered(ctx.userId, ctx.bot)) {
        return toolError("forbidden", "Tasks are owner-only");
      }
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          "task_settle cannot run from an unattended run",
        );
      }
      const parsed = taskSettleDef.params.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError("invalid_params", "Invalid task_settle parameters");
      }
      const args = parsed.data;
      const actor: TaskAuthor = { kind: "bot", botId: ctx.bot.id };
      try {
        const updated = service.updateTask(
          ctx.userId,
          actor,
          {
            taskId: args.taskId,
            state: args.state ?? "settled",
          },
          ctx.runId && ctx.conversationId
            ? { runId: ctx.runId, conversationId: ctx.conversationId }
            : undefined,
        );
        return okOutput(
          JSON.stringify({
            taskId: updated.id,
            state: updated.state,
            ...(updated.settledAt !== undefined
              ? { settledAt: new Date(updated.settledAt).toISOString() }
              : {}),
          }),
        );
      } catch (err) {
        return mapRpcError(err);
      }
    },
  };

  return [taskSpawnTool, taskListTool, taskHandoffTool, taskSettleTool].map(
    (tool) => featureTool(tool, "projects", isFeatureEnabled),
  );
}

export { createProjectTools as createTaskTools };

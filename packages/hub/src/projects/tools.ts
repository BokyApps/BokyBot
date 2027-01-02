import {
  type ApprovalMode,
  type Bot,
  BotId,
  defineTool,
  ErrorCode,
  MAX_COORDINATOR_CHECKINS,
  MAX_TASK_CHECKINS,
  RpcError,
  TASK_CHECKIN_DEFAULT_SECONDS,
  TASK_CHECKIN_MAX_SECONDS,
  TASK_CHECKIN_MIN_SECONDS,
  TASK_NOTE_MAX,
  TASK_PROMPT_MAX,
  TASK_TITLE_MAX,
  type TaskAuthor,
  TaskCheckinWatchInput,
  TaskId,
  TaskLane,
  TaskOutcome,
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
  type HubToolContext,
  type HubToolResult,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import { formatTaskListLine, MAX_INSPECT_TRACE_LIMIT } from "./inspect.ts";
import { effectiveTaskLane } from "./queue.ts";
import type { CancelTaskResult, TaskService } from "./service.ts";
import { isReadOnlyWatchProbeCommand } from "./watch.ts";

const OUTPUT_MAX = 16_000;
const DEFAULT_TASK_LIST_SETTLED_LIMIT = 50;
const MAX_TASK_LIST_LIMIT = 200;

export interface TaskToolsOptions {
  service: TaskService;
  isOwner: (userId: UserId) => boolean;
  isFeatureEnabled: () => boolean;
  /** Optional lookup for effective approval mode on a target watch device. */
  watchDeviceApprovalMode?: (
    userId: UserId,
    bot: Bot,
    deviceRef: string,
  ) => ApprovalMode | null;
}
export type ProjectToolsOptions = TaskToolsOptions;

function mapRpcError(err: unknown): HubToolResult {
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
  if (!trimmed) return { ok: false, error: "Bot reference cannot be empty" };
  if (BotId.safeParse(trimmed).success) {
    const byId = bots.find((b) => b.id === trimmed);
    return byId
      ? { ok: true, bot: byId }
      : { ok: false, error: `Unknown or archived bot: ${trimmed}` };
  }
  const lower = trimmed.toLowerCase();
  const matches = bots.filter((b) => b.name.trim().toLowerCase() === lower);
  if (matches.length === 1 && matches[0]) return { ok: true, bot: matches[0] };
  return matches.length > 1
    ? {
        ok: false,
        error: `Multiple bots named "${trimmed}"; pass bot id (${matches.map((b) => b.id).join(", ")})`,
      }
    : { ok: false, error: `No active bot found matching "${trimmed}"` };
}

const okJson = (value: unknown): HubToolResult => ({
  status: "ok",
  ...clipOutput(JSON.stringify(value), OUTPUT_MAX),
});
const okText = (text: string): HubToolResult => ({
  status: "ok",
  ...clipOutput(text, OUTPUT_MAX),
});
const parseTaintSources = (raw?: readonly string[]): TrustSource[] =>
  (raw ?? []).flatMap((s) => {
    const r = TrustSource.safeParse(s);
    return r.success ? [r.data] : [];
  });
const taskStateOutput = ({ task, ...counts }: CancelTaskResult) =>
  okJson({
    taskId: task.id,
    state: task.state,
    ...(task.outcome !== undefined ? { outcome: task.outcome } : {}),
    ...(task.state === "settled" ? counts : {}),
    ...(task.settledAt !== undefined
      ? { settledAt: new Date(task.settledAt).toISOString() }
      : {}),
  });

export const taskSpawnDef = defineTool({
  name: "task_spawn",
  description:
    "REQUIRED for work taking longer than ~10s (audits, troubleshooting, cleanups, research, multi-file edits, builds): spawn a background task thread ({ title, prompt, bot?, scheduledAt?, lane?, brain?, model?, reasoning? }). Optional lane ('quick' | 'normal' | 'long', auto-detected if omitted) prioritizes quick wins in the Hub-wide queue; overflow tasks queue automatically instead of failing. Optional brain/model/reasoning override runs only this task on another configured model or effort level (for example model: 'helium', reasoning: 'low' for fast GUI/routine tasks, or brain: 'openrouter', model: 'deepseek/deepseek-r1') without changing the bot's default settings or permissions. Reply briefly with your plan — no task ID.",
  params: z.object({
    title: z.string().min(1).max(TASK_TITLE_MAX),
    prompt: z.string().min(1).max(TASK_PROMPT_MAX),
    bot: z.string().min(1).max(200).optional(),
    scheduledAt: z.string().min(1).max(64).optional(),
    lane: TaskLane.optional(),
    brain: z.string().min(1).max(200).optional(),
    model: z.string().min(1).max(200).optional(),
    reasoning: z.string().min(1).max(32).optional(),
  }),
  targetable: false,
  risk: "write",
});

export const taskBrainsDef = defineTool({
  name: "task_brains",
  description:
    "List the configured, enabled brains, chat models, and supported reasoning levels available for task_spawn overrides (labels and model IDs only, never secrets).",
  params: z.object({
    bot: z.string().min(1).max(200).optional(),
  }),
  targetable: false,
  risk: "read",
});

export const taskListDef = defineTool({
  name: "task_list",
  description:
    "List your owner's background tasks with live state (running, queued, waiting_approval, waiting_person, stalled, checkin, scheduled, failed, idle, settled), idle duration, and active blockers. Optionally filter by state or bot, or pass limit (1–200, default 50 for settled history; working tasks are always included in full).",
  params: z.object({
    state: TaskState.optional(),
    bot: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(MAX_TASK_LIST_LIMIT).optional(),
  }),
  targetable: false,
  risk: "read",
});

export const taskInspectDef = defineTool({
  name: "task_inspect",
  description:
    "Inspect a background task's exact live state, idle duration since last step, active pending approvals or user prompts (plain-English summaries, never raw secrets), recent trace steps, and latest message.",
  params: z.object({
    taskId: TaskId.optional(),
    traceLimit: z.number().int().min(1).max(MAX_INSPECT_TRACE_LIMIT).optional(),
  }),
  targetable: false,
  risk: "read",
});

export const taskSteerDef = defineTool({
  name: "task_steer",
  description:
    "Send a follow-up or steering message to a background task (running, paused, idle, failed, or waiting on check-in). Set restart: true to stop a stalled or stuck run and restart it cleanly with your message.",
  params: z.object({
    taskId: TaskId,
    message: z.string().min(1).max(TASK_NOTE_MAX),
    restart: z.boolean().optional(),
  }),
  targetable: false,
  risk: "write",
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
    "Settle a background task (default, state: 'settled') to stop runs/approvals/check-ins, or reopen/keep it open (state: 'working'). Set outcome: 'not_completed' when you cannot finish the task due to a blocker, missing tool/permission, refusal, or unsupported environment so it is delivered as 'Task could not be completed:' instead of 'Task completed:'. After merging multi-worker branches, a real cross-slice import/typecheck/build/test pass must succeed before settling (pass skipIntegrationCheck: true only for documented non-code exceptions). Coding tasks are also checked deterministically for flattened mega-lines and crammed multi-statement lines before settling (pass skipReadabilityCheck: true only for documented generated/fixture exceptions). Omit taskId inside a task thread.",
  params: z.object({
    taskId: TaskId.optional(),
    state: TaskState.optional(),
    outcome: TaskOutcome.optional(),
    skipIntegrationCheck: z.boolean().optional(),
    skipReadabilityCheck: z.boolean().optional(),
  }),
  targetable: false,
  risk: "write",
});

export const taskCancelDef = defineTool({
  name: "task_cancel",
  description:
    "Stop a running, queued, approval-paused or scheduled background task and mark it settled.",
  params: z.object({ taskId: TaskId }),
  targetable: false,
  risk: "write",
});

export const taskCheckinDef = defineTool({
  name: "task_checkin",
  description:
    'Schedule a durable Hub check-in for a background task (default 300s) when waiting on child tasks or a long detached job. Omit taskId inside a task thread. Pass `watch: { kind: "tasks", taskIds: [...], mode?: "all_settled" | "any_settled" }` when waiting on child BokyBot tasks so the Hub wakes you instantaneously via lifecycle events at 0 tokens (and immediately if any child fails, stalls, or needs approval). Pass `watch` (`t3_thread` or `command`) when waiting on a T3 Code thread, build, deploy, or background job so the Hub polls in pure code at 0 tokens, auto-nudges unchanged tails after 10 min, and only wakes on completion, error, input needed, exhausted nudges, or max-wait expiry.',
  params: z.object({
    taskId: TaskId.optional(),
    delaySeconds: z
      .number()
      .int()
      .min(TASK_CHECKIN_MIN_SECONDS)
      .max(TASK_CHECKIN_MAX_SECONDS)
      .optional(),
    note: z.string().min(1).max(TASK_NOTE_MAX).optional(),
    watch: TaskCheckinWatchInput.optional(),
  }),
  targetable: false,
  risk: "write",
});

export function createProjectTools(options: TaskToolsOptions): HubTool[] {
  const { service, isOwner, isFeatureEnabled } = options;
  const offered = (userId: UserId, bot?: Bot) =>
    isOwner(userId) && (!bot || bot.userId === userId);
  const runTool = async <S extends z.ZodType>(
    name: string,
    schema: S,
    rawArgs: Record<string, unknown>,
    ctx: HubToolContext,
    write: boolean,
    fn: (
      args: z.infer<S>,
      actor: TaskAuthor,
    ) => Promise<HubToolResult> | HubToolResult,
  ): Promise<HubToolResult> => {
    if (!offered(ctx.userId, ctx.bot)) {
      return toolError("forbidden", "Tasks are owner-only");
    }
    if (write && ctx.unattended) {
      return toolError(
        "refused_unattended",
        `${name} cannot run from an unattended run`,
      );
    }
    const parsed = schema.safeParse(rawArgs);
    if (!parsed.success) {
      return toolError("invalid_params", `Invalid ${name} parameters`);
    }
    try {
      return await fn(parsed.data, { kind: "bot", botId: ctx.bot.id });
    } catch (err) {
      return mapRpcError(err);
    }
  };
  const writeBase = {
    source: "hub",
    taints: false,
    ownProjects: true,
    offeredTo: offered,
  } as const;
  const botSuffix = (raw: unknown) =>
    typeof raw === "string" && raw.trim() !== ""
      ? stripInvisible(raw.trim())
      : "";

  const tools: HubTool[] = [
    {
      ...writeBase,
      def: taskSpawnDef,
      summarize: (a) => {
        const b = botSuffix(a.bot);
        return `Spawn background task${b ? ` for ${b}` : ""}`;
      },
      approvalFor: async (raw, ctx) => {
        if (!offered(ctx.userId, ctx.bot)) return null;
        const parsed = taskSpawnDef.params.safeParse(raw);
        if (!parsed.success) return null;
        const args = parsed.data;
        if (
          args.brain === undefined &&
          args.model === undefined &&
          args.reasoning === undefined
        ) {
          return null;
        }
        const bots = service.listBotsForUser(ctx.userId);
        const callerBot = bots.find((b) => b.id === ctx.bot.id) ?? ctx.bot;
        let targetBot: Bot;
        if (args.bot !== undefined) {
          const res = resolveBotRef(bots, args.bot);
          if (!res.ok) return null;
          targetBot = res.bot;
        } else {
          targetBot = callerBot;
        }
        const evaluated = await service.evaluateBrainOverrideGuardrail(
          ctx.userId,
          targetBot,
          {
            ...(args.brain !== undefined ? { brain: args.brain } : {}),
            ...(args.model !== undefined ? { model: args.model } : {}),
            ...(args.reasoning !== undefined
              ? { reasoning: args.reasoning }
              : {}),
          },
          args.title,
          callerBot,
        );
        if (!evaluated.ok || !evaluated.guardrail) return null;
        if (evaluated.guardrail.action === "require_approval") {
          return {
            alwaysAsk: true,
            summary: evaluated.guardrail.summary,
          };
        }
        return null;
      },
      run: (raw, ctx) =>
        runTool(
          "task_spawn",
          taskSpawnDef.params,
          raw,
          ctx,
          true,
          async (args, actor) => {
            const bots = service.listBotsForUser(ctx.userId);
            const callerBot = bots.find((b) => b.id === ctx.bot.id) ?? ctx.bot;
            let targetBot: Bot;
            if (args.bot !== undefined) {
              const res = resolveBotRef(bots, args.bot);
              if (!res.ok) return toolError("invalid_params", res.error);
              targetBot = res.bot;
            } else {
              targetBot = callerBot;
            }
            let scheduledAt: number | undefined;
            if (args.scheduledAt !== undefined) {
              const ms = Date.parse(args.scheduledAt);
              if (
                !Number.isFinite(ms) ||
                !Timestamp.safeParse(Math.trunc(ms)).success
              ) {
                return toolError(
                  "invalid_params",
                  "scheduledAt must be a valid ISO timestamp",
                );
              }
              scheduledAt = Math.trunc(ms);
            }
            let resolvedBrainOverride:
              | {
                  brain: NonNullable<
                    import("@bokybot/protocol").Task["brainOverride"]
                  >;
                  displayLabel?: string | undefined;
                }
              | undefined;
            if (
              args.brain !== undefined ||
              args.model !== undefined ||
              args.reasoning !== undefined
            ) {
              const evaluated = await service.evaluateBrainOverrideGuardrail(
                ctx.userId,
                targetBot,
                {
                  ...(args.brain !== undefined ? { brain: args.brain } : {}),
                  ...(args.model !== undefined ? { model: args.model } : {}),
                  ...(args.reasoning !== undefined
                    ? { reasoning: args.reasoning }
                    : {}),
                },
                args.title,
                callerBot,
              );
              if (!evaluated.ok) {
                return toolError("invalid_params", evaluated.error);
              }
              if (
                evaluated.guardrail?.action === "require_approval" &&
                ctx.approvedByUser !== true
              ) {
                return toolError(
                  "approval_required",
                  `Approval required before spawning this task: ${evaluated.guardrail.summary}`,
                );
              }
              if (evaluated.brain) {
                resolvedBrainOverride = {
                  brain: evaluated.brain,
                  displayLabel: evaluated.displayLabel,
                };
              }
            }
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
                ...(scheduledAt !== undefined ? { scheduledAt } : {}),
                ...(args.lane !== undefined ? { lane: args.lane } : {}),
                ...(resolvedBrainOverride
                  ? { brainOverride: resolvedBrainOverride.brain }
                  : {}),
              },
              {
                ...(ctx.runId ? { sourceRunId: ctx.runId } : {}),
                ...(ctx.originDeviceId
                  ? { originDeviceId: ctx.originDeviceId }
                  : {}),
                ...(ctx.tainted
                  ? {
                      tainted: true,
                      taintSources: parseTaintSources(ctx.taintSources),
                    }
                  : {}),
              },
            );
            const queued = task.queuedAt !== undefined;
            const brainLabel = task.brainOverride
              ? (resolvedBrainOverride?.displayLabel ??
                service.formatBrainLabel(ctx.userId, task.brainOverride))
              : undefined;
            return okJson({
              taskId: task.id,
              conversationId: task.conversationId,
              botId: task.botId,
              botName: stripInvisible(targetBot.name),
              title: stripInvisible(task.title),
              state: task.state,
              lane: effectiveTaskLane(task),
              ...(brainLabel ? { brainOverride: brainLabel } : {}),
              ...(task.scheduledAt !== undefined
                ? { scheduledAt: new Date(task.scheduledAt).toISOString() }
                : {}),
              mode: service.canSwarmWithOverride(targetBot, task.brainOverride)
                ? "swarm"
                : "single",
              started: task.lastRunId !== undefined && !queued,
              queued,
              ...(task.queuePosition !== undefined
                ? { queuePosition: task.queuePosition }
                : {}),
            });
          },
        ),
    },
    {
      def: taskBrainsDef,
      source: "memory",
      offeredTo: offered,
      run: (raw, ctx) =>
        runTool(
          "task_brains",
          taskBrainsDef.params,
          raw,
          ctx,
          false,
          async (args) => {
            const bots = service.listBotsForUser(ctx.userId);
            let targetBot: Bot;
            if (args.bot !== undefined) {
              const res = resolveBotRef(bots, args.bot);
              if (!res.ok) return toolError("invalid_params", res.error);
              targetBot = res.bot;
            } else {
              targetBot = bots.find((b) => b.id === ctx.bot.id) ?? ctx.bot;
            }
            return okJson(await service.listTaskBrains(ctx.userId, targetBot));
          },
        ),
    },
    {
      def: taskListDef,
      source: "memory",
      offeredTo: offered,
      run: (raw, ctx) =>
        runTool(
          "task_list",
          taskListDef.params,
          raw,
          ctx,
          false,
          (args, actor) => {
            const bots = service.listBotsForUser(ctx.userId);
            const botNames = new Map(bots.map((b) => [b.id, b.name]));
            let botId: BotId | undefined;
            if (args.bot !== undefined) {
              const res = resolveBotRef(bots, args.bot);
              if (!res.ok) return toolError("invalid_params", res.error);
              botId = res.bot.id;
            }
            const items = service.listTaskSummaries(ctx.userId, actor, {
              ...(args.state !== undefined ? { state: args.state } : {}),
              ...(botId !== undefined ? { botId } : {}),
            });
            if (items.length === 0) return okText("No tasks found.");
            const settledLimit = args.limit ?? DEFAULT_TASK_LIST_SETTLED_LIMIT;
            let visibleItems = items;
            let omittedSettled = 0;
            if (args.state === "working") {
              if (args.limit !== undefined && items.length > args.limit) {
                visibleItems = items.slice(0, args.limit);
              }
            } else if (args.state === "settled") {
              if (items.length > settledLimit) {
                visibleItems = items.slice(0, settledLimit);
                omittedSettled = items.length - settledLimit;
              }
            } else {
              const working = items.filter((i) => i.task.state === "working");
              const settled = items.filter((i) => i.task.state !== "working");
              if (settled.length > settledLimit) {
                visibleItems = [...working, ...settled.slice(0, settledLimit)];
                omittedSettled = settled.length - settledLimit;
              }
            }
            const lines = visibleItems.map(({ task, summary }) =>
              formatTaskListLine(task, summary, botNames),
            );
            if (omittedSettled > 0) {
              lines.push(
                `… and ${omittedSettled} older settled task${omittedSettled === 1 ? "" : "s"} (pass state: "settled" with limit up to ${MAX_TASK_LIST_LIMIT} to view more).`,
              );
            }
            return okText(lines.join("\n"));
          },
        ),
    },
    {
      def: taskInspectDef,
      source: "memory",
      offeredTo: offered,
      run: (raw, ctx) =>
        runTool(
          "task_inspect",
          taskInspectDef.params,
          raw,
          ctx,
          false,
          (args, actor) => {
            const taskId =
              args.taskId ??
              (ctx.conversationId
                ? service.getByConversation(ctx.userId, ctx.conversationId)?.id
                : undefined);
            if (!taskId) {
              return toolError(
                "invalid_params",
                "taskId is required outside a background task thread",
              );
            }
            const inspection = service.inspectTask(ctx.userId, actor, taskId, {
              ...(args.traceLimit !== undefined
                ? { traceLimit: args.traceLimit }
                : {}),
            });
            return okJson(inspection);
          },
        ),
    },
    {
      ...writeBase,
      def: taskSteerDef,
      summarize: (a) => {
        const id = typeof a.taskId === "string" ? ` ${a.taskId}` : "";
        return a.restart === true
          ? `Restart background task${id}`
          : `Steer background task${id}`;
      },
      run: (raw, ctx) =>
        runTool(
          "task_steer",
          taskSteerDef.params,
          raw,
          ctx,
          true,
          async (args, actor) => {
            const res = await service.steerTask(
              ctx.userId,
              actor,
              {
                taskId: args.taskId,
                message: args.message,
                ...(args.restart !== undefined
                  ? { restart: args.restart }
                  : {}),
              },
              {
                ...(ctx.conversationId
                  ? { conversationId: ctx.conversationId }
                  : {}),
                ...(ctx.runId ? { runId: ctx.runId } : {}),
                ...(ctx.originDeviceId
                  ? { originDeviceId: ctx.originDeviceId }
                  : {}),
                ...(ctx.tainted
                  ? {
                      tainted: true,
                      taintSources: parseTaintSources(ctx.taintSources),
                    }
                  : {}),
              },
            );
            return okJson({
              taskId: res.task.id,
              conversationId: res.task.conversationId,
              state: res.task.state,
              runId: res.runId,
              delivery: res.delivery,
              ...(args.restart === true
                ? {
                    cancelledRun: res.cancelledRun,
                    cancelledApprovals: res.cancelledApprovals,
                    cancelledCheckins: res.cancelledCheckins,
                  }
                : {}),
            });
          },
        ),
    },
    {
      ...writeBase,
      def: taskCheckinDef,
      summarize: (a) => {
        const sec =
          typeof a.delaySeconds === "number" && Number.isFinite(a.delaySeconds)
            ? `${Math.round(a.delaySeconds)}s`
            : `${TASK_CHECKIN_DEFAULT_SECONDS}s`;
        const w =
          a.watch && typeof a.watch === "object"
            ? (a.watch as Record<string, unknown>)
            : null;
        if (w?.kind === "tasks") {
          const count = Array.isArray(w.taskIds) ? w.taskIds.length : 0;
          const mode = w.mode === "any_settled" ? "any" : "all";
          return `Watch ${count} child task${count === 1 ? "" : "s"} (${mode} settled, 0-token event wait)`;
        }
        if (w?.kind === "t3_thread") {
          return `Watch T3 thread (${sec} 0-token poll)`;
        }
        if (w?.kind === "command") {
          return `Watch device command (${sec} 0-token poll)`;
        }
        return `Schedule check-in (${sec})`;
      },
      approvalFor: (raw, ctx) => {
        if (!offered(ctx.userId, ctx.bot)) return null;
        const parsed = taskCheckinDef.params.safeParse(raw);
        if (!parsed.success || !parsed.data.watch) return null;
        const watch = parsed.data.watch;
        if (watch.kind === "tasks") return null;
        const devLabel = stripInvisible(watch.device);
        const maxWaitMin = Math.round((watch.maxWaitSeconds ?? 3600) / 60);
        const clipCmd = (c: string) => {
          const clean = stripInvisible(c).replace(/\s+/g, " ").trim();
          return clean.length > 100 ? `${clean.slice(0, 100)}…` : clean;
        };
        const mode = options.watchDeviceApprovalMode?.(
          ctx.userId,
          ctx.bot,
          watch.device,
        );
        if (watch.kind === "command") {
          if (!isReadOnlyWatchProbeCommand(watch.command)) {
            return {
              alwaysAsk: true,
              summary: `Run recurring watch command on ${devLabel} (up to ${maxWaitMin}m): ${clipCmd(watch.command)}`,
            };
          }
          if (watch.nudge?.kind === "command") {
            return {
              alwaysAsk: true,
              summary: `Run watch on ${devLabel} with shell nudge (up to ${maxWaitMin}m): ${clipCmd(watch.nudge.command)}`,
            };
          }
        }
        if (ctx.tainted || mode === "paranoid") {
          return {
            alwaysAsk: true,
            summary:
              watch.kind === "t3_thread"
                ? `Watch T3 thread ${watch.threadId} on ${devLabel} (up to ${maxWaitMin}m)`
                : `Watch read-only command on ${devLabel} (up to ${maxWaitMin}m): ${clipCmd(watch.command)}`,
          };
        }
        return null;
      },
      run: (raw, ctx) =>
        runTool(
          "task_checkin",
          taskCheckinDef.params,
          raw,
          ctx,
          true,
          (args, actor) => {
            const taskId =
              args.taskId ??
              (ctx.conversationId
                ? service.getByConversation(ctx.userId, ctx.conversationId)?.id
                : undefined);
            if (!taskId) {
              return toolError(
                "invalid_params",
                "taskId is required outside a background task thread",
              );
            }
            const delaySeconds =
              args.delaySeconds ?? TASK_CHECKIN_DEFAULT_SECONDS;
            const updated = service.scheduleCheckin(ctx.userId, actor, {
              taskId,
              delayMs: delaySeconds * 1000,
              ...(args.note !== undefined ? { note: args.note } : {}),
              ...(args.watch !== undefined ? { watch: args.watch } : {}),
              ...(ctx.tainted
                ? {
                    tainted: true,
                    taintSources: parseTaintSources(ctx.taintSources),
                  }
                : {}),
            });
            const maxCheckins =
              service.maxCheckinsFor?.(updated) ??
              (updated.checkinWatch !== undefined
                ? MAX_COORDINATOR_CHECKINS
                : MAX_TASK_CHECKINS);
            return okJson({
              taskId: updated.id,
              ...(updated.checkinAt !== undefined
                ? { checkinAt: new Date(updated.checkinAt).toISOString() }
                : {}),
              delaySeconds,
              ...(updated.checkinWatch !== undefined
                ? {
                    watch:
                      updated.checkinWatch.spec.kind === "tasks"
                        ? {
                            kind: "tasks" as const,
                            taskIds: updated.checkinWatch.spec.taskIds,
                            mode:
                              updated.checkinWatch.spec.mode ?? "all_settled",
                            maxWaitAt: new Date(
                              updated.checkinWatch.maxWaitAt,
                            ).toISOString(),
                          }
                        : {
                            kind: updated.checkinWatch.spec.kind,
                            deviceId: updated.checkinWatch.spec.deviceId,
                            maxWaitAt: new Date(
                              updated.checkinWatch.maxWaitAt,
                            ).toISOString(),
                          },
                  }
                : {}),
              remainingCheckins: Math.max(
                0,
                maxCheckins - (updated.checkinCount ?? 0),
              ),
              maxCheckins,
            });
          },
        ),
    },
    {
      ...writeBase,
      def: taskHandoffDef,
      summarize: (a) => {
        const id = typeof a.taskId === "string" ? ` ${a.taskId}` : "";
        const b = botSuffix(a.bot);
        return `Hand off task${id}${b ? ` to ${b}` : ""}`;
      },
      run: (raw, ctx) =>
        runTool(
          "task_handoff",
          taskHandoffDef.params,
          raw,
          ctx,
          true,
          async (args, actor) => {
            const existing = service.getTask(ctx.userId, actor, args.taskId);
            const res = resolveBotRef(
              service.listBotsForUser(ctx.userId),
              args.bot,
            );
            if (!res.ok) return toolError("invalid_params", res.error);
            const inTaskConversation =
              ctx.conversationId !== undefined &&
              ctx.conversationId === existing.conversationId;
            const updated = await service.handoffTask(
              ctx.userId,
              actor,
              {
                taskId: existing.id,
                botId: res.bot.id,
                ...(args.note !== undefined ? { note: args.note } : {}),
              },
              {
                inTaskConversation,
                ...(ctx.runId ? { runId: ctx.runId } : {}),
                ...(ctx.originDeviceId
                  ? { originDeviceId: ctx.originDeviceId }
                  : {}),
                ...(ctx.tainted
                  ? {
                      tainted: true,
                      taintSources: parseTaintSources(ctx.taintSources),
                    }
                  : {}),
              },
            );
            return okJson({
              taskId: updated.id,
              conversationId: updated.conversationId,
              botId: updated.botId,
              botName: stripInvisible(res.bot.name),
              state: updated.state,
              deferred: inTaskConversation,
            });
          },
        ),
    },
    {
      ...writeBase,
      def: taskSettleDef,
      summarize: (a) => {
        const id = typeof a.taskId === "string" ? ` ${a.taskId}` : "";
        if (a.outcome === "not_completed") {
          return `Mark task${id} not completed`;
        }
        return `Mark task${id} ${typeof a.state === "string" ? a.state : "settled"}`;
      },
      run: (raw, ctx) =>
        runTool(
          "task_settle",
          taskSettleDef.params,
          raw,
          ctx,
          true,
          (args, actor) => {
            const taskId =
              args.taskId ??
              (ctx.conversationId
                ? service.getByConversation(ctx.userId, ctx.conversationId)?.id
                : undefined);
            if (!taskId) {
              return toolError(
                "invalid_params",
                "taskId is required outside a background task thread",
              );
            }
            return taskStateOutput(
              service.updateTaskWithResult(
                ctx.userId,
                actor,
                {
                  taskId,
                  state: args.state ?? "settled",
                  ...(args.outcome !== undefined
                    ? { outcome: args.outcome }
                    : {}),
                  ...(args.skipIntegrationCheck === true
                    ? { skipIntegrationCheck: true }
                    : {}),
                  ...(args.skipReadabilityCheck === true
                    ? { skipReadabilityCheck: true }
                    : {}),
                },
                ctx.runId && ctx.conversationId
                  ? { runId: ctx.runId, conversationId: ctx.conversationId }
                  : undefined,
              ),
            );
          },
        ),
    },
    {
      ...writeBase,
      def: taskCancelDef,
      summarize: (a) =>
        typeof a.taskId === "string"
          ? `Cancel task ${a.taskId}`
          : "Cancel task",
      run: (raw, ctx) =>
        runTool(
          "task_cancel",
          taskCancelDef.params,
          raw,
          ctx,
          true,
          (args, actor) =>
            taskStateOutput(service.cancelTask(ctx.userId, actor, args.taskId)),
        ),
    },
  ];
  return tools.map((tool) => featureTool(tool, "projects", isFeatureEnabled));
}

export { createProjectTools as createTaskTools };

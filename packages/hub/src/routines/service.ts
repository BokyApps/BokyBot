/**
 * Routines scheduler & tool (H-30/SEC-33): cron-scheduled prompts running unattended with
 * frozen tool sets, batched scheduler tick, kill switch on pause/delete, and G4 taint refusal.
 */
import {
  type BotId,
  type ClientToHub,
  type ConversationId,
  defineTool,
  ErrorCode,
  LIMITS,
  newId,
  ROUTINE_MAX_PER_USER,
  type Routine,
  RoutineFields,
  RoutineId,
  type RoutineRunStatus,
  RpcError,
  type Run,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { AgentLoop } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";
import type { Emit, EventStream } from "../stream/event-stream.ts";
import {
  type HubTool,
  hasOutsideTaint,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import { isTimeZone, nextRun, parseCron, shortestGap } from "./cron.ts";
import { type RoutinesRepo, routinesRepo } from "./repo.ts";

export const ROUTINE_TICK_MS = 30_000;
export const ROUTINE_MIN_GAP_MS = 5 * 60_000;
export const ROUTINE_MISSED_AFTER_MS = 10 * 60_000;
export const ROUTINE_BUSY_RETRY_BASE_MS = 30_000;
export const ROUTINE_BUSY_RETRY_MAX_MS = 2 * 60_000;

export interface RoutineServiceOptions {
  storage: Pick<Storage, "db" | "bots" | "conversations" | "runs" | "users">;
  stream: Pick<EventStream, "commit">;
  send: AgentLoop["send"];
  cancel: (userId: UserId, runId: RunId) => boolean;
  onResult?: (userId: UserId, routine: Routine, run: Run) => void;
  logger: Logger;
  now?: () => number;
  active?: () => boolean;
}

export interface RoutineService {
  readonly repo: RoutinesRepo;
  readonly handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
  readonly tool: HubTool;
  deleteForBot(botId: BotId): number;
  tick(): void;
  stop(): void;
  start(): void;
  close(): Promise<void>;
}

const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
const invalid = (m: string) => new RpcError(ErrorCode.InvalidParams, m);
const clip = (t: string, max: number) =>
  t.length <= max ? t : `${t.slice(0, max - 1)}…`;

export function checkSchedule(cron: string, timezone: string, at: number) {
  if (!isTimeZone(timezone)) throw invalid("timezone: unknown timezone");
  const parsed = parseCron(cron);
  if (!parsed.ok) throw invalid(parsed.error);
  const next = nextRun(parsed.schedule, timezone, at);
  if (next === null) throw invalid("cron: never runs");
  if (shortestGap(parsed.schedule, timezone, at) < ROUTINE_MIN_GAP_MS) {
    throw invalid("cron: runs more often than every 5 minutes");
  }
  return next;
}

type Change = Partial<
  Pick<Routine, "title" | "prompt" | "cron" | "timezone" | "enabled">
>;
const changeFrom = (p: { [K in keyof Change]?: Change[K] | undefined }) => {
  const c: Change = {};
  for (const k of ["title", "prompt", "cron", "timezone", "enabled"] as const) {
    if (p[k] !== undefined) Object.assign(c, { [k]: p[k] });
  }
  return c;
};

export function createRoutines(options: RoutineServiceOptions): RoutineService {
  const { storage, stream, logger } = options;
  const now = options.now ?? Date.now;
  const repo = routinesRepo(storage.db, now);
  const pending = new Set<Promise<void>>();
  const running = new Map<RoutineId, RunId>();
  const firing = new Set<RoutineId>();
  const killed = new Set<RoutineId>();
  const busyRetries = new Map<
    RoutineId,
    { dueAt: number; attempts: number; cronNextAt: number | null }
  >();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  const track = (p: Promise<void>) => {
    pending.add(p);
    void p.finally(() => pending.delete(p));
    return p;
  };
  const stopRun = (userId: UserId, id: RoutineId): void => {
    const runId = running.get(id);
    if (runId !== undefined) options.cancel(userId, runId);
    else if (firing.has(id)) killed.add(id);
  };

  function create(
    userId: UserId,
    fields: RoutineFields,
    createdInRunId?: RunId,
    deliverTo: "routine_chat" | "main_chat" = "routine_chat",
  ): Routine {
    if (repo.count(userId) >= ROUTINE_MAX_PER_USER) {
      throw new RpcError(
        ErrorCode.Conflict,
        `at most ${ROUTINE_MAX_PER_USER} routines`,
      );
    }
    const bot = storage.bots.getVisible(userId, fields.botId);
    if (!bot) throw notFound();
    let conversationId: ConversationId | undefined;
    if (fields.conversationId !== undefined) {
      const conv = storage.conversations.get(userId, fields.conversationId);
      if (!conv) throw notFound();
      if (conv.botId !== bot.id) {
        throw invalid("conversationId: that conversation is with another bot");
      }
      conversationId = conv.id;
    }
    const at = now();
    const enabled = fields.enabled ?? true;
    const next = checkSchedule(fields.cron, fields.timezone, at);
    return stream.commit((emit: Emit) => {
      if (conversationId === undefined) {
        if (deliverTo === "main_chat") {
          const existing = storage.conversations.main(userId, bot.id);
          if (existing) conversationId = existing.id;
          else {
            const minted = newId("conversation");
            const main = storage.conversations.getOrCreateMain(userId, {
              id: minted,
              botId: bot.id,
              title: bot.name,
              at,
            });
            if (main.id === minted) {
              emit(userId, {
                type: "conversation.created",
                data: { conversation: main },
              });
            }
            conversationId = main.id;
          }
        } else {
          const conv = storage.conversations.create(userId, {
            id: newId("conversation"),
            botId: bot.id,
            title: clip(`Routine: ${fields.title}`, LIMITS.name),
            createdAt: at,
            updatedAt: at,
          });
          emit(userId, {
            type: "conversation.created",
            data: { conversation: conv },
          });
          conversationId = conv.id;
        }
      }
      return repo.create(userId, {
        id: newId("routine"),
        botId: bot.id,
        conversationId,
        title: fields.title,
        prompt: fields.prompt,
        cron: fields.cron,
        timezone: fields.timezone,
        enabled,
        ...(enabled ? { nextRunAt: next } : {}),
        ...(createdInRunId ? { createdInRunId } : {}),
        tools: [...bot.tools],
        createdAt: at,
      });
    });
  }

  function update(userId: UserId, id: RoutineId, change: Change): Routine {
    const cur = repo.get(userId, id);
    if (!cur) throw notFound();
    const cron = change.cron ?? cur.cron;
    const timezone = change.timezone ?? cur.timezone;
    const enabled = change.enabled ?? cur.enabled;
    const next = checkSchedule(cron, timezone, now());
    const updated = repo.update(userId, id, {
      ...(change.title !== undefined ? { title: change.title } : {}),
      ...(change.prompt !== undefined ? { prompt: change.prompt } : {}),
      cron,
      timezone,
      enabled,
      nextRunAt: enabled ? next : null,
    });
    if (!updated) throw notFound();
    busyRetries.delete(id);
    if (cur.enabled && !enabled) stopRun(userId, id);
    return updated;
  }

  function remove(userId: UserId, id: RoutineId): boolean {
    const deleted = repo.delete(userId, id);
    if (deleted) {
      busyRetries.delete(id);
      stopRun(userId, id);
    }
    return deleted;
  }

  function removeForBot(botId: BotId): number {
    const rows = storage.db
      .query<{ id: string; user_id: string }, [string]>(
        "SELECT id, user_id FROM routines WHERE bot_id = ?",
      )
      .all(botId);
    let gone = 0;
    for (const row of rows) {
      if (!repo.delete(row.user_id as UserId, row.id as RoutineId)) continue;
      busyRetries.delete(row.id as RoutineId);
      stopRun(row.user_id as UserId, row.id as RoutineId);
      gone++;
    }
    return gone;
  }

  const sendRoutine = (routine: Routine) =>
    options.send(
      routine.userId,
      { conversationId: routine.conversationId, text: routine.prompt },
      {
        routineId: routine.id,
        ...(routine.tools ? { tools: routine.tools } : {}),
      },
    );

  function observeSentRun(
    routine: Routine,
    sent: Awaited<ReturnType<AgentLoop["send"]>>,
    at: number,
  ): Promise<void> {
    const { userId } = routine;
    running.set(routine.id, sent.runId);
    if (killed.delete(routine.id)) options.cancel(userId, sent.runId);
    repo.update(userId, routine.id, {
      lastRunAt: at,
      lastRunId: sent.runId,
      lastStatus: null,
    });
    return track(
      (async () => {
        try {
          const run = await sent.done;
          const status: RoutineRunStatus =
            run.status === "succeeded" || run.status === "cancelled"
              ? run.status
              : "failed";
          repo.recordResult(userId, routine.id, run.id, status);
          try {
            options.onResult?.(
              userId,
              repo.get(userId, routine.id) ?? routine,
              run,
            );
          } catch (e) {
            logger.warn("a routine result listener failed", {
              routineId: routine.id,
              error: e instanceof Error ? e.name : "unknown",
            });
          }
        } catch {
          repo.recordResult(userId, routine.id, sent.runId, "failed");
        } finally {
          if (running.get(routine.id) === sent.runId)
            running.delete(routine.id);
          firing.delete(routine.id);
          killed.delete(routine.id);
        }
      })(),
    );
  }

  async function runNow(
    userId: UserId,
    id: RoutineId,
  ): Promise<{ runId: RunId; conversationId: ConversationId }> {
    const routine = repo.get(userId, id);
    if (!routine) throw notFound();
    const user = storage.users.get(userId);
    if (!user || user.disabled) {
      throw new RpcError(ErrorCode.Forbidden, "account is disabled");
    }
    if (firing.has(routine.id) || running.has(routine.id)) {
      throw new RpcError(ErrorCode.Conflict, "routine is already running");
    }
    firing.add(routine.id);
    try {
      const sent = await sendRoutine(routine);
      observeSentRun(routine, sent, now());
      return { runId: sent.runId, conversationId: sent.conversationId };
    } catch (e) {
      firing.delete(routine.id);
      killed.delete(routine.id);
      throw e;
    }
  }

  async function fire(
    routine: Routine,
    at: number,
    meta: { dueAt: number; attempts: number; cronNextAt: number | null },
  ): Promise<void> {
    const { userId } = routine;
    firing.add(routine.id);
    try {
      const sent = await sendRoutine(routine);
      busyRetries.delete(routine.id);
      await observeSentRun(routine, sent, at);
    } catch (e) {
      firing.delete(routine.id);
      killed.delete(routine.id);
      const busy =
        e instanceof RpcError &&
        (e.code === ErrorCode.Conflict || e.code === ErrorCode.RateLimited);
      if (busy) {
        const delayMs = Math.min(
          ROUTINE_BUSY_RETRY_BASE_MS * 2 ** meta.attempts,
          ROUTINE_BUSY_RETRY_MAX_MS,
        );
        const retryAt = now() + delayMs;
        const canRetry =
          !closed &&
          retryAt - meta.dueAt <= ROUTINE_MISSED_AFTER_MS &&
          (meta.cronNextAt === null || retryAt < meta.cronNextAt);
        if (canRetry && repo.get(userId, routine.id)?.enabled) {
          busyRetries.set(routine.id, {
            dueAt: meta.dueAt,
            attempts: meta.attempts + 1,
            cronNextAt: meta.cronNextAt,
          });
          repo.update(userId, routine.id, {
            lastRunAt: at,
            lastRunId: null,
            lastStatus: "skipped",
            nextRunAt: retryAt,
          });
          return;
        }
      }
      busyRetries.delete(routine.id);
      repo.update(userId, routine.id, {
        lastRunAt: at,
        lastRunId: null,
        lastStatus: busy ? "skipped" : "failed",
      });
      if (!busy) {
        logger.warn("a routine couldn't start", {
          routineId: routine.id,
          error: e instanceof RpcError ? e.code : "internal",
        });
      }
    }
  }

  function tick(): void {
    if (closed || options.active?.() === false) return;
    const at = now();
    for (const { routine, userActive } of repo.dueBatch(at)) {
      if (firing.has(routine.id)) continue;
      if (!routine.enabled || routine.nextRunAt === undefined) continue;
      const retry = busyRetries.get(routine.id);
      const dueAt = retry?.dueAt ?? routine.nextRunAt;
      const parsed = parseCron(routine.cron);
      const computedNext =
        parsed.ok && isTimeZone(routine.timezone)
          ? nextRun(parsed.schedule, routine.timezone, at)
          : null;
      const next =
        retry && retry.cronNextAt !== null && retry.cronNextAt > at
          ? retry.cronNextAt
          : computedNext;
      const advance = { enabled: next !== null, nextRunAt: next };
      if (at - dueAt > ROUTINE_MISSED_AFTER_MS) {
        busyRetries.delete(routine.id);
        repo.update(routine.userId, routine.id, {
          ...advance,
          lastStatus: retry ? "skipped" : "missed",
        });
        continue;
      }
      if (!userActive) {
        busyRetries.delete(routine.id);
        repo.update(routine.userId, routine.id, {
          ...advance,
          lastStatus: "skipped",
        });
        continue;
      }
      repo.update(routine.userId, routine.id, advance);
      track(
        fire(routine, at, {
          dueAt,
          attempts: retry?.attempts ?? 0,
          cronNextAt: next,
        }).catch((e: unknown) => {
          logger.error("a routine run failed to record", {
            routineId: routine.id,
            error: e instanceof Error ? e.name : "unknown",
          });
        }),
      );
    }
  }

  const ToolArgs = z.object({
    action: z.enum(["create", "list", "update", "delete", "run"]),
    routineId: z.string().max(80).optional(),
    title: z.string().max(LIMITS.name).optional(),
    prompt: z.string().max(4000).optional(),
    cron: z.string().max(100).optional(),
    timezone: z.string().max(64).optional(),
    enabled: z.boolean().optional(),
    deliverTo: z.enum(["routine_chat", "main_chat"]).optional(),
  });

  const toolDef = defineTool({
    name: "routines",
    description:
      'Schedule a prompt to run as you on a 5-field cron schedule (min 5m gap). action "create" needs title, prompt, cron, timezone (optional deliverTo: "routine_chat"|"main_chat"); "list", "update" (by routineId), "delete", "run" (run an existing routine now by routineId). Calling create/update/delete/run after reading files, docs, emails, or web pages is supported and pops up a confirmation card for the user — do not refuse or ask for a separate message. Reply "[[SILENT]]" when nothing needs attention.',
    params: ToolArgs,
    targetable: false,
    risk: "write",
  });

  const cleanLabel = (value: unknown, max = 80): string => {
    if (typeof value !== "string") return "";
    const cleaned = stripInvisible(value).replace(/\s+/g, " ").trim();
    return cleaned ? clip(cleaned, max) : "";
  };

  const cleanPrompt = (value: unknown, max = 1400): string => {
    if (typeof value !== "string") return "";
    const cleaned = stripInvisible(value).trim();
    return cleaned ? clip(cleaned, max) : "";
  };

  const buildSummary = (
    raw: Record<string, unknown>,
    userId: UserId,
    botName?: string,
  ): string => {
    const parsed = ToolArgs.safeParse(raw);
    if (!parsed.success) return "Manage routines";
    const args = parsed.data;
    if (args.action === "list") return "List routines";
    const botLabel = botName ? cleanLabel(botName, 60) : "";
    const forBot = botLabel ? ` for ${botLabel}` : "";
    const lines: string[] = [];
    if (args.action === "create") {
      const title = cleanLabel(args.title) || "untitled";
      const cron = cleanLabel(args.cron, 60);
      const tz =
        cleanLabel(args.timezone, 64) ||
        cleanLabel(repo.lastTimezone(userId), 64);
      const delivery =
        args.deliverTo === "main_chat" ? "Main chat" : "Routine chat";
      lines.push(`Create routine "${title}"${forBot}`);
      const schedule = [cron, tz ? `(${tz})` : ""].filter(Boolean).join(" ");
      if (schedule) lines.push(`Schedule: ${schedule} · ${delivery}`);
      const prompt = cleanPrompt(args.prompt);
      if (prompt) lines.push(`Prompt: ${prompt}`);
      return clip(lines.join("\n"), 1850);
    }
    const id = RoutineId.safeParse(args.routineId);
    const existing = id.success ? repo.get(userId, id.data) : null;
    const label =
      (existing ? cleanLabel(existing.title) : "") ||
      cleanLabel(args.title) ||
      cleanLabel(args.routineId, 40) ||
      "routine";
    const effectiveCron =
      cleanLabel(args.cron, 60) ||
      (existing ? cleanLabel(existing.cron, 60) : "");
    const effectiveTz =
      cleanLabel(args.timezone, 64) ||
      (existing ? cleanLabel(existing.timezone, 64) : "");
    const schedule = [effectiveCron, effectiveTz ? `(${effectiveTz})` : ""]
      .filter(Boolean)
      .join(" ");
    if (args.action === "delete") {
      lines.push(`Delete routine "${label}"${forBot}`);
      if (schedule) lines.push(`Schedule: ${schedule}`);
      return clip(lines.join("\n"), 1850);
    }
    if (args.action === "run") {
      lines.push(`Run routine "${label}"${forBot} now`);
      if (schedule) lines.push(`Schedule: ${schedule}`);
      const prompt = existing ? cleanPrompt(existing.prompt) : "";
      if (prompt) lines.push(`Prompt: ${prompt}`);
      return clip(lines.join("\n"), 1850);
    }
    const statusChange =
      args.enabled === false ? "pause" : args.enabled === true ? "resume" : "";
    lines.push(
      statusChange
        ? `Update routine "${label}"${forBot} (${statusChange})`
        : `Update routine "${label}"${forBot}`,
    );
    if (schedule) lines.push(`Schedule: ${schedule}`);
    const prompt =
      cleanPrompt(args.prompt) ||
      (existing ? cleanPrompt(existing.prompt) : "");
    if (prompt) lines.push(`Prompt: ${prompt}`);
    return clip(lines.join("\n"), 1850);
  };

  const summarize = (raw: Record<string, unknown>, userId: UserId): string =>
    buildSummary(raw, userId);

  const describe = (r: Routine) =>
    JSON.stringify({
      routineId: r.id,
      title: r.title,
      cron: r.cron,
      timezone: r.timezone,
      enabled: r.enabled,
      next:
        r.nextRunAt === undefined
          ? "paused"
          : new Intl.DateTimeFormat("en-GB", {
              timeZone: r.timezone,
              dateStyle: "full",
              timeStyle: "short",
            }).format(r.nextRunAt),
      ...(r.lastStatus ? { last: r.lastStatus } : {}),
    });

  const tool: HubTool = {
    def: toolDef,
    source: "hub",
    riskFor: (args) => (args.action === "list" ? "read" : "write"),
    summarize,
    approvalFor: (raw, ctx) => {
      const parsed = ToolArgs.safeParse(raw);
      if (!parsed.success || parsed.data.action === "list") return null;
      if (ctx.emailRun || ctx.externalApp) {
        return {
          deny: "routines: unattended or external runs can't create, run, or change routines",
          code: "refused_unattended",
        };
      }
      if (ctx.roomRun) {
        return {
          deny: "routines: multi-user room runs can't create, run, or change routines",
          code: "refused_tainted",
        };
      }
      if (ctx.unattended || ctx.fromRoutine) {
        return hasOutsideTaint(ctx)
          ? {
              deny: "routines: a routine's run can't create, run, or change routines",
              code: "refused_unattended",
            }
          : null;
      }
      if (!hasOutsideTaint(ctx)) return null;
      if (ctx.bot.userId !== ctx.userId) {
        return {
          deny: "routines: a shared bot that read outside content can't create, run, or change routines",
          code: "refused_tainted",
        };
      }
      return {
        alwaysAsk: true,
        summary: buildSummary(raw, ctx.userId, ctx.bot.name),
      };
    },
    async run(raw, ctx) {
      const parsed = ToolArgs.safeParse(raw);
      if (!parsed.success) {
        return toolError("invalid_args", "routines: invalid arguments");
      }
      const args = parsed.data;
      const mine = repo.list(ctx.userId).filter((r) => r.botId === ctx.bot.id);
      if (args.action === "list") {
        return {
          status: "ok",
          output:
            mine.length === 0 ? "No routines." : mine.map(describe).join("\n"),
          truncated: false,
        };
      }
      if (
        ctx.unattended ||
        ctx.fromRoutine ||
        ctx.emailRun ||
        ctx.externalApp
      ) {
        return toolError(
          "refused_unattended",
          "routines: a routine's run can't create, run, or change routines",
        );
      }
      if (ctx.roomRun) {
        return toolError(
          "refused_tainted",
          "routines: multi-user room runs can't create, run, or change routines",
        );
      }
      if (ctx.bot.userId !== ctx.userId && hasOutsideTaint(ctx)) {
        return toolError(
          "refused_tainted",
          "routines: a shared bot that read outside content can't create, run, or change routines",
        );
      }
      if (hasOutsideTaint(ctx) && ctx.approvedByUser !== true) {
        return toolError(
          "refused_tainted",
          "routines: this conversation has read outside content, so creating, running, or changing routines requires explicit user approval",
        );
      }
      try {
        if (args.action === "create") {
          const timezone =
            args.timezone ?? repo.lastTimezone(ctx.userId) ?? undefined;
          if (!timezone) {
            return toolError(
              "invalid_args",
              "routines: timezone is required; ask the user which timezone they're in",
            );
          }
          const fields = RoutineFields.safeParse({
            botId: ctx.bot.id,
            title: args.title,
            prompt: args.prompt,
            cron: args.cron,
            timezone,
            ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
          });
          if (!fields.success) {
            const f = fields.error.issues[0]?.path.join(".") ?? "arguments";
            return toolError(
              "invalid_args",
              `routines: ${f} is missing or invalid`,
            );
          }
          const r = create(
            ctx.userId,
            fields.data,
            ctx.runId,
            args.deliverTo ?? "routine_chat",
          );
          return {
            status: "ok",
            output: `Created: ${describe(r)}`,
            truncated: false,
          };
        }
        const id = RoutineId.safeParse(args.routineId);
        const target = id.success
          ? mine.find((r) => r.id === id.data)
          : undefined;
        if (!target) {
          return toolError(
            "not_found",
            "routines: no such routine on this bot",
          );
        }
        if (args.action === "delete") {
          remove(ctx.userId, target.id);
          return { status: "ok", output: "Deleted.", truncated: false };
        }
        if (args.action === "run") {
          const started = await runNow(ctx.userId, target.id);
          return {
            status: "ok",
            output: `Started: ${JSON.stringify({
              routineId: target.id,
              title: target.title,
              runId: started.runId,
              conversationId: started.conversationId,
            })}`,
            truncated: false,
          };
        }
        const change = RoutineFields.partial().safeParse(changeFrom(args));
        if (!change.success) {
          const f = change.error.issues[0]?.path.join(".") ?? "arguments";
          return toolError("invalid_args", `routines: ${f} is invalid`);
        }
        const r = update(ctx.userId, target.id, changeFrom(change.data));
        return {
          status: "ok",
          output: `Updated: ${describe(r)}`,
          truncated: false,
        };
      } catch (e) {
        if (e instanceof RpcError) {
          const code =
            e.code === ErrorCode.Conflict
              ? "busy"
              : e.code === ErrorCode.Forbidden
                ? "forbidden"
                : "invalid_args";
          return toolError(code, `routines: ${e.message}`);
        }
        throw e;
      }
    },
  };

  return {
    repo,
    tool,
    deleteForBot: removeForBot,
    handler: {
      client: {
        methods: {
          "routine.list": (conn) => ({
            routines: repo.list(conn.identity.userId),
          }),
          "routine.create": (conn, p) => ({
            routine: create(conn.identity.userId, p),
          }),
          "routine.update": (conn, p) => ({
            routine: update(conn.identity.userId, p.routineId, changeFrom(p)),
          }),
          "routine.delete": (conn, p) => ({
            deleted: remove(conn.identity.userId, p.routineId),
          }),
          "routine.runNow": (conn, p) =>
            runNow(conn.identity.userId, p.routineId),
          "routine.runs": (conn, p) => {
            const userId = conn.identity.userId;
            if (!repo.get(userId, p.routineId)) throw notFound();
            return {
              runs: storage.runs.list(userId, {
                routineId: p.routineId,
                limit: p.limit ?? 20,
              }),
            };
          },
        },
      },
    },
    tick,
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    start() {
      if (timer || closed || options.active?.() === false) return;
      timer = setInterval(tick, ROUTINE_TICK_MS);
      timer.unref?.();
      tick();
    },
    close() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      busyRetries.clear();
      return Promise.allSettled([...pending]).then(() => undefined);
    },
  };
}

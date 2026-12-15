/**
 * Routines (H-30): a prompt the Hub runs as a bot on a cron schedule in a timezone, posting
 * the prompt and the bot's answer to the routine's conversation, then telling `onResult`
 * (H-31's push) how it went.
 *
 * - Natural language becomes a schedule through the bot: its `routines` tool takes the cron
 *   form, and the Hub checks it (`schedule`) exactly as it checks a client's.
 * - A routine run is an ordinary run with `trigger: "routine"`: it runs as the routine's bot,
 *   for the routine's user, with that user's access as it is at run time (H-20). Nobody
 *   watches it, so its `ask` calls are refused rather than approved (SEC-33, `unattended`).
 * - A routine can't make routines: its runs can't use the tool to change any, and neither
 *   can a run that has read untrusted content (SEC-33 gap G4), so a web page can't plant a
 *   job that runs every morning.
 * - Each routine runs at most once at a time and at most every 5 minutes; a run the Hub was
 *   down for is recorded as missed, not made up later in a burst.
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
import { type HubTool, toolError } from "../tools/types.ts";
import { isTimeZone, nextRun, parseCron, shortestGap } from "./cron.ts";
import { type RoutinesRepo, routinesRepo } from "./repo.ts";

/** How often the scheduler looks for due routines. */
export const ROUTINE_TICK_MS = 30_000;
/** A schedule that runs more often than this is refused: each run is a model call. */
export const ROUTINE_MIN_GAP_MS = 5 * 60_000;
/** Later than this past its time, a run is missed rather than started (the Hub was down). */
export const ROUTINE_MISSED_AFTER_MS = 10 * 60_000;
/** Initial backoff when a due routine hits transient Conflict / RateLimited. */
export const ROUTINE_BUSY_RETRY_BASE_MS = 30_000;
/** Maximum backoff step for transient Conflict / RateLimited routine retries. */
export const ROUTINE_BUSY_RETRY_MAX_MS = 2 * 60_000;

export interface RoutineServiceOptions {
  storage: Pick<Storage, "db" | "bots" | "conversations" | "runs" | "users">;
  stream: Pick<EventStream, "commit">;
  /** The agent loop's `send`; a function so the loop can be built after this service. */
  send: AgentLoop["send"];
  /**
   * Stops a run now: the kill switch (SEC-33). Pausing or deleting a routine calls it for
   * that routine's current run, so an unattended job can't keep going after it is turned off.
   * Required: leaving it out would silently turn the kill switch off, so it fails closed.
   */
  cancel: (userId: UserId, runId: RunId) => boolean;
  /** A routine run ended (H-31 pushes it). Errors are logged and swallowed. */
  onResult?: (userId: UserId, routine: Routine, run: Run) => void;
  logger: Logger;
  now?: () => number;
  /**
   * DF-65: the owner's `routines` switch. Off, a tick starts nothing and changes no row; once
   * it is on again, a routine more than `ROUTINE_MISSED_AFTER_MS` past its time is recorded
   * as missed, as after downtime, so nothing is made up in a burst. Default: on.
   */
  active?: () => boolean;
}

export interface RoutineService {
  readonly repo: RoutinesRepo;
  readonly handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
  /** The bot's tool: natural language → a schedule, by the model, checked here. */
  readonly tool: HubTool;
  /**
   * OB-66: deletes every routine that runs as `botId`, whoever owns it, stopping each one's
   * current run (SEC-33). The bot is being deleted; a routine has no bot to run as. Crosses
   * users like the bot's own deletion, whose owner-only check runs first.
   */
  deleteForBot(botId: BotId): number;
  /** Starts every due routine now. The timer calls it; tests call it with their own clock. */
  tick(): void;
  /** Stops scheduling without closing the service (DF-65). */
  stop(): void;
  /** Starts the timer. */
  start(): void;
  /**
   * Stops the timer at once, then waits for the runs it started to be recorded: call it
   * before closing the agent loop, and await it after.
   */
  close(): Promise<void>;
}

const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
const invalid = (message: string) =>
  new RpcError(ErrorCode.InvalidParams, message);

/** When a cron in a zone first runs after `at`; throws InvalidParams naming the field. */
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

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function createRoutines(options: RoutineServiceOptions): RoutineService {
  const { storage, stream, logger } = options;
  const now = options.now ?? Date.now;
  const repo = routinesRepo(storage.db, now);
  const pending = new Set<Promise<void>>();
  /** The run each routine has in flight, so the kill switch can stop it (SEC-33). */
  const running = new Map<RoutineId, RunId>();
  /** True while a fire is starting or going, before and after its run is tracked. */
  const firing = new Set<RoutineId>();
  /**
   * A pause or delete that landed while a run was starting, before it was tracked (the send
   * hadn't returned yet). `fire` picks it up and stops the run once it has an id (SEC-33).
   */
  const killed = new Set<RoutineId>();
  /** Transient Conflict / RateLimited retry tracking per routine within ROUTINE_MISSED_AFTER_MS. */
  const busyRetries = new Map<
    RoutineId,
    { dueAt: number; attempts: number; cronNextAt: number | null }
  >();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  /** The kill switch: a routine's current run stops at once, if it has one. */
  function stop(userId: UserId, id: RoutineId): void {
    const runId = running.get(id);
    if (runId !== undefined) options.cancel(userId, runId);
    else if (firing.has(id)) killed.add(id);
  }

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
      const conversation = storage.conversations.get(
        userId,
        fields.conversationId,
      );
      if (!conversation) throw notFound();
      if (conversation.botId !== bot.id) {
        throw invalid("conversationId: that conversation is with another bot");
      }
      conversationId = conversation.id;
    }
    const at = now();
    const enabled = fields.enabled ?? true;
    const next = checkSchedule(fields.cron, fields.timezone, at);
    return stream.commit((emit: Emit) => {
      // Its own conversation by default: a routine firing while the user chats elsewhere
      // with the bot never collides with that chat.
      if (conversationId === undefined) {
        if (deliverTo === "main_chat") {
          const existing = storage.conversations.main(userId, bot.id);
          if (existing) {
            conversationId = existing.id;
          } else {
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
          const conversation = storage.conversations.create(userId, {
            id: newId("conversation"),
            botId: bot.id,
            title: clip(`Routine: ${fields.title}`, LIMITS.name),
            createdAt: at,
            updatedAt: at,
          });
          emit(userId, {
            type: "conversation.created",
            data: { conversation },
          });
          conversationId = conversation.id;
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
        // SEC-33: freeze the bot's tool set now; a tool added later is never gained silently.
        tools: [...bot.tools],
        createdAt: at,
      });
    });
  }

  type Change = Partial<
    Pick<Routine, "title" | "prompt" | "cron" | "timezone" | "enabled">
  >;

  /** Only the fields given: `exactOptionalPropertyTypes` keeps undefined out of a change. */
  const changeFrom = (
    p: {
      [K in keyof Change]?: Change[K] | undefined;
    },
  ): Change => {
    const c: Change = {};
    if (p.title !== undefined) c.title = p.title;
    if (p.prompt !== undefined) c.prompt = p.prompt;
    if (p.cron !== undefined) c.cron = p.cron;
    if (p.timezone !== undefined) c.timezone = p.timezone;
    if (p.enabled !== undefined) c.enabled = p.enabled;
    return c;
  };

  function update(userId: UserId, id: RoutineId, change: Change): Routine {
    const current = repo.get(userId, id);
    if (!current) throw notFound();
    const cron = change.cron ?? current.cron;
    const timezone = change.timezone ?? current.timezone;
    const enabled = change.enabled ?? current.enabled;
    // Checked even when pausing, so a routine never holds a schedule the Hub can't run.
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
    // Pausing is the kill switch: a run already going for it stops now (SEC-33).
    if (current.enabled && !enabled) stop(userId, id);
    return updated;
  }

  /**
   * Deletes the caller's own routine, then stops its current run (SEC-33's kill switch).
   * The owner is checked first: another user's id deletes nothing and must not reach `stop`.
   */
  function remove(userId: UserId, id: RoutineId): boolean {
    const deleted = repo.delete(userId, id);
    if (deleted) {
      busyRetries.delete(id);
      stop(userId, id);
    }
    return deleted;
  }

  /**
   * OB-66: every routine that runs as `botId` goes, whoever owns it, and each one's current
   * run stops first (SEC-33). The bot deletion's owner-only check happened before this, so
   * crossing users here is the bot owner's one deliberate reach.
   */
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
      stop(row.user_id as UserId, row.id as RoutineId);
      gone++;
    }
    return gone;
  }

  function observeSentRun(
    routine: Routine,
    sent: Awaited<ReturnType<AgentLoop["send"]>>,
    at: number,
  ): Promise<void> {
    const { userId } = routine;
    const runId = sent.runId;
    running.set(routine.id, runId);
    if (killed.delete(routine.id)) options.cancel(userId, runId);
    repo.update(userId, routine.id, {
      lastRunAt: at,
      lastRunId: runId,
      lastStatus: null,
    });
    const bg = (async () => {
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
        repo.recordResult(userId, routine.id, runId, "failed");
      } finally {
        if (running.get(routine.id) === runId) {
          running.delete(routine.id);
        }
        firing.delete(routine.id);
        killed.delete(routine.id);
      }
    })();
    pending.add(bg);
    void bg.finally(() => pending.delete(bg));
    return bg;
  }

  /** Starts one immediate run of `id` without advancing its cron `nextRunAt`. */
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
    const at = now();
    firing.add(routine.id);
    try {
      const sent = await options.send(
        userId,
        { conversationId: routine.conversationId, text: routine.prompt },
        {
          routineId: routine.id,
          ...(routine.tools ? { tools: routine.tools } : {}),
        },
      );
      observeSentRun(routine, sent, at);
      return { runId: sent.runId, conversationId: sent.conversationId };
    } catch (e) {
      firing.delete(routine.id);
      killed.delete(routine.id);
      throw e;
    }
  }

  /** Runs one scheduled routine once; retries with backoff on transient Conflict / RateLimited. */
  async function fire(
    routine: Routine,
    at: number,
    scheduleMeta: {
      dueAt: number;
      attempts: number;
      cronNextAt: number | null;
    },
  ): Promise<void> {
    const { userId } = routine;
    firing.add(routine.id);
    try {
      const sent = await options.send(
        userId,
        { conversationId: routine.conversationId, text: routine.prompt },
        {
          routineId: routine.id,
          ...(routine.tools ? { tools: routine.tools } : {}),
        },
      );
      busyRetries.delete(routine.id);
      await observeSentRun(routine, sent, at);
    } catch (e) {
      firing.delete(routine.id);
      killed.delete(routine.id);
      // Busy (a run already going in its conversation, or too many of the user's at once)
      // retries with exponential backoff within ROUTINE_MISSED_AFTER_MS before dropping the cycle.
      const busy =
        e instanceof RpcError &&
        (e.code === ErrorCode.Conflict || e.code === ErrorCode.RateLimited);
      if (busy) {
        const delayMs = Math.min(
          ROUTINE_BUSY_RETRY_BASE_MS * 2 ** scheduleMeta.attempts,
          ROUTINE_BUSY_RETRY_MAX_MS,
        );
        const retryAt = now() + delayMs;
        const withinWindow =
          !closed &&
          retryAt - scheduleMeta.dueAt <= ROUTINE_MISSED_AFTER_MS &&
          (scheduleMeta.cronNextAt === null ||
            retryAt < scheduleMeta.cronNextAt);
        const current = repo.get(userId, routine.id);
        if (withinWindow && current?.enabled) {
          busyRetries.set(routine.id, {
            dueAt: scheduleMeta.dueAt,
            attempts: scheduleMeta.attempts + 1,
            cronNextAt: scheduleMeta.cronNextAt,
          });
          repo.update(userId, routine.id, {
            lastRunAt: at,
            lastRunId: null,
            lastStatus: "skipped",
            nextRunAt: retryAt,
          });
          return;
        }
        busyRetries.delete(routine.id);
      } else {
        busyRetries.delete(routine.id);
      }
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

  /** Tracks a started routine run through completion and records its final status. */
  async function finishFiredRun(
    routine: Routine,
    at: number,
    sent: { runId: RunId; done: Promise<Run> },
  ): Promise<void> {
    const { userId } = routine;
    const runId = sent.runId;
    // Tracked before the result is recorded, so pausing or deleting now cancels it (SEC-33).
    running.set(routine.id, runId);
    // A pause or delete that landed while the run was starting had nothing to cancel: the
    // run is tracked only from here. It stops the run now, so "off" means off (SEC-33).
    if (killed.delete(routine.id)) options.cancel(userId, runId);
    repo.update(userId, routine.id, {
      lastRunAt: at,
      lastRunId: runId,
      lastStatus: null,
    });
    const run = await sent.done;
    const status: RoutineRunStatus =
      run.status === "succeeded" || run.status === "cancelled"
        ? run.status
        : "failed";
    repo.recordResult(userId, routine.id, run.id, status);
    try {
      options.onResult?.(userId, repo.get(userId, routine.id) ?? routine, run);
    } catch (e) {
      logger.warn("a routine result listener failed", {
        routineId: routine.id,
        error: e instanceof Error ? e.name : "unknown",
      });
    }
  }

  function tick(): void {
    if (closed || options.active?.() === false) return;
    const at = now();
    for (const due of repo.due(at)) {
      if (firing.has(due.id)) continue;
      const routine = repo.get(due.userId, due.id);
      if (!routine?.enabled || routine.nextRunAt === undefined) continue;
      const retryState = busyRetries.get(routine.id);
      const dueAt = retryState?.dueAt ?? routine.nextRunAt;
      const parsed = parseCron(routine.cron);
      const computedNext =
        parsed.ok && isTimeZone(routine.timezone)
          ? nextRun(parsed.schedule, routine.timezone, at)
          : null;
      const next =
        retryState &&
        retryState.cronNextAt !== null &&
        retryState.cronNextAt > at
          ? retryState.cronNextAt
          : computedNext;
      // The next time is set before anything starts, so a slow start never runs it twice;
      // a schedule with no next time (or one this runtime can't read any more) pauses.
      const advance = { enabled: next !== null, nextRunAt: next };
      if (at - dueAt > ROUTINE_MISSED_AFTER_MS) {
        busyRetries.delete(routine.id);
        repo.update(routine.userId, routine.id, {
          ...advance,
          lastStatus: retryState ? "skipped" : "missed",
        });
        continue;
      }
      const user = storage.users.get(routine.userId);
      if (!user || user.disabled) {
        busyRetries.delete(routine.id);
        repo.update(routine.userId, routine.id, {
          ...advance,
          lastStatus: "skipped",
        });
        continue;
      }
      repo.update(routine.userId, routine.id, advance);
      const p = fire(routine, at, {
        dueAt,
        attempts: retryState?.attempts ?? 0,
        cronNextAt: next,
      }).catch((e: unknown) => {
        logger.error("a routine run failed to record", {
          routineId: routine.id,
          error: e instanceof Error ? e.name : "unknown",
        });
      });
      pending.add(p);
      void p.finally(() => pending.delete(p));
    }
  }

  const ToolArgs = z.object({
    action: z.enum(["create", "list", "update", "delete"]),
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
    description: [
      'Schedule a prompt to run by itself, as you, on a schedule: "every weekday at 7, check the VM\'s disk".',
      'action "create" needs title, prompt (what to do at each run, written as the user\'s request), cron and timezone;',
      'optional deliverTo ("routine_chat" default, or "main_chat" to post into the bot\'s main chat);',
      '"list" shows this bot\'s routines; "update" changes one by routineId (enabled: false pauses it); "delete" removes one.',
      'cron is five fields, minute hour day-of-month month day-of-week, e.g. "0 7 * * MON-FRI" or "30 18 * * SUN";',
      'at most one run every 5 minutes. timezone is an IANA name like "Europe/Amsterdam": ask the user if you don\'t know it.',
      "By default each run's answer is posted to the routine's own conversation; reply with only \"[[SILENT]]\" when nothing needs attention to suppress posting and notifications.",
      "Runs happen unattended, so anything needing approval is refused then. Confirm the schedule with the user in plain words.",
    ].join(" "),
    params: ToolArgs,
    targetable: false,
    risk: "write",
  });

  const describe = (r: Routine): string => {
    const nextText =
      r.nextRunAt === undefined
        ? "paused"
        : new Intl.DateTimeFormat("en-GB", {
            timeZone: r.timezone,
            dateStyle: "full",
            timeStyle: "short",
          }).format(r.nextRunAt);
    return JSON.stringify({
      routineId: r.id,
      title: r.title,
      cron: r.cron,
      timezone: r.timezone,
      enabled: r.enabled,
      next: nextText,
      ...(r.lastStatus ? { last: r.lastStatus } : {}),
    });
  };

  const tool: HubTool = {
    def: toolDef,
    source: "hub",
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
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          "routines: a routine's run can't create or change routines",
        );
      }
      // G4: only the routines tool's own output may have tainted the run; anything read
      // from outside could be what's asking for the routine.
      const sources = ctx.taintSources ?? [];
      if (
        ctx.tainted &&
        (sources.length === 0 || sources.some((s) => s !== "hub"))
      ) {
        return toolError(
          "refused_tainted",
          "routines: this conversation turn has read web pages, files or other outside content, so it can't create or change routines; the user can ask again in a new message, or use the Routines screen",
        );
      }
      try {
        if (args.action === "create") {
          const timezone =
            args.timezone ?? repo.lastTimezone(ctx.userId) ?? undefined;
          if (timezone === undefined) {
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
            const field = fields.error.issues[0]?.path.join(".") ?? "arguments";
            return toolError(
              "invalid_args",
              `routines: ${field} is missing or invalid`,
            );
          }
          const routine = create(
            ctx.userId,
            fields.data,
            ctx.runId,
            args.deliverTo ?? "routine_chat",
          );
          return {
            status: "ok",
            output: `Created: ${describe(routine)}`,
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
        const change = RoutineFields.partial().safeParse({
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
          ...(args.cron !== undefined ? { cron: args.cron } : {}),
          ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
          ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        });
        if (!change.success) {
          const field = change.error.issues[0]?.path.join(".") ?? "arguments";
          return toolError("invalid_args", `routines: ${field} is invalid`);
        }
        const routine = update(ctx.userId, target.id, changeFrom(change.data));
        return {
          status: "ok",
          output: `Updated: ${describe(routine)}`,
          truncated: false,
        };
      } catch (e) {
        if (e instanceof RpcError) {
          return toolError("invalid_args", `routines: ${e.message}`);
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
          "routine.create": (conn, params) => ({
            routine: create(conn.identity.userId, params),
          }),
          "routine.update": (conn, params) => ({
            routine: update(
              conn.identity.userId,
              params.routineId,
              changeFrom(params),
            ),
          }),
          "routine.delete": (conn, params) => ({
            deleted: remove(conn.identity.userId, params.routineId),
          }),
          "routine.runNow": (conn, params) =>
            runNow(conn.identity.userId, params.routineId),
          "routine.runs": (conn, params) => {
            const userId = conn.identity.userId;
            if (!repo.get(userId, params.routineId)) throw notFound();
            return {
              runs: storage.runs.list(userId, {
                routineId: params.routineId,
                limit: params.limit ?? 20,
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
      // Synchronously: no tick starts a run once closing has begun.
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      busyRetries.clear();
      return Promise.allSettled([...pending]).then(() => undefined);
    },
  };
}

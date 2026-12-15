import {
  type Bot,
  type BotFollowup,
  type BotId,
  defineTool,
  ErrorCode,
  FOLLOWUP_MAX_DELAY_MINUTES,
  FOLLOWUP_MAX_PER_USER,
  FOLLOWUP_PROMPT_MAX,
  FollowupId,
  LIMITS,
  newId,
  PROACTIVE_DEFAULT_INTERVAL_MINUTES,
  PROACTIVE_DEFAULT_MAX_PER_DAY,
  PROACTIVE_MIN_IDLE_MINUTES,
  RpcError,
} from "@bokybot/protocol";
import { z } from "zod";
import type { AgentLoop } from "../agent/loop.ts";
import { SILENT_TOKEN } from "../agent/runs/shared.ts";
import { cleanUntrusted } from "../agent/untrusted.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";
import { type HubTool, toolError } from "../tools/types.ts";
import { isInQuietHours } from "./quiet-hours.ts";
import { createProactiveRepo } from "./repo.ts";

/** Explicit follow-ups delayed more than 24h past `runAt` are marked missed instead of stale-firing. */
export const FOLLOWUP_MISSED_AFTER_MS = 24 * 60 * 60 * 1000;
const DEFAULT_POLL_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ProactiveServiceOptions {
  storage: Pick<Storage, "db" | "bots" | "conversations"> &
    Partial<Pick<Storage, "users">>;
  send: AgentLoop["send"];
  logger: Logger;
  now?: () => number;
  pollMs?: number;
}

const RemindUserArgs = z.object({
  action: z.enum(["schedule", "list", "cancel"]),
  followupId: z.string().max(80).optional(),
  title: z.string().max(LIMITS.name).optional(),
  prompt: z.string().max(FOLLOWUP_PROMPT_MAX).optional(),
  delayMinutes: z
    .number()
    .int()
    .min(1)
    .max(FOLLOWUP_MAX_DELAY_MINUTES)
    .optional(),
  runAt: z.union([z.number(), z.string().max(64)]).optional(),
});

function buildFollowupPrompt(followup: BotFollowup): string {
  const title = cleanUntrusted(followup.title);
  const prompt = cleanUntrusted(followup.prompt);
  return [
    `[Scheduled follow-up: ${title}]`,
    prompt,
    "",
    `Carry out this scheduled follow-up briefly in plain, conversational English for the user. If the matter is already resolved or nothing warrants interrupting them right now, reply with only ${SILENT_TOKEN}.`,
  ].join("\n");
}

function buildCheckInPrompt(bot: Bot): string {
  const guidance = bot.proactive?.guidance?.trim() ?? "";
  return [
    "[Autonomous proactive check-in]",
    "You have periodic initiative enabled for this conversation.",
    guidance ? `Bot initiative guidance: ${cleanUntrusted(guidance)}` : "",
    `Review the conversation context and any relevant updates. Send a brief, plain-English message ONLY if something timely or genuinely useful needs the user's attention. Otherwise reply with only ${SILENT_TOKEN} so no message or notification is sent.`,
  ]
    .filter(Boolean)
    .join("\n");
}

function resolveRunAtMs(
  args: z.infer<typeof RemindUserArgs>,
  at: number,
): number | string {
  if (args.delayMinutes !== undefined && args.runAt !== undefined) {
    return "remind_user: provide either delayMinutes or runAt, not both";
  }
  const maxAt = at + FOLLOWUP_MAX_DELAY_MINUTES * 60_000;
  if (args.delayMinutes !== undefined) {
    return at + args.delayMinutes * 60_000;
  }
  if (args.runAt !== undefined) {
    const parsed =
      typeof args.runAt === "number" ? args.runAt : Date.parse(args.runAt);
    if (!Number.isFinite(parsed) || !Number.isInteger(Math.trunc(parsed))) {
      return "remind_user: runAt must be a valid future timestamp or ISO date";
    }
    const ms = Math.trunc(parsed);
    if (ms <= at || ms > maxAt) {
      return `remind_user: runAt must be between now and ${FOLLOWUP_MAX_DELAY_MINUTES} minutes from now`;
    }
    return ms;
  }
  return "remind_user: delayMinutes or runAt is required";
}

export function createProactiveService(options: ProactiveServiceOptions) {
  const { storage, send, logger } = options;
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const repo = createProactiveRepo(storage);

  let timer: ReturnType<typeof setInterval> | null = null;
  let ticking = false;
  let inFlight: Promise<void> | null = null;
  let closed = false;
  const busyBots = new Set<BotId>();
  const busyFollowups = new Set<FollowupId>();
  const pendingRuns = new Set<Promise<void>>();

  const userActive = (userId: BotFollowup["userId"]): boolean => {
    if (storage.users) {
      const u = storage.users.get(userId);
      return u !== null && !u.disabled;
    }
    return repo.isUserActive(userId);
  };

  const toolDef = defineTool({
    name: "remind_user",
    description: [
      "Schedule a one-shot future follow-up or reminder in the current conversation.",
      'action "schedule" needs title, prompt (what to check or tell the user when it fires), and delayMinutes (1..43200) or runAt (future epoch ms or ISO timestamp);',
      '"list" shows pending follow-ups for this bot; "cancel" cancels one by followupId.',
      `When a scheduled follow-up fires, replying ${SILENT_TOKEN} suppresses posting if nothing needs attention.`,
    ].join(" "),
    params: RemindUserArgs,
    targetable: false,
    risk: "write",
  });

  const describe = (f: BotFollowup): string =>
    JSON.stringify({
      followupId: f.id,
      title: f.title,
      runAt: new Date(f.runAt).toISOString(),
      status: f.status,
    });

  const tool: HubTool = {
    def: toolDef,
    source: "hub",
    offeredTo: (_userId, bot) =>
      bot?.proactive?.mode === "follow_ups" ||
      bot?.proactive?.mode === "proactive",
    riskFor: (args) => (args.action === "list" ? "read" : "write"),
    async run(raw, ctx) {
      const parsed = RemindUserArgs.safeParse(raw);
      if (!parsed.success) {
        return toolError("invalid_args", "remind_user: invalid arguments");
      }
      const args = parsed.data;
      if (args.action === "list") {
        const list = repo.listFollowups(ctx.userId, {
          botId: ctx.bot.id,
          status: "pending",
          limit: FOLLOWUP_MAX_PER_USER,
        });
        return {
          status: "ok",
          output:
            list.length === 0
              ? "No pending follow-ups."
              : list.map(describe).join("\n"),
          truncated: false,
        };
      }
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          "remind_user: an unattended run cannot schedule or cancel follow-ups",
        );
      }
      const sources = ctx.taintSources ?? [];
      if (
        ctx.tainted &&
        (sources.length === 0 || sources.some((s) => s !== "hub"))
      ) {
        return toolError(
          "refused_tainted",
          "remind_user: this turn has read web pages, files, or other outside content, so it cannot schedule or cancel follow-ups; ask in a fresh message",
        );
      }
      const mode = ctx.bot.proactive?.mode;
      if (mode !== "follow_ups" && mode !== "proactive") {
        return toolError(
          "refused_disabled",
          "remind_user: proactive follow-ups are off for this bot",
        );
      }
      const at = now();
      if (args.action === "cancel") {
        const id = FollowupId.safeParse(args.followupId);
        const target = id.success
          ? repo.getFollowup(ctx.userId, id.data)
          : null;
        if (!target || target.botId !== ctx.bot.id) {
          return toolError(
            "not_found",
            "remind_user: no such pending follow-up on this bot",
          );
        }
        const cancelled = repo.cancelFollowup(ctx.userId, target.id, at);
        if (!cancelled) {
          return toolError(
            "not_found",
            "remind_user: follow-up is no longer pending",
          );
        }
        return {
          status: "ok",
          output: `Cancelled: ${target.title}`,
          truncated: false,
        };
      }

      if (!ctx.conversationId) {
        return toolError(
          "invalid_context",
          "remind_user: a conversation is required to schedule a follow-up",
        );
      }
      const conv = storage.conversations.get(ctx.userId, ctx.conversationId);
      if (!conv || conv.archivedAt !== undefined) {
        return toolError(
          "not_found",
          "remind_user: conversation is no longer active",
        );
      }
      const title = cleanUntrusted(args.title ?? "")
        .replace(/\s+/g, " ")
        .trim();
      const prompt = (args.prompt ?? "").trim();
      if (!title || !prompt) {
        return toolError(
          "invalid_args",
          "remind_user: title and prompt are required",
        );
      }
      const runAtOrError = resolveRunAtMs(args, at);
      if (typeof runAtOrError === "string") {
        return toolError("invalid_args", runAtOrError);
      }
      if (repo.countPending(ctx.userId) >= FOLLOWUP_MAX_PER_USER) {
        return toolError(
          "limit_reached",
          `remind_user: at most ${FOLLOWUP_MAX_PER_USER} pending follow-ups are allowed`,
        );
      }
      const followup = repo.createFollowup(ctx.userId, {
        id: newId("followup"),
        botId: ctx.bot.id,
        conversationId: conv.id,
        title,
        prompt,
        runAt: runAtOrError,
        tools: [...ctx.bot.tools],
        ...(ctx.runId ? { createdInRunId: ctx.runId } : {}),
        createdAt: at,
        updatedAt: at,
      });
      return {
        status: "ok",
        output: `Scheduled: ${describe(followup)}`,
        truncated: false,
      };
    },
  };

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "followup.list": (conn, p) => {
          const userId = conn.identity.userId;
          return {
            followups: repo.listFollowups(userId, {
              ...(p.botId ? { botId: p.botId as BotId } : {}),
              status: "pending",
              limit: FOLLOWUP_MAX_PER_USER,
            }),
          };
        },
        "followup.cancel": (conn, p) => {
          const userId = conn.identity.userId;
          return {
            cancelled: repo.cancelFollowup(
              userId,
              p.followupId as FollowupId,
              now(),
            ),
          };
        },
      },
    },
  };

  async function fireFollowup(
    f: BotFollowup,
    at: number,
  ): Promise<{ completion: Promise<void> } | null> {
    if (busyFollowups.has(f.id)) return null;
    if (at - f.runAt > FOLLOWUP_MISSED_AFTER_MS) {
      repo.updateFollowupStatus(f.id, "missed", { updatedAt: at });
      return null;
    }
    if (!userActive(f.userId)) {
      repo.updateFollowupStatus(f.id, "skipped", { updatedAt: at });
      return null;
    }
    const bot = storage.bots.get(f.userId, f.botId);
    const conv = storage.conversations.get(f.userId, f.conversationId);
    if (
      !bot ||
      bot.archivedAt !== undefined ||
      !conv ||
      conv.archivedAt !== undefined ||
      (bot.proactive?.mode !== "follow_ups" &&
        bot.proactive?.mode !== "proactive")
    ) {
      repo.updateFollowupStatus(f.id, "skipped", { updatedAt: at });
      return null;
    }

    busyFollowups.add(f.id);
    let sent: Awaited<ReturnType<AgentLoop["send"]>>;
    try {
      sent = await send(
        f.userId,
        { conversationId: f.conversationId, text: "" },
        {
          proactive: {
            kind: "followup",
            followupId: f.id,
            ...(f.tools !== undefined ? { tools: f.tools } : {}),
            prompt: buildFollowupPrompt(f),
          },
        },
      );
    } catch (e) {
      busyFollowups.delete(f.id);
      if (
        e instanceof RpcError &&
        (e.code === ErrorCode.Conflict || e.code === ErrorCode.RateLimited)
      ) {
        return null;
      }
      repo.updateFollowupStatus(f.id, "failed", { updatedAt: now() });
      logger.warn("proactive follow-up failed to start", {
        followupId: f.id,
        error: e instanceof Error ? e.message : "unknown",
      });
      return null;
    }

    repo.updateFollowupStatus(f.id, "fired", {
      firedRunId: sent.runId,
      updatedAt: now(),
    });
    const completion = sent.done
      .then((ended) => {
        if (ended.status === "failed") {
          repo.updateFollowupStatus(f.id, "failed", {
            firedRunId: sent.runId,
            updatedAt: now(),
          });
        }
      })
      .catch(() => {})
      .finally(() => {
        busyFollowups.delete(f.id);
        pendingRuns.delete(completion);
      });
    pendingRuns.add(completion);
    return { completion };
  }

  async function runCheckIn(
    userId: BotFollowup["userId"],
    bot: Bot,
    at: number,
  ): Promise<{ completion: Promise<void> } | null> {
    if (busyBots.has(bot.id)) return null;
    if (!userActive(userId)) return null;
    const cfg = bot.proactive;
    if (cfg?.mode !== "proactive") return null;
    if (
      isInQuietHours(at, cfg.quietHoursStart, cfg.quietHoursEnd, cfg.timezone)
    ) {
      return null;
    }
    const main = storage.conversations.main(userId, bot.id);
    if (!main || main.archivedAt !== undefined) return null;
    const lastMsgAt = repo.lastConversationMessageAt(userId, main.id);
    if (lastMsgAt === null) return null;
    if (at - lastMsgAt < PROACTIVE_MIN_IDLE_MINUTES * 60_000) return null;

    const state = repo.getState(userId, bot.id);
    const recentSent = (state?.sentTimestamps ?? []).filter(
      (ts) => at - ts < DAY_MS,
    );
    const maxPerDay = cfg.maxPerDay ?? PROACTIVE_DEFAULT_MAX_PER_DAY;
    if (recentSent.length >= maxPerDay) return null;

    const intervalMs =
      (cfg.checkInIntervalMinutes ?? PROACTIVE_DEFAULT_INTERVAL_MINUTES) *
      60_000;
    if (
      state?.lastCheckinAt !== undefined &&
      at - state.lastCheckinAt < intervalMs
    ) {
      return null;
    }

    busyBots.add(bot.id);
    let sent: Awaited<ReturnType<AgentLoop["send"]>>;
    try {
      sent = await send(
        userId,
        { conversationId: main.id, text: "" },
        {
          proactive: {
            kind: "checkin",
            prompt: buildCheckInPrompt(bot),
          },
        },
      );
    } catch (e) {
      busyBots.delete(bot.id);
      if (
        e instanceof RpcError &&
        (e.code === ErrorCode.Conflict || e.code === ErrorCode.RateLimited)
      ) {
        return null;
      }
      logger.warn("proactive check-in failed to start", {
        botId: bot.id,
        error: e instanceof Error ? e.message : "unknown",
      });
      return null;
    }

    if (storage.bots.get(userId, bot.id)) {
      repo.upsertState(userId, bot.id, {
        lastCheckinAt: at,
        sentTimestamps: recentSent,
        updatedAt: at,
      });
    }
    const completion = sent.done
      .then((ended) => {
        const doneAt = now();
        if (
          ended.status === "succeeded" &&
          repo.hasAssistantMessageForRun(userId, ended.id) &&
          storage.bots.get(userId, bot.id)
        ) {
          const latestState = repo.getState(userId, bot.id);
          const latestSent = (latestState?.sentTimestamps ?? recentSent).filter(
            (ts) => doneAt - ts < DAY_MS,
          );
          repo.upsertState(userId, bot.id, {
            lastCheckinAt: latestState?.lastCheckinAt ?? at,
            lastSentAt: doneAt,
            sentTimestamps: [...latestSent, doneAt],
            updatedAt: doneAt,
          });
        }
      })
      .catch(() => {})
      .finally(() => {
        busyBots.delete(bot.id);
        pendingRuns.delete(completion);
      });
    pendingRuns.add(completion);
    return { completion };
  }

  async function admitTick(): Promise<Promise<void>[]> {
    const at = now();
    const due = repo.dueFollowups(at);
    const admissions: Promise<{ completion: Promise<void> } | null>[] = [];

    for (const f of due) {
      if (closed) break;
      if (busyFollowups.has(f.id)) continue;
      admissions.push(fireFollowup(f, at));
    }

    for (const { userId, bot } of repo.listProactiveBots()) {
      if (closed) break;
      if (busyBots.has(bot.id)) continue;
      admissions.push(runCheckIn(userId, bot, at));
    }

    const settled = await Promise.allSettled(admissions);
    const completions: Promise<void>[] = [];
    for (const item of settled) {
      if (item.status === "fulfilled" && item.value !== null) {
        completions.push(item.value.completion);
      }
    }
    return completions;
  }

  function tick(): Promise<void> {
    if (closed) return Promise.resolve();
    if (ticking && inFlight) return inFlight;
    ticking = true;
    let completions: Promise<void>[] = [];
    const admissionPromise = admitTick()
      .then((started) => {
        completions = started;
      })
      .catch((e) => {
        logger.warn("proactive scheduler tick failed", {
          error: e instanceof Error ? e.message : "unknown",
        });
      })
      .finally(() => {
        ticking = false;
        if (inFlight === admissionPromise) inFlight = null;
      });
    inFlight = admissionPromise;
    return admissionPromise.then(async () => {
      if (completions.length > 0) {
        await Promise.race([Promise.allSettled(completions), Bun.sleep(25)]);
      }
    });
  }

  function start(): void {
    if (closed || timer) return;
    timer = setInterval(() => {
      void tick();
    }, pollMs);
    timer.unref?.();
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function close(): Promise<void> {
    closed = true;
    stop();
    if (inFlight) await inFlight;
    if (pendingRuns.size > 0) {
      await Promise.allSettled([...pendingRuns]);
    }
    busyBots.clear();
    busyFollowups.clear();
  }

  return {
    handler,
    tool,
    repo,
    tick,
    start,
    stop,
    close,
    deleteForBot: (botId: BotId) => {
      repo.deleteForBot(botId);
    },
  };
}

export type ProactiveService = ReturnType<typeof createProactiveService>;

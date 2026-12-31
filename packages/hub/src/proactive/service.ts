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
import {
  type HubTool,
  hasOutsideTaint,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import { isInQuietHours } from "./quiet-hours.ts";
import { createProactiveRepo, type ProactiveCheckInCandidate } from "./repo.ts";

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

const buildFollowupPrompt = (f: BotFollowup) =>
  [
    `[Scheduled follow-up: ${cleanUntrusted(f.title)}]`,
    cleanUntrusted(f.prompt),
    "",
    `Carry out this scheduled follow-up briefly in plain, conversational English for the user. If the matter is already resolved or nothing warrants interrupting them right now, reply with only ${SILENT_TOKEN}.`,
  ].join("\n");

const buildCheckInPrompt = (bot: Bot) => {
  const g = bot.proactive?.guidance?.trim() ?? "";
  return [
    "[Autonomous proactive check-in]",
    "You have periodic initiative enabled for this conversation.",
    g ? `Bot initiative guidance: ${cleanUntrusted(g)}` : "",
    `Review the conversation context and any relevant updates. Send a brief, plain-English message ONLY if something timely or genuinely useful needs the user's attention. Otherwise reply with only ${SILENT_TOKEN} so no message or notification is sent.`,
  ]
    .filter(Boolean)
    .join("\n");
};

function resolveRunAtMs(
  args: z.infer<typeof RemindUserArgs>,
  at: number,
): number | string {
  if (args.delayMinutes !== undefined && args.runAt !== undefined) {
    return "remind_user: provide either delayMinutes or runAt, not both";
  }
  if (args.delayMinutes !== undefined) return at + args.delayMinutes * 60_000;
  if (args.runAt !== undefined) {
    const parsed =
      typeof args.runAt === "number" ? args.runAt : Date.parse(args.runAt);
    if (!Number.isFinite(parsed) || !Number.isInteger(Math.trunc(parsed))) {
      return "remind_user: runAt must be a valid future timestamp or ISO date";
    }
    const ms = Math.trunc(parsed);
    if (ms <= at || ms > at + FOLLOWUP_MAX_DELAY_MINUTES * 60_000) {
      return `remind_user: runAt must be between now and ${FOLLOWUP_MAX_DELAY_MINUTES} minutes from now`;
    }
    return ms;
  }
  return "remind_user: delayMinutes or runAt is required";
}

const isBusyError = (e: unknown) =>
  e instanceof RpcError &&
  (e.code === ErrorCode.Conflict || e.code === ErrorCode.RateLimited);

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
    if (!storage.users) return repo.isUserActive(userId);
    const u = storage.users.get(userId);
    return u !== null && !u.disabled;
  };
  const botVisible = (userId: BotFollowup["userId"], botId: BotId) =>
    storage.bots.getVisible
      ? storage.bots.getVisible(userId, botId)
      : storage.bots.get(userId, botId);

  const toolDef = defineTool({
    name: "remind_user",
    description: `Schedule, list, or cancel a one-shot follow-up in the current chat. Always pass "action" ("schedule" | "list" | "cancel"); for "schedule" also pass "title", "prompt", and either "delayMinutes" (1..43200) or "runAt" (ISO timestamp), e.g. {"action":"schedule","title":"Call Smiths","prompt":"Remind user to call Smiths about their quote","delayMinutes":1}. Calling schedule/cancel after reading outside content is supported and asks the user to confirm on an approval card — do not refuse or ask for a separate message. Reply ${SILENT_TOKEN} when firing if nothing needs interrupting.`,
    params: RemindUserArgs,
    targetable: false,
    risk: "write",
  });
  const describe = (f: BotFollowup) =>
    JSON.stringify({
      followupId: f.id,
      title: f.title,
      runAt: new Date(f.runAt).toISOString(),
      status: f.status,
    });

  const cleanLabel = (value: unknown, max = 80): string => {
    if (typeof value !== "string") return "";
    const cleaned = stripInvisible(value).replace(/\s+/g, " ").trim();
    if (!cleaned) return "";
    return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`;
  };

  const cleanPrompt = (value: unknown, max = 1400): string => {
    if (typeof value !== "string") return "";
    const cleaned = stripInvisible(value).trim();
    if (!cleaned) return "";
    return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`;
  };

  const buildSummary = (
    raw: Record<string, unknown>,
    userId: BotFollowup["userId"],
    botName?: string,
  ): string => {
    const parsed = RemindUserArgs.safeParse(raw);
    if (!parsed.success) return "Manage follow-ups";
    const args = parsed.data;
    if (args.action === "list") return "List follow-ups";
    const botLabel = botName ? cleanLabel(botName, 60) : "";
    const forBot = botLabel ? ` for ${botLabel}` : "";
    if (args.action === "cancel") {
      const id = FollowupId.safeParse(args.followupId);
      const existing = id.success ? repo.getFollowup(userId, id.data) : null;
      const label =
        (existing ? cleanLabel(existing.title) : "") ||
        cleanLabel(args.followupId, 40) ||
        "follow-up";
      return `Cancel follow-up "${label}"${forBot}`;
    }
    const title = cleanLabel(args.title) || "follow-up";
    const timing =
      args.delayMinutes !== undefined
        ? `in ${args.delayMinutes}m`
        : typeof args.runAt === "string" && cleanLabel(args.runAt, 40)
          ? `at ${cleanLabel(args.runAt, 40)}`
          : "";
    const lines = [
      timing
        ? `Schedule follow-up "${title}"${forBot} (${timing})`
        : `Schedule follow-up "${title}"${forBot}`,
    ];
    const prompt = cleanPrompt(args.prompt);
    if (prompt) lines.push(`Prompt: ${prompt}`);
    const out = lines.join("\n");
    return out.length <= 1850 ? out : `${out.slice(0, 1849)}…`;
  };

  const summarize = (
    raw: Record<string, unknown>,
    userId: BotFollowup["userId"],
  ): string => buildSummary(raw, userId);

  const tool: HubTool = {
    def: toolDef,
    source: "hub",
    offeredTo: (_u, bot) =>
      bot?.proactive?.mode === "follow_ups" ||
      bot?.proactive?.mode === "proactive",
    riskFor: (args) => (args.action === "list" ? "read" : "write"),
    summarize,
    approvalFor: (raw, ctx) => {
      const parsed = RemindUserArgs.safeParse(raw);
      if (!parsed.success || parsed.data.action === "list") return null;
      if (ctx.emailRun || ctx.externalApp) {
        return {
          deny: "remind_user: an unattended or external run cannot schedule or cancel follow-ups",
          code: "refused_unattended",
        };
      }
      if (ctx.roomRun) {
        return {
          deny: "remind_user: multi-user room runs cannot schedule or cancel follow-ups",
          code: "refused_tainted",
        };
      }
      if (ctx.unattended || ctx.fromRoutine) {
        return hasOutsideTaint(ctx)
          ? {
              deny: "remind_user: an unattended run cannot schedule or cancel follow-ups",
              code: "refused_unattended",
            }
          : null;
      }
      const mode = ctx.bot.proactive?.mode;
      if (mode !== "follow_ups" && mode !== "proactive") return null;
      if (!hasOutsideTaint(ctx)) return null;
      if (ctx.bot.userId !== ctx.userId) {
        return {
          deny: "remind_user: a shared bot that read outside content cannot schedule or cancel follow-ups",
          code: "refused_tainted",
        };
      }
      return {
        alwaysAsk: true,
        summary: buildSummary(raw, ctx.userId, ctx.bot.name),
      };
    },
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
      if (
        ctx.unattended ||
        ctx.fromRoutine ||
        ctx.emailRun ||
        ctx.externalApp
      ) {
        return toolError(
          "refused_unattended",
          "remind_user: an unattended run cannot schedule or cancel follow-ups",
        );
      }
      if (ctx.roomRun) {
        return toolError(
          "refused_tainted",
          "remind_user: multi-user room runs cannot schedule or cancel follow-ups",
        );
      }
      if (ctx.bot.userId !== ctx.userId && hasOutsideTaint(ctx)) {
        return toolError(
          "refused_tainted",
          "remind_user: a shared bot that read outside content cannot schedule or cancel follow-ups",
        );
      }
      if (hasOutsideTaint(ctx) && ctx.approvedByUser !== true) {
        return toolError(
          "refused_tainted",
          "remind_user: this conversation has read outside content, so scheduling or cancelling follow-ups requires explicit user approval",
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
        if (!repo.cancelFollowup(ctx.userId, target.id, at)) {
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
      const runAt = resolveRunAtMs(args, at);
      if (typeof runAt === "string") return toolError("invalid_args", runAt);
      if (repo.countPending(ctx.userId) >= FOLLOWUP_MAX_PER_USER) {
        return toolError(
          "limit_reached",
          `remind_user: at most ${FOLLOWUP_MAX_PER_USER} pending follow-ups are allowed`,
        );
      }
      const f = repo.createFollowup(ctx.userId, {
        id: newId("followup"),
        botId: ctx.bot.id,
        conversationId: conv.id,
        title,
        prompt,
        runAt,
        tools: [...ctx.bot.tools],
        ...(ctx.runId ? { createdInRunId: ctx.runId } : {}),
        createdAt: at,
        updatedAt: at,
      });
      return {
        status: "ok",
        output: `Scheduled: ${describe(f)}`,
        truncated: false,
      };
    },
  };

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "followup.list": (conn, p) => ({
          followups: repo.listFollowups(conn.identity.userId, {
            ...(p.botId ? { botId: p.botId as BotId } : {}),
            status: "pending",
            limit: FOLLOWUP_MAX_PER_USER,
          }),
        }),
        "followup.cancel": (conn, p) => ({
          cancelled: repo.cancelFollowup(
            conn.identity.userId,
            p.followupId as FollowupId,
            now(),
          ),
        }),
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
    const bot = botVisible(f.userId, f.botId);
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
      if (isBusyError(e)) return null;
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
    c: ProactiveCheckInCandidate,
    at: number,
  ): Promise<{ completion: Promise<void> } | null> {
    const { userId, bot, state, mainConversationId, lastMainMessageAt } = c;
    if (busyBots.has(bot.id) || !userActive(userId)) return null;
    const cfg = bot.proactive;
    if (cfg?.mode !== "proactive") return null;
    if (
      isInQuietHours(at, cfg.quietHoursStart, cfg.quietHoursEnd, cfg.timezone)
    )
      return null;
    if (!mainConversationId || lastMainMessageAt === null) return null;
    if (at - lastMainMessageAt < PROACTIVE_MIN_IDLE_MINUTES * 60_000)
      return null;
    const recentSent = (state?.sentTimestamps ?? []).filter(
      (ts) => at - ts < DAY_MS,
    );
    if (recentSent.length >= (cfg.maxPerDay ?? PROACTIVE_DEFAULT_MAX_PER_DAY))
      return null;
    const intervalMs =
      (cfg.checkInIntervalMinutes ?? PROACTIVE_DEFAULT_INTERVAL_MINUTES) *
      60_000;
    if (
      state?.lastCheckinAt !== undefined &&
      at - state.lastCheckinAt < intervalMs
    )
      return null;

    busyBots.add(bot.id);
    let sent: Awaited<ReturnType<AgentLoop["send"]>>;
    try {
      sent = await send(
        userId,
        { conversationId: mainConversationId, text: "" },
        { proactive: { kind: "checkin", prompt: buildCheckInPrompt(bot) } },
      );
    } catch (e) {
      busyBots.delete(bot.id);
      if (isBusyError(e)) return null;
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
          const latest = repo.getState(userId, bot.id);
          const latestSent = (latest?.sentTimestamps ?? recentSent).filter(
            (ts) => doneAt - ts < DAY_MS,
          );
          repo.upsertState(userId, bot.id, {
            lastCheckinAt: latest?.lastCheckinAt ?? at,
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
    const admissions: Promise<{ completion: Promise<void> } | null>[] = [];
    for (const f of repo.dueFollowups(at)) {
      if (closed) break;
      if (!busyFollowups.has(f.id)) admissions.push(fireFollowup(f, at));
    }
    for (const c of repo.listProactiveCheckInCandidates()) {
      if (closed) break;
      if (!busyBots.has(c.bot.id)) admissions.push(runCheckIn(c, at));
    }
    const settled = await Promise.allSettled(admissions);
    return settled.flatMap((item) =>
      item.status === "fulfilled" && item.value !== null
        ? [item.value.completion]
        : [],
    );
  }

  function tick(): Promise<void> {
    if (closed) return Promise.resolve();
    if (ticking && inFlight) return inFlight;
    ticking = true;
    let completions: Promise<void>[] = [];
    const run = admitTick()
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
        if (inFlight === run) inFlight = null;
      });
    inFlight = run;
    return run.then(async () => {
      if (completions.length > 0) {
        await Promise.race([Promise.allSettled(completions), Bun.sleep(25)]);
      }
    });
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    handler,
    tool,
    repo,
    tick,
    start() {
      if (closed || timer) return;
      timer = setInterval(() => void tick(), pollMs);
      timer.unref?.();
    },
    stop,
    async close() {
      closed = true;
      stop();
      if (inFlight) await inFlight;
      if (pendingRuns.size > 0) await Promise.allSettled([...pendingRuns]);
      busyBots.clear();
      busyFollowups.clear();
    },
    deleteForBot: (botId: BotId) => repo.deleteForBot(botId),
  };
}

export type ProactiveService = ReturnType<typeof createProactiveService>;

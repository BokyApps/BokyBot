import {
  type Bot,
  BotFollowup,
  type BotId,
  type ConversationId,
  FOLLOWUP_MAX_PER_USER,
  type FollowupId,
  type FollowupStatus,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";
import {
  compact,
  json,
  jsonOrNull,
  parseInput,
  parseStored,
  readJson,
} from "../storage/util.ts";

interface FollowupRow {
  id: string;
  user_id: string;
  bot_id: string;
  conversation_id: string;
  title: string;
  prompt: string;
  run_at: number;
  status: string;
  tools: string | null;
  created_in_run_id: string | null;
  fired_run_id: string | null;
  created_at: number;
  updated_at: number;
}

interface ProactiveStateRow {
  bot_id: string;
  user_id: string;
  last_checkin_at: number | null;
  last_sent_at: number | null;
  sent_timestamps: string;
  updated_at: number;
}

export interface BotProactiveState {
  botId: BotId;
  userId: UserId;
  lastCheckinAt?: number;
  lastSentAt?: number;
  sentTimestamps: number[];
  updatedAt: number;
}

export interface ProactiveCheckInCandidate {
  userId: UserId;
  bot: Bot;
  state: BotProactiveState | null;
  lastMainMessageAt: number | null;
  mainConversationId: ConversationId | null;
}

export type NewFollowup = Omit<
  BotFollowup,
  "userId" | "status" | "firedRunId"
> & { status?: FollowupStatus };

const F_COLS = `id, user_id, bot_id, conversation_id, title, prompt, run_at, status,
  tools, created_in_run_id, fired_run_id, created_at, updated_at`;

const parseTimestamps = (raw: string, botId: string): number[] => {
  const arr = readJson(raw, "bot_proactive_state", botId, "sent_timestamps");
  return Array.isArray(arr)
    ? arr.filter(
        (v): v is number => typeof v === "number" && Number.isFinite(v),
      )
    : [];
};

export function createProactiveRepo(storage: Pick<Storage, "db" | "bots">) {
  const { db } = storage;

  const fromFollowupRow = (r: FollowupRow): BotFollowup =>
    parseStored(
      BotFollowup,
      "followup",
      r.id,
      compact({
        id: r.id,
        userId: r.user_id,
        botId: r.bot_id,
        conversationId: r.conversation_id,
        title: r.title,
        prompt: r.prompt,
        runAt: r.run_at,
        status: r.status,
        tools: readJson(r.tools, "followup", r.id, "tools"),
        createdInRunId: r.created_in_run_id,
        firedRunId: r.fired_run_id,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }),
    );

  const fromStateRow = (r: ProactiveStateRow): BotProactiveState => ({
    botId: r.bot_id as BotId,
    userId: r.user_id as UserId,
    ...(r.last_checkin_at !== null ? { lastCheckinAt: r.last_checkin_at } : {}),
    ...(r.last_sent_at !== null ? { lastSentAt: r.last_sent_at } : {}),
    sentTimestamps: parseTimestamps(r.sent_timestamps, r.bot_id),
    updatedAt: r.updated_at,
  });

  const getFollowup = (userId: UserId, id: FollowupId): BotFollowup | null => {
    const row = db
      .query<FollowupRow, [string, string]>(
        `SELECT ${F_COLS} FROM bot_followups WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromFollowupRow(row) : null;
  };

  const getState = (userId: UserId, botId: BotId): BotProactiveState | null => {
    const row = db
      .query<ProactiveStateRow, [string, string]>(
        `SELECT bot_id, user_id, last_checkin_at, last_sent_at, sent_timestamps, updated_at
         FROM bot_proactive_state WHERE bot_id = ? AND user_id = ?`,
      )
      .get(botId, userId);
    return row ? fromStateRow(row) : null;
  };

  return {
    createFollowup(userId: UserId, input: NewFollowup): BotFollowup {
      const f = parseInput(BotFollowup, "followup", {
        ...input,
        userId,
        status: input.status ?? "pending",
      });
      db.query(
        `INSERT INTO bot_followups (${F_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        f.id,
        f.userId,
        f.botId,
        f.conversationId,
        f.title,
        f.prompt,
        f.runAt,
        f.status,
        jsonOrNull(f.tools),
        f.createdInRunId ?? null,
        f.firedRunId ?? null,
        f.createdAt,
        f.updatedAt,
      );
      return getFollowup(userId, f.id) as BotFollowup;
    },
    getFollowup,
    listFollowups(
      userId: UserId,
      opts: { botId?: BotId; status?: FollowupStatus; limit?: number } = {},
    ): BotFollowup[] {
      const botId = opts.botId ?? null;
      const status = opts.status ?? null;
      return db
        .query<
          FollowupRow,
          [
            string,
            string | null,
            string | null,
            string | null,
            string | null,
            number,
          ]
        >(
          `SELECT ${F_COLS} FROM bot_followups
           WHERE user_id = ? AND (? IS NULL OR bot_id = ?) AND (? IS NULL OR status = ?)
           ORDER BY run_at ASC, rowid ASC LIMIT ?`,
        )
        .all(
          userId,
          botId,
          botId,
          status,
          status,
          opts.limit ?? FOLLOWUP_MAX_PER_USER,
        )
        .map(fromFollowupRow);
    },
    countPending(userId: UserId): number {
      return (
        db
          .query<{ cnt: number }, [string]>(
            "SELECT COUNT(*) AS cnt FROM bot_followups WHERE user_id = ? AND status = 'pending'",
          )
          .get(userId)?.cnt ?? 0
      );
    },
    dueFollowups(atMs: number): BotFollowup[] {
      return db
        .query<FollowupRow, [number]>(
          `SELECT f.id, f.user_id, f.bot_id, f.conversation_id, f.title, f.prompt, f.run_at, f.status,
                  f.tools, f.created_in_run_id, f.fired_run_id, f.created_at, f.updated_at
           FROM bot_followups f
           JOIN users u ON u.id = f.user_id
           WHERE f.status = 'pending' AND f.run_at <= ? AND u.disabled = 0
           ORDER BY f.run_at ASC, f.rowid ASC`,
        )
        .all(atMs)
        .map(fromFollowupRow);
    },
    isUserActive(userId: UserId): boolean {
      const row = db
        .query<{ disabled: number }, [string]>(
          "SELECT disabled FROM users WHERE id = ?",
        )
        .get(userId);
      return row !== null && row.disabled === 0;
    },
    updateFollowupStatus(
      id: FollowupId,
      status: FollowupStatus,
      opts: { firedRunId?: RunId; updatedAt: number },
    ): void {
      if (opts.firedRunId !== undefined) {
        db.query(
          "UPDATE bot_followups SET status = ?, fired_run_id = ?, updated_at = ? WHERE id = ?",
        ).run(status, opts.firedRunId, opts.updatedAt, id);
      } else {
        db.query(
          "UPDATE bot_followups SET status = ?, updated_at = ? WHERE id = ?",
        ).run(status, opts.updatedAt, id);
      }
    },
    cancelFollowup(userId: UserId, id: FollowupId, atMs: number): boolean {
      return (
        db
          .query(
            "UPDATE bot_followups SET status = 'cancelled', updated_at = ? WHERE id = ? AND user_id = ? AND status = 'pending'",
          )
          .run(atMs, id, userId).changes > 0
      );
    },
    deleteForBot(botId: BotId): void {
      db.query("DELETE FROM bot_followups WHERE bot_id = ?").run(botId);
      db.query("DELETE FROM bot_proactive_state WHERE bot_id = ?").run(botId);
    },
    getState,
    upsertState(
      userId: UserId,
      botId: BotId,
      patch: {
        lastCheckinAt?: number;
        lastSentAt?: number;
        sentTimestamps?: number[];
        updatedAt: number;
      },
    ): BotProactiveState {
      const prev = getState(userId, botId);
      const nextCheckin = patch.lastCheckinAt ?? prev?.lastCheckinAt ?? null;
      const nextSent = patch.lastSentAt ?? prev?.lastSentAt ?? null;
      const nextTimestamps = patch.sentTimestamps ?? prev?.sentTimestamps ?? [];
      db.query(
        `INSERT INTO bot_proactive_state
           (bot_id, user_id, last_checkin_at, last_sent_at, sent_timestamps, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (bot_id) DO UPDATE SET
           user_id = excluded.user_id,
           last_checkin_at = excluded.last_checkin_at,
           last_sent_at = excluded.last_sent_at,
           sent_timestamps = excluded.sent_timestamps,
           updated_at = excluded.updated_at`,
      ).run(
        botId,
        userId,
        nextCheckin,
        nextSent,
        json(nextTimestamps),
        patch.updatedAt,
      );
      return {
        botId,
        userId,
        ...(nextCheckin !== null ? { lastCheckinAt: nextCheckin } : {}),
        ...(nextSent !== null ? { lastSentAt: nextSent } : {}),
        sentTimestamps: nextTimestamps,
        updatedAt: patch.updatedAt,
      };
    },
    lastConversationMessageAt(
      userId: UserId,
      conversationId: ConversationId,
    ): number | null {
      return (
        db
          .query<{ ts: number | null }, [string, string]>(
            "SELECT MAX(created_at) AS ts FROM messages WHERE user_id = ? AND conversation_id = ?",
          )
          .get(userId, conversationId)?.ts ?? null
      );
    },
    hasAssistantMessageForRun(userId: UserId, runId: RunId): boolean {
      return (
        db
          .query<{ ok: number }, [string, string]>(
            "SELECT 1 AS ok FROM messages WHERE user_id = ? AND run_id = ? AND role = 'assistant' LIMIT 1",
          )
          .get(userId, runId) !== null
      );
    },
    listProactiveBots(): Array<{ userId: UserId; bot: Bot }> {
      return db
        .query<{ id: string; user_id: string }, []>(
          `SELECT b.id, b.user_id FROM bots b
           JOIN users u ON u.id = b.user_id
           WHERE b.archived_at IS NULL AND b.proactive IS NOT NULL AND u.disabled = 0
           ORDER BY b.created_at ASC, b.rowid ASC`,
        )
        .all()
        .flatMap((r) => {
          const bot = storage.bots.get(r.user_id as UserId, r.id as BotId);
          return bot?.proactive && bot.proactive.mode !== "off"
            ? [{ userId: r.user_id as UserId, bot }]
            : [];
        });
    },
    /** Batched query: proactive bots + state + main conversation + last message timestamp. */
    listProactiveCheckInCandidates(): ProactiveCheckInCandidate[] {
      const rows = db
        .query<
          {
            id: string;
            user_id: string;
            last_checkin_at: number | null;
            last_sent_at: number | null;
            sent_timestamps: string | null;
            state_updated_at: number | null;
            main_conv_id: string | null;
            last_msg_at: number | null;
          },
          []
        >(
          `SELECT b.id, b.user_id,
                  s.last_checkin_at, s.last_sent_at, s.sent_timestamps, s.updated_at AS state_updated_at,
                  (SELECT c.id FROM conversations c WHERE c.user_id = b.user_id AND c.bot_id = b.id AND c.kind = 'main' AND c.archived_at IS NULL ORDER BY c.created_at, c.rowid LIMIT 1) AS main_conv_id,
                  (SELECT MAX(m.created_at) FROM messages m WHERE m.user_id = b.user_id AND m.conversation_id = (SELECT c2.id FROM conversations c2 WHERE c2.user_id = b.user_id AND c2.bot_id = b.id AND c2.kind = 'main' AND c2.archived_at IS NULL ORDER BY c2.created_at, c2.rowid LIMIT 1)) AS last_msg_at
           FROM bots b
           JOIN users u ON u.id = b.user_id
           LEFT JOIN bot_proactive_state s ON s.bot_id = b.id AND s.user_id = b.user_id
           WHERE b.archived_at IS NULL AND b.proactive IS NOT NULL AND u.disabled = 0
           ORDER BY b.created_at ASC, b.rowid ASC`,
        )
        .all();
      const out: ProactiveCheckInCandidate[] = [];
      for (const r of rows) {
        const bot = storage.bots.get(r.user_id as UserId, r.id as BotId);
        if (bot?.proactive?.mode !== "proactive") continue;
        const state: BotProactiveState | null =
          r.state_updated_at !== null
            ? {
                botId: r.id as BotId,
                userId: r.user_id as UserId,
                ...(r.last_checkin_at !== null
                  ? { lastCheckinAt: r.last_checkin_at }
                  : {}),
                ...(r.last_sent_at !== null
                  ? { lastSentAt: r.last_sent_at }
                  : {}),
                sentTimestamps: r.sent_timestamps
                  ? parseTimestamps(r.sent_timestamps, r.id)
                  : [],
                updatedAt: r.state_updated_at,
              }
            : null;
        out.push({
          userId: r.user_id as UserId,
          bot,
          state,
          mainConversationId: r.main_conv_id as ConversationId | null,
          lastMainMessageAt: r.last_msg_at,
        });
      }
      return out;
    },
  };
}

export type ProactiveRepo = ReturnType<typeof createProactiveRepo>;

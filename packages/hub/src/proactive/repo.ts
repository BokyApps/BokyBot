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

export type NewFollowup = Omit<
  BotFollowup,
  "userId" | "status" | "firedRunId"
> & {
  status?: FollowupStatus;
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

  const fromStateRow = (r: ProactiveStateRow): BotProactiveState => {
    const raw = readJson(
      r.sent_timestamps,
      "bot_proactive_state",
      r.bot_id,
      "sent_timestamps",
    );
    const sentTimestamps = Array.isArray(raw)
      ? raw.filter(
          (v): v is number => typeof v === "number" && Number.isFinite(v),
        )
      : [];
    return {
      botId: r.bot_id as BotId,
      userId: r.user_id as UserId,
      ...(r.last_checkin_at !== null
        ? { lastCheckinAt: r.last_checkin_at }
        : {}),
      ...(r.last_sent_at !== null ? { lastSentAt: r.last_sent_at } : {}),
      sentTimestamps,
      updatedAt: r.updated_at,
    };
  };

  const getFollowup = (userId: UserId, id: FollowupId): BotFollowup | null => {
    const row = db
      .query<FollowupRow, [string, string]>(
        `SELECT id, user_id, bot_id, conversation_id, title, prompt, run_at, status,
                tools, created_in_run_id, fired_run_id, created_at, updated_at
         FROM bot_followups
         WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromFollowupRow(row) : null;
  };

  return {
    createFollowup(userId: UserId, input: NewFollowup): BotFollowup {
      const f = parseInput(BotFollowup, "followup", {
        ...input,
        userId,
        status: input.status ?? "pending",
      });
      db.query(
        `INSERT INTO bot_followups
           (id, user_id, bot_id, conversation_id, title, prompt, run_at, status,
            tools, created_in_run_id, fired_run_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      opts: {
        botId?: BotId;
        status?: FollowupStatus;
        limit?: number;
      } = {},
    ): BotFollowup[] {
      const botId = opts.botId ?? null;
      const status = opts.status ?? null;
      const limit = opts.limit ?? FOLLOWUP_MAX_PER_USER;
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
          `SELECT id, user_id, bot_id, conversation_id, title, prompt, run_at, status,
                  tools, created_in_run_id, fired_run_id, created_at, updated_at
           FROM bot_followups
           WHERE user_id = ?
             AND (? IS NULL OR bot_id = ?)
             AND (? IS NULL OR status = ?)
           ORDER BY run_at ASC, rowid ASC
           LIMIT ?`,
        )
        .all(userId, botId, botId, status, status, limit)
        .map(fromFollowupRow);
    },

    countPending(userId: UserId): number {
      const row = db
        .query<{ cnt: number }, [string]>(
          `SELECT COUNT(*) AS cnt FROM bot_followups WHERE user_id = ? AND status = 'pending'`,
        )
        .get(userId);
      return row?.cnt ?? 0;
    },

    dueFollowups(atMs: number): BotFollowup[] {
      return db
        .query<FollowupRow, [number]>(
          `SELECT f.id, f.user_id, f.bot_id, f.conversation_id, f.title, f.prompt, f.run_at, f.status,
                  f.tools, f.created_in_run_id, f.fired_run_id, f.created_at, f.updated_at
           FROM bot_followups f
           JOIN users u ON u.id = f.user_id
           WHERE f.status = 'pending'
             AND f.run_at <= ?
             AND u.disabled = 0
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
          `UPDATE bot_followups
           SET status = ?, fired_run_id = ?, updated_at = ?
           WHERE id = ?`,
        ).run(status, opts.firedRunId, opts.updatedAt, id);
      } else {
        db.query(
          `UPDATE bot_followups
           SET status = ?, updated_at = ?
           WHERE id = ?`,
        ).run(status, opts.updatedAt, id);
      }
    },

    cancelFollowup(userId: UserId, id: FollowupId, atMs: number): boolean {
      const res = db
        .query(
          `UPDATE bot_followups
           SET status = 'cancelled', updated_at = ?
           WHERE id = ? AND user_id = ? AND status = 'pending'`,
        )
        .run(atMs, id, userId);
      return res.changes > 0;
    },

    deleteForBot(botId: BotId): void {
      db.query("DELETE FROM bot_followups WHERE bot_id = ?").run(botId);
      db.query("DELETE FROM bot_proactive_state WHERE bot_id = ?").run(botId);
    },

    getState(userId: UserId, botId: BotId): BotProactiveState | null {
      const row = db
        .query<ProactiveStateRow, [string, string]>(
          `SELECT bot_id, user_id, last_checkin_at, last_sent_at, sent_timestamps, updated_at
           FROM bot_proactive_state
           WHERE bot_id = ? AND user_id = ?`,
        )
        .get(botId, userId);
      return row ? fromStateRow(row) : null;
    },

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
      const existing = db
        .query<ProactiveStateRow, [string, string]>(
          `SELECT bot_id, user_id, last_checkin_at, last_sent_at, sent_timestamps, updated_at
           FROM bot_proactive_state
           WHERE bot_id = ? AND user_id = ?`,
        )
        .get(botId, userId);
      const prev = existing ? fromStateRow(existing) : undefined;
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
      const row = db
        .query<{ ts: number | null }, [string, string]>(
          `SELECT MAX(created_at) AS ts
           FROM messages
           WHERE user_id = ? AND conversation_id = ?`,
        )
        .get(userId, conversationId);
      return row?.ts ?? null;
    },

    hasAssistantMessageForRun(userId: UserId, runId: RunId): boolean {
      const row = db
        .query<{ ok: number }, [string, string]>(
          `SELECT 1 AS ok
           FROM messages
           WHERE user_id = ? AND run_id = ? AND role = 'assistant'
           LIMIT 1`,
        )
        .get(userId, runId);
      return row !== null;
    },

    listProactiveBots(): Array<{ userId: UserId; bot: Bot }> {
      const rows = db
        .query<{ id: string; user_id: string }, []>(
          `SELECT b.id, b.user_id
           FROM bots b
           JOIN users u ON u.id = b.user_id
           WHERE b.archived_at IS NULL
             AND b.proactive IS NOT NULL
             AND u.disabled = 0
           ORDER BY b.created_at ASC, b.rowid ASC`,
        )
        .all();
      const out: Array<{ userId: UserId; bot: Bot }> = [];
      for (const r of rows) {
        const bot = storage.bots.get(r.user_id as UserId, r.id as BotId);
        if (bot?.proactive && bot.proactive.mode !== "off") {
          out.push({ userId: r.user_id as UserId, bot });
        }
      }
      return out;
    },
  };
}

export type ProactiveRepo = ReturnType<typeof createProactiveRepo>;

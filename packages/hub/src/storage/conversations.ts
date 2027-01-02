import type { Database } from "bun:sqlite";
import {
  type BotId,
  Conversation,
  type ConversationExternalApp,
  type ConversationId,
  type ExternalAppId,
  type UserId,
} from "@bokybot/protocol";
import {
  atomically,
  type Bind,
  type Clock,
  compact,
  type Input,
  json,
  type Patch,
  pageSize,
  parseInput,
  parseStored,
  patchEntity,
} from "./util.ts";

interface ConversationRow {
  id: string;
  user_id: string;
  bot_id: string;
  title: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  kind: string | null;
  expiry_days: number | null;
}

export type NewConversation = Omit<
  Input<typeof Conversation>,
  "id" | "userId"
> & { id: ConversationId };
export type ConversationPatch = Patch<
  Conversation,
  "title" | "updatedAt" | "archivedAt" | "expiryDays"
>;
const MUTABLE = ["title", "updatedAt", "archivedAt", "expiryDays"];

export interface ConversationHistoryListOptions {
  botId?: BotId;
  conversationId?: ConversationId;
  query?: string;
  sinceMs?: number;
  beforeMs?: number;
  includeArchived?: boolean;
  limit?: number;
}

export interface ConversationHistorySummary {
  id: ConversationId;
  title: string;
  botId: BotId;
  botName: string;
  kind?: "main" | "topic";
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
  messageCount: number;
}

interface ConversationHistoryRow {
  id: string;
  title: string;
  bot_id: string;
  bot_name: string;
  kind: string | null;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  message_count: number;
}

export function conversationsRepo(
  db: Database,
  now: Clock,
  sharing: () => boolean = () => true,
) {
  const qParticipantsOf = db.query<
    { bot_id: string },
    [string, string, number]
  >(
    `SELECT p.bot_id FROM conversation_participant_bots p
     JOIN bots b ON b.id = p.bot_id
     WHERE p.user_id = ? AND p.conversation_id = ? AND p.removed_at IS NULL
       AND (p.position = 0 OR (
         b.archived_at IS NULL
         AND (b.user_id = p.user_id OR (? = 1 AND b.visibility = 'shared'
           AND EXISTS (SELECT 1 FROM json_each(b.shared_with) WHERE value = p.user_id)
           AND EXISTS (SELECT 1 FROM users u WHERE u.id = b.user_id AND u.disabled = 0)))))
     ORDER BY p.position, p.rowid`,
  );
  const qParticipantsFor = db.query<
    { conversation_id: string; bot_id: string },
    [string, number]
  >(
    `SELECT p.conversation_id, p.bot_id FROM conversation_participant_bots p
     JOIN bots b ON b.id = p.bot_id
     WHERE p.conversation_id IN (SELECT value FROM json_each(?))
       AND p.removed_at IS NULL
       AND (p.position = 0 OR (
         b.archived_at IS NULL
         AND (b.user_id = p.user_id OR (? = 1 AND b.visibility = 'shared'
           AND EXISTS (SELECT 1 FROM json_each(b.shared_with) WHERE value = p.user_id)
           AND EXISTS (SELECT 1 FROM users u WHERE u.id = b.user_id AND u.disabled = 0)))))
     ORDER BY p.position, p.rowid`,
  );
  const qExternalAppsFor = db.query<
    { conversation_id: string; id: string; name: string; slug: string },
    [string]
  >(
    `SELECT t.conversation_id, a.id, a.name, a.slug
     FROM external_app_threads t
     JOIN external_apps a ON a.id = t.app_id
     JOIN conversations c ON c.id = t.conversation_id AND c.user_id = a.user_id
     WHERE t.conversation_id IN (SELECT value FROM json_each(?))`,
  );
  const qGet = db.query<ConversationRow, [string, string]>(
    `SELECT id, user_id, bot_id, title, created_at, updated_at, archived_at, kind, expiry_days FROM conversations WHERE id = ? AND user_id = ?`,
  );
  const qInsert = db.query<void, Bind[]>(
    `INSERT INTO conversations
       (id, user_id, bot_id, title, created_at, updated_at, archived_at, kind, expiry_days, run_record)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qInsertPart = db.query<void, [string, string, string, number, number]>(
    `INSERT INTO conversation_participant_bots (user_id, conversation_id, bot_id, position, added_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const qRemoveParts = db.query<void, [number, string, string]>(
    `UPDATE conversation_participant_bots SET removed_at = ?
     WHERE user_id = ? AND conversation_id = ? AND removed_at IS NULL`,
  );
  const qUpsertPart = db.query<void, [string, string, string, number, number]>(
    `INSERT INTO conversation_participant_bots (user_id, conversation_id, bot_id, position, added_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (conversation_id, bot_id) DO UPDATE SET
       position = excluded.position, added_at = excluded.added_at, removed_at = NULL`,
  );
  const qVisibleBot = db.query<{ id: string }, [string, string, number]>(
    `SELECT id FROM bots
     WHERE id = ?1 AND archived_at IS NULL
       AND (user_id = ?2 OR (?3 = 1 AND visibility = 'shared'
         AND EXISTS (SELECT 1 FROM json_each(shared_with) WHERE value = ?2)
         AND EXISTS (SELECT 1 FROM users u WHERE u.id = bots.user_id AND u.disabled = 0)))`,
  );
  const qReassignLead = db.query<void, [string, number, string, string]>(
    "UPDATE conversations SET bot_id = ?, updated_at = ? WHERE id = ? AND user_id = ?",
  );
  const qList = db.query<ConversationRow, [string, number, number]>(
    `SELECT id, user_id, bot_id, title, created_at, updated_at, archived_at, kind, expiry_days FROM conversations
     WHERE user_id = ? AND (? = 1 OR archived_at IS NULL)
     ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
  );
  const qUpdate = db.query<void, Bind[]>(
    "UPDATE conversations SET title = ?, updated_at = ?, archived_at = ?, expiry_days = ? WHERE id = ? AND user_id = ?",
  );
  const qMain = db.query<ConversationRow, [string, string]>(
    `SELECT id, user_id, bot_id, title, created_at, updated_at, archived_at, kind, expiry_days FROM conversations
     WHERE user_id = ? AND bot_id = ? AND kind = 'main' AND archived_at IS NULL
     ORDER BY created_at, rowid LIMIT 1`,
  );
  const qExpired = db.query<ConversationRow, [number]>(
    `SELECT id, user_id, bot_id, title, created_at, updated_at, archived_at, kind, expiry_days FROM conversations c
     WHERE c.kind = 'topic' AND c.archived_at IS NULL AND c.expiry_days IS NOT NULL
       AND c.updated_at < ? - c.expiry_days * 86400000
       AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = c.id AND r.status IN ('queued', 'running', 'awaiting_approval'))
       AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.conversation_id = c.id AND a.status = 'pending')`,
  );
  const qRunRecord = db.query<{ run_record: number | null }, [string, string]>(
    "SELECT run_record FROM conversations WHERE id = ? AND user_id = ?",
  );
  const qAllWithBot = db.query<ConversationRow, [string]>(
    `SELECT id, user_id, bot_id, title, created_at, updated_at, archived_at, kind, expiry_days FROM conversations WHERE bot_id = ?`,
  );
  const qPartRowsForBot = db.query<
    { user_id: string; conversation_id: string },
    [string]
  >(
    "SELECT DISTINCT user_id, conversation_id FROM conversation_participant_bots WHERE bot_id = ?",
  );
  const qDropBotParts = db.query<void, [string]>(
    "DELETE FROM conversation_participant_bots WHERE bot_id = ?",
  );
  const qOthersWithBot = db.query<ConversationRow, Bind[]>(
    `SELECT c.id, c.user_id, c.bot_id, c.title, c.created_at, c.updated_at, c.archived_at, c.kind, c.expiry_days FROM conversations c
     WHERE (c.bot_id = ?1 OR c.id IN (SELECT conversation_id FROM conversation_participant_bots WHERE bot_id = ?1))
       AND (?2 IS NULL OR c.id = ?2)
       AND c.user_id != ?3 AND c.archived_at IS NULL AND c.created_at >= ?4
     ORDER BY c.updated_at DESC, c.rowid DESC LIMIT ?5`,
  );
  const qDelete = db.query<void, [string, string]>(
    "DELETE FROM conversations WHERE id = ? AND user_id = ?",
  );
  const qListHistory = db.query<ConversationHistoryRow, Bind[]>(
    `SELECT
       c.id AS id,
       c.title AS title,
       c.bot_id AS bot_id,
       COALESCE(b.name, '') AS bot_name,
       c.kind AS kind,
       c.created_at AS created_at,
       c.updated_at AS updated_at,
       c.archived_at AS archived_at,
       (
         SELECT COUNT(*)
         FROM messages m
         WHERE m.user_id = c.user_id
           AND m.conversation_id = c.id
           AND m.boundary IS NULL
           AND m.boundary_kind IS NULL
           AND m.is_final = 1
           AND m.role IN ('user', 'assistant')
       ) AS message_count
     FROM conversations c
     LEFT JOIN bots b ON b.id = c.bot_id
     WHERE c.user_id = ?1
       AND COALESCE(c.run_record, 0) = 0
       AND (?2 = 1 OR c.archived_at IS NULL)
       AND (?3 IS NULL OR c.bot_id = ?3)
       AND (?4 IS NULL OR c.id = ?4)
       AND (?5 IS NULL OR instr(lower(c.title), lower(?5)) > 0)
       AND (?6 IS NULL OR c.updated_at >= ?6)
       AND (?7 IS NULL OR c.updated_at <= ?7)
     ORDER BY c.updated_at DESC, c.rowid DESC
     LIMIT ?8`,
  );

  const participantsOf = (userId: string, conversationId: string): BotId[] =>
    qParticipantsOf
      .all(userId, conversationId, sharing() ? 1 : 0)
      .map((r) => r.bot_id as BotId);

  const participantsFor = (ids: readonly string[]): Map<string, BotId[]> => {
    const out = new Map<string, BotId[]>();
    if (ids.length === 0) return out;
    for (const r of qParticipantsFor.all(json(ids), sharing() ? 1 : 0)) {
      const list = out.get(r.conversation_id);
      if (list) list.push(r.bot_id as BotId);
      else out.set(r.conversation_id, [r.bot_id as BotId]);
    }
    return out;
  };

  const externalAppsFor = (
    ids: readonly string[],
  ): Map<string, ConversationExternalApp> => {
    const out = new Map<string, ConversationExternalApp>();
    if (ids.length === 0) return out;
    for (const r of qExternalAppsFor.all(json(ids))) {
      out.set(r.conversation_id, {
        id: r.id as ExternalAppId,
        name: r.name,
        slug: r.slug,
      });
    }
    return out;
  };

  const fromRow = (
    r: ConversationRow,
    participants?: BotId[],
    external?: ConversationExternalApp | null,
  ): Conversation => {
    const ids = participants ?? participantsOf(r.user_id, r.id);
    const externalApp =
      external === undefined
        ? (externalAppsFor([r.id]).get(r.id) ?? null)
        : external;
    const kind =
      r.kind === "main"
        ? ("main" as const)
        : r.kind === "topic"
          ? ("topic" as const)
          : undefined;
    const raw = compact({
      id: r.id,
      userId: r.user_id,
      botId: r.bot_id,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      archivedAt: r.archived_at,
      ...(ids.length > 0 ? { participantBotIds: ids } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(r.expiry_days !== null ? { expiryDays: r.expiry_days } : {}),
      ...(externalApp !== null ? { externalApp } : {}),
    });
    if (r.expiry_days === null && kind === "topic") raw.expiryDays = null;
    return parseStored(Conversation, "conversation", r.id, raw);
  };

  const hydrateMany = (rows: ConversationRow[]): Conversation[] => {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const byId = participantsFor(ids);
    const external = externalAppsFor(ids);
    return rows.map((r) =>
      fromRow(r, byId.get(r.id) ?? [], external.get(r.id) ?? null),
    );
  };

  const get = (userId: UserId, id: ConversationId): Conversation | null => {
    const row = qGet.get(id, userId);
    return row ? fromRow(row) : null;
  };

  const replaceParticipants = (
    userId: string,
    conversationId: string,
    ordered: readonly BotId[],
    ts: number,
  ) => {
    qRemoveParts.run(ts, userId, conversationId);
    ordered.forEach((id, position) => {
      qUpsertPart.run(userId, conversationId, id, position, ts);
    });
  };

  const conversations = {
    create(
      userId: UserId,
      input: NewConversation,
      options: { runRecord?: boolean } = {},
    ): Conversation {
      const c = parseInput(Conversation, "conversation", { ...input, userId });
      const participants = [c.botId, ...(c.participantBotIds ?? [])].filter(
        (id, i, all) => all.indexOf(id) === i,
      );
      atomically(db, () => {
        qInsert.run(
          c.id,
          c.userId,
          c.botId,
          c.title,
          c.createdAt,
          c.updatedAt,
          c.archivedAt ?? null,
          c.kind ?? null,
          c.expiryDays ?? null,
          options.runRecord ? 1 : null,
        );
        participants.forEach((id, position) => {
          qInsertPart.run(userId, c.id, id, position, c.createdAt);
        });
      });
      return { ...c, participantBotIds: participants };
    },

    get,

    participants(userId: UserId, conversationId: ConversationId): BotId[] {
      return participantsOf(userId, conversationId);
    },

    setParticipants(
      userId: UserId,
      conversationId: ConversationId,
      botIds: readonly BotId[],
    ): BotId[] | null {
      const conversation = get(userId, conversationId);
      if (!conversation) return null;
      const ordered: BotId[] = [];
      for (const id of [conversation.botId, ...botIds]) {
        if (!ordered.includes(id)) ordered.push(id);
      }
      atomically(db, () =>
        replaceParticipants(userId, conversationId, ordered, now()),
      );
      return ordered;
    },

    reassignLead(
      userId: UserId,
      conversationId: ConversationId,
      newBotId: BotId,
    ): Conversation | null {
      return atomically(db, () => {
        const conversation = get(userId, conversationId);
        if (!conversation) return null;
        if (!qVisibleBot.get(newBotId, userId, sharing() ? 1 : 0)) return null;
        const ts = now();
        qReassignLead.run(newBotId, ts, conversationId, userId);
        const existing = participantsOf(userId, conversationId);
        const ordered: BotId[] = [newBotId];
        for (const id of existing) {
          if (!ordered.includes(id)) ordered.push(id);
        }
        replaceParticipants(userId, conversationId, ordered, ts);
        return get(userId, conversationId);
      });
    },

    list(
      userId: UserId,
      opts: {
        includeArchived?: boolean;
        limit?: number;
        prioritizeNonSettledTasks?: boolean;
      } = {},
    ): Conversation[] {
      const limit = pageSize(opts.limit);
      if (opts.prioritizeNonSettledTasks) {
        const rows = db
          .query<ConversationRow, [string, number, number]>(
            `SELECT id, user_id, bot_id, title, created_at, updated_at, archived_at, kind, expiry_days
             FROM conversations
             WHERE user_id = ? AND (? = 1 OR archived_at IS NULL)
             ORDER BY
               CASE
                 WHEN EXISTS (
                   SELECT 1 FROM tasks t
                   WHERE t.conversation_id = conversations.id
                     AND t.user_id = conversations.user_id
                     AND t.state = 'settled'
                 ) THEN 1
                 ELSE 0
               END,
               updated_at DESC,
               rowid DESC
             LIMIT ?`,
          )
          .all(userId, opts.includeArchived ? 1 : 0, limit);
        return hydrateMany(rows);
      }
      return hydrateMany(
        qList.all(userId, opts.includeArchived ? 1 : 0, limit),
      );
    },

    listHistory(
      userId: UserId,
      opts: ConversationHistoryListOptions = {},
    ): ConversationHistorySummary[] {
      const limit = pageSize(opts.limit, 15, 50);
      const query = opts.query?.trim() || null;
      const rows = qListHistory.all(
        userId,
        opts.includeArchived ? 1 : 0,
        opts.botId ?? null,
        opts.conversationId ?? null,
        query,
        opts.sinceMs ?? null,
        opts.beforeMs ?? null,
        limit,
      );
      return rows.map((r) => ({
        id: r.id as ConversationId,
        title: r.title,
        botId: r.bot_id as BotId,
        botName: r.bot_name,
        ...(r.kind === "main" || r.kind === "topic" ? { kind: r.kind } : {}),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        ...(r.archived_at !== null ? { archivedAt: r.archived_at } : {}),
        messageCount: r.message_count,
      }));
    },

    update(
      userId: UserId,
      id: ConversationId,
      patch: ConversationPatch,
    ): Conversation | null {
      const next = patchEntity(
        "conversation",
        Conversation,
        get(userId, id),
        patch,
        MUTABLE,
        (merged, current) => {
          if (!("updatedAt" in patch)) merged.updatedAt = now();
          if (current.kind === "topic" && patch.expiryDays === null) {
            merged.expiryDays = null;
          }
        },
      );
      if (!next) return null;
      qUpdate.run(
        next.title,
        next.updatedAt,
        next.archivedAt ?? null,
        next.expiryDays ?? null,
        id,
        userId,
      );
      return next;
    },

    main(userId: UserId, botId: BotId): Conversation | null {
      const row = qMain.get(userId, botId);
      return row ? fromRow(row) : null;
    },

    getOrCreateMain(
      userId: UserId,
      input: { id: ConversationId; botId: BotId; title: string; at: number },
    ): Conversation {
      return atomically(db, () => {
        const existing = conversations.main(userId, input.botId);
        if (existing) return existing;
        return conversations.create(userId, {
          id: input.id,
          botId: input.botId,
          title: input.title,
          createdAt: input.at,
          updatedAt: input.at,
          kind: "main",
        });
      });
    },

    expiredTopics(at: number): Conversation[] {
      return qExpired.all(at).map((row) => fromRow(row));
    },

    isRunRecord(userId: UserId, id: ConversationId): boolean {
      return qRunRecord.get(id, userId)?.run_record === 1;
    },

    listAllWithBot(botId: BotId): Conversation[] {
      return hydrateMany(qAllWithBot.all(botId));
    },

    dropBotFromParticipants(
      botId: BotId,
    ): { userId: UserId; conversationId: ConversationId }[] {
      const rows = qPartRowsForBot.all(botId);
      qDropBotParts.run(botId);
      return rows.map((r) => ({
        userId: r.user_id as UserId,
        conversationId: r.conversation_id as ConversationId,
      }));
    },

    listOthersWithBot(
      botId: BotId,
      ownerId: UserId,
      since: number,
      limit = 200,
    ): Conversation[] {
      return hydrateMany(
        qOthersWithBot.all(
          botId,
          null,
          ownerId,
          since,
          pageSize(limit, 200, 200),
        ),
      );
    },

    getOtherWithBot(
      botId: BotId,
      ownerId: UserId,
      id: ConversationId,
      since: number,
    ): Conversation | null {
      const row = qOthersWithBot.get(botId, id, ownerId, since, 1);
      return row ? fromRow(row) : null;
    },

    delete(userId: UserId, id: ConversationId): boolean {
      return qDelete.run(id, userId).changes > 0;
    },
  };
  return conversations;
}

export type ConversationsRepo = ReturnType<typeof conversationsRepo>;

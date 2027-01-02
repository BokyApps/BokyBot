import type { Database } from "bun:sqlite";
import {
  type AttachmentId,
  type BotId,
  type ConversationExternalApp,
  type ConversationId,
  type ExternalAppId,
  Message,
  type MessageId,
  type MessageRole,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import {
  type Bind,
  bit,
  type Input,
  jsonOrNull,
  type Patch,
  pageSize,
  parseInput,
  patchEntity,
  rowMapper,
} from "./util.ts";

interface MessageRow {
  id: string;
  user_id: string;
  conversation_id: string;
  role: string;
  text: string;
  is_final: number;
  run_id: string | null;
  device_id: string | null;
  attachments: string | null;
  desktops: string | null;
  requested_by: string | null;
  boundary: string | null;
  email: string | null;
  reply_to_message_id: string | null;
  reply_to: string | null;
  created_at: number;
}

export type NewMessage = Omit<Input<typeof Message>, "id" | "userId"> & {
  id: MessageId;
};
export type MessagePatch = Patch<
  Message,
  "text" | "final" | "runId" | "attachments" | "desktops" | "email"
>;
const MUTABLE = ["text", "final", "runId", "attachments", "desktops", "email"];

export type HistoryMessageRole = "user" | "assistant";

export interface MessageHistorySearchOptions {
  conversationId?: ConversationId;
  respectRestart?: boolean;
  botId?: BotId;
  sinceMs?: number;
  beforeMs?: number;
  role?: HistoryMessageRole;
  limit?: number;
}

export interface MessageHistoryHit {
  messageId: MessageId;
  conversationId: ConversationId;
  conversationTitle: string;
  botId: BotId;
  botName: string;
  role: HistoryMessageRole;
  createdAt: number;
  text: string;
}

export interface MessageWindowEntry {
  id: MessageId;
  role: HistoryMessageRole;
  text: string;
  createdAt: number;
}

export interface MessageReadWindowOptions {
  conversationId?: ConversationId;
  before?: number;
  after?: number;
  respectRestart?: boolean;
}

export interface MessageWindow {
  conversationId: ConversationId;
  conversationTitle: string;
  botId: BotId;
  botName: string;
  targetMessageId: MessageId;
  messages: MessageWindowEntry[];
}

export interface ConversationWindow {
  conversationId: ConversationId;
  conversationTitle: string;
  botId: BotId;
  botName: string;
  messages: MessageWindowEntry[];
}

interface SearchHistoryRow {
  message_id: string;
  conversation_id: string;
  conversation_title: string;
  bot_id: string;
  bot_name: string;
  role: string;
  created_at: number;
  text: string;
}

interface WindowTargetRow {
  rid: number;
  id: string;
  conversation_id: string;
  conversation_title: string;
  bot_id: string;
  bot_name: string;
  role: string;
  text: string;
  created_at: number;
}

interface WindowEntryRow {
  id: string;
  role: string;
  text: string;
  created_at: number;
}

interface ConversationMetaRow {
  conversation_id: string;
  conversation_title: string;
  bot_id: string;
  bot_name: string;
}

const MAX_FTS_TERMS = 8;
const MAX_FTS_TERM_CHARS = 64;

/**
 * Extracts normalized, deduplicated search terms from arbitrary user/bot text.
 * Uses NFC normalization so combining marks stay attached to their base letters,
 * drops single-character tokens, and bounds term count to prevent prefix-scan DoS.
 */
export function extractFtsTerms(raw: string): string[] {
  const matches = raw.normalize("NFC").match(/[\p{L}\p{N}\p{M}]+/gu);
  if (!matches || matches.length === 0) return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const rawTerm of matches) {
    const token = rawTerm.slice(0, MAX_FTS_TERM_CHARS);
    if (token.length < 2) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(token);
    if (terms.length >= MAX_FTS_TERMS) break;
  }
  return terms;
}

function formatFtsTerm(token: string): string {
  return token.length >= 3 ? `"${token}"*` : `"${token}"`;
}

/**
 * Converts arbitrary user/bot search text into a safe FTS5 MATCH expression.
 * Strips all FTS5 syntax/operator characters and quotes every extracted token
 * (applying prefix wildcards only for terms of length >= 3) so FTS5 keywords
 * (`OR`, `AND`, `NOT`, `NEAR`) and punctuation can never trigger a SQLite syntax error.
 */
export function buildFtsQuery(
  raw: string,
  mode: "and" | "or" = "and",
): string | null {
  const terms = extractFtsTerms(raw);
  if (terms.length === 0) return null;
  return terms.map(formatFtsTerm).join(mode === "or" ? " OR " : " ");
}

function clampWindowCount(n: number | undefined, fallback: number): number {
  if (n === undefined || !Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(10, Math.trunc(n)));
}

export function messagesRepo(db: Database) {
  const fromRow = rowMapper<MessageRow, Message>(
    Message,
    "message",
    (r) => r.id,
    (r, j) => ({
      id: r.id,
      userId: r.user_id,
      conversationId: r.conversation_id,
      role: r.role,
      text: r.text,
      final: r.is_final === 1,
      runId: r.run_id,
      deviceId: r.device_id,
      attachments: j("attachments", r.attachments),
      desktops: j("desktops", r.desktops),
      requestedBy: j("requestedBy", r.requested_by),
      boundary: j("boundary", r.boundary),
      replyToMessageId: r.reply_to_message_id,
      replyTo: j("replyTo", r.reply_to),
      email: j("email", r.email),
      createdAt: r.created_at,
    }),
  );

  const qGet = db.query<MessageRow, [string, string]>(
    `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, desktops, requested_by, boundary, email, created_at, reply_to_message_id, reply_to FROM messages WHERE id = ? AND user_id = ?`,
  );
  const qRestartAnchor = db.query<{ rid: number }, [string, string]>(
    `SELECT rowid AS rid FROM messages
     WHERE user_id = ? AND conversation_id = ? AND boundary_kind = 'restart'
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  const qInsert = db.query<void, Bind[]>(
    `INSERT INTO messages
       (id, user_id, conversation_id, role, device_id, requested_by, boundary, boundary_kind, created_at, reply_to_message_id, reply_to,
        text, is_final, run_id, attachments, desktops, email)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qHasFinal = db.query<{ one: number }, [string, string, string]>(
    `SELECT 1 AS one FROM messages
     WHERE user_id = ? AND conversation_id = ? AND run_id = ? AND role = 'assistant' AND is_final = 1 LIMIT 1`,
  );
  const qFinalForRun = db.query<MessageRow, [string, string, string]>(
    `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, desktops, requested_by, boundary, email, created_at, reply_to_message_id, reply_to FROM messages
     WHERE user_id = ? AND conversation_id = ? AND run_id = ? AND role = 'assistant' AND is_final = 1
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  const qListByConv = db.query<MessageRow, [string, string, number]>(
    `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, desktops, requested_by, boundary, email, created_at, reply_to_message_id, reply_to FROM (
       SELECT rowid AS rid, * FROM messages WHERE user_id = ? AND conversation_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?
     ) ORDER BY created_at, rid`,
  );
  const qLatest = db.query<MessageRow, [string, string]>(
    `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, desktops, requested_by, boundary, email, created_at, reply_to_message_id, reply_to FROM messages WHERE user_id = ? AND conversation_id = ?
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  const qHistorySince = db.query<MessageRow, [string, string, number, number]>(
    `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, desktops, requested_by, boundary, email, created_at, reply_to_message_id, reply_to FROM (
       SELECT rowid AS rid, * FROM messages
       WHERE user_id = ? AND conversation_id = ? AND rowid > ? AND boundary_kind IS NULL
       ORDER BY created_at DESC, rowid DESC LIMIT ?
     ) ORDER BY created_at, rid`,
  );
  const qHistoryGet = db.query<MessageRow, [string, string, string, number]>(
    `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, desktops, requested_by, boundary, email, created_at, reply_to_message_id, reply_to FROM messages
     WHERE id = ? AND user_id = ? AND conversation_id = ? AND boundary_kind IS NULL AND rowid > ?`,
  );
  const qAnchor = db.query<
    { created_at: number; rid: number },
    [string, string, string]
  >(
    "SELECT created_at, rowid AS rid FROM messages WHERE id = ? AND user_id = ? AND conversation_id = ?",
  );
  const qRowIdsFor = db.query<
    { id: string; rid: number },
    [string, string, string]
  >(
    `SELECT id, rowid AS rid FROM messages
     WHERE user_id = ? AND conversation_id = ?
       AND id IN (SELECT value FROM json_each(?))`,
  );
  const qRecentBefore = db.query<MessageRow, Bind[]>(
    `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, desktops, requested_by, boundary, email, created_at, reply_to_message_id, reply_to FROM (
       SELECT rowid AS rid, * FROM messages
       WHERE user_id = ? AND conversation_id = ?
         AND (created_at < ? OR (created_at = ? AND rowid < ?))
         AND (? IS NULL OR role = ?) AND (? = 0 OR is_final = 1)
       ORDER BY created_at DESC, rowid DESC LIMIT ?
     ) ORDER BY created_at, rid`,
  );
  const qPageBeforeAnchor = db.query<MessageRow, Bind[]>(
    `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, desktops, requested_by, boundary, email, created_at, reply_to_message_id, reply_to FROM (
       SELECT rowid AS rid, * FROM messages
       WHERE user_id = ? AND conversation_id = ?
         AND (created_at < ? OR (created_at = ? AND rowid < ?))
       ORDER BY created_at DESC, rowid DESC LIMIT ?
     ) ORDER BY created_at, rid`,
  );
  const qAttachmentIds = db.query<{ id: string }, [string, string]>(
    `SELECT DISTINCT json_extract(value, '$.id') AS id
     FROM messages m, json_each(m.attachments)
     WHERE m.user_id = ? AND m.conversation_id = ? AND m.attachments IS NOT NULL
       AND json_extract(value, '$.id') IS NOT NULL`,
  );
  const qAttachmentRef = db.query<{ n: number }, [string]>(
    `SELECT COUNT(*) AS n FROM messages
     WHERE attachments IS NOT NULL
       AND EXISTS (SELECT 1 FROM json_each(attachments) WHERE json_extract(value, '$.id') = ?)`,
  );
  const qUpdate = db.query<void, Bind[]>(
    "UPDATE messages SET text = ?, is_final = ?, run_id = ?, attachments = ?, desktops = ?, email = ? WHERE id = ? AND user_id = ?",
  );
  const qSetExtApp = db.query<void, Bind[]>(
    `INSERT INTO external_app_messages (message_id, user_id, app_id, app_name, app_slug, created_at)
     SELECT id, user_id, ?, ?, ?, ? FROM messages WHERE id = ? AND user_id = ?
     ON CONFLICT DO NOTHING`,
  );
  const qExtAppsFor = db.query<
    { message_id: string; app_id: string; app_name: string; app_slug: string },
    [string, string]
  >(
    `SELECT message_id, app_id, app_name, app_slug FROM external_app_messages
     WHERE user_id = ? AND message_id IN (SELECT value FROM json_each(?))`,
  );
  const qDelete = db.query<void, [string, string]>(
    "DELETE FROM messages WHERE id = ? AND user_id = ?",
  );
  const qSearchHistory = db.query<SearchHistoryRow, Bind[]>(
    `SELECT
       m.id AS message_id,
       m.conversation_id AS conversation_id,
       c.title AS conversation_title,
       c.bot_id AS bot_id,
       COALESCE(b.name, '') AS bot_name,
       m.role AS role,
       m.created_at AS created_at,
       m.text AS text
     FROM messages_fts
     JOIN messages m ON m.rowid = messages_fts.rowid
     JOIN conversations c ON c.id = m.conversation_id AND c.user_id = m.user_id
     LEFT JOIN bots b ON b.id = c.bot_id
     WHERE messages_fts MATCH ?1
       AND m.user_id = ?2
       AND c.user_id = ?2
       AND COALESCE(c.run_record, 0) = 0
       AND m.boundary IS NULL
       AND m.boundary_kind IS NULL
       AND m.is_final = 1
       AND m.role IN ('user', 'assistant')
       AND (?3 IS NULL OR m.conversation_id = ?3)
       AND (?4 = 0 OR m.rowid > COALESCE(
         (SELECT rb.rowid FROM messages rb
          WHERE rb.user_id = m.user_id
            AND rb.conversation_id = m.conversation_id
            AND rb.boundary_kind = 'restart'
          ORDER BY rb.created_at DESC, rb.rowid DESC LIMIT 1),
         0
       ))
       AND (?5 IS NULL OR c.bot_id = ?5)
       AND (?6 IS NULL OR m.created_at >= ?6)
       AND (?7 IS NULL OR m.created_at <= ?7)
       AND (?8 IS NULL OR m.role = ?8)
     ORDER BY bm25(messages_fts) ASC, m.created_at DESC, m.rowid DESC
     LIMIT ?9`,
  );
  const qWindowTarget = db.query<
    WindowTargetRow,
    [string, string, string | null]
  >(
    `SELECT
       m.rowid AS rid,
       m.id AS id,
       m.conversation_id AS conversation_id,
       c.title AS conversation_title,
       c.bot_id AS bot_id,
       COALESCE(b.name, '') AS bot_name,
       m.role AS role,
       m.text AS text,
       m.created_at AS created_at
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id AND c.user_id = m.user_id
     LEFT JOIN bots b ON b.id = c.bot_id
     WHERE m.id = ?1
       AND m.user_id = ?2
       AND c.user_id = ?2
       AND COALESCE(c.run_record, 0) = 0
       AND (?3 IS NULL OR m.conversation_id = ?3)
       AND m.boundary IS NULL
       AND m.boundary_kind IS NULL
       AND m.is_final = 1
       AND m.role IN ('user', 'assistant')`,
  );
  const qWindowBefore = db.query<
    WindowEntryRow,
    [string, string, number, number, number, number]
  >(
    `SELECT id, role, text, created_at FROM (
       SELECT rowid AS rid, id, role, text, created_at FROM messages
       WHERE user_id = ?1
         AND conversation_id = ?2
         AND rowid > ?3
         AND (created_at < ?4 OR (created_at = ?4 AND rowid < ?5))
         AND boundary IS NULL
         AND boundary_kind IS NULL
         AND is_final = 1
         AND role IN ('user', 'assistant')
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?6
     ) ORDER BY created_at ASC, rid ASC`,
  );
  const qWindowAfter = db.query<
    WindowEntryRow,
    [string, string, number, number, number, number]
  >(
    `SELECT id, role, text, created_at FROM messages
     WHERE user_id = ?1
       AND conversation_id = ?2
       AND rowid > ?3
       AND (created_at > ?4 OR (created_at = ?4 AND rowid > ?5))
       AND boundary IS NULL
       AND boundary_kind IS NULL
       AND is_final = 1
       AND role IN ('user', 'assistant')
     ORDER BY created_at ASC, rowid ASC
     LIMIT ?6`,
  );
  const qConversationMeta = db.query<ConversationMetaRow, [string, string]>(
    `SELECT
       c.id AS conversation_id,
       c.title AS conversation_title,
       c.bot_id AS bot_id,
       COALESCE(b.name, '') AS bot_name
     FROM conversations c
     LEFT JOIN bots b ON b.id = c.bot_id
     WHERE c.id = ?1
       AND c.user_id = ?2
       AND COALESCE(c.run_record, 0) = 0`,
  );
  const qRecentWindow = db.query<
    WindowEntryRow,
    [string, string, number, number]
  >(
    `SELECT id, role, text, created_at FROM (
       SELECT rowid AS rid, id, role, text, created_at FROM messages
       WHERE user_id = ?1
         AND conversation_id = ?2
         AND rowid > ?3
         AND boundary IS NULL
         AND boundary_kind IS NULL
         AND is_final = 1
         AND role IN ('user', 'assistant')
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?4
     ) ORDER BY created_at ASC, rid ASC`,
  );

  const mutableArgs = (m: Message): Bind[] => [
    m.text,
    bit(m.final),
    m.runId ?? null,
    jsonOrNull(m.attachments),
    jsonOrNull(m.desktops),
    jsonOrNull(m.email),
  ];

  const get = (userId: UserId, id: MessageId): Message | null => {
    const row = qGet.get(id, userId);
    return row ? fromRow(row) : null;
  };
  const restartAnchor = (userId: UserId, convId: ConversationId): number =>
    qRestartAnchor.get(userId, convId)?.rid ?? 0;

  return {
    create(userId: UserId, input: NewMessage): Message {
      const m = parseInput(Message, "message", { ...input, userId });
      qInsert.run(
        m.id,
        m.userId,
        m.conversationId,
        m.role,
        m.deviceId ?? null,
        jsonOrNull(m.requestedBy),
        jsonOrNull(m.boundary),
        m.boundary?.kind ?? null,
        m.createdAt,
        m.replyToMessageId ?? null,
        jsonOrNull(m.replyTo),
        ...mutableArgs(m),
      );
      return m;
    },

    get,

    hasFinalForRun(
      userId: UserId,
      conversationId: ConversationId,
      runId: RunId,
    ): boolean {
      return qHasFinal.get(userId, conversationId, runId) !== null;
    },

    finalForRun(
      userId: UserId,
      conversationId: ConversationId,
      runId: RunId,
    ): Message | null {
      const row = qFinalForRun.get(userId, conversationId, runId);
      return row ? fromRow(row) : null;
    },

    listByConversation(
      userId: UserId,
      conversationId: ConversationId,
      opts: { limit?: number } = {},
    ): Message[] {
      return qListByConv
        .all(userId, conversationId, pageSize(opts.limit, 1000, 1000))
        .map(fromRow);
    },

    latest(userId: UserId, conversationId: ConversationId): Message | null {
      const row = qLatest.get(userId, conversationId);
      return row ? fromRow(row) : null;
    },

    restartAnchorRowId(userId: UserId, conversationId: ConversationId): number {
      return restartAnchor(userId, conversationId);
    },

    rowIdsFor(
      userId: UserId,
      conversationId: ConversationId,
      ids: readonly MessageId[],
    ): Map<MessageId, number> {
      const out = new Map<MessageId, number>();
      if (ids.length === 0) return out;
      for (const row of qRowIdsFor.all(
        userId,
        conversationId,
        JSON.stringify(ids),
      )) {
        out.set(row.id as MessageId, row.rid);
      }
      return out;
    },

    historySince(
      userId: UserId,
      conversationId: ConversationId,
      opts: { limit?: number; afterRowId?: number } = {},
    ): Message[] {
      const restartRow = restartAnchor(userId, conversationId);
      const minRow =
        opts.afterRowId !== undefined && opts.afterRowId > restartRow
          ? opts.afterRowId
          : restartRow;
      return qHistorySince
        .all(userId, conversationId, minRow, pageSize(opts.limit, 1000, 1000))
        .map(fromRow);
    },

    historyGet(
      userId: UserId,
      conversationId: ConversationId,
      id: MessageId,
    ): Message | null {
      const row = qHistoryGet.get(
        id,
        userId,
        conversationId,
        restartAnchor(userId, conversationId),
      );
      return row ? fromRow(row) : null;
    },

    searchHistory(
      userId: UserId,
      query: string,
      opts: MessageHistorySearchOptions = {},
    ): MessageHistoryHit[] {
      const terms = extractFtsTerms(query);
      if (terms.length === 0) return [];
      const limit = pageSize(opts.limit, 10, 25);
      const runQuery = (ftsQuery: string, rowLimit: number) =>
        qSearchHistory.all(
          ftsQuery,
          userId,
          opts.conversationId ?? null,
          opts.respectRestart ? 1 : 0,
          opts.botId ?? null,
          opts.sinceMs ?? null,
          opts.beforeMs ?? null,
          opts.role ?? null,
          rowLimit,
        );
      const mapRow = (r: SearchHistoryRow): MessageHistoryHit => ({
        messageId: r.message_id as MessageId,
        conversationId: r.conversation_id as ConversationId,
        conversationTitle: r.conversation_title,
        botId: r.bot_id as BotId,
        botName: r.bot_name,
        role: r.role as HistoryMessageRole,
        createdAt: r.created_at,
        text: r.text,
      });

      const andQuery = terms.map(formatFtsTerm).join(" ");
      const hits = runQuery(andQuery, limit).map(mapRow);
      if (hits.length < limit && terms.length >= 2) {
        const seen = new Set<MessageId>(hits.map((h) => h.messageId));
        const orQuery = terms.map(formatFtsTerm).join(" OR ");
        for (const r of runQuery(orQuery, limit + hits.length)) {
          const id = r.message_id as MessageId;
          if (seen.has(id)) continue;
          seen.add(id);
          hits.push(mapRow(r));
          if (hits.length >= limit) break;
        }
      }
      return hits;
    },

    readWindow(
      userId: UserId,
      messageId: MessageId,
      opts: MessageReadWindowOptions = {},
    ): MessageWindow | null {
      const target = qWindowTarget.get(
        messageId,
        userId,
        opts.conversationId ?? null,
      );
      if (!target) return null;
      const convId = target.conversation_id as ConversationId;
      const minRowId = opts.respectRestart ? restartAnchor(userId, convId) : 0;
      if (minRowId > 0 && target.rid <= minRowId) return null;

      const before = clampWindowCount(opts.before, 2);
      const after = clampWindowCount(opts.after, 2);
      const mapEntry = (r: WindowEntryRow): MessageWindowEntry => ({
        id: r.id as MessageId,
        role: r.role as HistoryMessageRole,
        text: r.text,
        createdAt: r.created_at,
      });

      const beforeRows =
        before > 0
          ? qWindowBefore
              .all(
                userId,
                convId,
                minRowId,
                target.created_at,
                target.rid,
                before,
              )
              .map(mapEntry)
          : [];
      const afterRows =
        after > 0
          ? qWindowAfter
              .all(
                userId,
                convId,
                minRowId,
                target.created_at,
                target.rid,
                after,
              )
              .map(mapEntry)
          : [];

      return {
        conversationId: convId,
        conversationTitle: target.conversation_title,
        botId: target.bot_id as BotId,
        botName: target.bot_name,
        targetMessageId: target.id as MessageId,
        messages: [
          ...beforeRows,
          {
            id: target.id as MessageId,
            role: target.role as HistoryMessageRole,
            text: target.text,
            createdAt: target.created_at,
          },
          ...afterRows,
        ],
      };
    },

    recentWindow(
      userId: UserId,
      conversationId: ConversationId,
      opts: { limit?: number; respectRestart?: boolean } = {},
    ): ConversationWindow | null {
      const meta = qConversationMeta.get(conversationId, userId);
      if (!meta) return null;
      const minRowId = opts.respectRestart
        ? restartAnchor(userId, conversationId)
        : 0;
      const limit = pageSize(opts.limit, 10, 20);
      const rows = qRecentWindow.all(userId, conversationId, minRowId, limit);
      return {
        conversationId: meta.conversation_id as ConversationId,
        conversationTitle: meta.conversation_title,
        botId: meta.bot_id as BotId,
        botName: meta.bot_name,
        messages: rows.map((r) => ({
          id: r.id as MessageId,
          role: r.role as HistoryMessageRole,
          text: r.text,
          createdAt: r.created_at,
        })),
      };
    },

    recentBefore(
      userId: UserId,
      conversationId: ConversationId,
      before: MessageId,
      opts: { limit?: number; role?: MessageRole; finalOnly?: boolean } = {},
    ): Message[] {
      const anchor = qAnchor.get(before, userId, conversationId);
      if (!anchor) return [];
      const role = opts.role ?? null;
      return qRecentBefore
        .all(
          userId,
          conversationId,
          anchor.created_at,
          anchor.created_at,
          anchor.rid,
          role,
          role,
          opts.finalOnly ? 1 : 0,
          pageSize(opts.limit, 5, 50),
        )
        .map(fromRow);
    },

    pageBefore(
      userId: UserId,
      conversationId: ConversationId,
      opts: { before?: MessageId; limit?: number } = {},
    ): { messages: Message[]; hasMore: boolean } {
      const limit = pageSize(opts.limit, 50, 200);
      let rows: MessageRow[];
      if (opts.before !== undefined) {
        const anchor = qAnchor.get(opts.before, userId, conversationId);
        if (!anchor) return { messages: [], hasMore: false };
        rows = qPageBeforeAnchor.all(
          userId,
          conversationId,
          anchor.created_at,
          anchor.created_at,
          anchor.rid,
          limit + 1,
        );
      } else {
        rows = qListByConv.all(userId, conversationId, limit + 1);
      }
      const hasMore = rows.length > limit;
      const sliced = hasMore ? rows.slice(rows.length - limit) : rows;
      return { messages: sliced.map(fromRow), hasMore };
    },

    attachmentIds(
      userId: UserId,
      conversationId: ConversationId,
    ): AttachmentId[] {
      return qAttachmentIds
        .all(userId, conversationId)
        .map((r) => r.id as AttachmentId);
    },

    attachmentReferenced(id: AttachmentId): boolean {
      return qAttachmentRef.get(id)?.n !== 0;
    },

    update(userId: UserId, id: MessageId, patch: MessagePatch): Message | null {
      const next = patchEntity(
        "message",
        Message,
        get(userId, id),
        patch,
        MUTABLE,
      );
      if (!next) return null;
      qUpdate.run(...mutableArgs(next), id, userId);
      return next;
    },

    setExternalApp(
      userId: UserId,
      id: MessageId,
      app: ConversationExternalApp,
      at: number,
    ): void {
      qSetExtApp.run(app.id, app.name, app.slug, at, id, userId);
    },

    externalAppsFor(
      userId: UserId,
      ids: readonly MessageId[],
    ): Map<MessageId, ConversationExternalApp> {
      const out = new Map<MessageId, ConversationExternalApp>();
      if (ids.length === 0) return out;
      for (const r of qExtAppsFor.all(userId, JSON.stringify(ids))) {
        out.set(r.message_id as MessageId, {
          id: r.app_id as ExternalAppId,
          name: r.app_name,
          slug: r.app_slug,
        });
      }
      return out;
    },

    delete(userId: UserId, id: MessageId): boolean {
      return qDelete.run(id, userId).changes > 0;
    },
  };
}

export type MessagesRepo = ReturnType<typeof messagesRepo>;

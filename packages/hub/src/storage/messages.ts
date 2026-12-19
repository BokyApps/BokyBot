import type { Database } from "bun:sqlite";
import {
  type AttachmentId,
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

    historySince(
      userId: UserId,
      conversationId: ConversationId,
      opts: { limit?: number } = {},
    ): Message[] {
      return qHistorySince
        .all(
          userId,
          conversationId,
          restartAnchor(userId, conversationId),
          pageSize(opts.limit, 1000, 1000),
        )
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

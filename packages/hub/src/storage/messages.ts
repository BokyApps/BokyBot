import type { Database } from "bun:sqlite";
import {
  type AttachmentId,
  type ConversationId,
  Message,
  type MessageId,
  type MessageRole,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import {
  applyPatch,
  bit,
  compact,
  type Input,
  jsonOrNull,
  type Patch,
  pageSize,
  parseInput,
  parseStored,
  readJson,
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
  requested_by: string | null;
  boundary: string | null;
  email: string | null;
  created_at: number;
}

export type NewMessage = Omit<Input<typeof Message>, "id" | "userId"> & {
  id: MessageId;
};
export type MessagePatch = Patch<
  Message,
  "text" | "final" | "runId" | "attachments" | "email"
>;
const MUTABLE = ["text", "final", "runId", "attachments", "email"];

/**
 * Messages: user input and final assistant answers only (reasoning and tool calls are
 * trace steps). The conversation must belong to the same user: a composite foreign key
 * refuses anything else. `update` is for a streaming answer growing and its `final` flag
 * flipping; the role, conversation and device never change.
 */
export function messagesRepo(db: Database) {
  const fromRow = (r: MessageRow): Message =>
    parseStored(
      Message,
      "message",
      r.id,
      compact({
        id: r.id,
        userId: r.user_id,
        conversationId: r.conversation_id,
        role: r.role,
        text: r.text,
        final: r.is_final === 1,
        runId: r.run_id,
        deviceId: r.device_id,
        attachments: readJson(r.attachments, "message", r.id, "attachments"),
        requestedBy: readJson(r.requested_by, "message", r.id, "requestedBy"),
        boundary: readJson(r.boundary, "message", r.id, "boundary"),
        email: readJson(r.email, "message", r.id, "email"),
        createdAt: r.created_at,
      }),
    );

  const get = (userId: UserId, id: MessageId): Message | null => {
    const row = db
      .query<MessageRow, [string, string]>(
        `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, requested_by, boundary, email, created_at
         FROM messages WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromRow(row) : null;
  };

  /**
   * OB-62: the rowid of the newest `restart` divider, or 0. A conversation started before
   * any divider has none, so 0 makes `rowid > anchor` true for every message. The partial
   * index `idx_messages_boundary` serves this lookup.
   */
  const restartAnchor = (
    userId: UserId,
    conversationId: ConversationId,
  ): number =>
    db
      .query<{ rid: number }, [string, string]>(
        `SELECT rowid AS rid FROM messages
         WHERE user_id = ? AND conversation_id = ? AND boundary_kind = 'restart'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(userId, conversationId)?.rid ?? 0;

  /**
   * Returns the newest `restart` or `handoff` divider anchor for prompt history loading.
   * Unlike `restartAnchor` (used by `history_search`/`history_read`), model prompt loading
   * starts fresh from a `handoff` divider as well so pre-handoff messages stay out of active context.
   */
  const promptAnchor = (
    userId: UserId,
    conversationId: ConversationId,
  ): { rid: number; kind: string; id: MessageId } | null =>
    db
      .query<{ rid: number; kind: string; id: MessageId }, [string, string]>(
        `SELECT rowid AS rid, boundary_kind AS kind, id FROM messages
         WHERE user_id = ? AND conversation_id = ?
           AND boundary_kind IN ('restart', 'handoff')
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(userId, conversationId) ?? null;

  return {
    create(userId: UserId, input: NewMessage): Message {
      const m = parseInput(Message, "message", { ...input, userId });
      db.query(
        `INSERT INTO messages
           (id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, requested_by, boundary, boundary_kind, email, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        m.id,
        m.userId,
        m.conversationId,
        m.role,
        m.text,
        bit(m.final),
        m.runId ?? null,
        m.deviceId ?? null,
        jsonOrNull(m.attachments),
        jsonOrNull(m.requestedBy),
        jsonOrNull(m.boundary),
        m.boundary?.kind ?? null,
        jsonOrNull(m.email),
        m.createdAt,
      );
      return get(userId, m.id) as Message;
    },

    get,

    /**
     * H-51 (review 90 #3): does `runId` have a final assistant message of its own in
     * `conversationId`? A run that handed the conversation off, or an H-41 helper, has none.
     * Scoped to the conversation so the query uses `idx_messages_user_conversation`.
     */
    hasFinalForRun(
      userId: UserId,
      conversationId: ConversationId,
      runId: RunId,
    ): boolean {
      return (
        db
          .query<{ one: number }, [string, string, string]>(
            `SELECT 1 AS one FROM messages
             WHERE user_id = ? AND conversation_id = ? AND run_id = ?
               AND role = 'assistant' AND is_final = 1
             LIMIT 1`,
          )
          .get(userId, conversationId, runId) !== null
      );
    },

    /**
     * AA-03: the text of a run's own final answer, for a preview push. Same scope as
     * `hasFinalForRun`, so a preview never reads another conversation's answer; the newest
     * final row wins if a run somehow wrote two.
     */
    finalForRun(
      userId: UserId,
      conversationId: ConversationId,
      runId: RunId,
    ): Message | null {
      const row = db
        .query<MessageRow, [string, string, string]>(
          `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, requested_by, boundary, email, created_at
           FROM messages
           WHERE user_id = ? AND conversation_id = ? AND run_id = ?
             AND role = 'assistant' AND is_final = 1
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(userId, conversationId, runId);
      return row ? fromRow(row) : null;
    },

    /**
     * The conversation's messages, oldest first. With `limit`, the most recent `limit`
     * (default and maximum 1000), still oldest first.
     */
    listByConversation(
      userId: UserId,
      conversationId: ConversationId,
      opts: { limit?: number } = {},
    ): Message[] {
      return db
        .query<MessageRow, [string, string, number]>(
          `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, requested_by, boundary, email, created_at
           FROM (
             SELECT rowid AS rid, * FROM messages
             WHERE user_id = ? AND conversation_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT ?
           ) ORDER BY created_at, rid`,
        )
        .all(userId, conversationId, pageSize(opts.limit, 1000, 1000))
        .map(fromRow);
    },

    /** OB-62: the conversation's newest row, divider or message, or null. */
    latest(userId: UserId, conversationId: ConversationId): Message | null {
      const row = db
        .query<MessageRow, [string, string]>(
          `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, requested_by, boundary, email, created_at
           FROM messages WHERE user_id = ? AND conversation_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(userId, conversationId);
      return row ? fromRow(row) : null;
    },

    /**
     * OB-62: what a brain gets as the conversation so far: only messages after the newest
     * `restart` divider, dividers themselves never among them, at most `limit` of the newest
     * (still oldest first). Because the cut and the exclusion happen in SQL, a divider never
     * counts toward the limit. No divider yet reads the whole conversation, as before.
     */
    historySince(
      userId: UserId,
      conversationId: ConversationId,
      opts: { limit?: number } = {},
    ): Message[] {
      return db
        .query<MessageRow, [string, string, number, number]>(
          `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, requested_by, boundary, email, created_at
           FROM (
             SELECT rowid AS rid, * FROM messages
             WHERE user_id = ? AND conversation_id = ? AND rowid > ?
               AND boundary_kind IS NULL
             ORDER BY created_at DESC, rowid DESC LIMIT ?
           ) ORDER BY created_at, rid`,
        )
        .all(
          userId,
          conversationId,
          restartAnchor(userId, conversationId),
          pageSize(opts.limit, 1000, 1000),
        )
        .map(fromRow);
    },

    /**
     * OB-62: one message of this conversation for `history_read`, only when it is after the
     * newest `restart` divider. A divider, another conversation's id and a message above the
     * line all read as missing (INV-04).
     */
    historyGet(
      userId: UserId,
      conversationId: ConversationId,
      id: MessageId,
    ): Message | null {
      const row = db
        .query<MessageRow, [string, string, string, number]>(
          `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, requested_by, boundary, email, created_at
           FROM messages
           WHERE id = ? AND user_id = ? AND conversation_id = ?
             AND boundary_kind IS NULL AND rowid > ?`,
        )
        .get(id, userId, conversationId, restartAnchor(userId, conversationId));
      return row ? fromRow(row) : null;
    },

    /**
     * Model prompt history since the newest `restart` or `handoff` divider.
     * When the newest divider is a `handoff`, returns its message id so callers can attach
     * the corresponding structured handoff artifact while skipping pre-handoff raw messages.
     */
    promptHistorySince(
      userId: UserId,
      conversationId: ConversationId,
      opts: { limit?: number } = {},
    ): { messages: Message[]; handoffBoundaryId: MessageId | null } {
      const anchor = promptAnchor(userId, conversationId);
      const rows = db
        .query<MessageRow, [string, string, number, number]>(
          `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, requested_by, boundary, email, created_at
           FROM (
             SELECT rowid AS rid, * FROM messages
             WHERE user_id = ? AND conversation_id = ? AND rowid > ?
               AND boundary_kind IS NULL
             ORDER BY created_at DESC, rowid DESC LIMIT ?
           ) ORDER BY created_at, rid`,
        )
        .all(
          userId,
          conversationId,
          anchor?.rid ?? 0,
          pageSize(opts.limit, 1000, 1000),
        )
        .map(fromRow);
      return {
        messages: rows,
        handoffBoundaryId: anchor?.kind === "handoff" ? anchor.id : null,
      };
    },

    /**
     * True when at least one final assistant message was stored after the newest
     * `restart` or `handoff` boundary (anti-thrash guard against empty/duplicate handoffs).
     */
    hasCompletedAssistantSinceBoundary(
      userId: UserId,
      conversationId: ConversationId,
    ): boolean {
      const anchorRid = promptAnchor(userId, conversationId)?.rid ?? 0;
      return (
        db
          .query<{ one: number }, [string, string, number]>(
            `SELECT 1 AS one FROM messages
             WHERE user_id = ? AND conversation_id = ? AND rowid > ?
               AND boundary_kind IS NULL AND role = 'assistant' AND is_final = 1
             LIMIT 1`,
          )
          .get(userId, conversationId, anchorRid) !== null
      );
    },

    /**
     * RA-23: the conversation's messages just before `before`, the most recent `limit`
     * (default 5, at most 50), oldest first. The anchor itself is never included, also when
     * `createdAt` ties: rows are ordered by `rowid`, as `listByConversation` does. An anchor
     * from another conversation or user matches nothing, so it can't reach across (INV-04).
     */
    recentBefore(
      userId: UserId,
      conversationId: ConversationId,
      before: MessageId,
      opts: { limit?: number; role?: MessageRole; finalOnly?: boolean } = {},
    ): Message[] {
      const anchor = db
        .query<{ created_at: number; rid: number }, [string, string, string]>(
          `SELECT created_at, rowid AS rid FROM messages
           WHERE id = ? AND user_id = ? AND conversation_id = ?`,
        )
        .get(before, userId, conversationId);
      if (!anchor) return [];
      const role = opts.role ?? null;
      const finalOnly = opts.finalOnly ? 1 : 0;
      return db
        .query<
          MessageRow,
          [
            string,
            string,
            number,
            number,
            number,
            string | null,
            string | null,
            number,
            number,
          ]
        >(
          `SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id, attachments, requested_by, boundary, email, created_at
           FROM (
             SELECT rowid AS rid, * FROM messages
             WHERE user_id = ? AND conversation_id = ?
               AND (created_at < ? OR (created_at = ? AND rowid < ?))
               AND (? IS NULL OR role = ?)
               AND (? = 0 OR is_final = 1)
             ORDER BY created_at DESC, rowid DESC LIMIT ?
           ) ORDER BY created_at, rid`,
        )
        .all(
          userId,
          conversationId,
          anchor.created_at,
          anchor.created_at,
          anchor.rid,
          role,
          role,
          finalOnly,
          pageSize(opts.limit, 5, 50),
        )
        .map(fromRow);
    },

    /**
     * OB-66: the attachment ids the conversation's messages reference, for a chat deletion
     * that takes its uploads with it. Distinct, so an id named twice is removed once.
     */
    attachmentIds(
      userId: UserId,
      conversationId: ConversationId,
    ): AttachmentId[] {
      return db
        .query<{ id: string }, [string, string]>(
          `SELECT DISTINCT json_extract(value, '$.id') AS id
           FROM messages m, json_each(m.attachments)
           WHERE m.user_id = ? AND m.conversation_id = ? AND m.attachments IS NOT NULL
             AND json_extract(value, '$.id') IS NOT NULL`,
        )
        .all(userId, conversationId)
        .map((r) => r.id as AttachmentId);
    },

    /**
     * OB-66: whether any message still names `id`. The chat deletion removes an upload only
     * when nothing else does, so a shared row can never leave a live message broken.
     */
    attachmentReferenced(id: AttachmentId): boolean {
      return (
        db
          .query<{ n: number }, [string]>(
            `SELECT COUNT(*) AS n FROM messages
             WHERE attachments IS NOT NULL
               AND EXISTS (SELECT 1 FROM json_each(attachments)
                           WHERE json_extract(value, '$.id') = ?)`,
          )
          .get(id)?.n !== 0
      );
    },

    update(userId: UserId, id: MessageId, patch: MessagePatch): Message | null {
      const current = get(userId, id);
      if (!current) return null;
      const next = parseInput(
        Message,
        "message",
        applyPatch("message", current, patch, MUTABLE),
      );
      db.query(
        "UPDATE messages SET text = ?, is_final = ?, run_id = ?, attachments = ?, email = ? WHERE id = ? AND user_id = ?",
      ).run(
        next.text,
        bit(next.final),
        next.runId ?? null,
        jsonOrNull(next.attachments),
        jsonOrNull(next.email),
        id,
        userId,
      );
      return get(userId, id);
    },

    delete(userId: UserId, id: MessageId): boolean {
      return (
        db
          .query("DELETE FROM messages WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },
  };
}

export type MessagesRepo = ReturnType<typeof messagesRepo>;

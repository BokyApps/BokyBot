import type { Database } from "bun:sqlite";
import {
  type BotId,
  CompactionKind,
  CompactionStrategy,
  type ConversationId,
  HandoffId,
  type MessageId,
  TrustSource,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import { bit, json, pageSize, parseStored, readJson } from "./util.ts";

interface ContextStateRow {
  conversation_id: string;
  user_id: string;
  used_tokens: number;
  window_tokens: number;
  threshold_tokens: number;
  strategy: string;
  last_turn_input_tokens: number;
  last_turn_cached_tokens: number;
  last_turn_output_tokens: number;
  last_activity_at: number;
  last_compacted_at: number | null;
  last_compaction_kind: string | null;
  handoff_id: string | null;
  updated_at: number;
}

interface HandoffRow {
  id: string;
  user_id: string;
  conversation_id: string;
  bot_id: string;
  summary_text: string;
  source_tokens: number;
  tainted: number;
  taint_sources: string;
  trigger_kind: string;
  created_at: number;
  consumed_session_id: string | null;
  consumed_at: number | null;
  boundary_message_id: string | null;
  boundary_rowid?: number | null;
}

export interface StoredConversationContextState {
  conversationId: ConversationId;
  userId: UserId;
  usedTokens: number;
  windowTokens: number;
  thresholdTokens: number;
  strategy: CompactionStrategy;
  lastTurnInputTokens: number;
  lastTurnCachedTokens: number;
  lastTurnOutputTokens: number;
  lastActivityAt: number;
  lastCompactedAt?: number;
  lastCompactionKind?: CompactionKind;
  handoffId?: HandoffId;
  updatedAt: number;
}

export interface UpsertConversationContextState {
  conversationId: ConversationId;
  usedTokens: number;
  windowTokens: number;
  thresholdTokens: number;
  strategy: CompactionStrategy;
  lastTurnInputTokens: number;
  lastTurnCachedTokens: number;
  lastTurnOutputTokens: number;
  lastActivityAt: number;
  lastCompactedAt?: number | null;
  lastCompactionKind?: CompactionKind | null;
  handoffId?: HandoffId | null;
  updatedAt: number;
}

export interface StoredConversationHandoff {
  id: HandoffId;
  userId: UserId;
  conversationId: ConversationId;
  botId: BotId;
  summaryText: string;
  sourceTokens: number;
  tainted: boolean;
  taintSources: TrustSource[];
  triggerKind: CompactionKind;
  createdAt: number;
  consumedSessionId?: string;
  consumedAt?: number;
  boundaryMessageId?: MessageId;
}

export interface NewConversationHandoff {
  id: HandoffId;
  conversationId: ConversationId;
  botId: BotId;
  summaryText: string;
  sourceTokens: number;
  tainted: boolean;
  taintSources: TrustSource[];
  triggerKind: CompactionKind;
  createdAt: number;
  boundaryMessageId?: MessageId;
}

export interface IdleCompactionCandidate {
  userId: UserId;
  conversationId: ConversationId;
  usedTokens: number;
  lastActivityAt: number;
}

const TaintSourcesSchema = z.array(TrustSource);

function fromStateRow(r: ContextStateRow): StoredConversationContextState {
  return {
    conversationId: r.conversation_id as ConversationId,
    userId: r.user_id as UserId,
    usedTokens: r.used_tokens,
    windowTokens: r.window_tokens,
    thresholdTokens: r.threshold_tokens,
    strategy: parseStored(
      CompactionStrategy,
      "conversation_context_state",
      r.conversation_id,
      r.strategy,
    ),
    lastTurnInputTokens: r.last_turn_input_tokens,
    lastTurnCachedTokens: r.last_turn_cached_tokens,
    lastTurnOutputTokens: r.last_turn_output_tokens,
    lastActivityAt: r.last_activity_at,
    ...(r.last_compacted_at !== null
      ? { lastCompactedAt: r.last_compacted_at }
      : {}),
    ...(r.last_compaction_kind !== null
      ? {
          lastCompactionKind: parseStored(
            CompactionKind,
            "conversation_context_state",
            r.conversation_id,
            r.last_compaction_kind,
          ),
        }
      : {}),
    ...(r.handoff_id !== null
      ? { handoffId: HandoffId.parse(r.handoff_id) }
      : {}),
    updatedAt: r.updated_at,
  };
}

function fromHandoffRow(r: HandoffRow): StoredConversationHandoff {
  const parsedSources = parseStored(
    TaintSourcesSchema,
    "conversation_handoffs",
    r.id,
    readJson(r.taint_sources, "conversation_handoffs", r.id, "taint_sources"),
  );
  return {
    id: HandoffId.parse(r.id),
    userId: r.user_id as UserId,
    conversationId: r.conversation_id as ConversationId,
    botId: r.bot_id as BotId,
    summaryText: r.summary_text,
    sourceTokens: r.source_tokens,
    tainted: r.tainted === 1,
    taintSources: parsedSources,
    triggerKind: parseStored(
      CompactionKind,
      "conversation_handoffs",
      r.id,
      r.trigger_kind,
    ),
    createdAt: r.created_at,
    ...(r.consumed_session_id !== null
      ? { consumedSessionId: r.consumed_session_id }
      : {}),
    ...(r.consumed_at !== null ? { consumedAt: r.consumed_at } : {}),
    ...(r.boundary_message_id !== null
      ? { boundaryMessageId: r.boundary_message_id as MessageId }
      : {}),
  };
}

export function conversationContextRepo(db: Database) {
  const getState = (
    userId: UserId,
    conversationId: ConversationId,
  ): StoredConversationContextState | null => {
    const row = db
      .query<ContextStateRow, [string, string]>(
        `SELECT conversation_id, user_id, used_tokens, window_tokens, threshold_tokens,
                strategy, last_turn_input_tokens, last_turn_cached_tokens,
                last_turn_output_tokens, last_activity_at, last_compacted_at,
                last_compaction_kind, handoff_id, updated_at
         FROM conversation_context_state
         WHERE user_id = ? AND conversation_id = ?`,
      )
      .get(userId, conversationId);
    return row ? fromStateRow(row) : null;
  };

  const getHandoff = (
    userId: UserId,
    id: HandoffId,
  ): StoredConversationHandoff | null => {
    const row = db
      .query<HandoffRow, [string, string]>(
        `SELECT id, user_id, conversation_id, bot_id, summary_text, source_tokens,
                tainted, taint_sources, trigger_kind, created_at,
                consumed_session_id, consumed_at, boundary_message_id
         FROM conversation_handoffs
         WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromHandoffRow(row) : null;
  };

  return {
    getState,

    upsertState(
      userId: UserId,
      input: UpsertConversationContextState,
    ): StoredConversationContextState {
      db.query(
        `INSERT INTO conversation_context_state (
           conversation_id, user_id, used_tokens, window_tokens, threshold_tokens,
           strategy, last_turn_input_tokens, last_turn_cached_tokens,
           last_turn_output_tokens, last_activity_at, last_compacted_at,
           last_compaction_kind, handoff_id, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (conversation_id) DO UPDATE SET
           used_tokens = excluded.used_tokens,
           window_tokens = excluded.window_tokens,
           threshold_tokens = excluded.threshold_tokens,
           strategy = excluded.strategy,
           last_turn_input_tokens = excluded.last_turn_input_tokens,
           last_turn_cached_tokens = excluded.last_turn_cached_tokens,
           last_turn_output_tokens = excluded.last_turn_output_tokens,
           last_activity_at = excluded.last_activity_at,
           last_compacted_at = excluded.last_compacted_at,
           last_compaction_kind = excluded.last_compaction_kind,
           handoff_id = excluded.handoff_id,
           updated_at = excluded.updated_at
         WHERE conversation_context_state.user_id = excluded.user_id`,
      ).run(
        input.conversationId,
        userId,
        Math.max(0, Math.round(input.usedTokens)),
        Math.max(1, Math.round(input.windowTokens)),
        Math.max(1, Math.round(input.thresholdTokens)),
        input.strategy,
        Math.max(0, Math.round(input.lastTurnInputTokens)),
        Math.max(0, Math.round(input.lastTurnCachedTokens)),
        Math.max(0, Math.round(input.lastTurnOutputTokens)),
        input.lastActivityAt,
        input.lastCompactedAt ?? null,
        input.lastCompactionKind ?? null,
        input.handoffId ?? null,
        input.updatedAt,
      );
      return getState(
        userId,
        input.conversationId,
      ) as StoredConversationContextState;
    },

    resetAfterRestart(
      userId: UserId,
      conversationId: ConversationId,
      at: number,
    ): StoredConversationContextState | null {
      db.query(
        `UPDATE conversation_context_state
         SET used_tokens = 0,
             last_turn_input_tokens = 0,
             last_turn_cached_tokens = 0,
             last_turn_output_tokens = 0,
             handoff_id = NULL,
             updated_at = ?
         WHERE user_id = ? AND conversation_id = ?`,
      ).run(at, userId, conversationId);
      return getState(userId, conversationId);
    },

    listIdleCandidates(
      minTokens: number,
      limit = 50,
    ): IdleCompactionCandidate[] {
      return db
        .query<
          {
            user_id: string;
            conversation_id: string;
            used_tokens: number;
            last_activity_at: number;
          },
          [number, number]
        >(
          `SELECT s.user_id, s.conversation_id, s.used_tokens, s.last_activity_at
           FROM conversation_context_state s
           JOIN conversations c
             ON c.id = s.conversation_id AND c.user_id = s.user_id
           WHERE s.used_tokens >= ? AND c.archived_at IS NULL
           ORDER BY s.last_activity_at ASC
           LIMIT ?`,
        )
        .all(Math.max(0, Math.round(minTokens)), pageSize(limit, 50, 500))
        .map((r) => ({
          userId: r.user_id as UserId,
          conversationId: r.conversation_id as ConversationId,
          usedTokens: r.used_tokens,
          lastActivityAt: r.last_activity_at,
        }));
    },

    createHandoff(
      userId: UserId,
      input: NewConversationHandoff,
    ): StoredConversationHandoff {
      const id = HandoffId.parse(input.id);
      const taintSources = TaintSourcesSchema.parse(input.taintSources);
      const tainted = input.tainted || taintSources.length > 0;
      db.query(
        `INSERT INTO conversation_handoffs (
           id, user_id, conversation_id, bot_id, summary_text, source_tokens,
           tainted, taint_sources, trigger_kind, created_at,
           consumed_session_id, consumed_at, boundary_message_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      ).run(
        id,
        userId,
        input.conversationId,
        input.botId,
        input.summaryText,
        Math.max(0, Math.round(input.sourceTokens)),
        bit(tainted),
        json(taintSources),
        input.triggerKind,
        input.createdAt,
        input.boundaryMessageId ?? null,
      );
      return getHandoff(userId, id) as StoredConversationHandoff;
    },

    getHandoff,

    latestHandoff(
      userId: UserId,
      conversationId: ConversationId,
    ): StoredConversationHandoff | null {
      const row = db
        .query<HandoffRow, [string, string]>(
          `SELECT id, user_id, conversation_id, bot_id, summary_text, source_tokens,
                  tainted, taint_sources, trigger_kind, created_at,
                  consumed_session_id, consumed_at, boundary_message_id
           FROM conversation_handoffs
           WHERE user_id = ? AND conversation_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(userId, conversationId);
      return row ? fromHandoffRow(row) : null;
    },

    /**
     * Returns the newest handoff for `(userId, conversationId)` only if it is newer than
     * the conversation's latest `restart` boundary. Compares message rowids when the
     * boundary message is present, falling back to timestamps if absent.
     */
    latestActiveHandoff(
      userId: UserId,
      conversationId: ConversationId,
    ): StoredConversationHandoff | null {
      const row = db
        .query<HandoffRow, [string, string]>(
          `SELECT h.id, h.user_id, h.conversation_id, h.bot_id, h.summary_text,
                  h.source_tokens, h.tainted, h.taint_sources, h.trigger_kind,
                  h.created_at, h.consumed_session_id, h.consumed_at,
                  h.boundary_message_id, bm.rowid AS boundary_rowid
           FROM conversation_handoffs h
           LEFT JOIN messages bm
             ON bm.id = h.boundary_message_id
            AND bm.user_id = h.user_id
            AND bm.conversation_id = h.conversation_id
           WHERE h.user_id = ? AND h.conversation_id = ?
           ORDER BY h.created_at DESC, h.rowid DESC
           LIMIT 1`,
        )
        .get(userId, conversationId);
      if (!row) return null;
      const restart = db
        .query<{ rid: number; created_at: number }, [string, string]>(
          `SELECT rowid AS rid, created_at FROM messages
           WHERE user_id = ? AND conversation_id = ? AND boundary_kind = 'restart'
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(userId, conversationId);
      if (restart) {
        if (row.boundary_rowid !== null && row.boundary_rowid !== undefined) {
          if (row.boundary_rowid <= restart.rid) return null;
        } else if (row.created_at <= restart.created_at) {
          return null;
        }
      }
      return fromHandoffRow(row);
    },

    markHandoffConsumed(
      userId: UserId,
      handoffId: HandoffId,
      sessionId: string,
      consumedAt: number,
    ): boolean {
      const trimmed = sessionId.slice(0, 256);
      if (!trimmed) return false;
      return (
        db
          .query(
            `UPDATE conversation_handoffs
             SET consumed_session_id = ?, consumed_at = ?
             WHERE id = ? AND user_id = ? AND consumed_at IS NULL`,
          )
          .run(trimmed, consumedAt, handoffId, userId).changes > 0
      );
    },
  };
}

export type ConversationContextRepo = ReturnType<
  typeof conversationContextRepo
>;

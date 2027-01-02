import type { Database } from "bun:sqlite";
import {
  type ConversationId,
  type MessageId,
  TrustSource,
  type UserId,
} from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import type { Clock } from "./util.ts";

export const MAX_COMPACTION_SUMMARY_CHARS = 16_000;

export interface ConversationCompaction {
  readonly conversationId: ConversationId;
  readonly userId: UserId;
  readonly summaryText: string;
  readonly upToMessageId: MessageId;
  readonly upToRowId: number;
  readonly compactedCount: number;
  readonly tainted: boolean;
  readonly taintSources: TrustSource[];
  readonly model?: string | undefined;
  readonly updatedAt: number;
}

export interface PutCompactionInput {
  readonly conversationId: ConversationId;
  readonly summaryText: string;
  readonly upToMessageId: MessageId;
  readonly upToRowId: number;
  readonly compactedCount: number;
  readonly tainted: boolean;
  readonly taintSources: readonly TrustSource[];
  readonly model?: string | undefined;
}

interface CompactionRow {
  conversation_id: string;
  user_id: string;
  summary_text: string;
  up_to_message_id: string;
  up_to_rowid: number;
  compacted_count: number;
  tainted: number;
  taint_sources: string;
  model: string | null;
  updated_at: number;
}

function parseTaintSourcesFailClosed(
  raw: string,
  taintedFlag: boolean,
): { tainted: boolean; taintSources: TrustSource[] } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return { tainted: true, taintSources: ["model"] };
    }
    const sources: TrustSource[] = [];
    const seen = new Set<TrustSource>();
    for (const item of parsed) {
      const checked = TrustSource.safeParse(item);
      if (checked.success) {
        if (!seen.has(checked.data)) {
          seen.add(checked.data);
          sources.push(checked.data);
        }
      } else {
        // Unknown or corrupted taint source fails closed as `model`.
        if (!seen.has("model")) {
          seen.add("model");
          sources.push("model");
        }
      }
    }
    const tainted = taintedFlag || sources.length > 0;
    if (tainted && sources.length === 0) {
      sources.push("model");
    }
    return { tainted, taintSources: sources };
  } catch {
    return { tainted: true, taintSources: ["model"] };
  }
}

export function compactionsRepo(db: Database, now: Clock) {
  const qGet = db.query<CompactionRow, [string, string]>(
    `SELECT conversation_id, user_id, summary_text, up_to_message_id, up_to_rowid,
            compacted_count, tainted, taint_sources, model, updated_at
     FROM conversation_compactions
     WHERE user_id = ? AND conversation_id = ?`,
  );
  const qPut = db.query<
    void,
    [
      string,
      string,
      string,
      string,
      number,
      number,
      number,
      string,
      string | null,
      number,
    ]
  >(
    `INSERT INTO conversation_compactions
       (conversation_id, user_id, summary_text, up_to_message_id, up_to_rowid,
        compacted_count, tainted, taint_sources, model, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (conversation_id) DO UPDATE SET
       summary_text = excluded.summary_text,
       up_to_message_id = excluded.up_to_message_id,
       up_to_rowid = excluded.up_to_rowid,
       compacted_count = excluded.compacted_count,
       tainted = excluded.tainted,
       taint_sources = excluded.taint_sources,
       model = excluded.model,
       updated_at = excluded.updated_at
     WHERE conversation_compactions.user_id = excluded.user_id`,
  );
  const qClear = db.query<void, [string, string]>(
    "DELETE FROM conversation_compactions WHERE user_id = ? AND conversation_id = ?",
  );

  const fromRow = (row: CompactionRow): ConversationCompaction => {
    const { tainted, taintSources } = parseTaintSourcesFailClosed(
      row.taint_sources,
      row.tainted === 1,
    );
    return {
      conversationId: row.conversation_id as ConversationId,
      userId: row.user_id as UserId,
      summaryText: row.summary_text,
      upToMessageId: row.up_to_message_id as MessageId,
      upToRowId: row.up_to_rowid,
      compactedCount: row.compacted_count,
      tainted,
      taintSources,
      ...(row.model !== null ? { model: row.model } : {}),
      updatedAt: row.updated_at,
    };
  };

  return {
    get(
      userId: UserId,
      conversationId: ConversationId,
    ): ConversationCompaction | null {
      const row = qGet.get(userId, conversationId);
      return row ? fromRow(row) : null;
    },

    put(userId: UserId, input: PutCompactionInput): ConversationCompaction {
      const summaryText = input.summaryText.trim();
      if (
        summaryText.length === 0 ||
        summaryText.length > MAX_COMPACTION_SUMMARY_CHARS
      ) {
        throw new StorageError(
          "invalid_input",
          "compaction summaryText is empty or too long",
        );
      }
      if (!Number.isSafeInteger(input.upToRowId) || input.upToRowId <= 0) {
        throw new StorageError(
          "invalid_input",
          "compaction upToRowId must be a positive integer",
        );
      }
      if (
        !Number.isSafeInteger(input.compactedCount) ||
        input.compactedCount < 0
      ) {
        throw new StorageError(
          "invalid_input",
          "compaction compactedCount must be a non-negative integer",
        );
      }
      const uniqueSources: TrustSource[] = [];
      const seen = new Set<TrustSource>();
      for (const s of input.taintSources) {
        const checked = TrustSource.safeParse(s);
        const normalized: TrustSource = checked.success
          ? checked.data
          : "model";
        if (!seen.has(normalized)) {
          seen.add(normalized);
          uniqueSources.push(normalized);
        }
      }
      const tainted = input.tainted || uniqueSources.length > 0;
      if (tainted && uniqueSources.length === 0) {
        uniqueSources.push("model");
      }
      const at = now();
      const model = input.model?.trim() || null;
      qPut.run(
        input.conversationId,
        userId,
        summaryText,
        input.upToMessageId,
        input.upToRowId,
        input.compactedCount,
        tainted ? 1 : 0,
        JSON.stringify(uniqueSources),
        model,
        at,
      );
      return {
        conversationId: input.conversationId,
        userId,
        summaryText,
        upToMessageId: input.upToMessageId,
        upToRowId: input.upToRowId,
        compactedCount: input.compactedCount,
        tainted,
        taintSources: uniqueSources,
        ...(model !== null ? { model } : {}),
        updatedAt: at,
      };
    },

    clear(userId: UserId, conversationId: ConversationId): boolean {
      return qClear.run(userId, conversationId).changes > 0;
    },
  };
}

export type CompactionsRepo = ReturnType<typeof compactionsRepo>;

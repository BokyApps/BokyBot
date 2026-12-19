/** Local SQLite recall provider (M-05). */
import type { Database } from "bun:sqlite";
import { stripControls } from "../../tools/types.ts";
import {
  RecallError,
  type RecallHit,
  type RecallProvider,
  type RetainItem,
} from "./types.ts";

export interface SqliteOptions {
  db: Database;
}

const MAX_HITS = 20;
const MAX_HIT_CHARS = 2000;
const MAX_TERMS = 16;
const MIN_TERM_CHARS = 2;
const MAX_SCAN = 1000;
const CHARS_PER_TOKEN = 4;

function queryTerms(query: string): string[] {
  const seen = new Set<string>();
  for (const raw of query.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length >= MIN_TERM_CHARS) seen.add(raw);
    if (seen.size >= MAX_TERMS) break;
  }
  return [...seen];
}

function overlap(terms: readonly string[], content: string): number {
  const hay = content.toLowerCase();
  let score = 0;
  for (const term of terms) if (hay.includes(term)) score++;
  return score;
}

export function sqliteProvider(options: SqliteOptions): RecallProvider {
  const { db } = options;
  db.exec(`
    CREATE TABLE IF NOT EXISTS recall_memories (
      bank TEXT NOT NULL, document_id TEXT NOT NULL, content TEXT NOT NULL,
      context TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
      at INTEGER NOT NULL, PRIMARY KEY (bank, document_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_recall_memories_bank ON recall_memories (bank, at DESC);
  `);

  const upsert = db.query(
    `INSERT INTO recall_memories (bank, document_id, content, context, tags, at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (bank, document_id) DO UPDATE SET
       content = excluded.content, context = excluded.context,
       tags = excluded.tags, at = excluded.at`,
  );
  const scan = db.query<{ content: string; at: number }, [string]>(
    `SELECT content, at FROM recall_memories WHERE bank = ? ORDER BY at DESC LIMIT ${MAX_SCAN}`,
  );

  return {
    name: "sqlite",

    async retain(bank, item: RetainItem) {
      try {
        upsert.run(
          bank,
          item.documentId,
          item.content,
          item.context,
          JSON.stringify([...item.tags]),
          item.at,
        );
      } catch {
        throw new RecallError(
          "unreachable",
          "the local memory store could not be written",
        );
      }
    },

    async recall(bank, query, { maxTokens, signal }) {
      if (signal?.aborted) {
        throw new RecallError("unreachable", "the memory search was cancelled");
      }
      const terms = queryTerms(query);
      if (!terms.length) return [];
      let rows: { content: string; at: number }[];
      try {
        rows = scan.all(bank);
      } catch {
        throw new RecallError(
          "unreachable",
          "the local memory store could not be read",
        );
      }
      const budget = Math.max(0, maxTokens) * CHARS_PER_TOKEN;
      const hits: RecallHit[] = [];
      let used = 0;
      const ranked = rows
        .map((row) => ({ row, score: overlap(terms, row.content) }))
        .filter((e) => e.score > 0)
        .sort((a, b) => b.score - a.score || b.row.at - a.row.at)
        .slice(0, MAX_HITS);
      for (const { row } of ranked) {
        const text = stripControls(row.content).slice(0, MAX_HIT_CHARS);
        if (!text.trim()) continue;
        if (hits.length > 0 && used + text.length > budget) break;
        used += text.length;
        hits.push({ text, when: new Date(row.at).toISOString().slice(0, 10) });
      }
      return hits;
    },
  };
}

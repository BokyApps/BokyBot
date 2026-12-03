/**
 * Local SQLite recall (M-05): the provider for a Hub that wants no extra service, in the
 * Holographic style. It keeps finished exchanges in a table in the Hub's own database and
 * recalls them by keyword, so a small family Hub has long-term memory with no second
 * container, no API key and no egress.
 *
 * It is only a provider: the Hub's rules live in `service.ts` and hold whatever the
 * provider is. Recall is lexical, not semantic, so it finds a memory when the words
 * overlap; the heavier providers (Hindsight and the adapters in `docs/memory-providers.md`)
 * do extraction and vector search when you want them.
 *
 * Everything stored is text the service already scrubbed and capped, and every value is a
 * bound parameter, so a query can't reach the SQL. Results are capped like Hindsight's.
 */

import type { Database } from "bun:sqlite";
import { stripControls } from "../../tools/types.ts";
import {
  RecallError,
  type RecallHit,
  type RecallProvider,
  type RetainItem,
} from "./types.ts";

export interface SqliteOptions {
  /**
   * The Hub's open database. The provider adds its own table (`recall_memories`) and never
   * touches the core schema; no extra file, no wider permissions, one backup covers both.
   */
  db: Database;
}

const MAX_HITS = 20;
const MAX_HIT_CHARS = 2000;
/** The query's own terms are bounded; one very long word can't scan the whole corpus. */
const MAX_TERMS = 16;
const MIN_TERM_CHARS = 2;
/** Newest rows considered per query. A family corpus is tiny; this only bounds a runaway. */
const MAX_SCAN = 1000;
/** Roughly four characters per token, the same budget the service gives Hindsight. */
const CHARS_PER_TOKEN = 4;

/** Lowercased, de-duplicated query terms; empty for punctuation and one-letter words. */
function queryTerms(query: string): string[] {
  const seen = new Set<string>();
  for (const raw of query.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length >= MIN_TERM_CHARS) seen.add(raw);
    if (seen.size >= MAX_TERMS) break;
  }
  return [...seen];
}

/** How many of `terms` appear in `content`: the rank, keyword overlap (no semantics). */
function overlap(terms: readonly string[], content: string): number {
  const hay = content.toLowerCase();
  let score = 0;
  for (const term of terms) if (hay.includes(term)) score++;
  return score;
}

export function sqliteProvider(options: SqliteOptions): RecallProvider {
  const db = options.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS recall_memories (
      bank        TEXT    NOT NULL,
      document_id TEXT    NOT NULL,
      content     TEXT    NOT NULL,
      context     TEXT    NOT NULL DEFAULT '',
      tags        TEXT    NOT NULL DEFAULT '[]',
      at          INTEGER NOT NULL,
      PRIMARY KEY (bank, document_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_recall_memories_bank
      ON recall_memories (bank, at DESC);
  `);

  // One row per run per bank: a retried retain replaces rather than duplicates, like
  // Hindsight's `document_id`.
  const upsert = db.query(
    `INSERT INTO recall_memories (bank, document_id, content, context, tags, at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (bank, document_id) DO UPDATE SET
       content = excluded.content,
       context = excluded.context,
       tags    = excluded.tags,
       at      = excluded.at`,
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
      if (terms.length === 0) return [];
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
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || b.row.at - a.row.at)
        .slice(0, MAX_HITS);
      for (const { row } of ranked) {
        const text = stripControls(row.content).slice(0, MAX_HIT_CHARS);
        if (text.trim() === "") continue;
        // Always return the first hit even if it alone fills the budget, then stop.
        if (hits.length > 0 && used + text.length > budget) break;
        used += text.length;
        hits.push({ text, when: new Date(row.at).toISOString().slice(0, 10) });
      }
      return hits;
    },
  };
}

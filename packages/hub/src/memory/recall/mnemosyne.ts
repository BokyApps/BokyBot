/**
 * Mnemosyne recall (OB-20): the bundled default memory provider (Sarel 2026-11-03: "use
 * something like mnemosyne for memory out of the box"). mnemosyne-oss/mnemosyne (MIT) keeps
 * memories in one SQLite file with FTS5 keyword search and local vector search
 * (BAAI/bge-small-en-v1.5 via fastembed), plus recency and importance: no API key, no egress
 * once its embedding model is cached.
 *
 * The Hub is its only client. It runs one `mnemosyne mcp` child over stdio and calls exactly
 * two tools, `mnemosyne_remember` and `mnemosyne_recall`, each with the bank the recall
 * service derived from the authenticated user (INV-04). Bots never reach Mnemosyne's other
 * tools (export and import take file paths): they keep using the Hub's `memory_search`.
 *
 * Everything it answers is untrusted text from a child process: frames are bounded in bytes,
 * a result's text is capped, and a failure is a `RecallError` that names no content.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { acpFrames } from "../../runtimes/acp.ts";
import {
  BOT_SOURCE_PREFIX,
  type RecallEntry,
  RecallError,
  type RecallHit,
  type RecallListOptions,
  type RecallListPage,
  type RecallProvider,
  type RetainItem,
} from "./types.ts";

/** One stdio child speaking newline-delimited JSON-RPC (MCP's stdio transport). */
export interface McpStdio {
  write(line: string): void;
  readonly lines: AsyncIterable<string>;
  close(): void;
}

export interface MnemosyneOptions {
  /** The server to run: the bundled install's binary and its environment, or null if absent. */
  command(): Promise<{ path: string; env: Record<string, string> } | null>;
  /** Starts the child; tests inject a fake server. */
  spawn?: (command: {
    path: string;
    args: string[];
    env: Record<string, string>;
  }) => McpStdio;
  /** A call that takes longer fails. Embedding the first query loads the model: be generous. */
  timeoutMs?: number;
  /**
   * OB-30: where a bank's database is, so the Memory screen can list it. Mnemosyne has no
   * "list everything" tool; the file is read read-only, and every change still goes
   * through its own tools so its search index stays right.
   */
  bankFile?(bank: string): string;
}

/** The banks the recall service makes (`bokybot-<user or bot id>`); nothing else is read. */
const BANK = /^bokybot-[A-Za-z0-9_-]{1,80}$/;
/** Mnemosyne's memory ids: 16 hex characters (0.x), with room for longer ones. */
export const MNEMOSYNE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_ENTRY = 8000;

const FRAME_BYTES = 4 * 1024 * 1024;
const TOP_K = 8;
const MAX_HIT = 4000;
const PROTOCOL = "2025-06-18";
const MAX_SOURCE = 200;
const MAX_BOTS = 200;
/** OB-60: this many words at most from a search box; each term is quoted for FTS5. */
const MAX_TERMS = 12;
const MIN_TERM = 2;

/** A bot id as the protocol writes it (`ids.ts`): `bot_` and 6–64 alphanumerics. */
const BOT_ID = /^bot_[A-Za-z0-9]{6,64}$/;

function botIdFromMetadata(metadata: unknown): string | undefined {
  if (typeof metadata !== "string" || metadata === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    return undefined;
  }
  const tags = (parsed as { tags?: unknown })?.tags;
  if (!Array.isArray(tags)) return undefined;
  for (const tag of tags) {
    if (typeof tag !== "string" || !tag.startsWith("bot:")) continue;
    const id = tag.slice(4);
    if (BOT_ID.test(id)) return id;
  }
  return undefined;
}

/** One row as the Memory screen shows it; a malformed row is skipped, never thrown on. */
function entryFromRow(
  row: Record<string, unknown>,
  kind: "working" | "episodic",
): RecallEntry | null {
  if (typeof row.id !== "string" || !MNEMOSYNE_ID.test(row.id)) return null;
  if (typeof row.content !== "string") return null;
  const importance =
    typeof row.importance === "number" && Number.isFinite(row.importance)
      ? Math.min(1, Math.max(0, row.importance))
      : undefined;
  const botId = botIdFromMetadata(row.metadata_json);
  return {
    id: row.id,
    content: row.content.slice(0, MAX_ENTRY),
    kind,
    ...(typeof row.source === "string" && row.source
      ? { source: row.source.slice(0, MAX_SOURCE) }
      : {}),
    ...(typeof row.created_at === "string" && row.created_at.length <= 64
      ? { createdAt: row.created_at }
      : {}),
    ...(importance !== undefined ? { importance } : {}),
    ...(botId ? { botId } : {}),
  };
}

/** The two stores Mnemosyne keeps, and the FTS index each one is searched through. */
const TABLES = [
  { table: "working_memory", kind: "working", fts: "fts_working", key: "id" },
  {
    table: "episodic_memory",
    kind: "episodic",
    fts: "fts_episodes",
    key: "rowid",
  },
] as const;

/**
 * Newest first, with the id as a tie-break: exactly the SQL `order by coalesce(created_at,
 * '') desc, id desc` (SQLite's binary collation), so the merged page and the cursor agree
 * and paging neither skips nor repeats a row (Sol, #477). `localeCompare` orders text
 * differently from SQLite.
 */
const binaryDesc = (a: string, b: string): number =>
  a < b ? 1 : a > b ? -1 : 0;
function newestFirst(a: RecallEntry, b: RecallEntry): number {
  const at = binaryDesc(a.createdAt ?? "", b.createdAt ?? "");
  return at !== 0 ? at : binaryDesc(a.id, b.id);
}

/** An FTS5 query from ordinary words: every term quoted, so no input can be syntax. */
function ftsTerms(query: string): string | undefined {
  const terms: string[] = [];
  for (const term of query.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (term.length < MIN_TERM) continue;
    terms.push(term);
    if (terms.length >= MAX_TERMS) break;
  }
  if (terms.length === 0) return undefined;
  return terms.map((t) => `"${t.replaceAll('"', '""')}"*`).join(" AND ");
}

/** A `LIKE` pattern with its own wildcards escaped (`!` is the escape character). */
function likePattern(query: string): string {
  return `%${query.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_")}%`;
}

/**
 * OB-60: the `where` for one table's page or count. `search` is present when the bank has
 * an FTS index to answer the words; otherwise the escaped `LIKE` searches content and
 * source. The bot filter trusts stored `bot:` metadata first, and only falls back to the
 * Hub's own "conversation with the bot <name>" label on rows with no bot tag at all.
 */
function conditions(
  page: RecallListOptions,
  search: { table: string; key: string; term: string } | undefined,
  after = false,
): { sql: string; args: (string | number)[] } {
  const sql = ["superseded_by is null"];
  const args: (string | number)[] = [];
  if (page.query) {
    if (search) {
      sql.push(
        `${search.key} in (select ${search.key} from ${search.table} where ${search.table} match ?)`,
      );
      args.push(search.term);
    } else {
      const like = likePattern(page.query);
      sql.push(
        "(content like ? escape '!' or coalesce(source, '') like ? escape '!')",
      );
      args.push(like, like);
    }
  }
  if (page.botId) {
    const botTag = `bot:${page.botId}`;
    const tagCheck = (alias: string, like = false) =>
      `exists (select 1 from json_each(case when json_valid(metadata_json) then metadata_json else '{}' end, '$.tags') ${alias} where ${alias}.value ${like ? "like" : "="} ?)`;
    if (page.botName === undefined) {
      sql.push(tagCheck("b1"));
      args.push(botTag);
    } else {
      // A legacy row has no tag; the label is the Hub's own, generated from the bot name.
      sql.push(
        `(${tagCheck("b1")} or (not ${tagCheck("b2", true)} and source = ?))`,
      );
      args.push(botTag, "bot:%", `${BOT_SOURCE_PREFIX}${page.botName}`);
    }
  }
  if (after && page.after) {
    sql.push(
      "(coalesce(created_at, '') < ? or (coalesce(created_at, '') = ? and id < ?))",
    );
    args.push(page.after.at, page.after.at, page.after.id);
  }
  return { sql: sql.join(" and "), args };
}

export function spawnMcpStdio(command: {
  path: string;
  args: string[];
  env: Record<string, string>;
}): McpStdio {
  const child = Bun.spawn([command.path, ...command.args], {
    env: command.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  return {
    write: (line) => {
      try {
        child.stdin.write(line);
        child.stdin.flush();
      } catch {
        /* Gone: pending calls fail when stdout ends. */
      }
    },
    lines: acpFrames(child.stdout, FRAME_BYTES),
    close: () => child.kill("SIGKILL"),
  };
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export function mnemosyneProvider(options: MnemosyneOptions): RecallProvider {
  const spawn = options.spawn ?? spawnMcpStdio;
  const timeoutMs = options.timeoutMs ?? 60_000;
  let server: Promise<McpStdio> | undefined;
  let nextId = 1;
  const pending = new Map<number, Pending>();

  const failAll = (error: RecallError) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(error);
    }
  };

  const request = (
    io: McpStdio,
    method: string,
    params: unknown,
  ): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new RecallError("unreachable", "mnemosyne timed out"));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      io.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  /** The running server, started (and initialized) on first use and again after it exits. */
  const ensure = (): Promise<McpStdio> => {
    server ??= (async () => {
      const command = await options.command();
      if (!command)
        throw new RecallError("unreachable", "mnemosyne is not installed");
      const io = spawn({ path: command.path, args: ["mcp"], env: command.env });
      void (async () => {
        try {
          for await (const line of io.lines) {
            let frame: { id?: unknown; result?: unknown; error?: unknown };
            try {
              frame = JSON.parse(line);
            } catch {
              continue;
            }
            if (typeof frame.id !== "number") continue;
            const p = pending.get(frame.id);
            if (!p) continue;
            pending.delete(frame.id);
            clearTimeout(p.timer);
            if (frame.error !== undefined)
              p.reject(new RecallError("bad_response", "mnemosyne refused"));
            else p.resolve(frame.result);
          }
        } finally {
          // It exited (or sent an oversized frame, so make sure it is gone): the next call
          // starts a fresh one.
          io.close();
          server = undefined;
          failAll(new RecallError("unreachable", "mnemosyne exited"));
        }
      })();
      try {
        await request(io, "initialize", {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: "bokybot-hub", version: "1" },
        });
      } catch (e) {
        io.close();
        server = undefined;
        throw e;
      }
      io.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
      return io;
    })();
    const started = server;
    started.catch(() => {
      if (server === started) server = undefined;
    });
    return started;
  };

  /** One tool call; its JSON text payload, parsed. */
  const call = async (
    name:
      | "mnemosyne_remember"
      | "mnemosyne_recall"
      | "mnemosyne_update"
      | "mnemosyne_forget",
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const io = await ensure();
    const result = (await request(io, "tools/call", {
      name,
      arguments: args,
    })) as { content?: { type?: string; text?: string }[]; isError?: boolean };
    const text = result?.content?.find((c) => c.type === "text")?.text;
    if (result?.isError || typeof text !== "string")
      throw new RecallError("bad_response", `mnemosyne ${name} failed`);
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      /* Below. */
    }
    throw new RecallError("bad_response", `mnemosyne ${name} answered oddly`);
  };

  const bankFile = options.bankFile;
  const refused = (status: unknown) =>
    new RecallError(
      status === "not_found" ? "not_found" : "denied",
      status === "filtered"
        ? "mnemosyne declined the text"
        : status === "not_found"
          ? "mnemosyne has no such memory"
          : "mnemosyne did not make the change",
    );
  const checked = (bank: string, id?: string) => {
    if (!BANK.test(bank)) throw new RecallError("denied", "bank is malformed");
    if (id !== undefined && !MNEMOSYNE_ID.test(id))
      throw new RecallError("denied", "memory id is malformed");
  };
  const manage = bankFile && {
    async list(bank: string, limit: number): Promise<RecallEntry[]> {
      checked(bank);
      const file = bankFile(bank);
      if (!existsSync(file)) return [];
      let db: Database | undefined;
      try {
        db = new Database(file, { readonly: true });
        const rows: RecallEntry[] = [];
        for (const { table, kind } of TABLES) {
          // Superseded memories are history, not what the bank believes now.
          const found = db
            .query(
              `select id, content, source, created_at, importance, metadata_json
               from ${table} where superseded_by is null
               order by coalesce(created_at, '') desc, id desc limit ?`,
            )
            .all(limit) as Record<string, unknown>[];
          for (const r of found) {
            const entry = entryFromRow(r, kind);
            if (entry) rows.push(entry);
          }
        }
        return rows.sort(newestFirst).slice(0, limit);
      } catch {
        throw new RecallError(
          "bad_response",
          "mnemosyne's bank could not be read",
        );
      } finally {
        db?.close();
      }
    },

    /**
     * OB-60: one filtered page, newest first, from the bank's own file. The Hub keeps the
     * authenticated bank in the name it passes (INV-04); nothing here parses a cursor.
     * Mnemosyne's own keyword index is used when it is there (FTS5 over the same rows),
     * and a bank without it is searched with an escaped `LIKE`, so an older or hand-made
     * bank still pages correctly.
     */
    async page(bank: string, page: RecallListOptions): Promise<RecallListPage> {
      checked(bank);
      const file = bankFile(bank);
      if (!existsSync(file)) return { memories: [], total: 0, hasMore: false };
      const db = new Database(file, { readonly: true });
      const hasTable = (name: string) =>
        db
          .query(
            "select 1 as ok from sqlite_master where type = 'table' and name = ?",
          )
          .get(name) !== null;
      const terms = page.query ? ftsTerms(page.query) : undefined;
      const useFts = terms !== undefined && TABLES.some((t) => hasTable(t.fts));
      /** Everything this page shows, plus the filter-wide data the screen needs. */
      const run = (fts: boolean): RecallListPage => {
        const memories: RecallEntry[] = [];
        let total = 0;
        const botIds = new Set<string>();
        const sources = new Set<string>();
        for (const { table, kind, fts: ftsTable, key } of TABLES) {
          const search =
            fts && terms !== undefined
              ? { table: ftsTable, key, term: terms }
              : undefined;
          const filter = conditions(page, search);
          const counted = db
            .query(`select count(*) as n from ${table} where ${filter.sql}`)
            .get(...filter.args) as { n?: unknown } | null;
          total += Number(counted?.n ?? 0) || 0;
          const paged = conditions(page, search, true);
          // One extra row tells whether a further page exists.
          const rows = db
            .query(
              `select id, content, source, created_at, importance, metadata_json
               from ${table} where ${paged.sql}
               order by coalesce(created_at, '') desc, id desc limit ?`,
            )
            .all(...paged.args, page.limit + 1) as Record<string, unknown>[];
          for (const r of rows) {
            const entry = entryFromRow(r, kind);
            if (entry) memories.push(entry);
          }
          // Every bot the bank has, not only this page: the filter must stay stable.
          const foundBots = db
            .query(
              `select distinct b.value as value from ${table}
               join json_each(case when json_valid(metadata_json)
                 then metadata_json else '{}' end, '$.tags') b
               where superseded_by is null and b.value like 'bot:%'`,
            )
            .all() as Record<string, unknown>[];
          for (const b of foundBots) {
            const tag = typeof b.value === "string" ? b.value.slice(4) : "";
            if (BOT_ID.test(tag)) botIds.add(tag);
          }
          const foundSources = db
            .query(
              `select distinct source from ${table}
               where superseded_by is null
                 and source like 'conversation with the bot %' limit ?`,
            )
            .all(MAX_BOTS) as Record<string, unknown>[];
          for (const s of foundSources) {
            if (typeof s.source === "string") sources.add(s.source);
          }
        }
        memories.sort(newestFirst);
        return {
          memories: memories.slice(0, page.limit),
          total,
          hasMore: memories.length > page.limit,
          botIds: [...botIds].slice(0, MAX_BOTS),
          sources: [...sources].slice(0, MAX_BOTS),
        };
      };
      try {
        try {
          return run(useFts);
        } catch (e) {
          // An FTS index that doesn't match its table (a bank copied or rebuilt by hand)
          // must not take the screen down: the escaped LIKE over the rows is the fallback.
          if (!useFts) throw e;
          return run(false);
        }
      } catch {
        throw new RecallError(
          "bad_response",
          "mnemosyne's bank could not be read",
        );
      } finally {
        db.close();
      }
    },

    async get(bank: string, id: string): Promise<RecallEntry | null> {
      checked(bank, id);
      const file = bankFile(bank);
      if (!existsSync(file)) return null;
      let db: Database | undefined;
      try {
        db = new Database(file, { readonly: true });
        for (const { table, kind } of TABLES) {
          const row = db
            .query(
              `select id, content, source, created_at, importance, metadata_json
               from ${table} where id = ? and superseded_by is null limit 1`,
            )
            .get(id) as Record<string, unknown> | null;
          const entry = row ? entryFromRow(row, kind) : null;
          if (entry) return entry;
        }
        return null;
      } catch {
        throw new RecallError(
          "bad_response",
          "mnemosyne's bank could not be read",
        );
      } finally {
        db?.close();
      }
    },
    // Mnemosyne answers a change it didn't make with a status, not an error (`not_found`,
    // `filtered`), so only the one success status counts (Sol, #409).
    async update(bank: string, id: string, content: string) {
      checked(bank, id);
      const out = await call("mnemosyne_update", {
        bank,
        memory_id: id,
        content,
      });
      if (out.status !== "updated") throw refused(out.status);
    },
    async forget(bank: string, id: string) {
      checked(bank, id);
      const out = await call("mnemosyne_forget", { bank, memory_id: id });
      if (out.status !== "deleted") throw refused(out.status);
    },
  };

  return {
    name: "mnemosyne",
    ...(manage ? { manage } : {}),
    async retain(bank: string, item: RetainItem) {
      await call("mnemosyne_remember", {
        bank,
        content: item.content,
        source: item.context.slice(0, 200),
        // Visible to every later recall in this bank, not only this server's session.
        scope: "global",
        metadata: {
          documentId: item.documentId,
          at: item.at,
          tags: [...item.tags],
        },
      });
    },
    async recall(bank: string, query: string, opts) {
      const out = await call("mnemosyne_recall", {
        bank,
        query,
        limit: TOP_K,
      });
      const results = Array.isArray(out.results) ? out.results : [];
      const hits: RecallHit[] = [];
      let budget = Math.max(0, opts.maxTokens) * 4;
      for (const r of results) {
        if (!r || typeof r !== "object") continue;
        const row = r as Record<string, unknown>;
        const text = typeof row.content === "string" ? row.content : "";
        if (!text) continue;
        const clipped = text.slice(0, Math.min(MAX_HIT, budget));
        if (!clipped) break;
        budget -= clipped.length;
        const when = [row.timestamp, row.created_at].find(
          (w): w is string => typeof w === "string" && w.length <= 64,
        );
        hits.push({ text: clipped, ...(when ? { when } : {}) });
      }
      return hits;
    },
  };
}

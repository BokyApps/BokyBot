/**
 * Mnemosyne recall provider (OB-20): stdio MCP JSON-RPC for retain/recall/update/forget,
 * plus async read-only SQLite access for Memory screen listing/paging (OB-30/OB-60).
 */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { access } from "node:fs/promises";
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

export interface McpStdio {
  write(line: string): void;
  readonly lines: AsyncIterable<string>;
  close(): void;
}

export interface MnemosyneOptions {
  command(): Promise<{ path: string; env: Record<string, string> } | null>;
  spawn?: (command: {
    path: string;
    args: string[];
    env: Record<string, string>;
  }) => McpStdio;
  timeoutMs?: number;
  bankFile?(bank: string): string;
}

const BANK = /^bokybot-[A-Za-z0-9_-]{1,80}$/;
export const MNEMOSYNE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_ENTRY = 8000;
const FRAME_BYTES = 4 * 1024 * 1024;
const TOP_K = 8;
const MAX_HIT = 4000;
const PROTOCOL = "2025-06-18";
const MAX_BOTS = 200;
const BOT_ID = /^bot_[A-Za-z0-9]{6,64}$/;

const TABLES = [
  { table: "working_memory", kind: "working", fts: "fts_working", key: "id" },
  {
    table: "episodic_memory",
    kind: "episodic",
    fts: "fts_episodes",
    key: "rowid",
  },
] as const;

function botIdFromMetadata(metadata: unknown): string | undefined {
  if (typeof metadata !== "string" || !metadata) return undefined;
  try {
    const tags = (JSON.parse(metadata) as { tags?: unknown })?.tags;
    if (!Array.isArray(tags)) return undefined;
    for (const tag of tags) {
      if (typeof tag === "string" && tag.startsWith("bot:")) {
        const id = tag.slice(4);
        if (BOT_ID.test(id)) return id;
      }
    }
  } catch {
    // Ignore malformed metadata JSON.
  }
  return undefined;
}

function entryFromRow(
  row: Record<string, unknown>,
  kind: "working" | "episodic",
): RecallEntry | null {
  if (
    typeof row.id !== "string" ||
    !MNEMOSYNE_ID.test(row.id) ||
    typeof row.content !== "string"
  ) {
    return null;
  }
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
      ? { source: row.source.slice(0, 200) }
      : {}),
    ...(typeof row.created_at === "string" && row.created_at.length <= 64
      ? { createdAt: row.created_at }
      : {}),
    ...(importance !== undefined ? { importance } : {}),
    ...(botId ? { botId } : {}),
  };
}

const desc = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
const newestFirst = (a: RecallEntry, b: RecallEntry) =>
  desc(a.createdAt ?? "", b.createdAt ?? "") || desc(a.id, b.id);

function ftsTerms(query: string): string | undefined {
  const terms = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2)
    .slice(0, 12);
  return terms.length
    ? terms.map((t) => `"${t.replaceAll('"', '""')}"*`).join(" AND ")
    : undefined;
}

const likePattern = (query: string) =>
  `%${query.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_")}%`;

function conditions(
  page: RecallListOptions,
  search: { table: string; key: string; term: string } | undefined,
  after = false,
): { sql: string; args: SQLQueryBindings[] } {
  const sql = ["superseded_by is null"];
  const args: SQLQueryBindings[] = [];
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
    const tagCheck = (alias: string, like = false) =>
      `exists (select 1 from json_each(case when json_valid(metadata_json) then metadata_json else '{}' end, '$.tags') ${alias} where ${alias}.value ${like ? "like" : "="} ?)`;
    if (page.botName === undefined) {
      sql.push(tagCheck("b1"));
      args.push(`bot:${page.botId}`);
    } else {
      sql.push(
        `(${tagCheck("b1")} or (not ${tagCheck("b2", true)} and source = ?))`,
      );
      args.push(
        `bot:${page.botId}`,
        "bot:%",
        `${BOT_SOURCE_PREFIX}${page.botName}`,
      );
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
        // Pending calls fail when stdout closes.
      }
    },
    lines: acpFrames(child.stdout, FRAME_BYTES),
    close: () => child.kill("SIGKILL"),
  };
}

export function mnemosyneProvider(options: MnemosyneOptions): RecallProvider {
  const spawn = options.spawn ?? spawnMcpStdio;
  const timeoutMs = options.timeoutMs ?? 60_000;
  let server: Promise<McpStdio> | undefined;
  let nextId = 1;
  const pending = new Map<
    number,
    {
      resolve(v: unknown): void;
      reject(e: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const failAll = (error: RecallError) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(error);
    }
  };

  const request = (io: McpStdio, method: string, params: unknown) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new RecallError("unreachable", "mnemosyne timed out"));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      io.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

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

  const call = async (
    name:
      | "mnemosyne_remember"
      | "mnemosyne_recall"
      | "mnemosyne_update"
      | "mnemosyne_forget",
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const result = (await request(await ensure(), "tools/call", {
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
      // Handled below.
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

  async function withBankDb<T>(
    bank: string,
    missing: T,
    fn: (db: Database) => T,
  ): Promise<T> {
    checked(bank);
    const file = bankFile?.(bank);
    if (!file) return missing;
    try {
      await access(file);
    } catch {
      return missing;
    }
    let db: Database | undefined;
    try {
      db = new Database(file, { readonly: true });
      return fn(db);
    } catch {
      throw new RecallError(
        "bad_response",
        "mnemosyne's bank could not be read",
      );
    } finally {
      db?.close();
    }
  }

  const queryRows = (db: Database, sql: string, ...args: SQLQueryBindings[]) =>
    db.query(sql).all(...args) as Record<string, unknown>[];

  const manage = bankFile && {
    list: (bank: string, limit: number): Promise<RecallEntry[]> =>
      withBankDb(bank, [], (db) =>
        TABLES.flatMap(({ table, kind }) =>
          queryRows(
            db,
            `select id, content, source, created_at, importance, metadata_json from ${table} where superseded_by is null order by coalesce(created_at, '') desc, id desc limit ?`,
            limit,
          )
            .map((r) => entryFromRow(r, kind))
            .filter((e): e is RecallEntry => e !== null),
        )
          .sort(newestFirst)
          .slice(0, limit),
      ),

    page: (bank: string, page: RecallListOptions): Promise<RecallListPage> =>
      withBankDb(bank, { memories: [], total: 0, hasMore: false }, (db) => {
        const terms = page.query ? ftsTerms(page.query) : undefined;
        const useFts =
          terms !== undefined &&
          TABLES.some(
            (t) =>
              db
                .query(
                  "select 1 as ok from sqlite_master where type = 'table' and name = ?",
                )
                .get(t.fts) !== null,
          );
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
            total +=
              Number(
                (
                  db
                    .query(
                      `select count(*) as n from ${table} where ${filter.sql}`,
                    )
                    .get(...filter.args) as { n?: unknown } | null
                )?.n ?? 0,
              ) || 0;
            const paged = conditions(page, search, true);
            for (const r of queryRows(
              db,
              `select id, content, source, created_at, importance, metadata_json from ${table} where ${paged.sql} order by coalesce(created_at, '') desc, id desc limit ?`,
              ...paged.args,
              page.limit + 1,
            )) {
              const entry = entryFromRow(r, kind);
              if (entry) memories.push(entry);
            }
            for (const b of queryRows(
              db,
              `select distinct b.value as value from ${table} join json_each(case when json_valid(metadata_json) then metadata_json else '{}' end, '$.tags') b where superseded_by is null and b.value like 'bot:%'`,
            )) {
              const tag = typeof b.value === "string" ? b.value.slice(4) : "";
              if (BOT_ID.test(tag)) botIds.add(tag);
            }
            for (const s of queryRows(
              db,
              `select distinct source from ${table} where superseded_by is null and source like 'conversation with the bot %' limit ?`,
              MAX_BOTS,
            )) {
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
          return run(useFts);
        } catch (e) {
          if (!useFts) throw e;
          return run(false);
        }
      }),

    get: (bank: string, id: string): Promise<RecallEntry | null> => {
      checked(bank, id);
      return withBankDb(bank, null, (db) => {
        for (const { table, kind } of TABLES) {
          const row = db
            .query(
              `select id, content, source, created_at, importance, metadata_json from ${table} where id = ? and superseded_by is null limit 1`,
            )
            .get(id) as Record<string, unknown> | null;
          const entry = row ? entryFromRow(row, kind) : null;
          if (entry) return entry;
        }
        return null;
      });
    },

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
    retain: async (bank: string, item: RetainItem) => {
      await call("mnemosyne_remember", {
        bank,
        content: item.content,
        source: item.context.slice(0, 200),
        scope: "global",
        metadata: {
          documentId: item.documentId,
          at: item.at,
          tags: [...item.tags],
        },
      });
    },
    async recall(bank: string, query: string, opts) {
      const out = await call("mnemosyne_recall", { bank, query, limit: TOP_K });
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

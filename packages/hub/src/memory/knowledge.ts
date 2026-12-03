/**
 * OB-30: the Memory screen's view of the knowledge wiki (OB-21) and long-term memory
 * (Mnemosyne, OB-20), with edits (Sarel 2026-11-06: "there should be a spot to view the
 * LLM-Wiki, as well as the mnemosyne memory. It needs to be editable if needed.").
 *
 * Both are the caller's own: the wiki's folder and the recall bank come from the
 * authenticated user id, never from a parameter (INV-03, INV-04). Edits are the user's own
 * words about their own memory, as `memory.set` is, so they skip the bots' injection scan.
 *
 * A wiki save carries the revision it was read at, so a page a bot rewrote in the meantime
 * is never overwritten blind: the Hub answers Conflict and stores nothing.
 */

import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  ErrorCode,
  RpcError,
  type UserId,
  type WikiPageView,
} from "@bokybot/protocol";
import type { ConnectionHandler } from "../handler.ts";
import { bankFor } from "./recall/service.ts";
import {
  BOT_SOURCE_PREFIX,
  type RecallEntry,
  RecallError,
  type RecallListPage,
  type RecallPosition,
  type RecallProvider,
} from "./recall/types.ts";
import {
  WikiError,
  type WikiPage,
  type WikiStore,
  wikiRevision,
} from "./wiki/store.ts";

// OB-54: the revision hash moved beside the store, where a delete also checks it; keep the
// old export so existing callers and tests still find it here.
export { wikiRevision };

const MAX_MEMORIES = 500;
const DEFAULT_LIMIT = 50;
/** What `recall.list` returned before OB-60 paged it: the result schema's cap. */
const LEGACY_LIMIT = 500;
const MAX_CURSOR = 200;
const MAX_BOTS = 200;
const MEMORY_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** One bot the caller can see, for a memory's chip and the screen's filter. */
interface VisibleBot {
  id: string;
  name: string;
}

/** Whether any character is a C0 control or DEL; a cursor never carries one. */
const hasControl = (text: string): boolean =>
  [...text].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });

/** The Hub's own source label names a bot; only an exact, unambiguous name matches. */
function botIdFromSource(
  source: string | undefined,
  visible: readonly VisibleBot[],
): string | undefined {
  if (!source?.startsWith(BOT_SOURCE_PREFIX)) return undefined;
  const name = source.slice(BOT_SOURCE_PREFIX.length);
  const matches = visible.filter((b) => b.name === name);
  return matches.length === 1 ? matches[0]?.id : undefined;
}

/** A memory with its bot filled in from stored metadata, or the Hub's own label. */
function withBot(
  entry: RecallEntry,
  visible: readonly VisibleBot[],
): RecallEntry {
  if (entry.botId) return entry;
  const botId = botIdFromSource(entry.source, visible);
  return botId ? { ...entry, botId } : entry;
}

/** Newest first with the id as tie-break; two undated items keep the provider's order. */
function newestFirst(a: RecallEntry, b: RecallEntry): number {
  if (a.createdAt === undefined && b.createdAt === undefined) return 0;
  const at = (b.createdAt ?? "").localeCompare(a.createdAt ?? "");
  return at !== 0 ? at : b.id.localeCompare(a.id);
}

/** The bots that appear as sources, for the filter: metadata first, then the label. */
function botsFor(
  page: RecallListPage,
  memories: readonly RecallEntry[],
  visible: readonly VisibleBot[],
): VisibleBot[] {
  const ids = new Set<string>(page.botIds ?? []);
  for (const m of memories) if (m.botId) ids.add(m.botId);
  for (const source of [
    ...(page.sources ?? []),
    ...memories.flatMap((m) => (m.source ? [m.source] : [])),
  ]) {
    const id = botIdFromSource(source, visible);
    if (id) ids.add(id);
  }
  const byId = new Map(visible.map((b) => [b.id, b]));
  return [...ids]
    .flatMap((id) => {
      const bot = byId.get(id);
      return bot ? [{ id: bot.id, name: bot.name }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .slice(0, MAX_BOTS);
}

const view = (page: WikiPage): WikiPageView => ({
  slug: page.slug,
  title: page.title.slice(0, 120),
  summary: page.summary.slice(0, 200),
  updated: page.updated.slice(0, 10),
  body: page.body.slice(0, 32_000),
  sources: page.sources.slice(0, 20).map((s) => s.slice(0, 128)),
  ...(page.platform ? { platform: true as const } : {}),
  ...(page.folder ? { folder: page.folder } : {}),
  links: page.links.slice(0, 100),
});

/** A wiki failure as an RPC error that names the rule, never the text. */
function wikiError(err: unknown): never {
  if (err instanceof WikiError) {
    if (err.code === "not_found")
      throw new RpcError(ErrorCode.NotFound, "no such page");
    if (err.code === "conflict")
      throw new RpcError(ErrorCode.Conflict, err.message);
    if (err.code === "bad_name" || err.code === "reserved")
      throw new RpcError(ErrorCode.InvalidParams, "not a page name");
    throw new RpcError(ErrorCode.InvalidParams, err.message);
  }
  throw err;
}

export function knowledgeHandler(options: {
  wiki: WikiStore;
  /** Null when long-term memory is off on this Hub. */
  recall: RecallProvider | null;
  /**
   * OB-60: the bots this user can see, for a memory's bot chip and the filter. The Hub's
   * own source label is matched against these names, never against stored metadata alone.
   */
  bots?: (userId: UserId) => VisibleBot[];
}): ConnectionHandler {
  const { wiki, recall } = options;
  const cursorKey = randomBytes(32);

  /** The filter a cursor belongs to: changing the search or bot starts a new listing. */
  const filterHash = (query: string, botId: string | undefined) =>
    createHash("sha256")
      .update(`${query}\u0000${botId ?? ""}`)
      .digest("base64url")
      .slice(0, 16);

  const signCursor = (body: string) =>
    createHmac("sha256", cursorKey).update(body).digest("base64url");

  /**
   * OB-60: an opaque page position, signed and bound to the filters. It names no bank:
   * the bank always comes from the connection (INV-04), so a forged cursor can only pick
   * a position in the caller's own list, never another user's. A cursor that fails the
   * signature or the filter is InvalidParams.
   */
  function encodeCursor(
    position: RecallPosition,
    filter: string,
  ): string | undefined {
    if (
      position.at.length > 64 ||
      hasControl(position.at) ||
      !MEMORY_ID.test(position.id)
    ) {
      return undefined;
    }
    const body = Buffer.from(
      `${filter}|${position.at}|${position.id}`,
    ).toString("base64url");
    const token = `${body}~${signCursor(body)}`;
    return token.length <= MAX_CURSOR ? token : undefined;
  }

  const badCursor = (): never => {
    throw new RpcError(ErrorCode.InvalidParams, "not a memory page cursor");
  };

  function decodeCursor(cursor: string, filter: string): RecallPosition {
    const split = cursor.indexOf("~");
    if (split < 1 || split !== cursor.lastIndexOf("~")) return badCursor();
    const body = cursor.slice(0, split);
    const sig = Buffer.from(cursor.slice(split + 1));
    const expected = Buffer.from(signCursor(body));
    if (sig.length !== expected.length || !timingSafeEqual(sig, expected))
      return badCursor();
    let decoded: string;
    try {
      decoded = Buffer.from(body, "base64url").toString("utf8");
    } catch {
      return badCursor();
    }
    const parts = decoded.split("|");
    if (parts.length !== 3) return badCursor();
    const [from, at, id] = parts as [string, string, string];
    if (
      from !== filter ||
      at.length > 64 ||
      hasControl(at) ||
      !MEMORY_ID.test(id)
    )
      return badCursor();
    return { at, id };
  }

  /**
   * OB-60: the fallback for a provider that can only `list`: the Hub filters, orders and
   * pages in memory over the newest `MAX_MEMORIES` memories. Mnemosyne implements `page`
   * itself, so a small provider keeps working without a new adapter method.
   */
  async function hubPage(
    bank: string,
    options: {
      query?: string;
      botId?: string;
      after?: RecallPosition;
      limit: number;
    },
    visible: readonly VisibleBot[],
  ): Promise<RecallListPage> {
    const all = await (recall?.manage?.list(bank, MAX_MEMORIES) ??
      Promise.resolve([]));
    const query = options.query?.toLowerCase();
    const filtered = all
      .map((m) => withBot(m, visible))
      .filter(
        (m) =>
          !query ||
          m.content.toLowerCase().includes(query) ||
          (m.source ?? "").toLowerCase().includes(query),
      )
      .filter((m) => !options.botId || m.botId === options.botId)
      .sort(newestFirst);
    const start = options.after
      ? filtered.findIndex((m) => {
          const at = m.createdAt ?? "";
          const after = options.after as RecallPosition;
          return at < after.at || (at === after.at && m.id < after.id);
        })
      : 0;
    const from = start === -1 ? filtered.length : start;
    return {
      memories: filtered.slice(from, from + options.limit),
      total: filtered.length,
      hasMore: filtered.length > from + options.limit,
      botIds: all.flatMap((m) => (m.botId ? [m.botId] : [])),
      sources: all.flatMap((m) => (m.source ? [m.source] : [])),
    };
  }

  async function current(userId: UserId, slug: string) {
    try {
      const doc = await wiki.read(userId, slug);
      return doc.kind === "page" ? doc.page : null;
    } catch (err) {
      if (err instanceof WikiError && err.code === "not_found") return null;
      return wikiError(err);
    }
  }

  const manager = () => {
    if (!recall?.manage)
      throw new RpcError(
        ErrorCode.Conflict,
        "this Hub's memory provider can't change memories",
      );
    return recall.manage;
  };
  const recallFailure = (err: unknown): never => {
    if (err instanceof RecallError) {
      if (err.reason === "not_found")
        throw new RpcError(ErrorCode.NotFound, "no such memory");
      if (err.reason === "denied")
        throw new RpcError(
          ErrorCode.InvalidParams,
          "the memory service didn't make that change",
        );
      throw new RpcError(ErrorCode.Internal, "long-term memory is unavailable");
    }
    throw err;
  };

  return {
    client: {
      methods: {
        "wiki.list": async (conn) => {
          const pages = await wiki.list(conn.identity.userId);
          return {
            pages: pages.slice(0, 2000).map((p) => ({
              slug: p.slug,
              title: p.title.slice(0, 120),
              summary: p.summary.slice(0, 200),
              updated: p.updated.slice(0, 10),
              ...(p.platform ? { platform: true as const } : {}),
              ...(p.folder ? { folder: p.folder } : {}),
              links: p.links.slice(0, 100),
            })),
          };
        },
        "wiki.read": async (conn, params) => {
          const page = await current(conn.identity.userId, params.slug);
          if (!page) throw new RpcError(ErrorCode.NotFound, "no such page");
          return { page: view(page), revision: wikiRevision(page) };
        },
        "wiki.write": async (conn, params) => {
          const userId = conn.identity.userId;
          let written: { slug: string; created: boolean; page: WikiPage };
          try {
            written = await wiki.write(
              userId,
              {
                slug: params.slug,
                title: params.title,
                summary: params.summary,
                body: params.body,
                ...(params.folder !== undefined
                  ? { folder: params.folder }
                  : {}),
              },
              "you, on the Memory screen",
              // Checked in the store's write queue, on the page as it is then (Sol, #409).
              (before) => {
                if (
                  before
                    ? params.base !== wikiRevision(before)
                    : params.base !== undefined
                )
                  throw new RpcError(
                    ErrorCode.Conflict,
                    "the page changed since it was read",
                  );
                return before ? { sources: before.sources } : {};
              },
            );
          } catch (err) {
            if (err instanceof RpcError) throw err;
            return wikiError(err);
          }
          return {
            slug: written.slug,
            revision: wikiRevision(written.page),
            created: written.created,
          };
        },
        "wiki.delete": async (conn, params) => {
          try {
            // The user id comes only from the connection (INV-03, INV-04).
            await wiki.delete(
              conn.identity.userId,
              params.slug,
              params.base,
              "you, on the Memory screen",
            );
          } catch (err) {
            return wikiError(err);
          }
          return { ok: true as const };
        },
        "wiki.folder.rename": async (conn, params) => {
          try {
            const moved = await wiki.renameFolder(
              conn.identity.userId,
              params.from,
              params.to,
              "you, on the Memory screen",
            );
            return { moved };
          } catch (err) {
            return wikiError(err);
          }
        },
        "recall.list": async (conn, params) => {
          if (!recall) return { provider: null, editable: false, memories: [] };
          const manage = recall.manage;
          if (!manage)
            return { provider: recall.name, editable: false, memories: [] };
          const userId = conn.identity.userId;
          const bank = bankFor(userId);
          const visible = options.bots?.(userId) ?? [];
          const query = params.query?.trim() ?? "";
          // A bare `{}` is an old client's call: it got every memory up to the schema's 500
          // before paging existed, and still does (Sol, #477). Any paging field opts in.
          const legacy =
            params.limit === undefined &&
            params.cursor === undefined &&
            params.botId === undefined &&
            query === "";
          const limit = params.limit ?? (legacy ? LEGACY_LIMIT : DEFAULT_LIMIT);
          const filter = filterHash(query, params.botId);
          const after = params.cursor
            ? decodeCursor(params.cursor, filter)
            : undefined;
          const botName = params.botId
            ? visible.find((b) => b.id === params.botId)?.name
            : undefined;
          let page: RecallListPage;
          try {
            page = manage.page
              ? await manage.page(bank, {
                  limit,
                  ...(query ? { query } : {}),
                  ...(params.botId ? { botId: params.botId } : {}),
                  ...(botName ? { botName } : {}),
                  ...(after ? { after } : {}),
                })
              : await hubPage(
                  bank,
                  {
                    limit,
                    ...(query ? { query } : {}),
                    ...(params.botId ? { botId: params.botId } : {}),
                    ...(after ? { after } : {}),
                  },
                  visible,
                );
          } catch (err) {
            return recallFailure(err);
          }
          const memories = page.memories.map((m) => withBot(m, visible));
          const last = page.memories[page.memories.length - 1];
          const nextCursor =
            page.hasMore && last?.createdAt !== undefined
              ? encodeCursor({ at: last.createdAt, id: last.id }, filter)
              : undefined;
          const bots = botsFor(page, memories, visible);
          return {
            provider: recall.name,
            editable: true,
            memories,
            ...(nextCursor !== undefined ? { nextCursor } : {}),
            ...(page.total !== undefined ? { total: page.total } : {}),
            ...(bots.length > 0 ? { bots } : {}),
          };
        },
        "recall.update": async (conn, params) => {
          const manage = manager();
          const bank = bankFor(conn.identity.userId);
          // Only an id this user's bank holds can be changed (INV-04). A provider that
          // can get one memory does; the rest fall back to its newest 500.
          const memory = manage.get
            ? await manage.get(bank, params.id).catch(recallFailure)
            : (await manage.list(bank, MAX_MEMORIES).catch(recallFailure)).find(
                (m) => m.id === params.id,
              );
          if (!memory) throw new RpcError(ErrorCode.NotFound, "no such memory");
          // Mnemosyne's update changes only working memories; an episodic summary can be
          // forgotten but not edited (Sol, #409).
          if (memory.kind !== "working")
            throw new RpcError(
              ErrorCode.Conflict,
              "an older, consolidated memory can be forgotten but not edited",
            );
          await manage
            .update(bank, params.id, params.content)
            .catch(recallFailure);
          return { ok: true as const };
        },
        "recall.forget": async (conn, params) => {
          const manage = manager();
          const bank = bankFor(conn.identity.userId);
          const memory = manage.get
            ? await manage.get(bank, params.id).catch(recallFailure)
            : (await manage.list(bank, MAX_MEMORIES).catch(recallFailure)).find(
                (m) => m.id === params.id,
              );
          if (!memory) throw new RpcError(ErrorCode.NotFound, "no such memory");
          await manage.forget(bank, params.id).catch(recallFailure);
          return { ok: true as const };
        },
      },
    },
  };
}

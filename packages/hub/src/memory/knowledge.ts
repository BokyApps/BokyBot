/**
 * OB-30: Memory screen RPC handlers for the knowledge wiki (OB-21) and long-term recall (OB-20/OB-60).
 * Scoped to the authenticated connection's userId (INV-03/04); enforces `wikiRevision` optimistic concurrency.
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
  type RecallManager,
  type RecallPosition,
  type RecallProvider,
} from "./recall/types.ts";
import {
  WikiError,
  type WikiPageMeta,
  type WikiStore,
  wikiRevision,
} from "./wiki/store.ts";

export { wikiRevision };

const MAX_MEMORIES = 500;
const DEFAULT_LIMIT = 50;
const LEGACY_LIMIT = 500;
const MAX_CURSOR = 200;
const MAX_BOTS = 200;
const MEMORY_ID = /^[A-Za-z0-9_-]{1,64}$/;

interface VisibleBot {
  id: string;
  name: string;
}

const hasControl = (text: string) =>
  [...text].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });

function botIdFromSource(
  source: string | undefined,
  visible: readonly VisibleBot[],
): string | undefined {
  if (!source?.startsWith(BOT_SOURCE_PREFIX)) return undefined;
  const name = source.slice(BOT_SOURCE_PREFIX.length);
  const matches = visible.filter((b) => b.name === name);
  return matches.length === 1 ? matches[0]?.id : undefined;
}

function withBot(
  entry: RecallEntry,
  visible: readonly VisibleBot[],
): RecallEntry {
  if (entry.botId) return entry;
  const botId = botIdFromSource(entry.source, visible);
  return botId ? { ...entry, botId } : entry;
}

function newestFirst(a: RecallEntry, b: RecallEntry): number {
  if (a.createdAt === undefined && b.createdAt === undefined) return 0;
  return (
    (b.createdAt ?? "").localeCompare(a.createdAt ?? "") ||
    b.id.localeCompare(a.id)
  );
}

function botsFor(
  page: RecallListPage,
  memories: readonly RecallEntry[],
  visible: readonly VisibleBot[],
): VisibleBot[] {
  const ids = new Set<string>(page.botIds ?? []);
  for (const m of memories) if (m.botId) ids.add(m.botId);
  for (const src of [
    ...(page.sources ?? []),
    ...memories.flatMap((m) => (m.source ? [m.source] : [])),
  ]) {
    const id = botIdFromSource(src, visible);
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

const metaView = (p: WikiPageMeta) => ({
  slug: p.slug,
  title: p.title.slice(0, 120),
  summary: p.summary.slice(0, 200),
  updated: p.updated.slice(0, 10),
  ...(p.platform ? { platform: true as const } : {}),
  ...(p.folder ? { folder: p.folder } : {}),
  ...(p.pinned ? { pinned: true as const } : {}),
  links: p.links.slice(0, 100),
});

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
  recall: RecallProvider | null;
  bots?: (userId: UserId) => VisibleBot[];
}): ConnectionHandler {
  const { wiki, recall } = options;
  const cursorKey = randomBytes(32);

  const filterHash = (query: string, botId: string | undefined) =>
    createHash("sha256")
      .update(`${query}\u0000${botId ?? ""}`)
      .digest("base64url")
      .slice(0, 16);

  const signCursor = (body: string) =>
    createHmac("sha256", cursorKey).update(body).digest("base64url");

  function encodeCursor(
    pos: RecallPosition,
    filter: string,
  ): string | undefined {
    if (pos.at.length > 64 || hasControl(pos.at) || !MEMORY_ID.test(pos.id))
      return undefined;
    const body = Buffer.from(`${filter}|${pos.at}|${pos.id}`).toString(
      "base64url",
    );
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

  async function hubPage(
    bank: string,
    opts: {
      query?: string;
      botId?: string;
      after?: RecallPosition;
      limit: number;
    },
    visible: readonly VisibleBot[],
  ): Promise<RecallListPage> {
    const all = await (recall?.manage?.list(bank, MAX_MEMORIES) ??
      Promise.resolve([]));
    const query = opts.query?.toLowerCase();
    const filtered = all
      .map((m) => withBot(m, visible))
      .filter(
        (m) =>
          !query ||
          m.content.toLowerCase().includes(query) ||
          (m.source ?? "").toLowerCase().includes(query),
      )
      .filter((m) => !opts.botId || m.botId === opts.botId)
      .sort(newestFirst);
    const start = opts.after
      ? filtered.findIndex((m) => {
          const at = m.createdAt ?? "";
          const after = opts.after as RecallPosition;
          return at < after.at || (at === after.at && m.id < after.id);
        })
      : 0;
    const from = start === -1 ? filtered.length : start;
    return {
      memories: filtered.slice(from, from + opts.limit),
      total: filtered.length,
      hasMore: filtered.length > from + opts.limit,
      botIds: all.flatMap((m) => (m.botId ? [m.botId] : [])),
      sources: all.flatMap((m) => (m.source ? [m.source] : [])),
    };
  }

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

  async function requireOwnedMemory(userId: UserId, id: string) {
    if (!recall?.manage) {
      throw new RpcError(
        ErrorCode.Conflict,
        "this Hub's memory provider can't change memories",
      );
    }
    const manage: RecallManager = recall.manage;
    const bank = bankFor(userId);
    const memory = manage.get
      ? await manage.get(bank, id).catch(recallFailure)
      : (await manage.list(bank, MAX_MEMORIES).catch(recallFailure)).find(
          (m) => m.id === id,
        );
    if (!memory) throw new RpcError(ErrorCode.NotFound, "no such memory");
    return { manage, bank, memory };
  }

  return {
    client: {
      methods: {
        "wiki.list": async (conn) => ({
          pages: (await wiki.list(conn.identity.userId))
            .slice(0, 2000)
            .map(metaView),
        }),
        "wiki.read": async (conn, params) => {
          try {
            const doc = await wiki.read(conn.identity.userId, params.slug);
            if (doc.kind !== "page")
              throw new RpcError(ErrorCode.NotFound, "no such page");
            const page = doc.page;
            const view: WikiPageView = {
              ...metaView(page),
              body: page.body.slice(0, 32_000),
              sources: page.sources.slice(0, 20).map((s) => s.slice(0, 128)),
            };
            return { page: view, revision: wikiRevision(page) };
          } catch (err) {
            if (err instanceof RpcError) throw err;
            return wikiError(err);
          }
        },
        "wiki.write": async (conn, params) => {
          try {
            const written = await wiki.write(
              conn.identity.userId,
              {
                slug: params.slug,
                title: params.title,
                summary: params.summary,
                body: params.body,
                ...(params.folder !== undefined
                  ? { folder: params.folder }
                  : {}),
                ...(params.pinned !== undefined
                  ? { pinned: params.pinned }
                  : {}),
              },
              "you, on the Memory screen",
              (before) => {
                if (
                  before
                    ? params.base !== wikiRevision(before)
                    : params.base !== undefined
                ) {
                  throw new RpcError(
                    ErrorCode.Conflict,
                    "the page changed since it was read",
                  );
                }
                return before ? { sources: before.sources } : {};
              },
            );
            return {
              slug: written.slug,
              revision: wikiRevision(written.page),
              created: written.created,
            };
          } catch (err) {
            if (err instanceof RpcError) throw err;
            return wikiError(err);
          }
        },
        "wiki.pin": async (conn, params) => {
          try {
            const out = await wiki.setPinned(
              conn.identity.userId,
              params.slug,
              params.pinned,
              "you, on the Memory screen",
              params.base,
            );
            return {
              slug: out.slug,
              pinned: out.pinned,
              revision: wikiRevision(out.page),
            };
          } catch (err) {
            if (err instanceof RpcError) throw err;
            return wikiError(err);
          }
        },
        "wiki.delete": async (conn, params) => {
          await wiki
            .delete(
              conn.identity.userId,
              params.slug,
              params.base,
              "you, on the Memory screen",
            )
            .catch(wikiError);
          return { ok: true as const };
        },
        "wiki.folder.rename": async (conn, params) => ({
          moved: await wiki
            .renameFolder(
              conn.identity.userId,
              params.from,
              params.to,
              "you, on the Memory screen",
            )
            .catch(wikiError),
        }),
        "recall.list": async (conn, params) => {
          if (!recall) return { provider: null, editable: false, memories: [] };
          const manage = recall.manage;
          if (!manage)
            return { provider: recall.name, editable: false, memories: [] };
          const userId = conn.identity.userId;
          const bank = bankFor(userId);
          const visible = options.bots?.(userId) ?? [];
          const query = params.query?.trim() ?? "";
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
          const pageOpts = {
            limit,
            ...(query ? { query } : {}),
            ...(params.botId ? { botId: params.botId } : {}),
            ...(after ? { after } : {}),
          };
          const page = await (manage.page
            ? manage.page(bank, {
                ...pageOpts,
                ...(botName ? { botName } : {}),
              })
            : hubPage(bank, pageOpts, visible)
          ).catch(recallFailure);
          const memories = page.memories.map((m) => withBot(m, visible));
          const last = page.memories.at(-1);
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
          const { manage, bank, memory } = await requireOwnedMemory(
            conn.identity.userId,
            params.id,
          );
          if (memory.kind !== "working") {
            throw new RpcError(
              ErrorCode.Conflict,
              "an older, consolidated memory can be forgotten but not edited",
            );
          }
          await manage
            .update(bank, params.id, params.content)
            .catch(recallFailure);
          return { ok: true as const };
        },
        "recall.forget": async (conn, params) => {
          const { manage, bank } = await requireOwnedMemory(
            conn.identity.userId,
            params.id,
          );
          await manage.forget(bank, params.id).catch(recallFailure);
          return { ok: true as const };
        },
      },
    },
  };
}

/**
 * OB-30: Memory screen RPC handlers for the knowledge wiki (OB-21).
 * Scoped to the authenticated connection's userId (INV-03/04); enforces `wikiRevision` optimistic concurrency.
 */
import { ErrorCode, RpcError, type WikiPageView } from "@bokybot/protocol";
import type { ConnectionHandler } from "../handler.ts";
import {
  WikiError,
  type WikiPageMeta,
  type WikiStore,
  wikiRevision,
} from "./wiki/store.ts";

export { wikiRevision };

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
}): ConnectionHandler {
  const { wiki } = options;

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
      },
    },
  };
}

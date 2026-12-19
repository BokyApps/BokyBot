/**
 * OB-97: legacy wiki staging queue kept to drain/approve/discard existing waiting writes.
 */
import type { Database } from "bun:sqlite";
import {
  type BotId,
  ErrorCode,
  newId,
  RpcError,
  type RunId,
  TrustSource as TrustSourceSchema,
  UserId,
  type WikiPendingWrite,
  WikiPendingWrite as WikiPendingWriteSchema,
  type WikiWriteId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { ConnectionHandler } from "../../handler.ts";
import {
  atomically,
  compact,
  parseStored,
  readJson,
} from "../../storage/util.ts";
import { wikiTextProblem } from "./scan.ts";
import {
  isWikiSource,
  pageNameProblem,
  WIKI_LIMITS,
  WikiError,
  type WikiStore,
  wikiBody,
  wikiFolderProblem,
  wikiLine,
  wikiRevision,
} from "./store.ts";

export const MAX_WIKI_PENDING = 20;
export const WIKI_PREVIEW = 2_000;
export type StageReason = "tainted" | "unattended";
export type StageWikiChange = {
  botId: BotId;
  runId?: RunId | undefined;
  reason: StageReason;
  taintSources?: readonly string[] | undefined;
} & (
  | {
      kind: "write";
      slug: string;
      title: string;
      summary: string;
      body: string;
      folder?: string | undefined;
      sources: readonly string[];
    }
  | { kind: "ingest"; title: string; body: string; url?: string | undefined }
);

const StoredWikiChange = WikiPendingWriteSchema.omit({
  preview: true,
  length: true,
}).extend({ userId: UserId, body: z.string().max(WIKI_LIMITS.raw) });
type StoredWikiChange = z.infer<typeof StoredWikiChange>;

interface Row {
  id: string;
  user_id: string;
  bot_id: string;
  run_id: string | null;
  kind: string;
  reason: string;
  taint_sources: string;
  slug: string | null;
  title: string;
  summary: string | null;
  body: string;
  folder: string | null;
  sources: string | null;
  url: string | null;
  base: string | null;
  created_at: number;
}

const COLS =
  "id, user_id, bot_id, run_id, kind, reason, taint_sources, slug, title, summary, body, folder, sources, url, base, created_at";

export function createWikiStaging(options: {
  db: Database;
  wiki: WikiStore;
  now?: () => number;
}) {
  const { db, wiki } = options;
  const now = options.now ?? Date.now;
  const deciding = new Set<string>();

  const fromRow = (row: Row): StoredWikiChange =>
    parseStored(
      StoredWikiChange,
      "pending wiki change",
      row.id,
      compact({
        id: row.id,
        userId: row.user_id,
        botId: row.bot_id,
        runId: row.run_id ?? undefined,
        kind: row.kind,
        reason: row.reason,
        taintSources: readJson(
          row.taint_sources,
          "pending wiki change",
          row.id,
          "taint_sources",
        ),
        slug: row.slug ?? undefined,
        title: row.title,
        summary: row.summary ?? undefined,
        body: row.body,
        folder: row.folder ?? undefined,
        sources:
          row.sources === null
            ? undefined
            : readJson(row.sources, "pending wiki change", row.id, "sources"),
        url: row.url ?? undefined,
        base: row.base ?? undefined,
        createdAt: row.created_at,
      }),
    );

  const toWire = (s: StoredWikiChange): WikiPendingWrite =>
    parseStored(
      WikiPendingWriteSchema,
      "pending wiki change",
      s.id,
      compact({
        ...s,
        userId: undefined,
        body: undefined,
        title: s.title.slice(0, WIKI_LIMITS.title),
        summary: s.summary?.slice(0, WIKI_LIMITS.summary),
        url: s.url?.slice(0, 2000),
        preview: s.body.slice(0, WIKI_PREVIEW),
        length: s.body.length,
      }),
    );

  const rowOf = (userId: UserId, id: WikiWriteId) =>
    db
      .query<Row, [string, string]>(
        `SELECT ${COLS} FROM wiki_pending WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);

  const pending = (userId: UserId): StoredWikiChange[] =>
    db
      .query<Row, [string, number]>(
        `SELECT ${COLS} FROM wiki_pending WHERE user_id = ? ORDER BY created_at, id LIMIT ?`,
      )
      .all(userId, MAX_WIKI_PENDING)
      .map(fromRow);

  const pendingCount = (userId: UserId): number =>
    db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM wiki_pending WHERE user_id = ?",
      )
      .get(userId)?.n ?? 0;

  async function stage(
    userId: UserId,
    change: StageWikiChange,
  ): Promise<WikiPendingWrite> {
    const taintSources = (change.taintSources ?? []).flatMap((s) => {
      const p = TrustSourceSchema.safeParse(s);
      return p.success ? [p.data] : [];
    });
    const title =
      change.kind === "write"
        ? wikiLine(change.title, WIKI_LIMITS.title) || change.slug
        : wikiLine(change.title, WIKI_LIMITS.title) || "Source";
    const summary =
      change.kind === "write"
        ? wikiLine(change.summary, WIKI_LIMITS.summary)
        : null;
    const body = wikiBody(change.body);
    if (
      body.length >
      (change.kind === "write" ? WIKI_LIMITS.page : WIKI_LIMITS.raw)
    ) {
      throw new WikiError(
        "too_large",
        change.kind === "write"
          ? "wiki: the page is too long"
          : "wiki: the source is too long",
      );
    }
    let slug: string | null = null;
    let folder: string | null = null;
    let sources: string | null = null;
    let base: string | null = null;
    if (change.kind === "write") {
      const nameProblem = pageNameProblem(change.slug);
      if (nameProblem) throw nameProblem;
      if (change.folder !== undefined) {
        const problem = wikiFolderProblem(change.folder);
        if (problem) throw problem;
      }
      for (const part of [title, summary ?? "", body]) {
        const unsafe = wikiTextProblem(part);
        if (unsafe !== null) throw new WikiError("rejected_unsafe", unsafe);
      }
      slug = change.slug;
      folder = change.folder ?? null;
      sources = JSON.stringify(
        [...new Set(change.sources.filter(isWikiSource))].slice(
          0,
          WIKI_LIMITS.sources,
        ),
      );
      try {
        const doc = await wiki.read(userId, change.slug);
        if (doc.kind !== "page")
          throw new WikiError("bad_name", "wiki: a page");
        base = wikiRevision(doc.page);
      } catch (err) {
        if (err instanceof WikiError && err.code === "not_found") base = null;
        else throw err;
      }
    }
    const row: Row = {
      id: newId("wikiWrite"),
      user_id: userId,
      bot_id: change.botId,
      run_id: change.runId ?? null,
      kind: change.kind,
      reason: change.reason,
      taint_sources: JSON.stringify(taintSources.slice(0, 16)),
      slug,
      title,
      summary,
      body,
      folder,
      sources,
      url: change.kind === "ingest" ? (change.url ?? null) : null,
      base,
      created_at: now(),
    };
    atomically(db, () => {
      if (pendingCount(userId) >= MAX_WIKI_PENDING) {
        throw new WikiError(
          "too_many_pages",
          "wiki: too many changes are waiting for review",
        );
      }
      db.query(
        `INSERT INTO wiki_pending (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.user_id,
        row.bot_id,
        row.run_id,
        row.kind,
        row.reason,
        row.taint_sources,
        row.slug,
        row.title,
        row.summary,
        row.body,
        row.folder,
        row.sources,
        row.url,
        row.base,
        row.created_at,
      );
    });
    return toWire(fromRow(row));
  }

  const get = (userId: UserId, id: WikiWriteId) => {
    const row = rowOf(userId, id);
    return row ? fromRow(row) : null;
  };
  const text = (userId: UserId, id: WikiWriteId) =>
    rowOf(userId, id)?.body.slice(0, WIKI_LIMITS.raw) ?? null;
  const drop = (userId: UserId, id: WikiWriteId) =>
    db
      .query("DELETE FROM wiki_pending WHERE id = ? AND user_id = ?")
      .run(id, userId).changes > 0;
  const notFound = () => new RpcError(ErrorCode.NotFound, "not found");

  const wikiFailure = (err: unknown): never => {
    if (err instanceof WikiError) {
      if (err.code === "not_found") throw notFound();
      if (err.code === "conflict")
        throw new RpcError(ErrorCode.Conflict, err.message);
      throw new RpcError(ErrorCode.InvalidParams, err.message);
    }
    throw err;
  };

  async function approve(userId: UserId, id: WikiWriteId): Promise<void> {
    const staged = get(userId, id);
    if (!staged) throw notFound();
    if (deciding.has(staged.id)) {
      throw new RpcError(
        ErrorCode.Conflict,
        "this wiki change is already being applied",
      );
    }
    deciding.add(staged.id);
    try {
      if (staged.kind === "write") {
        for (const part of [staged.title, staged.summary ?? "", staged.body]) {
          const unsafe = wikiTextProblem(part);
          if (unsafe !== null)
            throw new RpcError(ErrorCode.InvalidParams, unsafe);
        }
        await wiki
          .write(
            userId,
            {
              slug: staged.slug as string,
              title: staged.title,
              summary: staged.summary ?? "",
              body: staged.body,
              sources: staged.sources ?? [],
              ...(staged.folder !== undefined ? { folder: staged.folder } : {}),
            },
            "you, on the Wiki screen",
            (before) => {
              if (
                (before ? wikiRevision(before) : null) !== (staged.base ?? null)
              ) {
                throw new WikiError(
                  "conflict",
                  "the page changed since this change was saved for review",
                );
              }
              return undefined;
            },
          )
          .catch(wikiFailure);
      } else {
        await wiki
          .ingest(
            userId,
            {
              title: staged.title,
              content: staged.body,
              ...(staged.url !== undefined ? { url: staged.url } : {}),
            },
            "you, on the Wiki screen",
          )
          .catch(wikiFailure);
      }
      drop(userId, id);
    } finally {
      deciding.delete(staged.id);
    }
  }

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "wiki.pending": (conn) => ({
          writes: pending(conn.identity.userId).map(toWire),
        }),
        "wiki.pendingText": (conn, params) => {
          const body = text(conn.identity.userId, params.id);
          if (body === null) throw notFound();
          return { text: body };
        },
        "wiki.approve": async (conn, params) => {
          await approve(conn.identity.userId, params.id);
          return { approved: true as const };
        },
        "wiki.discard": (conn, params) => ({
          discarded: drop(conn.identity.userId, params.id),
        }),
      },
    },
  };

  return {
    stage,
    pending,
    pendingCount,
    get,
    text,
    approve,
    discard: drop,
    handler,
  };
}

export type WikiStaging = ReturnType<typeof createWikiStaging>;

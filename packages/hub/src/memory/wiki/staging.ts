/**
 * OB-97 (Sarel 2026-11-27): bots keep the wiki without asking, so `wikiTools` stages
 * nothing any more. This queue stays only so changes that were already waiting can still be
 * approved or discarded; `stage` is kept for its tests and the stored rows' shape.
 *
 * OB-64 (the history): a wiki change from a run that read outside content, or that nobody
 * was watching, waited for its user instead of being written (Sarel 2026-11-13). A page outlives the run
 * and every later `wiki_read` reaches it, so it is where an injected instruction would keep
 * coming back; `wiki_write` and `wiki_ingest` are `write`-risk calls, but the approval policy
 * only sees the run, never whether the person will read the page later.
 *
 * The model is not a caller here: `wikiTools` decides from the run (`ctx.tainted` /
 * `ctx.outsideTaint` and `ctx.unattended`) whether a change is staged, and the row is scoped
 * to the run's authenticated user (INV-03/INV-04). Modelled on SEC-25's profile-memory
 * staging, without its expiry: a change waits until the user decides.
 *
 * - **A write pins the page and what it replaces**: the slug, and the revision
 *   (`wikiRevision`) the page had when the change was saved. Approving it after the page
 *   changed, or appeared, is refused (Conflict) and the page keeps the newer edit; the change
 *   stays waiting so the user can decide again. A create has no revision, so it may only
 *   create.
 * - **The proposed text is cleaned before it is stored**, the way `store.write` and
 *   `store.ingest` clean it, so the preview the user approves is exactly what will land.
 * - **Bounded**: at most {@link MAX_WIKI_PENDING} changes wait per user; past it the tool
 *   refuses out loud instead of dropping one. The list carries a short preview; the whole
 *   text is fetched only when the user opens it (`wiki.pendingText`), so a long ingested
 *   source cannot blow up the list's frame.
 * - **Only the owner**: every query is scoped by `user_id` from the connection, and another
 *   user's id reads exactly like a missing one (PR-29).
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

/** Changes waiting for one user; past it a write is refused, never dropped. */
export const MAX_WIKI_PENDING = 20;
/** Characters of the proposed text the pending list carries. */
export const WIKI_PREVIEW = 2_000;

export type StageReason = "tainted" | "unattended";

/** What a tool asks to stage: a whole `wiki_write`, or a whole `wiki_ingest`. */
export type StageWikiChange = {
  botId: BotId;
  runId?: RunId | undefined;
  reason: StageReason;
  /** What had tainted the run; model-independent, from the loop. */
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

/** A staged change as the Hub keeps it, with the text the wire only previews. */
const StoredWikiChange = WikiPendingWriteSchema.omit({
  preview: true,
  length: true,
}).extend({
  userId: UserId,
  /** The proposed page body or source text, already cleaned as the store will clean it. */
  body: z.string().max(WIKI_LIMITS.raw),
});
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

export function createWikiStaging(options: {
  db: Database;
  wiki: WikiStore;
  now?: () => number;
}) {
  const { db, wiki } = options;
  const now = options.now ?? Date.now;
  /** One id may be applied once at a time; the wiki store serialises the rest. */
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

  /** The row as the client sees it: metadata plus the start of the text. */
  const toWire = (staged: StoredWikiChange): WikiPendingWrite =>
    parseStored(
      WikiPendingWriteSchema,
      "pending wiki change",
      staged.id,
      compact({
        id: staged.id,
        botId: staged.botId,
        runId: staged.runId,
        kind: staged.kind,
        reason: staged.reason,
        taintSources: staged.taintSources,
        slug: staged.slug,
        title: staged.title.slice(0, WIKI_LIMITS.title),
        summary: staged.summary?.slice(0, WIKI_LIMITS.summary),
        folder: staged.folder,
        sources: staged.sources,
        base: staged.base,
        url: staged.url?.slice(0, 2000),
        preview: staged.body.slice(0, WIKI_PREVIEW),
        length: staged.body.length,
        createdAt: staged.createdAt,
      }),
    );

  const rowOf = (userId: UserId, id: WikiWriteId): Row | null =>
    db
      .query<Row, [string, string]>(
        `SELECT id, user_id, bot_id, run_id, kind, reason, taint_sources, slug, title,
                summary, body, folder, sources, url, base, created_at
         FROM wiki_pending WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);

  const pendingRows = (userId: UserId, limit = MAX_WIKI_PENDING): Row[] =>
    db
      .query<Row, [string, number]>(
        `SELECT id, user_id, bot_id, run_id, kind, reason, taint_sources, slug, title,
                summary, body, folder, sources, url, base, created_at
         FROM wiki_pending WHERE user_id = ?
         ORDER BY created_at, id LIMIT ?`,
      )
      .all(userId, limit);

  /**
   * Saves one change for its user's decision, without writing anything. The proposed text is
   * cleaned as the store would clean it, so the review shows what will land.
   */
  async function stage(
    userId: UserId,
    change: StageWikiChange,
  ): Promise<WikiPendingWrite> {
    const taintSources = (change.taintSources ?? []).flatMap((source) => {
      const parsed = TrustSourceSchema.safeParse(source);
      return parsed.success ? [parsed.data] : [];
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
    const cap = change.kind === "write" ? WIKI_LIMITS.page : WIKI_LIMITS.raw;
    if (body.length > cap)
      throw new WikiError(
        "too_large",
        change.kind === "write"
          ? "wiki: the page is too long"
          : "wiki: the source is too long",
      );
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
      // OB-64: the tool scanned the text as the model sent it, but this is the cleaned text
      // the user will approve and the store will keep. Scan that, so a hidden character
      // that split an injection past the first scan can't leave an unapprovable change
      // waiting, and so what is approved is what was checked.
      for (const part of [title, summary ?? "", body]) {
        const unsafe = wikiTextProblem(part);
        if (unsafe !== null) throw new WikiError("rejected_unsafe", unsafe);
      }
      slug = change.slug;
      folder = change.folder ?? null;
      sources = JSON.stringify(
        [...new Set(change.sources.filter((s) => isWikiSource(s)))].slice(
          0,
          WIKI_LIMITS.sources,
        ),
      );
      // Pin what the page is right now; a later change makes this one Conflict rather than
      // letting it overwrite an edit the user never saw.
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
      // Counted and inserted in one immediate transaction, so two runs of one user can't
      // both pass the cap and leave more changes than the list carries.
      if (pendingCount(userId) >= MAX_WIKI_PENDING) {
        throw new WikiError(
          "too_many_pages",
          "wiki: too many changes are waiting for review",
        );
      }
      db.query(
        `INSERT INTO wiki_pending
           (id, user_id, bot_id, run_id, kind, reason, taint_sources, slug, title, summary,
            body, folder, sources, url, base, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

  const pending = (userId: UserId): StoredWikiChange[] =>
    pendingRows(userId).map(fromRow);

  const pendingCount = (userId: UserId): number =>
    db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM wiki_pending WHERE user_id = ?",
      )
      .get(userId)?.n ?? 0;

  const get = (userId: UserId, id: WikiWriteId): StoredWikiChange | null => {
    const row = rowOf(userId, id);
    return row ? fromRow(row) : null;
  };

  /** The whole proposed text, not the list's preview; null for an unknown/other id. */
  const text = (userId: UserId, id: WikiWriteId): string | null => {
    const row = rowOf(userId, id);
    return row ? row.body.slice(0, WIKI_LIMITS.raw) : null;
  };

  const drop = (userId: UserId, id: WikiWriteId): boolean =>
    db
      .query("DELETE FROM wiki_pending WHERE id = ? AND user_id = ?")
      .run(id, userId).changes > 0;

  const notFound = () => new RpcError(ErrorCode.NotFound, "not found");

  /** A wiki failure as an RPC error that names the rule, never the text. */
  const wikiFailure = (err: unknown): never => {
    if (err instanceof WikiError) {
      if (err.code === "not_found")
        throw new RpcError(ErrorCode.NotFound, "not found");
      if (err.code === "conflict")
        throw new RpcError(ErrorCode.Conflict, err.message);
      throw new RpcError(ErrorCode.InvalidParams, err.message);
    }
    throw err;
  };

  /**
   * Applies a waiting change, or refuses it and leaves it waiting. The revision check runs
   * inside the store's write queue, on the page as it is right then (as OB-30's save does),
   * so two changes cannot both pass it. An ingest has no page to pin: a source is written
   * once, under a fresh id.
   */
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
        // The text was scanned when it was staged; scan it again so a hand-edited row can't
        // install an injection, the way SEC-25 re-scans on approval.
        for (const part of [staged.title, staged.summary ?? "", staged.body]) {
          const unsafe = wikiTextProblem(part);
          if (unsafe !== null)
            throw new RpcError(ErrorCode.InvalidParams, unsafe);
        }
        try {
          await wiki.write(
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
              const at = before ? wikiRevision(before) : null;
              if (at !== (staged.base ?? null)) {
                throw new WikiError(
                  "conflict",
                  "the page changed since this change was saved for review",
                );
              }
              return undefined;
            },
          );
        } catch (err) {
          return wikiFailure(err);
        }
      } else {
        try {
          await wiki.ingest(
            userId,
            {
              title: staged.title,
              content: staged.body,
              ...(staged.url !== undefined ? { url: staged.url } : {}),
            },
            "you, on the Wiki screen",
          );
        } catch (err) {
          return wikiFailure(err);
        }
      }
      drop(userId, id);
    } finally {
      deciding.delete(staged.id);
    }
  }

  /**
   * `wiki.pending`, `wiki.pendingText`, `wiki.approve` and `wiki.discard` (OB-64): the user
   * decides their own staged changes. The user comes from the connection (INV-03); someone
   * else's id reads exactly like a missing one (PR-29).
   */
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

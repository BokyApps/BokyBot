/**
 * Derived in-memory SQLite FTS5/BM25 + section + link/backlink index per user.
 * Uses strict `:memory:` databases so zero extra files land inside `<data>/wiki/<userId>/`.
 */
import { Database } from "bun:sqlite";
import { stripInvisible } from "../../tools/types.ts";
import { extractOutline, parseSections } from "./sections.ts";
import type { WikiPage, WikiPageMeta } from "./store.ts";

export interface WikiSearchOptions {
  scope?: "all" | "user" | "platform" | undefined;
  folder?: string | undefined;
  limit?: number | undefined;
}
export interface WikiBacklink {
  slug: string;
  title: string;
  folder?: string;
  platform?: true;
}
export interface WikiIndexHit extends WikiPageMeta {
  matchedSections: string[];
  snippet: string;
}
export interface PageStat {
  size: number | bigint;
  mtimeNs: bigint;
  ino: number | bigint;
}
export interface WikiIndexRow {
  slug: string;
  title: string;
  summary: string;
  folder?: string;
  platform?: true;
  pinned?: true;
}
export interface WikiIndex {
  search(
    userId: string,
    query: string,
    opts?: WikiSearchOptions,
  ): Promise<WikiIndexHit[]>;
  backlinks(
    userId: string,
    slug: string,
    opts?: { includeUser?: boolean },
  ): Promise<WikiBacklink[]>;
  listMeta(
    userId: string,
    opts?: { skipSync?: boolean },
  ): Promise<WikiPageMeta[]>;
  listIndexRows(
    userId: string,
    opts?: { skipSync?: boolean },
  ): Promise<WikiIndexRow[]>;
  listPinnedSlugs(userId: string): Promise<string[]>;
  isCached(userId: string): boolean;
  sync(userId: string): Promise<{ changed: boolean }>;
  upsertPage(userId: string, page: WikiPage, stat?: PageStat): void;
  removePage(userId: string, slug: string): void;
  invalidate(userId: string): void;
  close(): void;
}

interface PageRow {
  slug: string;
  title: string;
  summary: string;
  folder: string;
  updated: string;
  sources_json: string;
  links_json: string;
  is_platform: number;
  pinned: number;
}
type SearchRow = PageRow & {
  heading: string;
  rank: number;
  snip: string;
  slug_hit: number;
  title_hit: number;
  heading_hit: number;
  body_hit: number;
};

const collapseLine = (text: string, max: number) =>
  stripInvisible(text).replace(/\s+/g, " ").trim().slice(0, max);

function stripLeadingH1(preamble: string): string {
  const lines = preamble.split("\n");
  let i = 0;
  while (i < lines.length && lines[i]?.trim() === "") i++;
  if (i < lines.length && /^#[ \t]+.+/.test(lines[i] ?? "")) {
    i++;
    while (i < lines.length && lines[i]?.trim() === "") i++;
  }
  return lines.slice(i).join("\n").trim();
}

export function extractSearchTerms(query: string): string[] {
  const tokens =
    collapseLine(query, 300)
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  const seen = new Set<string>();
  for (const t of tokens) {
    if (t.length >= 2) seen.add(t);
    if (seen.size >= 12) break;
  }
  return [...seen];
}

export const buildFtsQuery = (terms: readonly string[]) =>
  terms
    .map((t) => `"${t.replaceAll('"', "")}"`)
    .filter((t) => t !== '""')
    .join(" OR ");

function parseJsonArray(raw: string): string[] {
  try {
    const p: unknown = JSON.parse(raw);
    return Array.isArray(p)
      ? p.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

async function mapBatched<T, R>(
  items: readonly T[],
  batchSize: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    out.push(...(await Promise.all(items.slice(i, i + batchSize).map(fn))));
  }
  return out;
}

const sameStat = (a: PageStat | undefined, b: PageStat) =>
  a !== undefined &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ino === b.ino;

export function createWikiIndex(options: {
  platformPages: readonly WikiPage[];
  listDiskSlugs: (userId: string) => Promise<string[]>;
  statPages: (
    userId: string,
    slugs: readonly string[],
  ) => Promise<Map<string, PageStat>>;
  readPage: (userId: string, slug: string) => Promise<WikiPage | null>;
  maxUsers?: number;
  platformPrefix?: string;
  maxHits?: number;
}): WikiIndex {
  const maxUsers = options.maxUsers ?? 64;
  const platformPrefix = options.platformPrefix ?? "bokybot-";
  const maxHits = options.maxHits ?? 10;
  type CacheEntry = {
    db: Database;
    stats: Map<string, PageStat>;
    refs: number;
    retired: boolean;
    closed: boolean;
  };
  const cache = new Map<string, CacheEntry>();
  const generations = new Map<string, number>();
  const inFlight = new Map<
    string,
    Promise<{ entry: CacheEntry; changed: boolean }>
  >();

  function acquire(entry: CacheEntry): () => void {
    entry.refs++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.refs--;
      if (entry.retired && entry.refs === 0 && !entry.closed) {
        entry.closed = true;
        entry.db.close();
      }
    };
  }

  function retireEntry(entry: CacheEntry | undefined): void {
    if (!entry || entry.closed) return;
    entry.retired = true;
    if (entry.refs === 0) {
      entry.closed = true;
      entry.db.close();
    }
  }

  function makeEntry(db: Database, stats: Map<string, PageStat>): CacheEntry {
    return { db, stats, refs: 0, retired: false, closed: false };
  }

  function writePageRows(db: Database, page: WikiPage) {
    const parsed = parseSections(page.body);
    const isPlatform = page.platform === true ? 1 : 0;
    const isPinned = isPlatform === 0 && page.pinned === true ? 1 : 0;
    const folder = page.folder ?? "";
    db.query(
      "INSERT OR REPLACE INTO pages (slug,title,summary,folder,folder_lower,updated,sources_json,is_platform,pinned,char_count,outline_json,links_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      page.slug,
      page.title,
      page.summary,
      folder,
      folder.toLowerCase(),
      page.updated,
      JSON.stringify(page.sources),
      isPlatform,
      isPinned,
      page.body.length,
      JSON.stringify(extractOutline(page.body)),
      JSON.stringify(page.links),
    );
    const insLink = db.query(
      "INSERT OR IGNORE INTO links (from_slug,to_slug,from_platform) VALUES (?,?,?)",
    );
    for (const to of page.links) insLink.run(page.slug, to, isPlatform);
    const insFts = db.query(
      "INSERT INTO sections_fts (slug,title,folder,heading,body,is_platform) VALUES (?,?,?,?,?,?)",
    );
    insFts.run(
      page.slug,
      page.title,
      folder,
      "",
      [page.summary, stripLeadingH1(parsed.preamble)]
        .filter(Boolean)
        .join("\n"),
      isPlatform,
    );
    for (const sec of parsed.sections) {
      insFts.run(
        page.slug,
        page.title,
        folder,
        sec.heading,
        sec.content,
        isPlatform,
      );
    }
  }

  function deletePageRows(db: Database, slug: string) {
    db.query("DELETE FROM pages WHERE slug = ?").run(slug);
    db.query("DELETE FROM links WHERE from_slug = ?").run(slug);
    db.query("DELETE FROM sections_fts WHERE slug = ?").run(slug);
  }

  function buildUserDb(userPages: readonly WikiPage[]): Database {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE pages (slug TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, folder TEXT NOT NULL, folder_lower TEXT NOT NULL, updated TEXT NOT NULL, sources_json TEXT NOT NULL, is_platform INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, char_count INTEGER NOT NULL, outline_json TEXT NOT NULL, links_json TEXT NOT NULL);
      CREATE TABLE links (from_slug TEXT NOT NULL, to_slug TEXT NOT NULL, from_platform INTEGER NOT NULL, PRIMARY KEY (from_slug, to_slug));
      CREATE INDEX idx_links_to ON links (to_slug, from_platform);
      CREATE VIRTUAL TABLE sections_fts USING fts5(slug, title, folder, heading, body, is_platform UNINDEXED, tokenize='porter unicode61');
    `);
    db.transaction(() => {
      for (const p of userPages)
        if (!p.slug.startsWith(platformPrefix)) writePageRows(db, p);
      for (const p of options.platformPages) writePageRows(db, p);
    })();
    return db;
  }

  function setCache(userId: string, entry: CacheEntry) {
    const prior = cache.get(userId);
    if (prior && prior !== entry) {
      cache.delete(userId);
      retireEntry(prior);
    }
    while (cache.size >= maxUsers) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = cache.get(oldest);
      cache.delete(oldest);
      retireEntry(evicted);
    }
    cache.set(userId, entry);
  }

  async function ensureEntryInner(
    userId: string,
  ): Promise<{ entry: CacheEntry; changed: boolean }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const gen = generations.get(userId) ?? 0;
      const diskStats = await options.statPages(
        userId,
        await options.listDiskSlugs(userId),
      );
      const existing = cache.get(userId);

      if (
        existing &&
        !existing.retired &&
        !existing.closed &&
        (generations.get(userId) ?? 0) === gen
      ) {
        cache.delete(userId);
        cache.set(userId, existing);
        const removed = [...existing.stats.keys()].filter(
          (s) => !diskStats.has(s),
        );
        const toLoad = [...diskStats.entries()]
          .filter(([s, st]) => !sameStat(existing.stats.get(s), st))
          .map(([s]) => s);
        if (!removed.length && !toLoad.length) {
          return { entry: existing, changed: false };
        }
        const releaseExisting = acquire(existing);
        try {
          const loaded = await mapBatched(toLoad, 32, async (slug) => ({
            slug,
            page: await options.readPage(userId, slug),
          }));
          if (
            existing.retired ||
            existing.closed ||
            ((generations.get(userId) ?? 0) !== gen && attempt === 0)
          ) {
            continue;
          }
          existing.db.transaction(() => {
            for (const slug of removed) {
              deletePageRows(existing.db, slug);
              existing.stats.delete(slug);
            }
            for (const { slug, page } of loaded) {
              deletePageRows(existing.db, slug);
              const st = diskStats.get(slug);
              if (page && st) {
                writePageRows(existing.db, page);
                existing.stats.set(slug, st);
              } else {
                existing.stats.delete(slug);
              }
            }
          })();
          return { entry: existing, changed: true };
        } finally {
          releaseExisting();
        }
      }

      const loaded = await mapBatched([...diskStats.keys()], 32, (s) =>
        options.readPage(userId, s),
      );
      if ((generations.get(userId) ?? 0) !== gen && attempt === 0) continue;
      const pages = loaded.filter((p): p is WikiPage => p !== null);
      const stats = new Map<string, PageStat>();
      for (const p of pages) {
        const st = diskStats.get(p.slug);
        if (st) stats.set(p.slug, st);
      }
      const entry = makeEntry(buildUserDb(pages), stats);
      setCache(userId, entry);
      return { entry, changed: true };
    }
    const existing = cache.get(userId);
    if (existing && !existing.retired && !existing.closed) {
      return { entry: existing, changed: false };
    }
    const entry = makeEntry(buildUserDb([]), new Map());
    setCache(userId, entry);
    return { entry, changed: true };
  }

  function ensureEntry(
    userId: string,
  ): Promise<{ entry: CacheEntry; changed: boolean }> {
    const pending = inFlight.get(userId);
    if (pending) return pending;
    const work = ensureEntryInner(userId).finally(() => {
      if (inFlight.get(userId) === work) {
        inFlight.delete(userId);
      }
    });
    inFlight.set(userId, work);
    return work;
  }

  async function withDb<T>(
    userId: string,
    skipSync: boolean,
    fn: (db: Database, changed: boolean) => T,
  ): Promise<T> {
    for (;;) {
      if (skipSync) {
        const cached = cache.get(userId);
        if (cached && !cached.retired && !cached.closed) {
          const release = acquire(cached);
          try {
            return fn(cached.db, false);
          } finally {
            release();
          }
        }
      }
      const { entry, changed } = await ensureEntry(userId);
      if (entry.closed) continue;
      const release = acquire(entry);
      try {
        return fn(entry.db, changed);
      } finally {
        release();
      }
    }
  }

  return {
    sync: async (userId) => ({ changed: (await ensureEntry(userId)).changed }),

    upsertPage(userId, page, stat) {
      if (page.slug.startsWith(platformPrefix)) return;
      const existing = cache.get(userId);
      if (!existing || existing.closed) return;
      existing.db.transaction(() => {
        deletePageRows(existing.db, page.slug);
        writePageRows(existing.db, page);
      })();
      if (stat) existing.stats.set(page.slug, stat);
    },

    removePage(userId, slug) {
      if (slug.startsWith(platformPrefix)) return;
      const existing = cache.get(userId);
      if (!existing || existing.closed) return;
      existing.db.transaction(() => deletePageRows(existing.db, slug))();
      existing.stats.delete(slug);
    },

    isCached: (userId) => cache.has(userId),

    listIndexRows: (userId, opts) =>
      withDb(userId, opts?.skipSync === true, (db) =>
        db
          .query<
            Pick<
              PageRow,
              "slug" | "title" | "summary" | "folder" | "is_platform" | "pinned"
            >,
            []
          >(
            "SELECT slug, title, summary, folder, is_platform, pinned FROM pages",
          )
          .all()
          .map((r) => ({
            slug: r.slug,
            title: r.title,
            summary: r.summary,
            ...(r.folder ? { folder: r.folder } : {}),
            ...(r.is_platform === 1 ? { platform: true as const } : {}),
            ...(r.pinned === 1 && r.is_platform === 0
              ? { pinned: true as const }
              : {}),
          })),
      ),

    listPinnedSlugs: (userId) =>
      withDb(userId, false, (db) =>
        db
          .query<{ slug: string; title: string }, []>(
            "SELECT slug, title FROM pages WHERE pinned = 1 AND is_platform = 0",
          )
          .all()
          .sort(
            (a, b) =>
              a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug),
          )
          .map((r) => r.slug),
      ),

    listMeta: (userId, opts) =>
      withDb(userId, opts?.skipSync === true, (db) =>
        db
          .query<PageRow, []>(
            "SELECT slug, title, summary, folder, updated, sources_json, links_json, is_platform, pinned FROM pages",
          )
          .all()
          .map(
            (r): WikiPageMeta => ({
              slug: r.slug,
              title: r.title,
              summary: r.summary,
              updated: r.updated,
              sources: parseJsonArray(r.sources_json),
              ...(r.folder ? { folder: r.folder } : {}),
              links: parseJsonArray(r.links_json),
              ...(r.is_platform === 1 ? { platform: true as const } : {}),
              ...(r.pinned === 1 && r.is_platform === 0
                ? { pinned: true as const }
                : {}),
            }),
          )
          .sort(
            (a, b) =>
              a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug),
          ),
      ),

    async search(userId, query, opts) {
      const terms = extractSearchTerms(query);
      const ftsQuery = buildFtsQuery(terms);
      if (!ftsQuery) return [];
      return withDb(userId, false, (db) => {
        const scope = opts?.scope ?? "all";
        const folderFilter = (opts?.folder ?? "")
          .trim()
          .replace(/\/+$/, "")
          .toLowerCase();
        const limit = Math.max(1, Math.min(opts?.limit ?? maxHits, maxHits));
        const scopeClause =
          scope === "user"
            ? "AND f.is_platform = 0"
            : scope === "platform"
              ? "AND f.is_platform = 1"
              : "";
        const folderClause = folderFilter
          ? "AND (p.folder_lower = ? OR SUBSTR(p.folder_lower, 1, ?) = ?)"
          : "";
        const folderPrefix = folderFilter ? `${folderFilter}/` : "";
        const searchParams: (string | number)[] = folderFilter
          ? [ftsQuery, folderFilter, folderPrefix.length, folderPrefix]
          : [ftsQuery];

        let rows: SearchRow[];
        try {
          rows = db
            .query<SearchRow, (string | number)[]>(
              `SELECT f.slug, f.heading, f.is_platform,
                 bm25(sections_fts, 8.0, 10.0, 3.0, 6.0, 1.0, 0.0) AS rank,
                 snippet(sections_fts, 4, '', '', '…', 18) AS snip,
                 (LENGTH(highlight(sections_fts, 0, 'a', 'b')) > LENGTH(f.slug)) AS slug_hit,
                 (LENGTH(highlight(sections_fts, 1, 'a', 'b')) > LENGTH(f.title)) AS title_hit,
                 (LENGTH(highlight(sections_fts, 3, 'a', 'b')) > LENGTH(f.heading)) AS heading_hit,
                 (LENGTH(highlight(sections_fts, 4, 'a', 'b')) > LENGTH(f.body)) AS body_hit,
                 p.title, p.summary, p.folder, p.updated, p.sources_json, p.links_json, p.pinned
               FROM sections_fts f JOIN pages p ON p.slug = f.slug
               WHERE sections_fts MATCH ? ${scopeClause} ${folderClause}
               ORDER BY rank ASC LIMIT 500`,
            )
            .all(...searchParams);
        } catch {
          return [];
        }
        if (!rows.length) return [];

        const bySlug = new Map<string, SearchRow[]>();
        const secMatchesMap = new Map<string, SearchRow[]>();
        const titleHits = new Set<string>();
        const slugHits = new Set<string>();
        const headingHits = new Set<string>();

        for (const row of rows) {
          const group = bySlug.get(row.slug) ?? [];
          group.push(row);
          bySlug.set(row.slug, group);
          if (row.title_hit) titleHits.add(row.slug);
          if (row.slug_hit) slugHits.add(row.slug);
          if (row.heading_hit) headingHits.add(row.slug);
          if (row.heading !== "" && (row.heading_hit || row.body_hit)) {
            const list = secMatchesMap.get(row.slug) ?? [];
            list.push(row);
            secMatchesMap.set(row.slug, list);
          }
        }

        const termCoverage = new Map<string, number>();
        if (terms.length > 1) {
          const termQueries = terms
            .map((term) => `"${term.replaceAll('"', "")}"`)
            .filter((q) => q !== '""');
          const candidateSlugs = [...bySlug.keys()];
          if (termQueries.length > 0 && candidateSlugs.length > 0) {
            const unionSql = termQueries
              .map(
                (_, idx) =>
                  `SELECT slug, ${idx} AS term_idx FROM sections_fts WHERE sections_fts MATCH ?`,
              )
              .join(" UNION ALL ");
            const slugPlaceholders = candidateSlugs.map(() => "?").join(", ");
            try {
              const covRows = db
                .query<{ slug: string; covered: number }, string[]>(
                  `SELECT slug, COUNT(DISTINCT term_idx) AS covered
                   FROM (${unionSql})
                   WHERE slug IN (${slugPlaceholders})
                   GROUP BY slug`,
                )
                .all(...termQueries, ...candidateSlugs);
              for (const cr of covRows) {
                termCoverage.set(cr.slug, cr.covered);
              }
            } catch {
              // Ignore malformed term query.
            }
          }
        }

        const mentionsBokyBot = terms.some((t) => t.startsWith("bokybot"));
        const scored: { hit: WikiIndexHit; score: number }[] = [];
        for (const [slug, group] of bySlug) {
          const first = group[0];
          if (!first) continue;
          let bestBm25 = 0;
          for (const r of group) bestBm25 = Math.max(bestBm25, -r.rank);
          const secMatches = secMatchesMap.get(slug) ?? [];
          const matchedSections = [
            ...new Set(secMatches.map((sr) => sr.heading).filter(Boolean)),
          ].slice(0, 4);
          const rawSnip =
            secMatches.find((sr) => sr.snip.trim())?.snip.trim() ??
            group.find((r) => r.snip.trim())?.snip.trim() ??
            "";

          let score =
            bestBm25 *
            (1 + 0.01 * Math.min(Math.max(secMatches.length - 1, 0), 3));
          if (titleHits.has(slug)) score += 10.0;
          if (slugHits.has(slug)) score += 6.0;
          if (headingHits.has(slug)) score += 4.0;
          if (terms.length > 1) {
            const covered = termCoverage.get(slug) ?? 1;
            score += covered * 6.0 + (covered === terms.length ? 8.0 : 0);
          }
          if (
            first.is_platform === 0 &&
            scope !== "platform" &&
            !mentionsBokyBot
          ) {
            score = score * 1.15 + 1e-9;
          }
          scored.push({
            score,
            hit: {
              slug,
              title: first.title,
              summary: first.summary,
              ...(first.folder ? { folder: first.folder } : {}),
              updated: first.updated,
              sources: parseJsonArray(first.sources_json),
              links: parseJsonArray(first.links_json),
              ...(first.is_platform === 1 ? { platform: true as const } : {}),
              ...(first.pinned === 1 && first.is_platform === 0
                ? { pinned: true as const }
                : {}),
              matchedSections,
              snippet: rawSnip ? collapseLine(rawSnip, 140) : "",
            },
          });
        }
        return scored
          .sort(
            (a, b) => b.score - a.score || a.hit.slug.localeCompare(b.hit.slug),
          )
          .slice(0, limit)
          .map((s) => s.hit);
      });
    },

    backlinks(userId, slug, opts) {
      return withDb(userId, false, (db) => {
        const includeUser = opts?.includeUser !== false;
        return db
          .query<
            {
              slug: string;
              title: string;
              folder: string;
              is_platform: number;
            },
            [string]
          >(
            includeUser
              ? "SELECT p.slug, p.title, p.folder, p.is_platform FROM links l JOIN pages p ON p.slug = l.from_slug WHERE l.to_slug = ? AND l.from_slug != l.to_slug ORDER BY l.from_platform ASC, p.title ASC, p.slug ASC"
              : "SELECT p.slug, p.title, p.folder, p.is_platform FROM links l JOIN pages p ON p.slug = l.from_slug WHERE l.to_slug = ? AND l.from_slug != l.to_slug AND l.from_platform = 1 ORDER BY p.title ASC, p.slug ASC",
          )
          .all(slug)
          .map((r) => ({
            slug: r.slug,
            title: r.title,
            ...(r.folder ? { folder: r.folder } : {}),
            ...(r.is_platform === 1 ? { platform: true as const } : {}),
          }));
      });
    },

    invalidate(userId) {
      generations.set(userId, (generations.get(userId) ?? 0) + 1);
      const existing = cache.get(userId);
      cache.delete(userId);
      inFlight.delete(userId);
      retireEntry(existing);
    },

    close() {
      for (const entry of cache.values()) retireEntry(entry);
      cache.clear();
      generations.clear();
      inFlight.clear();
    },
  };
}

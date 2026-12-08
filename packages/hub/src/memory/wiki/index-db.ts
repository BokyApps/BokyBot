/**
 * Derived in-memory SQLite FTS5/BM25 + section + link/backlink index per user.
 * Uses strict `:memory:` databases so zero extra files ever land inside `<data>/wiki/<userId>/`.
 */
import { Database } from "bun:sqlite";
import { stripInvisible } from "../../tools/types.ts";
import {
  extractOutline,
  type ParsedSections,
  parseSections,
  type SectionOutlineEntry,
} from "./sections.ts";
import type { WikiPage } from "./store.ts";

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

export interface WikiIndexHit {
  slug: string;
  title: string;
  summary: string;
  folder?: string;
  updated: string;
  sources: string[];
  links: string[];
  platform?: true;
  matchedSections: string[];
  snippet: string;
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
  invalidate(userId: string): void;
  close(): void;
}

interface PreparedPage {
  page: WikiPage;
  parsed: ParsedSections;
  outline: SectionOutlineEntry[];
  introText: string;
}

interface SearchRow {
  slug: string;
  heading: string;
  is_platform: number;
  rank: number;
  snip: string;
  title: string;
  summary: string;
  folder: string;
  updated: string;
  sources_json: string;
  links_json: string;
}

interface SectionMatchRow {
  slug: string;
  heading: string;
  rank: number;
  snip: string;
}

interface BacklinkRow {
  slug: string;
  title: string;
  folder: string;
  is_platform: number;
}

function collapseLine(text: string, max: number): string {
  return stripInvisible(text).replace(/\s+/g, " ").trim().slice(0, max);
}

function stripLeadingH1(preamble: string): string {
  const lines = preamble.split("\n");
  let start = 0;
  while (start < lines.length && lines[start]?.trim() === "") start++;
  if (start < lines.length && /^#[ \t]+.+/.test(lines[start] ?? "")) {
    start++;
    while (start < lines.length && lines[start]?.trim() === "") start++;
  }
  return lines.slice(start).join("\n").trim();
}

function preparePage(page: WikiPage): PreparedPage {
  const parsed = parseSections(page.body);
  return {
    page,
    parsed,
    outline: extractOutline(page.body),
    introText: stripLeadingH1(parsed.preamble),
  };
}

export function extractSearchTerms(query: string): string[] {
  const cleaned = collapseLine(query, 300).toLowerCase();
  const tokens = cleaned.match(/[\p{L}\p{N}]+/gu) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokens) {
    if (token.length < 2 || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= 12) break;
  }
  return out;
}

export function buildFtsQuery(terms: readonly string[]): string {
  return terms
    .map((t) => `"${t.replaceAll('"', "")}"`)
    .filter((t) => t !== '""')
    .join(" OR ");
}

function normalizeFolderFilter(folder: string | undefined): string {
  return (folder ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

function matchesFolderFilter(pageFolder: string, filterLower: string): boolean {
  if (!filterLower) return true;
  const pLower = pageFolder.toLowerCase();
  return pLower === filterLower || pLower.startsWith(`${filterLower}/`);
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

export function createWikiIndex(options: {
  platformPages: readonly WikiPage[];
  loadUserPages: (
    userId: string,
  ) => Promise<{ fingerprint: string; pages: WikiPage[] }>;
  getFingerprint: (userId: string) => Promise<string>;
  maxUsers?: number;
  platformPrefix?: string;
  maxHits?: number;
}): WikiIndex {
  const maxUsers = options.maxUsers ?? 64;
  const platformPrefix = options.platformPrefix ?? "bokybot-";
  const maxHits = options.maxHits ?? 10;
  const preparedPlatform = options.platformPages.map(preparePage);

  const cache = new Map<string, { db: Database; fingerprint: string }>();
  const generations = new Map<string, number>();

  function buildUserDb(userPages: readonly WikiPage[]): Database {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE pages (
        slug TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        folder TEXT NOT NULL,
        updated TEXT NOT NULL,
        sources_json TEXT NOT NULL,
        is_platform INTEGER NOT NULL,
        char_count INTEGER NOT NULL,
        outline_json TEXT NOT NULL,
        links_json TEXT NOT NULL
      );
      CREATE TABLE links (
        from_slug TEXT NOT NULL,
        to_slug TEXT NOT NULL,
        from_platform INTEGER NOT NULL,
        PRIMARY KEY (from_slug, to_slug)
      );
      CREATE INDEX idx_links_to ON links (to_slug, from_platform);
      CREATE VIRTUAL TABLE sections_fts USING fts5(
        slug,
        title,
        folder,
        heading,
        body,
        is_platform UNINDEXED,
        tokenize='porter unicode61'
      );
    `);

    const insertPage = db.query(
      `INSERT OR REPLACE INTO pages
         (slug, title, summary, folder, updated, sources_json, is_platform, char_count, outline_json, links_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertLink = db.query(
      `INSERT OR IGNORE INTO links (from_slug, to_slug, from_platform) VALUES (?, ?, ?)`,
    );
    const insertFts = db.query(
      `INSERT INTO sections_fts (slug, title, folder, heading, body, is_platform)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );

    const insertAll = db.transaction(() => {
      const preparedUser: PreparedPage[] = [];
      for (const page of userPages) {
        if (page.slug.startsWith(platformPrefix)) continue;
        preparedUser.push(preparePage(page));
      }

      for (const item of [...preparedUser, ...preparedPlatform]) {
        const { page, outline, introText, parsed } = item;
        const isPlatform = page.platform === true ? 1 : 0;
        const folder = page.folder ?? "";
        insertPage.run(
          page.slug,
          page.title,
          page.summary,
          folder,
          page.updated,
          JSON.stringify(page.sources),
          isPlatform,
          page.body.length,
          JSON.stringify(outline),
          JSON.stringify(page.links),
        );

        for (const toSlug of page.links) {
          insertLink.run(page.slug, toSlug, isPlatform);
        }

        const introBody = [page.summary, introText].filter(Boolean).join("\n");
        insertFts.run(page.slug, page.title, folder, "", introBody, isPlatform);

        for (const sec of parsed.sections) {
          insertFts.run(
            page.slug,
            page.title,
            folder,
            sec.heading,
            sec.content,
            isPlatform,
          );
        }
      }
    });

    insertAll();
    return db;
  }

  async function ensureDb(userId: string): Promise<Database> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const gen = generations.get(userId) ?? 0;
      const existing = cache.get(userId);
      const currentFp = await options.getFingerprint(userId);
      if (
        existing &&
        existing.fingerprint === currentFp &&
        (generations.get(userId) ?? 0) === gen
      ) {
        cache.delete(userId);
        cache.set(userId, existing);
        return existing.db;
      }

      const loaded = await options.loadUserPages(userId);
      if ((generations.get(userId) ?? 0) !== gen && attempt === 0) {
        continue;
      }

      const db = buildUserDb(loaded.pages);
      const prior = cache.get(userId);
      if (prior) {
        prior.db.close();
        cache.delete(userId);
      }
      while (cache.size >= maxUsers) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = cache.get(oldestKey);
        oldest?.db.close();
        cache.delete(oldestKey);
      }
      cache.set(userId, { db, fingerprint: loaded.fingerprint });
      return db;
    }

    const loaded = await options.loadUserPages(userId);
    const db = buildUserDb(loaded.pages);
    const prior = cache.get(userId);
    if (prior) {
      prior.db.close();
      cache.delete(userId);
    }
    cache.set(userId, { db, fingerprint: loaded.fingerprint });
    return db;
  }

  return {
    async search(userId, query, opts) {
      const terms = extractSearchTerms(query);
      if (terms.length === 0) return [];
      const ftsQuery = buildFtsQuery(terms);
      if (!ftsQuery) return [];

      const db = await ensureDb(userId);
      const scope = opts?.scope ?? "all";
      const folderFilter = normalizeFolderFilter(opts?.folder);
      const limit = Math.max(1, Math.min(opts?.limit ?? maxHits, maxHits));

      let rows: SearchRow[];
      try {
        const scopeClause =
          scope === "user"
            ? "AND f.is_platform = 0"
            : scope === "platform"
              ? "AND f.is_platform = 1"
              : "";
        const limitClause = folderFilter ? "LIMIT 2000" : "LIMIT 500";
        rows = db
          .query<SearchRow, [string]>(
            `SELECT
               f.slug,
               f.heading,
               f.is_platform,
               bm25(sections_fts, 8.0, 10.0, 3.0, 6.0, 1.0, 0.0) AS rank,
               snippet(sections_fts, 4, '', '', '…', 18) AS snip,
               p.title,
               p.summary,
               p.folder,
               p.updated,
               p.sources_json,
               p.links_json
             FROM sections_fts f
             JOIN pages p ON p.slug = f.slug
             WHERE sections_fts MATCH ?
               ${scopeClause}
             ORDER BY rank ASC
             ${limitClause}`,
          )
          .all(ftsQuery);
      } catch {
        return [];
      }

      if (folderFilter) {
        rows = rows.filter((r) => matchesFolderFilter(r.folder, folderFilter));
      }
      if (rows.length === 0) return [];

      // Identify sections where query terms actually appear in heading or body
      // (avoiding false-positive section tags when a term only matched page title/slug/folder).
      const sectionMatchesBySlug = new Map<string, SectionMatchRow[]>();
      try {
        const secQuery = `{heading body} : (${ftsQuery})`;
        const scopeClause =
          scope === "user"
            ? "AND is_platform = 0"
            : scope === "platform"
              ? "AND is_platform = 1"
              : "";
        const secRows = db
          .query<SectionMatchRow, [string]>(
            `SELECT
               slug,
               heading,
               bm25(sections_fts, 8.0, 10.0, 3.0, 6.0, 1.0, 0.0) AS rank,
               snippet(sections_fts, 4, '', '', '…', 18) AS snip
             FROM sections_fts
             WHERE heading != ''
               AND sections_fts MATCH ?
               ${scopeClause}
             ORDER BY rank ASC
             LIMIT 500`,
          )
          .all(secQuery);
        for (const sr of secRows) {
          let list = sectionMatchesBySlug.get(sr.slug);
          if (!list) {
            list = [];
            sectionMatchesBySlug.set(sr.slug, list);
          }
          list.push(sr);
        }
      } catch {
        // Fallback to general matched rows if column filter yields nothing.
      }

      const termCoverage = new Map<string, number>();
      if (terms.length > 1) {
        for (const term of terms) {
          const quoted = `"${term.replaceAll('"', "")}"`;
          if (quoted === '""') continue;
          try {
            const matchedSlugs = db
              .query<{ slug: string }, [string]>(
                `SELECT DISTINCT slug FROM sections_fts WHERE sections_fts MATCH ?`,
              )
              .all(quoted);
            for (const row of matchedSlugs) {
              termCoverage.set(row.slug, (termCoverage.get(row.slug) ?? 0) + 1);
            }
          } catch {
            // Skip malformed term defensively.
          }
        }
      }

      const matchColumnSlugs = (column: "title" | "slug" | "heading") => {
        const set = new Set<string>();
        try {
          const matched = db
            .query<{ slug: string }, [string]>(
              `SELECT DISTINCT slug FROM sections_fts WHERE sections_fts MATCH ?`,
            )
            .all(`${column} : (${ftsQuery})`);
          for (const row of matched) set.add(row.slug);
        } catch {
          // Ignore malformed expression defensively.
        }
        return set;
      };
      const titleHits = matchColumnSlugs("title");
      const slugHits = matchColumnSlugs("slug");
      const headingHits = matchColumnSlugs("heading");

      const bySlug = new Map<string, SearchRow[]>();
      for (const row of rows) {
        let group = bySlug.get(row.slug);
        if (!group) {
          group = [];
          bySlug.set(row.slug, group);
        }
        group.push(row);
      }

      const mentionsBokyBot = terms.some(
        (t) => t === "bokybot" || t.startsWith("bokybot"),
      );

      const scored: { hit: WikiIndexHit; score: number }[] = [];
      for (const [slug, group] of bySlug) {
        const first = group[0];
        if (!first) continue;

        let bestBm25 = 0;
        for (const r of group) {
          const val = -r.rank;
          if (val > bestBm25) bestBm25 = val;
        }

        const secMatches = sectionMatchesBySlug.get(slug) ?? [];
        const matchedSections: string[] = [];
        const seenSections = new Set<string>();
        for (const sr of secMatches) {
          if (!sr.heading || seenSections.has(sr.heading)) continue;
          seenSections.add(sr.heading);
          matchedSections.push(sr.heading);
          if (matchedSections.length >= 4) break;
        }

        // Prefer a snippet from a directly matching section body when available,
        // otherwise use the highest-ranked row with a non-empty snippet.
        let rawSnip = "";
        for (const sr of secMatches) {
          const trimmed = sr.snip.trim();
          if (trimmed) {
            rawSnip = trimmed;
            break;
          }
        }
        if (!rawSnip) {
          for (const r of group) {
            const trimmed = r.snip.trim();
            if (trimmed) {
              rawSnip = trimmed;
              break;
            }
          }
        }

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
    },

    async backlinks(userId, slug, opts) {
      const db = await ensureDb(userId);
      const includeUser = opts?.includeUser !== false;
      const rows = includeUser
        ? db
            .query<BacklinkRow, [string]>(
              `SELECT p.slug, p.title, p.folder, p.is_platform
               FROM links l
               JOIN pages p ON p.slug = l.from_slug
               WHERE l.to_slug = ? AND l.from_slug != l.to_slug
               ORDER BY l.from_platform ASC, p.title ASC, p.slug ASC`,
            )
            .all(slug)
        : db
            .query<BacklinkRow, [string]>(
              `SELECT p.slug, p.title, p.folder, p.is_platform
               FROM links l
               JOIN pages p ON p.slug = l.from_slug
               WHERE l.to_slug = ? AND l.from_slug != l.to_slug AND l.from_platform = 1
               ORDER BY p.title ASC, p.slug ASC`,
            )
            .all(slug);

      return rows.map((r) => ({
        slug: r.slug,
        title: r.title,
        ...(r.folder ? { folder: r.folder } : {}),
        ...(r.is_platform === 1 ? { platform: true as const } : {}),
      }));
    },

    invalidate(userId) {
      generations.set(userId, (generations.get(userId) ?? 0) + 1);
      const existing = cache.get(userId);
      if (existing) {
        existing.db.close();
        cache.delete(userId);
      }
    },

    close() {
      for (const entry of cache.values()) {
        entry.db.close();
      }
      cache.clear();
      generations.clear();
    },
  };
}

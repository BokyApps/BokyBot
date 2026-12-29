/**
 * Knowledge wiki store (OB-21): per-user Obsidian-compatible markdown folder
 * with Hub-maintained `SCHEMA.md`, `index.md`, `log.md`, `pages/<slug>.md`, `raw/<id>.md`.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants, readdirSync, readFileSync } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type MemoryRevision,
  WIKI_PLATFORM_FOLDER,
  WikiFolder,
} from "@bokybot/protocol";
import { stripInvisible } from "../../tools/types.ts";
import {
  createWikiIndex,
  type PageStat,
  type WikiBacklink,
  type WikiIndexRow,
  type WikiSearchOptions,
} from "./index-db.ts";
import { patchMarkdownSection, type SectionAction } from "./sections.ts";

export const WIKI_LIMITS = {
  page: 32_000,
  title: 120,
  summary: 200,
  pages: 2_000,
  raw: 200_000,
  sources: 20,
  hits: 10,
  logLines: 200,
} as const;

export const MAX_PINNED_PAGES_STORE = 25;

export class WikiError extends Error {
  constructor(
    readonly code:
      | "bad_name"
      | "reserved"
      | "not_found"
      | "conflict"
      | "too_many_pages"
      | "too_large"
      | "rejected_unsafe",
    message: string,
  ) {
    super(message);
    this.name = "WikiError";
  }
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const RAW_ID = /^raw\/([a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?)$/;
export const isWikiSource = (source: string) => RAW_ID.test(source);
const USER = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED = new Set(["index", "log", "schema"]);
export const PLATFORM_PREFIX = "bokybot-";

export function resolvePlatformDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): URL {
  if (env.BOKY_RESOURCES_DIR) {
    const dir = join(resolve(env.BOKY_RESOURCES_DIR), "platform");
    return pathToFileURL(dir.endsWith(sep) ? dir : `${dir}${sep}`);
  }
  return new URL("./platform/", import.meta.url);
}

export const PLATFORM_DIR = resolvePlatformDir();

export const slugify = (text: string): string =>
  stripInvisible(text)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");

export const isSlug = (name: string) => SLUG.test(name);
export const wikiLine = (text: string, max: number) =>
  stripInvisible(text).replace(/\s+/g, " ").trim().slice(0, max);
export const wikiBody = (text: string) =>
  stripInvisible(text.replace(/\r\n?/g, "\n"));

export function pageNameProblem(slug: string): WikiError | null {
  if (!isSlug(slug)) {
    return new WikiError(
      "bad_name",
      "wiki: a page name is lowercase letters, digits and dashes",
    );
  }
  if (slug.startsWith(PLATFORM_PREFIX)) {
    return new WikiError("reserved", "wiki: BokyBot's own pages are read-only");
  }
  if (RESERVED.has(slug)) {
    return new WikiError(
      "reserved",
      "wiki: index, log and schema are kept by BokyBot",
    );
  }
  return null;
}

const isPlatformFolder = (folder: string) =>
  (folder.split("/")[0] ?? "").toLowerCase() ===
  WIKI_PLATFORM_FOLDER.toLowerCase();

export function wikiFolderProblem(folder: string): WikiError | null {
  if (!WikiFolder.safeParse(folder).success) {
    return new WikiError(
      "bad_name",
      "wiki: a folder is at most four names deep, each 1-40 characters, joined by single slashes",
    );
  }
  if (isPlatformFolder(folder)) {
    return new WikiError(
      "reserved",
      "wiki: that folder is reserved for the Hub's own pages",
    );
  }
  return null;
}

function pageLinks(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(/\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]/g)) {
    const slug = m[1] ?? "";
    if (isSlug(slug)) seen.add(slug);
    if (seen.size >= 100) break;
  }
  return [...seen];
}

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

export function wikiRevision(page: {
  title: string;
  summary: string;
  body: string;
  folder?: string | undefined;
  pinned?: boolean | undefined;
}): MemoryRevision {
  const seen: (string | boolean)[] = page.folder
    ? [page.title, page.summary, page.body, page.folder]
    : [page.title, page.summary, page.body];
  if (page.pinned === true) seen.push(true);
  return `sha256:${sha256(JSON.stringify(seen))}` as MemoryRevision;
}

export interface WikiPageMeta {
  slug: string;
  title: string;
  summary: string;
  updated: string;
  sources: string[];
  folder?: string;
  links: string[];
  platform?: true;
  pinned?: true;
}
export interface WikiPage extends WikiPageMeta {
  body: string;
}
export interface WikiHit extends WikiPageMeta {
  matchedSections: string[];
  snippet: string;
}
export type { SectionAction, WikiBacklink, WikiSearchOptions };
export interface WikiPatchSectionInput {
  slug: string;
  section: string;
  action?: SectionAction | undefined;
  content?: string | undefined;
  summary?: string | undefined;
  folder?: string | undefined;
  sources?: readonly string[] | undefined;
  pinned?: boolean | undefined;
}
export interface WikiPatchSectionResult {
  slug: string;
  section: string;
  action: SectionAction;
  createdSection: boolean;
  page: WikiPage;
}
export interface WikiCompactIndexOptions {
  scope?: "all" | "user" | "platform" | undefined;
  folder?: string | undefined;
  includeSummaries?: boolean | undefined;
}

export const COMPACT_SCHEMA = `# Wiki quick reference

- Slugs: \`a-z0-9-\` (max 80), 1 page/subject. Reserved: \`index\`, \`log\`, \`schema\`, \`bokybot-*\`.
- Folders: \`People\`, \`Projects\`, \`Places\`, \`Systems\`, \`How-to\`, \`Reference\`, \`Journal\` (Title Case, max 4 deep; \`BokyBot\` reserved).
- Sections: person (Summary, Relationship, Notes); place (Summary, Where, Notes); device (Summary, Access, Notes); system (Summary, Reach it, Services, Go there for); project (Summary, State, Decisions); topic (Summary, Facts, Open questions); how-to (When, Steps, Verify); decision (Decision, Why, Date); incident (What happened, Cause, Fix, Date).
- Updates: prefer \`wiki_write\` section patches (\`section\`, \`sectionAction\`). Use \`[[slug]]\` links, \`YYYY-MM-DD\`, \`sources: ["raw/<id>"]\`; NEVER write secrets (use Secret Vault).
- Pins: set \`pinned: true\` sparingly for short, evergreen hot-cache pages.
`;

export type WikiDoc =
  | { kind: "page"; page: WikiPage }
  | { kind: "index" | "log" | "schema" | "raw"; name: string; text: string };

export const DEFAULT_SCHEMA = `# Wiki guide

How this wiki is kept. The Hub keeps this file, and every bot reads it (\`wiki_read schema\`)
before it changes anything. Follow it so pages stay consistent and easy to find.

## Frontmatter

Every page starts with frontmatter, then a \`# Title\` line, then the body:

\`\`\`
---
title: "Home network"
summary: "The router, the server and who has which address"
folder: "Places"
updated: "2026-11-11"
sources: []
---
# Home network
\`\`\`

- \`title\`, \`summary\`, \`updated\` and \`sources\` are required. \`summary\` is one line for the
  index, at most 200 characters.
- \`folder\` is optional: the folder the page is filed in, such as \`Places\` or
  \`Projects/Home server\`. Leave it out for the top level. See **Folders** below.
- \`pinned\` is optional: set \`pinned: true\` to auto-load the page into your bots' compact hot
  cache on every turn. Omit it for ordinary pages (unpinned is the default). See **Pinned
  pages** below.
- \`updated\` is an absolute date, \`YYYY-MM-DD\`. Never write "today", "yesterday" or "last
  week"; a reader may open the page months later.
- \`sources\` lists the ingested sources the page draws on, as \`raw/<id>\`. Use \`[]\` when the
  page comes from the user or from a bot's own work. The Hub sets \`updated\` when a page is
  saved, so it always means the last real change.
- Start the body with \`# Title\`, matching \`title\`.

## Page names

- A name is lowercase letters, digits and dashes, at most 80 characters, and starts and ends
  with a letter or digit: \`home-network\`, \`sarel-laptop\`, \`project-bokybot\`.
- Name the subject, not the event: \`sarel-laptop\`, not \`laptop-broke-again\`.
- One page per subject. Search and read the index before making a page. If two pages cover
  the same subject, merge the facts into the better name and tell the user which name won.
- \`index\` and \`log\` are the Hub's. \`schema\` starts as the Hub's guide and becomes yours if
  you edit it; the standard guide stays on the read-only \`bokybot-wiki-guide\` page. Every
  name beginning with \`bokybot-\` is reserved for the Hub's read-only pages. Never write any
  of them.

## Folders

A folder is a label on the page (\`folder: "Projects/Home server"\`), not a directory on
disk: a page keeps its name when it moves, so \`[[links]]\` still find it.

- Read \`index\` first and reuse a folder that already exists. Start from these top-level
  folders: \`People\`, \`Projects\`, \`Places\`, \`Systems\`, \`How-to\`, \`Reference\`, \`Journal\`.
- Use Title Case for each name, at most 40 characters, and at most 3 levels deep in practice
  (the Hub allows 4).
- Make a new folder only when a few pages belong in it, and tell the user in one line when
  you file a page somewhere new.
- \`BokyBot\` is reserved for the Hub's read-only pages. No other page may be filed there.

## Systems

\`Systems\` holds one page per machine or service host you know of: the Hub's own machine,
the user's paired devices, and any host the user asked you to SSH into. It is the map from a
job to the place it runs ("go fix my Minecraft server" -> the page that says
\`minecraft -> homelab\`).

A Systems page says what the system is, how BokyBot reaches it (the device name, or the SSH
host alias), the important services running there, and what to go there for. Check
\`Systems\` first when the user asks to fix or use a service, and create or update a page
when you learn about a system.

**Never put secrets on a Systems page**: no passwords, keys, tokens, private key paths with
their contents, recovery codes, or connection strings with credentials in them. Those belong
in the Secret Vault; a page may say an item exists ("the deploy key is in the vault as
'homelab deploy'") but never what it is. Record the host, the service and the way in, not the
credential itself.

## Page kinds and sections

Use the nearest kind. These are the required sections; add any others the subject needs.

| Kind | Use for | Required sections |
|---|---|---|
| person | someone the user knows | \`# Name\`, \`## Summary\`, \`## Relationship\`, \`## Notes\` |
| place | a home, room, site or network | \`# Name\`, \`## Summary\`, \`## Where\`, \`## Notes\` |
| device | a computer, phone, server or appliance | \`# Name\`, \`## Summary\`, \`## Access\`, \`## Notes\` |
| system | a machine or service host the user's bots reach | \`# Name\`, \`## Summary\`, \`## Reach it\`, \`## Services\`, \`## Go there for\` |
| project | ongoing work, a repository or a goal | \`# Name\`, \`## Summary\`, \`## State\`, \`## Decisions\` |
| topic | a subject the user keeps asking about | \`# Name\`, \`## Summary\`, \`## Facts\`, \`## Open questions\` |
| how-to | a repeatable procedure | \`# Name\`, \`## When\`, \`## Steps\`, \`## Verify\` |
| decision | a choice and its reason | \`# Name\`, \`## Decision\`, \`## Why\`, \`## Date\` |
| incident | one thing that went wrong | \`# Name\`, \`## What happened\`, \`## Cause\`, \`## Fix\`, \`## Date\` |

Keep each page short: a reader should get the point in under a minute. Split a page that
grows past a few screens into linked pages rather than letting it become a dumping ground.

## Links and sources

- Link related pages with \`[[page-name]]\`, once where the reader first needs the link, not
  around every word.
- Say where a fact came from: \`[[raw/<id>]]\` for an ingested source, "the user said,
  2026-11-11" for something they told you, or the full URL for a web page.
- If a new source contradicts a page, keep both claims, say which source says what, and put
  the disagreement under \`## Open questions\`. Never quietly drop the older claim.
- Never store passwords, API keys, private keys, tokens, recovery codes, connection strings
  with credentials or other secrets in a page or a source; they belong in the Secret Vault.
  If a source contains one, leave it out and tell the user.

## Creating and updating

- Before answering from memory or making a page, run \`wiki_search\`; read \`index\` when you
  need the whole map.
- Update an existing page instead of making a near-duplicate. Rewrite the page as a whole:
  keep what is still true, fix what changed, and remove what is stale. Do not append a new
  diary entry to the bottom of an old page; the Hub keeps the page's \`updated\` date and the
  log for history.
- Create a page when the subject has no page and is worth remembering: a person, place,
  device, system, project, durable topic, procedure, decision or incident. Do not make a page
  for a passing question, a one-off command or anything already covered.
- To fold in an article or document, keep it first with \`wiki_ingest\`, then update every page
  it touches and cite it in \`sources\`. Don't paste a whole source into a page body.
- After a change, tell the user what you added or corrected, in one line.

## Pinned pages

Pinned pages (\`pinned: true\` in frontmatter) are auto-loaded into every bot's context as a
compact hot cache, so bots always have core facts at hand without calling \`wiki_search\` first.

- Pin sparingly: reserve pins for a handful of short, evergreen, high-signal pages (such as
  the user's core preferences, active priorities, or a key systems overview).
- Keep pinned pages compact: each pinned page is budgeted and truncated if long, and there is
  a cap on how many pinned pages load into context at once.
- Unpin pages once they are no longer needed on every turn; they stay searchable in the wiki.

## Housekeeping

- \`index.md\` and \`log.md\` are kept by the Hub: the index lists every page with its summary,
  and the log records what changed and when. Don't edit them.
- The Hub's \`bokybot-*\` pages describe BokyBot itself. They are read-only and trusted; use
  them to answer questions about the platform, and put what you learn about the user or
  their work in ordinary pages.
- Now and then check for contradictions, stale claims, pages nothing links to and links to
  pages that don't exist; fix or merge them as you go.
`;

/** SHA-256 digests of older unmodified default SCHEMA.md guides eligible for upgrade. */
export const PREVIOUS_DEFAULT_SCHEMA_HASHES: ReadonlySet<string> = new Set([
  "7069b6b66222cd548379b3b617008d31bf2c76ec63efda9274cd12537583601d",
  "0af3a3412c076ccc05f78f3bc534a19e1aa23f8091f29f96519d47534bdcb2be",
  "320a4585b6ec8c332fb040e9cb1143c75f8abb20af3510adad6146b53e61bbca",
  "5987faeccb4e222613680cc815b69604925ca392500ea82798ac884eb54bc9cd",
]);

const CUSTOMIZED_SCHEMA_NOTE =
  "\n---\n\nThis guide has been customized on this Hub. The Hub's standard guide is the read-only [[bokybot-wiki-guide]] page.\n";

const frontmatter = (meta: Record<string, string | string[] | boolean>) =>
  `---\n${Object.entries(meta)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join("\n")}\n---\n`;

function withFolder(rawText: string, folder: string): string {
  const text = rawText.replace(/\r\n?/g, "\n");
  const row = folder ? `folder: ${JSON.stringify(folder)}` : null;
  if (!text.startsWith("---\n"))
    return row ? `---\n${row}\n---\n${text}` : text;
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return row ? `---\n${row}\n---\n${text}` : text;
  const rows = text
    .slice(4, end)
    .split("\n")
    .filter((entry) => !/^folder:\s*/.test(entry));
  if (row) rows.push(row);
  return `---\n${rows.join("\n")}\n---\n${text.slice(end + 5)}`;
}

function toPage(slug: string, rawText: string, platform = false): WikiPage {
  const text = rawText.replace(/\r\n?/g, "\n");
  const meta: Record<string, unknown> = {};
  let rest = text;
  const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 4) : -1;
  if (end >= 0) {
    for (const row of text.slice(4, end).split("\n")) {
      const m = /^([a-z]+):\s*(.*)$/.exec(row);
      if (!m?.[1]) continue;
      try {
        meta[m[1]] = JSON.parse(m[2] ?? "");
      } catch {
        meta[m[1]] = m[2] ?? "";
      }
    }
    rest = text.slice(end + 5);
  }
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const filed = platform
    ? WIKI_PLATFORM_FOLDER
    : typeof meta.folder === "string" &&
        WikiFolder.safeParse(meta.folder).success
      ? meta.folder
      : "";
  const folder = platform || !isPlatformFolder(filed) ? filed : "";
  const pinned =
    !platform &&
    (meta.pinned === true ||
      (typeof meta.pinned === "string" &&
        meta.pinned.trim().toLowerCase() === "true"));
  return {
    slug,
    title: wikiLine(
      str(meta.title) || /^#\s+(.+)$/m.exec(rest)?.[1] || slug,
      WIKI_LIMITS.title,
    ),
    summary: wikiLine(str(meta.summary), WIKI_LIMITS.summary),
    updated: /^\d{4}-\d{2}-\d{2}$/.test(str(meta.updated))
      ? str(meta.updated)
      : "",
    sources: Array.isArray(meta.sources)
      ? meta.sources
          .filter((s): s is string => typeof s === "string" && RAW_ID.test(s))
          .slice(0, WIKI_LIMITS.sources)
      : [],
    ...(folder ? { folder } : {}),
    links: pageLinks(rest),
    body: rest,
    ...(platform ? { platform: true as const } : {}),
    ...(pinned ? { pinned: true as const } : {}),
  };
}

export function loadPlatformPages(dir: URL = resolvePlatformDir()): WikiPage[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: WikiPage[] = [];
  for (const file of names.sort()) {
    if (!file.endsWith(".md")) continue;
    const slug = file.slice(0, -3);
    if (!slug.startsWith(PLATFORM_PREFIX) || !isSlug(slug)) continue;
    try {
      out.push(toPage(slug, readFileSync(new URL(file, dir), "utf8"), true));
    } catch {
      // Skip unreadable platform page.
    }
  }
  return out;
}

async function atomicWrite(file: string, text: string) {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, file);
}

async function openPlain(
  file: string,
  flags: number,
  text?: string,
): Promise<string | null> {
  try {
    const h = await open(file, flags, 0o600);
    try {
      if (text !== undefined) {
        await h.writeFile(text);
        return null;
      }
      return await h.readFile("utf8");
    } finally {
      await h.close();
    }
  } catch (e) {
    if (text !== undefined) throw e;
    return null;
  }
}

const readPlain = (file: string) =>
  openPlain(file, constants.O_RDONLY | constants.O_NOFOLLOW);

const isUpgradeableSchema = (text: string | null) =>
  text === null ||
  (text !== DEFAULT_SCHEMA && PREVIOUS_DEFAULT_SCHEMA_HASHES.has(sha256(text)));

function renderGroupedIndex(
  metas: readonly WikiIndexRow[],
  opts: {
    scope: "all" | "user" | "platform";
    folderFilter?: string | undefined;
    includeSummaries: boolean;
    forFile?: boolean;
  },
): string {
  const folderFilter = (opts.folderFilter ?? "").trim().replace(/\/+$/, "");
  const folderLower = folderFilter.toLowerCase();
  const matches = (f: string) =>
    !folderLower ||
    f.toLowerCase() === folderLower ||
    f.toLowerCase().startsWith(`${folderLower}/`);
  const row = (p: WikiIndexRow) =>
    `- [[${p.slug}]] ${p.title}${p.pinned ? " [pinned]" : ""}${opts.includeSummaries && p.summary ? ` — ${p.summary}` : ""}`;
  const byTitle = (a: WikiIndexRow, b: WikiIndexRow) =>
    a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug);

  const lines: string[] = [];
  const groups = new Map<string, WikiIndexRow[]>();
  const own: WikiIndexRow[] = [];
  for (const p of metas) {
    if (p.platform) own.push(p);
    else if (opts.scope !== "platform" && matches(p.folder ?? "")) {
      const f = p.folder ?? "";
      const group = groups.get(f) ?? [];
      group.push(p);
      groups.set(f, group);
    }
  }
  if (opts.scope !== "platform") {
    const root = (groups.get("") ?? []).sort(byTitle);
    if (root.length) lines.push(...root.map(row));
    else if (!groups.size && (opts.forFile || opts.scope === "user")) {
      lines.push(
        opts.forFile ? "(No pages yet.)" : "(No matching user pages.)",
      );
    }
    for (const folder of [...groups.keys()]
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b))) {
      lines.push(
        "",
        `## ${folder}`,
        "",
        ...(groups.get(folder) ?? []).sort(byTitle).map(row),
      );
    }
  }
  if (
    opts.scope !== "user" &&
    (!folderLower || matches(WIKI_PLATFORM_FOLDER)) &&
    own.length
  ) {
    lines.push(
      "",
      `## ${WIKI_PLATFORM_FOLDER} (read-only)`,
      "",
      ...own.sort(byTitle).map(row),
    );
  }
  if (opts.forFile) {
    return [
      "# Index",
      "",
      "<!-- Kept by BokyBot: rewritten after every change. -->",
      "",
      ...lines,
      "",
    ].join("\n");
  }
  if (!lines.length) lines.push("(No pages match.)");
  while (lines[0] === "") lines.shift();
  const filters = [
    ...(opts.scope !== "all" ? [`scope: ${opts.scope}`] : []),
    ...(folderFilter ? [`folder: ${folderFilter}`] : []),
  ];
  const out = [
    filters.length ? `# Index (${filters.join(", ")})` : "# Index",
    "",
    ...lines,
  ];
  if (!opts.includeSummaries) {
    out.push(
      "",
      'Use wiki_search for keywords, or wiki_read({ page: "index", mode: "full" }) for summaries.',
    );
  }
  out.push("");
  return out.join("\n");
}

export interface WikiStore {
  read(userId: string, name: string): Promise<WikiDoc>;
  write(
    userId: string,
    page: {
      slug: string;
      title: string;
      summary: string;
      body: string;
      sources?: readonly string[];
      folder?: string;
      pinned?: boolean;
    },
    by: string,
    guard?: (
      current: WikiPage | null,
    ) => { sources?: readonly string[] } | undefined,
  ): Promise<{ slug: string; created: boolean; page: WikiPage }>;
  setPinned(
    userId: string,
    slug: string,
    pinned: boolean,
    by: string,
    base?: MemoryRevision,
  ): Promise<{ slug: string; pinned: boolean; page: WikiPage }>;
  listPinned(userId: string): Promise<WikiPage[]>;
  delete(
    userId: string,
    slug: string,
    base: MemoryRevision,
    by?: string,
  ): Promise<{ slug: string }>;
  renameFolder(
    userId: string,
    from: string,
    to: string,
    by?: string,
  ): Promise<number>;
  ingest(
    userId: string,
    source: { title: string; content: string; url?: string },
    by: string,
  ): Promise<{ id: string }>;
  patchSection(
    userId: string,
    input: WikiPatchSectionInput,
    by: string,
  ): Promise<WikiPatchSectionResult>;
  search(
    userId: string,
    query: string,
    opts?: WikiSearchOptions,
  ): Promise<WikiHit[]>;
  backlinks(
    userId: string,
    slug: string,
    opts?: { includeUser?: boolean },
  ): Promise<WikiBacklink[]>;
  renderCompactIndex(
    userId: string,
    opts?: WikiCompactIndexOptions,
  ): Promise<string>;
  list(userId: string): Promise<WikiPageMeta[]>;
}

export function createWikiStore(options: {
  dataDir: string;
  now?: () => number;
  platformDir?: URL;
  writePage?: (file: string, text: string) => Promise<void>;
}): WikiStore {
  const writePage = options.writePage ?? atomicWrite;
  const now = options.now ?? Date.now;
  const day = () => new Date(now()).toISOString().slice(0, 10);
  const queues = new Map<string, Promise<unknown>>();
  const verifiedHomes = new Map<string, string>();
  const platform = new Map(
    loadPlatformPages(options.platformDir).map((p) => [p.slug, p]),
  );

  async function assertRealDirs(dirs: readonly string[]) {
    for (const st of await Promise.all(
      dirs.map((d) => lstat(d).catch(() => null)),
    )) {
      if (!st?.isDirectory()) {
        throw new WikiError(
          "bad_name",
          "wiki: the folder is not a plain directory",
        );
      }
    }
  }

  async function home(userId: string, sub?: "pages" | "raw") {
    if (!USER.test(userId)) throw new WikiError("bad_name", "wiki: bad user");
    let dir = verifiedHomes.get(userId);
    if (!dir) {
      dir = join(options.dataDir, "wiki", userId);
      await mkdir(join(dir, "pages"), { recursive: true, mode: 0o700 });
      await mkdir(join(dir, "raw"), { recursive: true, mode: 0o700 });
      await assertRealDirs([
        join(options.dataDir, "wiki"),
        dir,
        join(dir, "pages"),
        join(dir, "raw"),
      ]);
      if (isUpgradeableSchema(await readPlain(join(dir, "SCHEMA.md")))) {
        await atomicWrite(join(dir, "SCHEMA.md"), DEFAULT_SCHEMA).catch(
          () => {},
        );
      }
      verifiedHomes.set(userId, dir);
    } else if (sub) {
      await assertRealDirs([dir, join(dir, sub)]);
    }
    return dir;
  }

  function serial<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const before = queues.get(userId) ?? Promise.resolve();
    const next = before.then(fn, fn);
    const settled = next.catch(() => {});
    queues.set(userId, settled);
    void settled.then(() => {
      if (queues.get(userId) === settled) queues.delete(userId);
    });
    return next;
  }

  async function slugs(dir: string): Promise<string[]> {
    const names = await readdir(join(dir, "pages")).catch(() => []);
    return names
      .filter((n) => n.endsWith(".md"))
      .map((n) => n.slice(0, -3))
      .filter((n) => isSlug(n) && !n.startsWith(PLATFORM_PREFIX))
      .sort();
  }

  async function statPage(
    dir: string,
    slug: string,
  ): Promise<PageStat | undefined> {
    try {
      const st = await lstat(join(dir, "pages", `${slug}.md`), {
        bigint: true,
      });
      return st.isFile()
        ? { size: st.size, mtimeNs: st.mtimeNs, ino: st.ino }
        : undefined;
    } catch {
      return undefined;
    }
  }

  const idx = createWikiIndex({
    platformPages: [...platform.values()],
    platformPrefix: PLATFORM_PREFIX,
    maxHits: WIKI_LIMITS.hits,
    listDiskSlugs: async (userId) => slugs(await home(userId)),
    statPages: async (userId, list) => {
      const dir = await home(userId);
      const out = new Map<string, PageStat>();
      for (let i = 0; i < list.length; i += 64) {
        const chunk = list.slice(i, i + 64);
        const stats = await Promise.all(chunk.map((s) => statPage(dir, s)));
        chunk.forEach((slug, k) => {
          const st = stats[k];
          if (st) out.set(slug, st);
        });
      }
      return out;
    },
    readPage: async (userId, slug) => {
      const text = await readPlain(
        join(await home(userId), "pages", `${slug}.md`),
      );
      return text === null ? null : toPage(slug, text);
    },
  });

  async function writeIndexFile(
    userId: string,
    dir: string,
    skipSync: boolean,
  ): Promise<string> {
    const text = renderGroupedIndex(
      await idx.listIndexRows(userId, { skipSync }),
      { scope: "all", includeSummaries: true, forFile: true },
    );
    await atomicWrite(join(dir, "index.md"), text);
    return text;
  }

  const log = (dir: string, what: string, title: string, by: string) =>
    openPlain(
      join(dir, "log.md"),
      constants.O_WRONLY |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW,
      `## [${day()}] ${what} | ${wikiLine(title, WIKI_LIMITS.title)} | by ${wikiLine(by, 40) || "a bot"}\n`,
    );

  async function savePage(
    userId: string,
    dir: string,
    params: {
      slug: string;
      title: string;
      summary: string;
      folder: string;
      sources: readonly string[];
      body: string;
      pinned?: boolean;
    },
  ): Promise<WikiPage> {
    const file = join(dir, "pages", `${params.slug}.md`);
    const bodyText =
      params.body === "" || params.body.endsWith("\n")
        ? params.body
        : `${params.body}\n`;
    const written =
      frontmatter({
        title: params.title,
        summary: params.summary,
        ...(params.folder ? { folder: params.folder } : {}),
        ...(params.pinned ? { pinned: true } : {}),
        updated: day(),
        sources: [...new Set(params.sources.filter(isWikiSource))].slice(
          0,
          WIKI_LIMITS.sources,
        ),
      }) + bodyText;
    await atomicWrite(file, written);
    const saved = toPage(params.slug, written);
    idx.upsertPage(userId, saved, await statPage(dir, params.slug));
    await writeIndexFile(userId, dir, true);
    return saved;
  }

  function validateTarget(slug: string, folder?: string) {
    const problem =
      pageNameProblem(slug) ??
      (folder !== undefined ? wikiFolderProblem(folder) : null);
    if (problem) throw problem;
  }

  return {
    async read(userId, name) {
      const dir = await home(userId);
      const key = name.trim();
      const lower = key.toLowerCase();
      if (lower === "index") {
        await assertRealDirs([dir, join(dir, "pages")]);
        await idx.sync(userId);
        return {
          kind: "index",
          name: "index",
          text: await writeIndexFile(userId, dir, true),
        };
      }
      if (lower === "log") {
        return {
          kind: "log",
          name: "log",
          text: ((await readPlain(join(dir, "log.md"))) ?? "")
            .split("\n")
            .slice(-WIKI_LIMITS.logLines - 1)
            .join("\n"),
        };
      }
      if (lower === "schema") {
        let text = await readPlain(join(dir, "SCHEMA.md"));
        if (isUpgradeableSchema(text)) {
          if (text !== null) {
            await atomicWrite(join(dir, "SCHEMA.md"), DEFAULT_SCHEMA).catch(
              () => {},
            );
          }
          text = DEFAULT_SCHEMA;
        } else if (text !== DEFAULT_SCHEMA) {
          text = `${(text as string).trimEnd()}${CUSTOMIZED_SCHEMA_NOTE}`;
        }
        return { kind: "schema", name: "schema", text: text as string };
      }
      const own = platform.get(key);
      if (own) return { kind: "page", page: own };
      if (key.startsWith(PLATFORM_PREFIX)) {
        throw new WikiError("not_found", "wiki: no such page");
      }
      const raw = RAW_ID.exec(key);
      if (raw?.[1]) {
        await assertRealDirs([dir, join(dir, "raw")]);
        const text = await readPlain(join(dir, "raw", `${raw[1]}.md`));
        if (text === null)
          throw new WikiError("not_found", "wiki: no such source");
        return { kind: "raw", name: key, text };
      }
      if (!isSlug(key)) {
        throw new WikiError(
          "bad_name",
          "wiki: a page name is lowercase letters, digits and dashes",
        );
      }
      await assertRealDirs([dir, join(dir, "pages")]);
      const text = await readPlain(join(dir, "pages", `${key}.md`));
      if (text === null) throw new WikiError("not_found", "wiki: no such page");
      return { kind: "page", page: toPage(key, text) };
    },

    write: (userId, page, by, guard) =>
      serial(userId, async () => {
        const dir = await home(userId, "pages");
        validateTarget(page.slug, page.folder);
        const text = wikiBody(page.body);
        if (text.length > WIKI_LIMITS.page)
          throw new WikiError("too_large", "wiki: the page is too long");
        const beforeText = await readPlain(
          join(dir, "pages", `${page.slug}.md`),
        );
        const before =
          beforeText === null ? null : toPage(page.slug, beforeText);
        const created = before === null;
        const sources = guard
          ? (guard(before)?.sources ?? page.sources ?? [])
          : (page.sources ?? []);
        if (created) {
          const count = idx.isCached(userId)
            ? (await idx.listIndexRows(userId, { skipSync: true })).filter(
                (r) => !r.platform,
              ).length
            : (await slugs(dir)).length;
          if (count >= WIKI_LIMITS.pages) {
            throw new WikiError("too_many_pages", "wiki: the wiki is full");
          }
        }
        const folder =
          page.folder === undefined ? (before?.folder ?? "") : page.folder;
        const pinned =
          page.pinned === undefined ? before?.pinned === true : page.pinned;
        if (pinned && before?.pinned !== true) {
          const pinnedSlugs = await idx.listPinnedSlugs(userId);
          if (pinnedSlugs.length >= MAX_PINNED_PAGES_STORE) {
            throw new WikiError(
              "too_many_pages",
              `wiki: at most ${MAX_PINNED_PAGES_STORE} pages can be pinned`,
            );
          }
        }
        const moved = !created && (before?.folder ?? "") !== folder;
        const title = wikiLine(page.title, WIKI_LIMITS.title) || page.slug;
        const saved = await savePage(userId, dir, {
          slug: page.slug,
          title,
          summary: wikiLine(page.summary, WIKI_LIMITS.summary),
          folder,
          sources,
          body: text,
          pinned,
        });
        await log(
          dir,
          created ? "create" : moved ? "move" : "update",
          `${title} (${page.slug})`,
          by,
        );
        return { slug: page.slug, created, page: saved };
      }),

    setPinned: (userId, slug, pinned, by, base) =>
      serial(userId, async () => {
        const dir = await home(userId, "pages");
        validateTarget(slug);
        const file = join(dir, "pages", `${slug}.md`);
        const beforeText = await readPlain(file);
        if (beforeText === null) {
          throw new WikiError("not_found", "wiki: no such page");
        }
        const before = toPage(slug, beforeText);
        if (base !== undefined && wikiRevision(before) !== base) {
          throw new WikiError(
            "conflict",
            "wiki: the page changed since it was read",
          );
        }
        if ((before.pinned === true) === pinned) {
          return { slug, pinned, page: before };
        }
        if (pinned) {
          const pinnedSlugs = await idx.listPinnedSlugs(userId);
          if (pinnedSlugs.length >= MAX_PINNED_PAGES_STORE) {
            throw new WikiError(
              "too_many_pages",
              `wiki: at most ${MAX_PINNED_PAGES_STORE} pages can be pinned`,
            );
          }
        }
        const saved = await savePage(userId, dir, {
          slug,
          title: before.title,
          summary: before.summary,
          folder: before.folder ?? "",
          sources: before.sources,
          body: before.body,
          pinned,
        });
        await log(
          dir,
          pinned ? "pin" : "unpin",
          `${before.title} (${slug})`,
          by,
        );
        return { slug, pinned, page: saved };
      }),

    listPinned: async (userId) => {
      const dir = await home(userId);
      const pinnedSlugs = (await idx.listPinnedSlugs(userId))
        .filter((slug) => !slug.startsWith(PLATFORM_PREFIX))
        .slice(0, MAX_PINNED_PAGES_STORE);
      if (!pinnedSlugs.length) return [];
      const loaded = await Promise.all(
        pinnedSlugs.map(async (slug) => {
          const text = await readPlain(join(dir, "pages", `${slug}.md`));
          if (text === null) return null;
          const page = toPage(slug, text);
          return page.pinned === true && !page.platform ? page : null;
        }),
      );
      return loaded
        .filter((p): p is WikiPage => p !== null)
        .sort(
          (a, b) =>
            a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug),
        );
    },

    delete: (userId, slug, base, by = "a bot") =>
      serial(userId, async () => {
        const dir = await home(userId, "pages");
        validateTarget(slug);
        const file = join(dir, "pages", `${slug}.md`);
        const text = await readPlain(file);
        if (text === null)
          throw new WikiError("not_found", "wiki: no such page");
        const page = toPage(slug, text);
        if (wikiRevision(page) !== base) {
          throw new WikiError(
            "conflict",
            "wiki: the page changed since it was read",
          );
        }
        await unlink(file);
        idx.removePage(userId, slug);
        await writeIndexFile(userId, dir, true);
        await log(dir, "delete", `${page.title} (${slug})`, by);
        return { slug };
      }),

    renameFolder: (userId, from, to, by = "a bot") =>
      serial(userId, async () => {
        const dir = await home(userId, "pages");
        if (!from)
          throw new WikiError("bad_name", "wiki: a folder name is required");
        const bad = wikiFolderProblem(from) ?? wikiFolderProblem(to);
        if (bad) throw bad;
        if (from === to) return 0;

        const moves: { slug: string; folder: string; text: string }[] = [];
        for (const slug of await slugs(dir)) {
          const text = await readPlain(join(dir, "pages", `${slug}.md`));
          if (text === null) continue;
          const folder = toPage(slug, text).folder ?? "";
          if (folder !== from && !folder.startsWith(`${from}/`)) continue;
          const suffix = folder.slice(from.length);
          const next = suffix ? (to ? `${to}${suffix}` : suffix.slice(1)) : to;
          const problem = wikiFolderProblem(next);
          if (problem) throw problem;
          moves.push({ slug, folder: next, text });
        }
        if (!moves.length) return 0;

        const done: (typeof moves)[number][] = [];
        try {
          for (const move of moves) {
            await writePage(
              join(dir, "pages", `${move.slug}.md`),
              withFolder(move.text, move.folder),
            );
            done.push(move);
          }
        } catch (e) {
          for (const move of done) {
            await atomicWrite(
              join(dir, "pages", `${move.slug}.md`),
              move.text,
            ).catch(() => {});
          }
          idx.invalidate(userId);
          await writeIndexFile(userId, dir, false).catch(() => {});
          throw e;
        }
        idx.invalidate(userId);
        await writeIndexFile(userId, dir, false);
        await log(
          dir,
          "move",
          `${from} → ${to || "the top level"} (${moves.length} pages)`,
          by,
        );
        return moves.length;
      }),

    ingest: (userId, source, by) =>
      serial(userId, async () => {
        const dir = await home(userId, "raw");
        const content = wikiBody(source.content);
        if (content.length > WIKI_LIMITS.raw)
          throw new WikiError("too_large", "wiki: the source is too long");
        const title = wikiLine(source.title, WIKI_LIMITS.title) || "Source";
        const base = `${day()}-${slugify(title) || "source"}`;
        const text =
          frontmatter({
            title,
            ...(source.url ? { url: wikiLine(source.url, 2000) } : {}),
            ingested: new Date(now()).toISOString(),
            by: wikiLine(by, 40),
          }) + content;
        for (let n = 1; n <= 100; n++) {
          const id = n === 1 ? base : `${base}-${n}`;
          try {
            await writeFile(join(dir, "raw", `${id}.md`), text, {
              flag: "wx",
              mode: 0o600,
            });
          } catch (e) {
            if ((e as { code?: string }).code === "EEXIST") continue;
            throw e;
          }
          await log(dir, "ingest", `${title} (raw/${id})`, by);
          return { id: `raw/${id}` };
        }
        throw new WikiError("too_many_pages", "wiki: too many sources today");
      }),

    patchSection: (userId, input, by) =>
      serial(userId, async () => {
        const dir = await home(userId, "pages");
        validateTarget(input.slug, input.folder);
        const section = wikiLine(input.section, WIKI_LIMITS.title)
          .replace(/^#+\s*/, "")
          .trim();
        if (!section)
          throw new WikiError("bad_name", "wiki: section heading is required");
        const beforeText = await readPlain(
          join(dir, "pages", `${input.slug}.md`),
        );
        if (beforeText === null)
          throw new WikiError("not_found", "wiki: no such page");
        const before = toPage(input.slug, beforeText);
        const action: SectionAction = input.action ?? "replace";
        if (action !== "delete" && input.content === undefined) {
          throw new WikiError(
            "bad_name",
            "wiki: content is required when replacing or appending a section",
          );
        }
        const patched = patchMarkdownSection(before.body, {
          section,
          action,
          ...(input.content !== undefined
            ? { content: wikiBody(input.content) }
            : {}),
        });
        if (action === "delete" && !patched.found)
          throw new WikiError("not_found", "wiki: no such section");
        const nextBody = wikiBody(patched.body);
        if (nextBody.length > WIKI_LIMITS.page)
          throw new WikiError("too_large", "wiki: the page is too long");

        const nextPinned =
          input.pinned === undefined ? before.pinned === true : input.pinned;
        if (nextPinned && before.pinned !== true) {
          const pinnedSlugs = await idx.listPinnedSlugs(userId);
          if (pinnedSlugs.length >= MAX_PINNED_PAGES_STORE) {
            throw new WikiError(
              "too_many_pages",
              `wiki: at most ${MAX_PINNED_PAGES_STORE} pages can be pinned`,
            );
          }
        }

        const saved = await savePage(userId, dir, {
          slug: input.slug,
          title: before.title,
          summary:
            input.summary !== undefined
              ? wikiLine(input.summary, WIKI_LIMITS.summary)
              : before.summary,
          folder:
            input.folder !== undefined ? input.folder : (before.folder ?? ""),
          sources:
            input.sources !== undefined
              ? [...before.sources, ...input.sources]
              : before.sources,
          body: nextBody,
          pinned: nextPinned,
        });
        await log(
          dir,
          "patch",
          `${before.title} (${input.slug}) [${action} ## ${patched.heading}]`,
          by,
        );
        return {
          slug: input.slug,
          section: patched.heading,
          action,
          createdSection: patched.createdSection,
          page: saved,
        };
      }),

    search: async (userId, query, opts) => {
      await home(userId);
      return idx.search(userId, query, opts);
    },

    backlinks: async (userId, slug, opts) => {
      await home(userId);
      return idx.backlinks(userId, slug, opts);
    },

    renderCompactIndex: async (userId, opts) => {
      await home(userId);
      return renderGroupedIndex(await idx.listIndexRows(userId), {
        scope: opts?.scope ?? "all",
        folderFilter: opts?.folder,
        includeSummaries: opts?.includeSummaries === true,
      });
    },

    list: async (userId) => {
      await home(userId);
      return idx.listMeta(userId);
    },
  };
}

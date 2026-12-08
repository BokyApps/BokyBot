/**
 * The knowledge wiki (OB-21, Sarel 2026-11-03: "built-in knowledge wiki. Karpathy style").
 * After Andrej Karpathy's "LLM wiki" pattern: the user's bots keep a folder of markdown pages
 * that grows as they learn, instead of re-deriving the same answers from raw documents on
 * every question. One folder per user, Obsidian-compatible:
 *
 *   <data>/wiki/<userId>/
 *     SCHEMA.md      how this wiki is organised; the bots read it before they change anything
 *     index.md       every page with its one-line summary, rewritten by the Hub after a change
 *     log.md         what changed when, appended by the Hub (`## [2026-11-04] write | …`)
 *     pages/<slug>.md  the pages, flat, `[[slug]]` links between them, a small frontmatter
 *                      on top; OB-54's `folder` label files one, it is never a directory
 *     raw/<id>.md      the sources a bot ingested, written once and never changed
 *
 * The Hub, not the model, keeps the index and the log, so they are always right and a bot
 * spends no turns on bookkeeping.
 *
 * - **Names are slugs**: lowercase letters, digits and dashes, so a page name can't climb out
 *   of the folder or name a file it shouldn't. The user id is the folder (INV-04) and comes
 *   from the authenticated run, never from the model.
 * - **Everything in it is untrusted text** when it's read back (`tools.ts` taints the run):
 *   a page can hold what a bot copied off the web, so it is fenced like any tool output.
 * - **Bounded**: a page, a source, the page count and every answer have a cap.
 * - **One change at a time per user**, so two runs writing at once can't lose an index line.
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
import { join } from "node:path";
import {
  type MemoryRevision,
  WIKI_PLATFORM_FOLDER,
  WikiFolder,
} from "@bokybot/protocol";
import { stripInvisible } from "../../tools/types.ts";
import {
  createWikiIndex,
  type WikiBacklink,
  type WikiSearchOptions,
} from "./index-db.ts";
import { patchMarkdownSection, type SectionAction } from "./sections.ts";

export const WIKI_LIMITS = {
  /** Characters in one page's body. */
  page: 32_000,
  title: 120,
  summary: 200,
  /** Pages per user. */
  pages: 2_000,
  /** Characters in one ingested source. */
  raw: 200_000,
  /** Sources a page may cite. */
  sources: 20,
  /** Hits a search returns. */
  hits: 10,
  /** Lines of the log a read returns, newest last. */
  logLines: 200,
} as const;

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
/** OB-64: whether a page may cite `source`, by the store's own rule. */
export const isWikiSource = (source: string) => RAW_ID.test(source);
const USER = /^[A-Za-z0-9_-]{1,64}$/;
/** Names the Hub keeps itself. A bot writes pages only. */
const RESERVED = new Set(["index", "log", "schema"]);

/**
 * OB-51: the Hub's own read-only pages about BokyBot. They share the user's wiki so every
 * bot's `wiki_search` finds them, but the Hub writes them and a bot never can: a page whose
 * slug starts with this prefix is reserved, and a user page can never shadow one.
 */
export const PLATFORM_PREFIX = "bokybot-";

/** Where the platform pages ship, beside this module (same pattern as the Hub's other assets). */
export const PLATFORM_DIR = new URL("./platform/", import.meta.url);

/** A title's slug: lowercase words joined by dashes, at most 80 characters. */
export function slugify(text: string): string {
  return stripInvisible(text)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");
}

export const isSlug = (name: string) => SLUG.test(name);

/** One line of text, invisible characters gone, at most `max` characters. */
export function wikiLine(text: string, max: number) {
  return stripInvisible(text).replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * OB-64: markdown text as the wiki stores it: hidden characters gone and line endings made
 * plain. Staged writes use this too, so what the user reviews is exactly what will land.
 */
export function wikiBody(text: string) {
  return stripInvisible(text.replace(/\r\n?/g, "\n"));
}

/**
 * OB-64: why a page may not be written or deleted under `slug`, or null. Shared with the
 * staging path, so a change that could never be approved is refused before it waits.
 */
export function pageNameProblem(slug: string): WikiError | null {
  if (!isSlug(slug))
    return new WikiError(
      "bad_name",
      "wiki: a page name is lowercase letters, digits and dashes",
    );
  // OB-51: the BokyBot pages are the Hub's. Refuse the whole namespace, not only the
  // names that exist today, so a page can't be parked there and shadow a later one.
  if (slug.startsWith(PLATFORM_PREFIX))
    return new WikiError("reserved", "wiki: BokyBot's own pages are read-only");
  if (RESERVED.has(slug))
    return new WikiError(
      "reserved",
      "wiki: index, log and schema are kept by BokyBot",
    );
  return null;
}

/**
 * OB-54: the folder label on a page, or `""` for the top level. A missing or malformed
 * value reads as the top level, never an error: a page is still worth showing when its
 * frontmatter was hand-edited wrong.
 */
function readFolder(value: unknown): string {
  if (typeof value !== "string") return "";
  return WikiFolder.safeParse(value).success ? value : "";
}

/** OB-54: the first name of a folder, compared case-insensitively against `BokyBot`. */
const firstFolderName = (folder: string) =>
  (folder.split("/")[0] ?? "").toLowerCase();

const isPlatformFolder = (folder: string) =>
  firstFolderName(folder) === WIKI_PLATFORM_FOLDER.toLowerCase();

/**
 * OB-54: why a folder may not be used, or null when it may. The message names the rule and
 * never the value, which can be anything the user typed. OB-64: the staging path checks it
 * too, so a change that could never be approved is refused before it waits.
 */
export function wikiFolderProblem(folder: string): WikiError | null {
  if (!WikiFolder.safeParse(folder).success)
    return new WikiError(
      "bad_name",
      "wiki: a folder is at most four names deep, each 1-40 characters, joined by single slashes",
    );
  if (isPlatformFolder(folder))
    return new WikiError(
      "reserved",
      "wiki: that folder is reserved for the Hub's own pages",
    );
  return null;
}

/** OB-54: the distinct `[[slug]]` links in a page, in first-seen order, at most 100. */
function pageLinks(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]/g)) {
    const slug = match[1] ?? "";
    if (!isSlug(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
    if (out.length >= 100) break;
  }
  return out;
}

/**
 * OB-54: the revision a page was read at, checked again on save and delete. It covers the
 * text the reader saw, so a page moved or rewritten by someone else is refused (Conflict).
 */
export function wikiRevision(page: {
  title: string;
  summary: string;
  body: string;
  folder?: string | undefined;
}): MemoryRevision {
  // OB-54 (Sol, #465): the folder is part of what the reader saw, so a move by someone else
  // makes an older revision stale. A top-level page hashes as it did before folders, so a
  // revision read before this change still matches.
  const seen = page.folder
    ? [page.title, page.summary, page.body, page.folder]
    : [page.title, page.summary, page.body];
  const hash = createHash("sha256").update(JSON.stringify(seen)).digest("hex");
  return `sha256:${hash}` as MemoryRevision;
}

export interface WikiPageMeta {
  slug: string;
  title: string;
  summary: string;
  /** The day it last changed, `YYYY-MM-DD`. */
  updated: string;
  sources: string[];
  /**
   * OB-54: the folder the page is filed in, names joined by `/`; absent is the top level.
   * It is a label in the page's frontmatter, so moving a page never changes its slug.
   */
  folder?: string;
  /** OB-54: the distinct `[[slug]]` links in its body, in first-seen order. */
  links: string[];
  /** OB-51: one of the Hub's own BokyBot pages: read-only and trusted. */
  platform?: true;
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

- Slugs: \`a-z0-9-\` (max 80), one page per subject. \`index\`, \`log\`, \`schema\`, \`bokybot-*\` are reserved.
- Folders: \`People\`, \`Projects\`, \`Places\`, \`Systems\`, \`How-to\`, \`Reference\`, \`Journal\` (Title Case, max 4 deep; \`BokyBot\` reserved).
- Sections by kind: person (Summary, Relationship, Notes); place (Summary, Where, Notes); device (Summary, Access, Notes); system (Summary, Reach it, Services, Go there for); project (Summary, State, Decisions); topic (Summary, Facts, Open questions); how-to (When, Steps, Verify); decision (Decision, Why, Date); incident (What happened, Cause, Fix, Date).
- Updates: prefer \`wiki_write\` section patches (\`section\`, \`sectionAction\`: replace|append|delete) over full rewrites. Use \`[[slug]]\` links, \`YYYY-MM-DD\` dates, \`sources: ["raw/<id>"]\`, and NEVER write passwords/keys/secrets (use Secret Vault).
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

## Housekeeping

- \`index.md\` and \`log.md\` are kept by the Hub: the index lists every page with its summary,
  and the log records what changed and when. Don't edit them.
- The Hub's \`bokybot-*\` pages describe BokyBot itself. They are read-only and trusted; use
  them to answer questions about the platform, and put what you learn about the user or
  their work in ordinary pages.
- Now and then check for contradictions, stale claims, pages nothing links to and links to
  pages that don't exist; fix or merge them as you go.
`;

/**
 * OB-51: the default guides this Hub shipped before the current one. A SCHEMA.md is the
 * Hub's to upgrade only while it is still byte-for-byte one of these; a customized guide is
 * the user's and is never overwritten (Sol's review of #455).
 */
export const PREVIOUS_DEFAULT_SCHEMAS: readonly string[] = [
  `# Schema

How this wiki is kept. The bots read this before they change anything; edit it to change how
they work.

## Pages

- One page per topic: a person, a place, a project, a device, a decision, a recipe, a concept.
- The first line under the frontmatter is a \`# Title\`; then the facts, short and dated where
  they can go stale ("as of 2026-11").
- Link related pages with \`[[page-name]]\`. Prefer updating an existing page to starting a new one.
- When a new source contradicts a page, keep both claims, say which source says what, and
  note the conflict under \`## Open questions\`.
- Cite where a fact came from: an ingested source as \`[[raw/<id>]]\`, or "the user said, <date>".

## Sources

- \`raw/\` holds the sources exactly as they were ingested. They are never edited.
- Ingesting a source means: read it, then update every page it touches (often several) and
  start a page only for a topic that has none.

## Housekeeping

- \`index.md\` and \`log.md\` are kept by BokyBot. Don't edit them.
- Now and then the wiki is checked for contradictions, stale claims, pages nothing links to
  and links to pages that don't exist.
`,
  `# Wiki guide

How this wiki is kept. The Hub keeps this file, and every bot reads it (\`wiki_read schema\`)
before it changes anything. Follow it so pages stay consistent and easy to find.

## Frontmatter

Every page starts with frontmatter, then a \`# Title\` line, then the body:

\`\`\`
---
title: "Home network"
summary: "The router, the server and who has which address"
updated: "2026-11-11"
sources: []
---
# Home network
\`\`\`

- \`title\`, \`summary\`, \`updated\` and \`sources\` are required. \`summary\` is one line for the
  index, at most 200 characters.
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

## Page kinds and sections

Use the nearest kind. These are the required sections; add any others the subject needs.

| Kind | Use for | Required sections |
|---|---|---|
| person | someone the user knows | \`# Name\`, \`## Summary\`, \`## Relationship\`, \`## Notes\` |
| place | a home, room, site or network | \`# Name\`, \`## Summary\`, \`## Where\`, \`## Notes\` |
| device | a computer, phone, server or appliance | \`# Name\`, \`## Summary\`, \`## Access\`, \`## Notes\` |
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
- Never store passwords, API keys, private keys, tokens, recovery codes or other secrets in
  a page or a source. If a source contains one, leave it out and tell the user.

## Creating and updating

- Before answering from memory or making a page, run \`wiki_search\`; read \`index\` when you
  need the whole map.
- Update an existing page instead of making a near-duplicate. Rewrite the page as a whole:
  keep what is still true, fix what changed, and remove what is stale. Do not append a new
  diary entry to the bottom of an old page; the Hub keeps the page's \`updated\` date and the
  log for history.
- Create a page when the subject has no page and is worth remembering: a person, place,
  device, project, durable topic, procedure, decision or incident. Do not make a page for a
  passing question, a one-off command or anything already covered.
- To fold in an article or document, keep it first with \`wiki_ingest\`, then update every page
  it touches and cite it in \`sources\`. Don't paste a whole source into a page body.
- After a change, tell the user what you added or corrected, in one line.

## Housekeeping

- \`index.md\` and \`log.md\` are kept by the Hub: the index lists every page with its summary,
  and the log records what changed and when. Don't edit them.
- The Hub's \`bokybot-*\` pages describe BokyBot itself. They are read-only and trusted; use
  them to answer questions about the platform, and put what you learn about the user or
  their work in ordinary pages.
- Now and then check for contradictions, stale claims, pages nothing links to and links to
  pages that don't exist; fix or merge them as you go.
`,
  `# Wiki guide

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
  folders: \`People\`, \`Projects\`, \`Places\`, \`How-to\`, \`Reference\`, \`Journal\`.
- Use Title Case for each name, at most 40 characters, and at most 3 levels deep in practice
  (the Hub allows 4).
- Make a new folder only when a few pages belong in it, and tell the user in one line when
  you file a page somewhere new.
- \`BokyBot\` is reserved for the Hub's read-only pages. No other page may be filed there.

## Page kinds and sections

Use the nearest kind. These are the required sections; add any others the subject needs.

| Kind | Use for | Required sections |
|---|---|---|
| person | someone the user knows | \`# Name\`, \`## Summary\`, \`## Relationship\`, \`## Notes\` |
| place | a home, room, site or network | \`# Name\`, \`## Summary\`, \`## Where\`, \`## Notes\` |
| device | a computer, phone, server or appliance | \`# Name\`, \`## Summary\`, \`## Access\`, \`## Notes\` |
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
- Never store passwords, API keys, private keys, tokens, recovery codes or other secrets in
  a page or a source. If a source contains one, leave it out and tell the user.

## Creating and updating

- Before answering from memory or making a page, run \`wiki_search\`; read \`index\` when you
  need the whole map.
- Update an existing page instead of making a near-duplicate. Rewrite the page as a whole:
  keep what is still true, fix what changed, and remove what is stale. Do not append a new
  diary entry to the bottom of an old page; the Hub keeps the page's \`updated\` date and the
  log for history.
- Create a page when the subject has no page and is worth remembering: a person, place,
  device, project, durable topic, procedure, decision or incident. Do not make a page for a
  passing question, a one-off command or anything already covered.
- To fold in an article or document, keep it first with \`wiki_ingest\`, then update every page
  it touches and cite it in \`sources\`. Don't paste a whole source into a page body.
- After a change, tell the user what you added or corrected, in one line.

## Housekeeping

- \`index.md\` and \`log.md\` are kept by the Hub: the index lists every page with its summary,
  and the log records what changed and when. Don't edit them.
- The Hub's \`bokybot-*\` pages describe BokyBot itself. They are read-only and trusted; use
  them to answer questions about the platform, and put what you learn about the user or
  their work in ordinary pages.
- Now and then check for contradictions, stale claims, pages nothing links to and links to
  pages that don't exist; fix or merge them as you go.`,
];

/** Appended to a customized guide so a bot can still find the Hub's standard one. */
const CUSTOMIZED_SCHEMA_NOTE =
  "\n---\n\nThis guide has been customized on this Hub. The Hub's standard guide is the read-only [[bokybot-wiki-guide]] page.\n";

function frontmatter(meta: Record<string, string | string[]>): string {
  // JSON strings are valid YAML double-quoted scalars, so Obsidian reads these as properties.
  const lines = Object.entries(meta).map(
    ([k, v]) => `${k}: ${JSON.stringify(v)}`,
  );
  return `---\n${lines.join("\n")}\n---\n`;
}

/**
 * OB-54: the page's text with its `folder:` line set (or removed for the top level), and
 * nothing else touched. A move must not drop frontmatter a person or another tool added.
 */
function withFolder(text: string, folder: string): string {
  const row = folder ? `folder: ${JSON.stringify(folder)}` : null;
  if (!text.startsWith("---\n")) {
    return row ? `---\n${row}\n---\n${text}` : text;
  }
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return row ? `---\n${row}\n---\n${text}` : text;
  const rows = text
    .slice(4, end)
    .split("\n")
    .filter((entry) => !/^folder:\s*/.test(entry));
  if (row) rows.push(row);
  return `---\n${rows.join("\n")}\n---\n${text.slice(end + 5)}`;
}

/** The frontmatter keys this wiki writes, and the text after it. Tolerates a page without any. */
function parse(text: string): { meta: Record<string, unknown>; rest: string } {
  if (!text.startsWith("---\n")) return { meta: {}, rest: text };
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return { meta: {}, rest: text };
  const meta: Record<string, unknown> = {};
  for (const row of text.slice(4, end).split("\n")) {
    const m = /^([a-z]+):\s*(.*)$/.exec(row);
    if (!m?.[1]) continue;
    try {
      meta[m[1]] = JSON.parse(m[2] ?? "");
    } catch {
      meta[m[1]] = m[2] ?? "";
    }
  }
  return { meta, rest: text.slice(end + 5) };
}

function toPage(slug: string, text: string, platform = false): WikiPage {
  const { meta, rest } = parse(text);
  const heading = /^#\s+(.+)$/m.exec(rest)?.[1];
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  // OB-54: the Hub's own pages live in BokyBot whatever their frontmatter says; a user
  // page that claims the reserved folder reads as top level, as if it had no folder.
  const filed = platform ? WIKI_PLATFORM_FOLDER : readFolder(meta.folder);
  const folder = platform || !isPlatformFolder(filed) ? filed : "";
  return {
    slug,
    title: wikiLine(str(meta.title) || heading || slug, WIKI_LIMITS.title),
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
  };
}

/**
 * OB-51: the Hub's shipped BokyBot pages, read once when the store is made. A file is
 * trusted only when its name is a valid `bokybot-*` slug; anything else in the folder is
 * skipped, so a stray file can neither become a page nor shadow one.
 */
export function loadPlatformPages(dir: URL = PLATFORM_DIR): WikiPage[] {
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
      // A page that can't be read is left out; the rest of the wiki still works.
    }
  }
  return out;
}

/** Writes through a temporary file and a rename, so a reader never sees half a page. */
async function atomicWrite(file: string, text: string) {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, file);
}

/**
 * Reads a file the wiki made, never through a symlink (Sol's review of #400): names are
 * slugs, but a link someone left in the folder must not lead a read elsewhere.
 */
async function readPlain(file: string): Promise<string | null> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Appends to a file the wiki made, never through a symlink. */
async function appendPlain(file: string, text: string) {
  const handle = await open(
    file,
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(text);
  } finally {
    await handle.close();
  }
}

export interface WikiStore {
  /** A page by slug, or `index`, `log`, `schema`, or an ingested `raw/<id>`. */
  read(userId: string, name: string): Promise<WikiDoc>;
  write(
    userId: string,
    page: {
      slug: string;
      title: string;
      summary: string;
      body: string;
      sources?: readonly string[];
      /**
       * OB-54: file the page here; `""` is the top level. Omitted keeps an existing page
       * where it is, and a new page goes to the top level.
       */
      folder?: string;
    },
    by: string,
    /**
     * OB-30: runs inside this user's write queue, on the page as it is right then (null if
     * there is none), before anything is written; it throws to refuse. Its `sources` replace
     * the page's. A check made outside the queue could pass for two saves at once (Sol, #409).
     */
    guard?: (
      current: WikiPage | null,
    ) => { sources?: readonly string[] } | undefined,
  ): Promise<{ slug: string; created: boolean; page: WikiPage }>;
  /**
   * OB-54: delete one page. `base` is the revision it was read at; a page changed since is
   * Conflict and stays. A platform page is refused and a missing one is not found.
   */
  delete(
    userId: string,
    slug: string,
    base: MemoryRevision,
    by?: string,
  ): Promise<{ slug: string }>;
  /**
   * OB-54: refile every page in `from` or below it under `to`, all or none. `from` may not be
   * the top level; `to` may. Answers how many pages moved.
   */
  renameFolder(
    userId: string,
    from: string,
    to: string,
    by?: string,
  ): Promise<number>;
  /** Keeps a source as it is, once; answers its `raw/<id>`. */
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
  /** Test hook: a different platform folder. Defaults to the `platform/` beside this module. */
  platformDir?: URL;
  /** Test hook: how a folder rename writes each page, so a failure part-way can be forced. */
  writePage?: (file: string, text: string) => Promise<void>;
}): WikiStore {
  const writePage = options.writePage ?? atomicWrite;
  const now = options.now ?? Date.now;
  const day = () => new Date(now()).toISOString().slice(0, 10);
  const queues = new Map<string, Promise<unknown>>();
  const platform = new Map(
    loadPlatformPages(options.platformDir).map((p) => [p.slug, p]),
  );

  /** The user's folder, made on first use with its schema. */
  async function home(userId: string) {
    if (!USER.test(userId)) throw new WikiError("bad_name", "wiki: bad user");
    const dir = join(options.dataDir, "wiki", userId);
    await mkdir(join(dir, "pages"), { recursive: true, mode: 0o700 });
    await mkdir(join(dir, "raw"), { recursive: true, mode: 0o700 });
    // Every folder on the way is a real directory, not a link out of the data dir.
    for (const d of [
      join(options.dataDir, "wiki"),
      dir,
      join(dir, "pages"),
      join(dir, "raw"),
    ]) {
      if (!(await lstat(d)).isDirectory())
        throw new WikiError(
          "bad_name",
          "wiki: the folder is not a plain directory",
        );
    }
    // OB-51: the schema is the wiki's guide. A missing one gets the current guide, and so
    // does an unmodified older default, so an existing user gets an improved guide without a
    // migration. A guide the user edited is theirs: it is left exactly as it is (Sol's
    // review of #455), and `read schema` points at the standard copy instead.
    const schema = await readPlain(join(dir, "SCHEMA.md"));
    if (
      schema === null ||
      (schema !== DEFAULT_SCHEMA && PREVIOUS_DEFAULT_SCHEMAS.includes(schema))
    ) {
      await atomicWrite(join(dir, "SCHEMA.md"), DEFAULT_SCHEMA).catch(() => {});
    }
    return dir;
  }

  /** Runs `fn` after every earlier change of this user's has finished. */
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
    return (
      names
        .filter((n) => n.endsWith(".md"))
        .map((n) => n.slice(0, -3))
        // OB-51: a page named like a platform page is never a user page, so it can't shadow
        // one; the Hub's own copy is the only one this wiki shows or searches.
        .filter((n) => isSlug(n) && !n.startsWith(PLATFORM_PREFIX))
        .sort()
    );
  }

  async function pages(dir: string): Promise<WikiPage[]> {
    const out: WikiPage[] = [];
    for (const slug of await slugs(dir)) {
      const text = await readPlain(join(dir, "pages", `${slug}.md`));
      if (text !== null) out.push(toPage(slug, text));
    }
    return out;
  }

  async function fingerprint(dir: string): Promise<string> {
    const out: string[] = [];
    for (const slug of await slugs(dir)) {
      try {
        const st = await lstat(join(dir, "pages", `${slug}.md`));
        if (!st.isFile()) continue;
        out.push(`${slug}:${st.size}:${st.mtimeMs}:${st.ino}`);
      } catch {
        // Ignore vanished or unreadable entries.
      }
    }
    return out.join("\n");
  }

  const idx = createWikiIndex({
    platformPages: [...platform.values()],
    platformPrefix: PLATFORM_PREFIX,
    maxHits: WIKI_LIMITS.hits,
    getFingerprint: async (userId) => fingerprint(await home(userId)),
    loadUserPages: async (userId) => {
      const dir = await home(userId);
      const [fp, loaded] = await Promise.all([fingerprint(dir), pages(dir)]);
      return { fingerprint: fp, pages: loaded };
    },
  });

  /**
   * OB-54: the index is grouped like the vault the UI shows: top-level pages first, then a
   * heading per folder in sorted order, with the Hub's own BokyBot pages last.
   */
  async function reindex(dir: string) {
    const row = (p: WikiPageMeta) =>
      `- [[${p.slug}]] ${p.title}${p.summary ? ` — ${p.summary}` : ""}`;
    const byTitle = (a: WikiPageMeta, b: WikiPageMeta) =>
      a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug);
    const groups = new Map<string, WikiPageMeta[]>();
    for (const page of await pages(dir)) {
      const folder = page.folder ?? "";
      const group = groups.get(folder) ?? [];
      group.push(page);
      groups.set(folder, group);
    }
    const lines: string[] = [];
    const root = (groups.get("") ?? []).sort(byTitle);
    if (root.length) lines.push(...root.map(row));
    else if (groups.size === 0) lines.push("(No pages yet.)");
    for (const folder of [...groups.keys()]
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b))) {
      const group = (groups.get(folder) ?? []).sort(byTitle);
      lines.push("", `## ${folder}`, "", ...group.map(row));
    }
    const own = [...platform.values()].sort(byTitle);
    if (own.length)
      lines.push(
        "",
        `## ${WIKI_PLATFORM_FOLDER} (read-only)`,
        "",
        ...own.map(row),
      );
    await atomicWrite(
      join(dir, "index.md"),
      [
        "# Index",
        "",
        "<!-- Kept by BokyBot: rewritten after every change. -->",
        "",
        ...lines,
        "",
      ].join("\n"),
    );
  }

  const log = (dir: string, what: string, title: string, by: string) =>
    appendPlain(
      join(dir, "log.md"),
      `## [${day()}] ${what} | ${wikiLine(title, WIKI_LIMITS.title)} | by ${wikiLine(by, 40) || "a bot"}\n`,
    );

  return {
    async read(userId, name) {
      const dir = await home(userId);
      const key = name.trim();
      const lower = key.toLowerCase();
      if (lower === "index" || lower === "log" || lower === "schema") {
        const file = { index: "index.md", log: "log.md", schema: "SCHEMA.md" }[
          lower
        ];
        // The index is rebuilt from the pages on every read, so it is never stale, whatever
        // interleaved before.
        if (lower === "index") await reindex(dir);
        let text = (await readPlain(join(dir, file))) ?? "";
        if (lower === "log")
          text = text
            .split("\n")
            .slice(-WIKI_LIMITS.logLines - 1)
            .join("\n");
        // A missing file (the write above could not land) still answers the current guide.
        if (lower === "schema") {
          if (text === "") text = DEFAULT_SCHEMA;
          else if (text !== DEFAULT_SCHEMA)
            text = `${text.trimEnd()}${CUSTOMIZED_SCHEMA_NOTE}`;
        }
        return { kind: lower, name: lower, text };
      }
      const own = platform.get(key);
      if (own) return { kind: "page", page: own };
      // A `bokybot-*` name that isn't a shipped page is still never read from the user's
      // folder: the platform namespace is the Hub's alone.
      if (key.startsWith(PLATFORM_PREFIX))
        throw new WikiError("not_found", "wiki: no such page");
      const raw = RAW_ID.exec(key);
      if (raw?.[1]) {
        const text = await readPlain(join(dir, "raw", `${raw[1]}.md`));
        if (text === null)
          throw new WikiError("not_found", "wiki: no such source");
        return { kind: "raw", name: key, text };
      }
      if (!isSlug(key))
        throw new WikiError(
          "bad_name",
          "wiki: a page name is lowercase letters, digits and dashes",
        );
      const text = await readPlain(join(dir, "pages", `${key}.md`));
      if (text === null) throw new WikiError("not_found", "wiki: no such page");
      return { kind: "page", page: toPage(key, text) };
    },

    write(userId, page, by, guard) {
      return serial(userId, async () => {
        const dir = await home(userId);
        const nameProblem = pageNameProblem(page.slug);
        if (nameProblem) throw nameProblem;
        // OB-54: refuse a bad folder before touching anything, so a failed save stores
        // nothing. An omitted folder is resolved against the page as it is right now.
        if (page.folder !== undefined) {
          const problem = wikiFolderProblem(page.folder);
          if (problem) throw problem;
        }
        const text = wikiBody(page.body);
        if (text.length > WIKI_LIMITS.page)
          throw new WikiError("too_large", "wiki: the page is too long");
        const file = join(dir, "pages", `${page.slug}.md`);
        const beforeText = await readPlain(file);
        const before =
          beforeText === null ? null : toPage(page.slug, beforeText);
        const created = before === null;
        let sources = page.sources ?? [];
        if (guard) {
          const kept = guard(before);
          if (kept?.sources) sources = kept.sources;
        }
        if (created && (await slugs(dir)).length >= WIKI_LIMITS.pages)
          throw new WikiError("too_many_pages", "wiki: the wiki is full");
        const folder =
          page.folder === undefined ? (before?.folder ?? "") : page.folder;
        const moved = !created && (before?.folder ?? "") !== folder;
        const title = wikiLine(page.title, WIKI_LIMITS.title) || page.slug;
        await atomicWrite(
          file,
          frontmatter({
            title,
            summary: wikiLine(page.summary, WIKI_LIMITS.summary),
            ...(folder ? { folder } : {}),
            updated: day(),
            sources: [...new Set(sources.filter(isWikiSource))].slice(
              0,
              WIKI_LIMITS.sources,
            ),
          }) + (text.endsWith("\n") ? text : `${text}\n`),
        );
        await reindex(dir);
        idx.invalidate(userId);
        await log(
          dir,
          created ? "create" : moved ? "move" : "update",
          `${title} (${page.slug})`,
          by,
        );
        const saved = await readPlain(file);
        return {
          slug: page.slug,
          created,
          page: toPage(page.slug, saved ?? ""),
        };
      });
    },

    delete(userId, slug, base, by = "a bot") {
      return serial(userId, async () => {
        const dir = await home(userId);
        // OB-51/OB-54: the Hub's pages and its own index, log and schema are never deletable.
        const nameProblem = pageNameProblem(slug);
        if (nameProblem) throw nameProblem;
        const file = join(dir, "pages", `${slug}.md`);
        const text = await readPlain(file);
        if (text === null)
          throw new WikiError("not_found", "wiki: no such page");
        const page = toPage(slug, text);
        // OB-54: a page changed since it was read is not deleted: the reader would lose an
        // edit they never saw, so the conflict is answered and the page stays.
        if (wikiRevision(page) !== base)
          throw new WikiError(
            "conflict",
            "wiki: the page changed since it was read",
          );
        await unlink(file);
        await reindex(dir);
        idx.invalidate(userId);
        await log(dir, "delete", `${page.title} (${slug})`, by);
        return { slug };
      });
    },

    renameFolder(userId, from, to, by = "a bot") {
      return serial(userId, async () => {
        const dir = await home(userId);
        if (!from)
          throw new WikiError("bad_name", "wiki: a folder name is required");
        const fromProblem = wikiFolderProblem(from);
        if (fromProblem) throw fromProblem;
        const toProblem = wikiFolderProblem(to);
        if (toProblem) throw toProblem;
        if (from === to) return 0;
        // OB-54: work out every new folder and validate all of them before writing one, so
        // an all-or-none rename that would go too deep changes nothing at all.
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
        // OB-54 (Sol, #465): all or none even when the disk fails part-way: a page already
        // refiled is put back as it was before the error is answered, so the wiki is never
        // left half moved with an index that doesn't match it.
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
          for (const move of done)
            await atomicWrite(
              join(dir, "pages", `${move.slug}.md`),
              move.text,
            ).catch(() => {});
          await reindex(dir).catch(() => {});
          idx.invalidate(userId);
          throw e;
        }
        await reindex(dir);
        idx.invalidate(userId);
        await log(
          dir,
          "move",
          `${from} → ${to || "the top level"} (${moves.length} pages)`,
          by,
        );
        return moves.length;
      });
    },

    ingest(userId, source, by) {
      return serial(userId, async () => {
        const dir = await home(userId);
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
            // `wx`: a source is written once and never replaced.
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
      });
    },

    patchSection(userId, input, by) {
      return serial(userId, async () => {
        const dir = await home(userId);
        const nameProblem = pageNameProblem(input.slug);
        if (nameProblem) throw nameProblem;
        const sectionName = wikiLine(input.section, WIKI_LIMITS.title)
          .replace(/^#+\s*/, "")
          .trim();
        if (!sectionName)
          throw new WikiError("bad_name", "wiki: section heading is required");
        if (input.folder !== undefined) {
          const problem = wikiFolderProblem(input.folder);
          if (problem) throw problem;
        }
        const file = join(dir, "pages", `${input.slug}.md`);
        const beforeText = await readPlain(file);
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
          section: sectionName,
          action,
          ...(input.content !== undefined
            ? { content: wikiBody(input.content) }
            : {}),
        });
        if (action === "delete" && !patched.found) {
          throw new WikiError("not_found", "wiki: no such section");
        }
        const nextBody = wikiBody(patched.body);
        if (nextBody.length > WIKI_LIMITS.page) {
          throw new WikiError("too_large", "wiki: the page is too long");
        }
        const title = before.title;
        const summary =
          input.summary !== undefined
            ? wikiLine(input.summary, WIKI_LIMITS.summary)
            : before.summary;
        const folder =
          input.folder !== undefined ? input.folder : (before.folder ?? "");
        const sources =
          input.sources !== undefined
            ? [
                ...new Set(
                  [...before.sources, ...input.sources].filter(isWikiSource),
                ),
              ].slice(0, WIKI_LIMITS.sources)
            : before.sources;

        await atomicWrite(
          file,
          frontmatter({
            title,
            summary,
            ...(folder ? { folder } : {}),
            updated: day(),
            sources: [...sources],
          }) +
            (nextBody === "" || nextBody.endsWith("\n")
              ? nextBody
              : `${nextBody}\n`),
        );
        await reindex(dir);
        idx.invalidate(userId);
        await log(
          dir,
          "patch",
          `${title} (${input.slug}) [${action} ## ${patched.heading}]`,
          by,
        );
        const saved = await readPlain(file);
        return {
          slug: input.slug,
          section: patched.heading,
          action,
          createdSection: patched.createdSection,
          page: toPage(input.slug, saved ?? ""),
        };
      });
    },

    async search(userId, query, opts) {
      await home(userId);
      return idx.search(userId, query, opts);
    },

    async backlinks(userId, slug, opts) {
      await home(userId);
      return idx.backlinks(userId, slug, opts);
    },

    async renderCompactIndex(userId, opts) {
      const dir = await home(userId);
      const scope = opts?.scope ?? "all";
      const folderFilter = (opts?.folder ?? "").trim().replace(/\/+$/, "");
      const folderFilterLower = folderFilter.toLowerCase();
      const includeSummaries = opts?.includeSummaries === true;
      const matchesFolder = (f: string) => {
        if (!folderFilterLower) return true;
        const fl = f.toLowerCase();
        return (
          fl === folderFilterLower || fl.startsWith(`${folderFilterLower}/`)
        );
      };
      const row = (p: WikiPageMeta) =>
        `- [[${p.slug}]] ${p.title}${includeSummaries && p.summary ? ` — ${p.summary}` : ""}`;
      const byTitle = (a: WikiPageMeta, b: WikiPageMeta) =>
        a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug);

      const lines: string[] = [];
      if (scope !== "platform") {
        const groups = new Map<string, WikiPageMeta[]>();
        for (const page of await pages(dir)) {
          const folder = page.folder ?? "";
          if (!matchesFolder(folder)) continue;
          const group = groups.get(folder) ?? [];
          group.push(page);
          groups.set(folder, group);
        }
        const root = (groups.get("") ?? []).sort(byTitle);
        if (root.length) lines.push(...root.map(row));
        else if (groups.size === 0 && scope === "user") {
          lines.push("(No matching user pages.)");
        }
        for (const folder of [...groups.keys()]
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b))) {
          const group = (groups.get(folder) ?? []).sort(byTitle);
          lines.push("", `## ${folder}`, "", ...group.map(row));
        }
      }

      if (
        scope !== "user" &&
        (!folderFilterLower || matchesFolder(WIKI_PLATFORM_FOLDER))
      ) {
        const own = [...platform.values()].sort(byTitle);
        if (own.length) {
          lines.push(
            "",
            `## ${WIKI_PLATFORM_FOLDER} (read-only)`,
            "",
            ...own.map(row),
          );
        }
      }

      if (lines.length === 0) lines.push("(No pages match.)");
      while (lines[0] === "") lines.shift();

      const filterParts: string[] = [];
      if (scope !== "all") filterParts.push(`scope: ${scope}`);
      if (folderFilter) filterParts.push(`folder: ${folderFilter}`);
      const heading = filterParts.length
        ? `# Index (${filterParts.join(", ")})`
        : "# Index";

      const out = [heading, "", ...lines];
      if (!includeSummaries) {
        out.push(
          "",
          'Use wiki_search for keywords, or wiki_read({ page: "index", mode: "full" }) for summaries.',
        );
      }
      out.push("");
      return out.join("\n");
    },

    async list(userId) {
      const dir = await home(userId);
      return [...(await pages(dir)), ...platform.values()]
        .sort(
          (a, b) =>
            a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug),
        )
        .map(({ body: _, ...meta }) => meta);
    },
  };
}

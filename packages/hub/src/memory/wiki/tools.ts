/**
 * The wiki's bot tools (OB-21): search, read, write, ingest and delete (OB-97). See `store.ts` for the folder.
 *
 * - **Whose wiki**: always the run user's (INV-03, INV-04), and only on their own bot. A bot
 *   shared with someone isn't offered these tools in their runs, the way `memory_search`
 *   refuses: someone else's bot must not read or fill your wiki.
 * - **Reading anything but a platform page taints the run** (`source: "memory"`): a user
 *   page can hold what a bot copied off the web, and the index, log, schema and raw sources
 *   are text the user or a bot wrote, so they come back fenced and a later write or command
 *   in that run is judged (INV-10). The one exception (OB-51) is a `bokybot-*` page served
 *   from the shipped folder: the Hub wrote it, it is read-only, and it adds no taint.
 * - **OB-97 (Sarel 2026-11-27): a bot keeps the wiki without asking.** Writing, ingesting
 *   and deleting are `write`s for the trace and the audit, but `ownWiki` keeps the approval
 *   policy out of them, and nothing is staged for review any more (OB-64's queue only
 *   drains what was already waiting). What still guards a page: only the user's own bots,
 *   the text scan, the credential hold, the read-only `bokybot-*` pages, and the log. Their
 *   output is only a page name, so they don't taint.
 */
import { defineTool, WikiFolder } from "@bokybot/protocol";
import { z } from "zod";
import {
  clipOutput,
  type HubTool,
  type HubToolContext,
  type HubToolResult,
  toolError,
} from "../../tools/types.ts";
import { wikiTextProblem } from "./scan.ts";
import {
  extractOutline,
  parseSections,
  type SectionOutlineEntry,
  selectSections,
} from "./sections.ts";
import {
  COMPACT_SCHEMA,
  DEFAULT_SCHEMA,
  PLATFORM_PREFIX,
  slugify,
  WIKI_LIMITS,
  WikiError,
  type WikiHit,
  type WikiPage,
  type WikiStore,
  wikiBody,
  wikiLine,
  wikiRevision,
} from "./store.ts";

/** Characters a read returns; a longer page says it was cut. */
const READ_CHARS = 40_000;
const AUTO_OUTLINE_THRESHOLD = 3_500;
const AUTO_OUTLINE_INTRO_MAX = 600;
const COMPACT_OUTLINE_THRESHOLD = 1_200;
const LOG_DEFAULT_LINES = 25;

export { wikiTextProblem };

export const wikiSearchDef = defineTool({
  name: "wiki_search",
  description: [
    "Check the user's wiki first (BM25 + Porter stemming across pages and BokyBot docs) before answering from scratch or asking the user.",
    "Optional filters: scope ('all' | 'user' | 'platform'), folder, and limit (default 5, max 10).",
    "Returns ranked page names, folders, matching ## section names, and a short snippet so you can read only the sections you need with wiki_read.",
  ].join(" "),
  params: z.object({
    query: z.string().min(1).max(300),
    scope: z.enum(["all", "user", "platform"]).optional(),
    folder: z.string().max(180).optional(),
    limit: z.number().int().min(1).max(WIKI_LIMITS.hits).optional(),
  }),
  targetable: false,
  risk: "read",
});

export const wikiReadDef = defineTool({
  name: "wiki_read",
  description: [
    'Read one page (`page`), up to 8 pages in one call (`pages`), or "index" / "schema" / "log" / "raw/<id>".',
    "Token-efficient projection: pass `sections` to read only specific ## sections, `fields` ('meta' | 'outline' | 'links' | 'backlinks' | 'body') for selective metadata/TOC/links, or `mode` ('auto' | 'compact' | 'outline' | 'full').",
    'Default mode returns short pages whole, auto-outlines large multi-section pages (>3500 chars), returns a compact grouped "index" (supports `scope` and `folder`), and tails the last 25 "log" entries.',
    'Use `mode: "compact"` on "schema" for a quick reference (~800 chars), or default/"full" for the full guide. Hub bokybot-* pages are trusted and read-only.',
  ].join(" "),
  params: z.object({
    page: z.string().min(1).max(120).optional(),
    pages: z.array(z.string().min(1).max(120)).min(1).max(8).optional(),
    sections: z.array(z.string().min(1).max(120)).min(1).max(12).optional(),
    fields: z
      .array(z.enum(["meta", "outline", "links", "backlinks", "body"]))
      .min(1)
      .max(5)
      .optional(),
    mode: z.enum(["auto", "compact", "outline", "full"]).optional(),
    scope: z.enum(["all", "user", "platform"]).optional(),
    folder: z.string().max(180).optional(),
    maxChars: z.number().int().min(200).max(READ_CHARS).optional(),
  }),
  targetable: false,
  risk: "read",
});

export const wikiWriteDef = defineTool({
  name: "wiki_write",
  description: [
    "Save durable knowledge to the user's wiki: either create/replace a whole page (`title`, `summary`, `content`) or patch one ## section of an existing page (`page`, `section`, `sectionAction`: 'replace' | 'append' | 'delete', `content`).",
    "Prefer section patches when updating an existing page so unchanged sections stay untouched and output tokens stay small.",
    "page: lowercase-with-dashes (omit only on new full-page create to derive from title). folder: optional path like 'Projects/Home server' (omit to keep existing; '' moves to top level). sources: optional raw/<id> citations.",
    "The index and log update themselves; no approval is needed. bokybot-* pages and the BokyBot folder are reserved/read-only.",
  ].join(" "),
  params: z.object({
    page: z.string().min(1).max(80).optional(),
    title: z.string().min(1).max(WIKI_LIMITS.title).optional(),
    summary: z.string().max(WIKI_LIMITS.summary).optional(),
    content: z.string().min(1).max(WIKI_LIMITS.page).optional(),
    section: z.string().min(1).max(WIKI_LIMITS.title).optional(),
    sectionAction: z.enum(["replace", "append", "delete"]).optional(),
    sources: z.array(z.string().max(120)).max(WIKI_LIMITS.sources).optional(),
    folder: z.string().max(500).optional(),
  }),
  targetable: false,
  risk: "write",
});

export const wikiIngestDef = defineTool({
  name: "wiki_ingest",
  description: [
    "Keep a source (an article, notes, a transcript, a document's text) in the user's wiki exactly as given, to build pages from.",
    "Then fold it in: check the guide/index, update every page it touches with wiki_write (citing it in sources), and tell the user what changed.",
  ].join(" "),
  params: z.object({
    title: z.string().min(1).max(WIKI_LIMITS.title),
    content: z.string().min(1).max(WIKI_LIMITS.raw),
    url: z.string().url().max(2000).optional(),
  }),
  targetable: false,
  risk: "write",
});

export const wikiDeleteDef = defineTool({
  name: "wiki_delete",
  description: [
    'Delete one page of the user\'s wiki by its name (e.g. "old-router"), when it is wrong, obsolete or a duplicate.',
    "Fold anything still true into the page that stays first (wiki_write), then delete the other. Links to it in other pages stop working, so fix those too.",
    "The index and log update themselves; no approval is needed. BokyBot's own bokybot-* pages and the index, log and schema cannot be deleted.",
  ].join(" "),
  params: z.object({ page: z.string().min(1).max(80) }),
  targetable: false,
  risk: "write",
});

export const WIKI_TOOLS = [
  "wiki_search",
  "wiki_read",
  "wiki_write",
  "wiki_ingest",
  "wiki_delete",
] as const;

/** Only the user's own bots, in their own runs. */
const offeredTo = (userId: string, bot?: { userId: string }) =>
  !bot || bot.userId === userId;

const notYours = (name: string) =>
  toolError("not_your_bot", `${name}: only your own bots can use your wiki`);

function failed(name: string, e: unknown): HubToolResult {
  if (e instanceof WikiError) return toolError(e.code, e.message);
  return toolError(
    "wiki_unavailable",
    `${name}: the wiki could not be reached`,
  );
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const by = (ctx: HubToolContext) => str(ctx.bot.name) || "a bot";

type ReadMode = "auto" | "compact" | "outline" | "full";
type ReadScope = "all" | "user" | "platform";
type ReadField = "meta" | "outline" | "links" | "backlinks" | "body";

function parseScope(v: unknown): ReadScope | undefined {
  return v === "all" || v === "user" || v === "platform" ? v : undefined;
}

function parseMode(v: unknown): ReadMode {
  return v === "auto" || v === "compact" || v === "outline" || v === "full"
    ? v
    : "auto";
}

function parseStringArray(v: unknown): string[] {
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : [];
}

function formatSearchHit(h: WikiHit, index: number): string {
  const meta: string[] = [];
  if (h.folder) meta.push(h.folder);
  if (h.updated) meta.push(`updated ${h.updated}`);
  const header = `${index + 1}. [[${h.slug}]] ${h.title}${meta.length ? ` [${meta.join(", ")}]` : ""}`;
  const details: string[] = [];
  if (h.matchedSections.length > 0) {
    details.push(`Sections: ${h.matchedSections.join(", ")}`);
  }
  if (h.snippet) {
    details.push(`…${h.snippet}…`);
  }
  return details.length > 0 ? `${header}\n   ${details.join(" | ")}` : header;
}

function pageHeader(page: WikiPage): string {
  return `${page.platform ? "BokyBot page (read-only, trusted)" : "Page"} [[${page.slug}]]${page.folder ? `, folder: ${page.folder}` : ", top level"}${page.updated ? `, updated ${page.updated}` : ""}${page.sources.length ? `, sources: ${page.sources.join(", ")}` : ""}`;
}

function formatOutline(outline: readonly SectionOutlineEntry[]): string {
  return outline
    .map(
      (s) =>
        `- ${s.heading} (${s.chars} chars${s.preview ? `: ${s.preview}` : ""})`,
    )
    .join("\n");
}

function stripPreambleH1(preamble: string): string {
  return preamble
    .split("\n")
    .filter((line, idx) => !(idx === 0 && /^#[ \t]+.+/.test(line)))
    .join("\n")
    .trim();
}

function buildAutoOutlineIntro(body: string): string {
  const parsed = parseSections(body);
  const preamble = parsed.preamble.trim();
  const extraPreamble = stripPreambleH1(preamble);
  const first = parsed.sections[0];
  let intro = preamble;
  if (!extraPreamble && first && first.chars <= AUTO_OUTLINE_INTRO_MAX) {
    intro = [preamble, first.raw].filter(Boolean).join("\n\n");
  }
  if (intro.length > AUTO_OUTLINE_INTRO_MAX) {
    intro = `${intro.slice(0, AUTO_OUTLINE_INTRO_MAX - 1).trimEnd()}…`;
  }
  return intro;
}

export function wikiTools(store: WikiStore): HubTool[] {
  const search: HubTool = {
    def: wikiSearchDef,
    source: "memory",
    offeredTo,
    async run(args, ctx) {
      if (ctx.bot.userId !== ctx.userId) return notYours("wiki_search");
      try {
        const scope = parseScope(args.scope);
        const folder =
          typeof args.folder === "string" && args.folder.trim()
            ? args.folder.trim()
            : undefined;
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(Math.trunc(args.limit), WIKI_LIMITS.hits))
            : 5;
        const hits = await store.search(ctx.userId, str(args.query), {
          scope,
          folder,
          limit,
        });
        if (!hits.length)
          return {
            status: "ok",
            output: "No wiki pages match. wiki_read index lists them all.",
            truncated: false,
          };
        return {
          status: "ok",
          output: hits.map((h, i) => formatSearchHit(h, i)).join("\n"),
          truncated: false,
        };
      } catch (e) {
        return failed("wiki_search", e);
      }
    },
  };

  const read: HubTool = {
    def: wikiReadDef,
    source: "memory",
    // OB-51: only a shipped platform page is Hub-written and taints nothing; every other
    // read (a user page, index, log, schema, raw source) carries the taint in its result.
    taints: false,
    offeredTo,
    async run(args, ctx) {
      if (ctx.bot.userId !== ctx.userId) return notYours("wiki_read");

      const single = str(args.page).trim();
      const batch = parseStringArray(args.pages)
        .map((p) => p.trim())
        .filter(Boolean);
      const targets: string[] = [];
      const seenTargets = new Set<string>();
      for (const candidate of [...(single ? [single] : []), ...batch]) {
        if (seenTargets.has(candidate)) continue;
        seenTargets.add(candidate);
        targets.push(candidate);
        if (targets.length >= 8) break;
      }

      if (targets.length === 0) {
        return toolError("invalid_args", "wiki_read: provide page or pages");
      }

      const isBatch = args.pages !== undefined;
      const mode = parseMode(args.mode);
      const scope = parseScope(args.scope);
      const folder =
        typeof args.folder === "string" && args.folder.trim()
          ? args.folder.trim()
          : undefined;
      const sectionsArg = parseStringArray(args.sections)
        .map((s) => s.trim())
        .filter(Boolean);
      const validFields = new Set<ReadField>([
        "meta",
        "outline",
        "links",
        "backlinks",
        "body",
      ]);
      const fieldsArg = parseStringArray(args.fields).filter(
        (f): f is ReadField => validFields.has(f as ReadField),
      );
      const maxChars =
        typeof args.maxChars === "number" && Number.isFinite(args.maxChars)
          ? Math.max(200, Math.min(Math.trunc(args.maxChars), READ_CHARS))
          : READ_CHARS;

      let trusted = true;
      let succeeded = 0;
      let firstError: unknown;
      const outputs: string[] = [];

      try {
        for (const target of targets) {
          const lower = target.toLowerCase();

          if (lower === "index") {
            trusted = false;
            succeeded++;
            if (mode === "full") {
              const doc = await store.read(ctx.userId, "index");
              outputs.push(
                doc.kind !== "page"
                  ? doc.text || "(index is empty)"
                  : doc.page.body,
              );
            } else {
              outputs.push(
                await store.renderCompactIndex(ctx.userId, { scope, folder }),
              );
            }
            continue;
          }

          if (lower === "schema") {
            trusted = false;
            succeeded++;
            const doc = await store.read(ctx.userId, "schema");
            const fullText = doc.kind !== "page" ? doc.text : doc.page.body;
            if (mode === "compact" || mode === "outline") {
              const customized = fullText !== "" && fullText !== DEFAULT_SCHEMA;
              outputs.push(
                customized
                  ? `${COMPACT_SCHEMA}\nNote: This wiki has a customized SCHEMA.md. Call wiki_read({ page: "schema", mode: "full" }) for the custom rules.\n`
                  : COMPACT_SCHEMA,
              );
            } else {
              outputs.push(fullText || "(schema is empty)");
            }
            continue;
          }

          if (lower === "log") {
            trusted = false;
            succeeded++;
            const doc = await store.read(ctx.userId, "log");
            const fullText = doc.kind !== "page" ? doc.text : doc.page.body;
            if (mode === "full" || !fullText) {
              outputs.push(fullText || "(log is empty)");
            } else {
              const lines = fullText
                .trimEnd()
                .split("\n")
                .filter((line) => line.length > 0);
              if (lines.length <= LOG_DEFAULT_LINES) {
                outputs.push(fullText);
              } else {
                const tail = lines.slice(-LOG_DEFAULT_LINES).join("\n");
                outputs.push(
                  `${tail}\n\n(Showing last ${LOG_DEFAULT_LINES} of ${lines.length} entries. Call wiki_read({ page: "log", mode: "full" }) for more.)`,
                );
              }
            }
            continue;
          }

          let doc: Awaited<ReturnType<WikiStore["read"]>>;
          try {
            doc = await store.read(ctx.userId, target);
          } catch (e) {
            if (isBatch && e instanceof WikiError && e.code === "not_found") {
              trusted = false;
              firstError ??= e;
              outputs.push(`[[${target}]] not found`);
              continue;
            }
            throw e;
          }

          succeeded++;
          if (doc.kind !== "page") {
            trusted = false;
            outputs.push(doc.text || `(${doc.name} is empty)`);
            continue;
          }

          const page = doc.page;
          const isPlatform = page.platform === true;
          if (!isPlatform) trusted = false;

          // INV-10: an untainted platform-page read must never expose user-page names
          // via backlinks or outgoing links. Only allow user backlinks when explicitly
          // requested (`fields` includes "backlinks" with `scope === "all"`), which taints.
          const includeUserBacklinks =
            !isPlatform || (fieldsArg.includes("backlinks") && scope === "all");
          if (includeUserBacklinks) trusted = false;

          const visibleLinks =
            isPlatform && !includeUserBacklinks
              ? page.links.filter((l) => l.startsWith(PLATFORM_PREFIX))
              : page.links;

          const renderSectionsBlock = () => {
            const selected = selectSections(page.body, sectionsArg);
            const parts: string[] = [];
            if (selected.matched.length > 0) {
              parts.push(selected.matched.map((s) => s.raw).join("\n\n"));
            } else {
              parts.push(`No sections matched (${sectionsArg.join(", ")}).`);
            }
            if (selected.unmatched.length > 0) {
              parts.push(
                `Unmatched sections: ${selected.unmatched.join(", ")}`,
              );
              parts.push(
                selected.available.length > 0
                  ? `Available sections:\n${formatOutline(selected.available)}`
                  : "Available sections: (none)",
              );
            }
            return parts.join("\n\n");
          };

          if (fieldsArg.length > 0) {
            const parts: string[] = [];
            if (fieldsArg.includes("meta")) {
              parts.push(pageHeader(page));
              if (page.summary) parts.push(`Summary: ${page.summary}`);
              parts.push(`Length: ${page.body.length} chars`);
            } else {
              parts.push(
                `[[${page.slug}]] ${page.title}${isPlatform ? " (BokyBot, read-only, trusted)" : ""}`,
              );
            }
            if (fieldsArg.includes("outline")) {
              const outline = extractOutline(page.body);
              parts.push(
                outline.length > 0
                  ? `Sections:\n${formatOutline(outline)}`
                  : "Sections: (none)",
              );
            }
            if (fieldsArg.includes("links")) {
              parts.push(
                visibleLinks.length > 0
                  ? `Links: ${visibleLinks.map((l) => `[[${l}]]`).join(", ")}`
                  : "Links: (none)",
              );
            }
            if (fieldsArg.includes("backlinks")) {
              const bl = await store.backlinks(ctx.userId, page.slug, {
                includeUser: includeUserBacklinks,
              });
              parts.push(
                bl.length > 0
                  ? `Backlinks: ${bl.map((b) => `[[${b.slug}]]`).join(", ")}`
                  : "Backlinks: (none)",
              );
            }
            if (fieldsArg.includes("body")) {
              parts.push(
                sectionsArg.length > 0 ? renderSectionsBlock() : page.body,
              );
            }
            outputs.push(parts.join("\n\n"));
            continue;
          }

          if (sectionsArg.length > 0) {
            outputs.push(
              [pageHeader(page), renderSectionsBlock()].join("\n\n"),
            );
            continue;
          }

          if (mode === "outline") {
            const outline = extractOutline(page.body);
            const bl = await store.backlinks(ctx.userId, page.slug, {
              includeUser: includeUserBacklinks,
            });
            const parts = [pageHeader(page)];
            if (page.summary) parts.push(`Summary: ${page.summary}`);
            parts.push(`Length: ${page.body.length} chars`);
            parts.push(
              outline.length > 0
                ? `Sections:\n${formatOutline(outline)}`
                : "Sections: (none)",
            );
            if (visibleLinks.length > 0) {
              parts.push(
                `Links: ${visibleLinks.map((l) => `[[${l}]]`).join(", ")}`,
              );
            }
            if (bl.length > 0) {
              parts.push(
                `Backlinks: ${bl.map((b) => `[[${b.slug}]]`).join(", ")}`,
              );
            }
            outputs.push(parts.join("\n\n"));
            continue;
          }

          if (mode === "full") {
            outputs.push([pageHeader(page), "", page.body].join("\n"));
            continue;
          }

          const parsed = parseSections(page.body);
          const threshold =
            mode === "compact"
              ? COMPACT_OUTLINE_THRESHOLD
              : AUTO_OUTLINE_THRESHOLD;
          if (page.body.length <= threshold || parsed.sections.length < 2) {
            outputs.push([pageHeader(page), "", page.body].join("\n"));
            continue;
          }

          const parts = [pageHeader(page)];
          if (page.summary) parts.push(`Summary: ${page.summary}`);
          const intro = buildAutoOutlineIntro(page.body);
          if (intro) parts.push(intro);
          const outline = parsed.sections.map((s) => ({
            heading: s.heading,
            chars: s.chars,
            lines: s.lines,
            preview: s.preview,
          }));
          parts.push(`Sections:\n${formatOutline(outline)}`);
          if (visibleLinks.length > 0) {
            parts.push(
              `Links: ${visibleLinks.map((l) => `[[${l}]]`).join(", ")}`,
            );
          }
          parts.push(
            `Large page (${page.body.length} chars). Call wiki_read({ page: "${page.slug}", sections: ["..."] }) for specific sections, or mode: "full" for the whole page.`,
          );
          outputs.push(parts.join("\n\n"));
        }

        if (succeeded === 0 && firstError !== undefined) {
          return failed("wiki_read", firstError);
        }

        const text = outputs.join("\n\n---\n\n");
        return {
          status: "ok",
          ...clipOutput(text, maxChars),
          ...(trusted ? {} : { taintSources: ["memory" as const] }),
        };
      } catch (e) {
        return failed("wiki_read", e);
      }
    },
  };

  const write: HubTool = {
    def: wikiWriteDef,
    source: "hub",
    taints: false,
    ownWiki: true,
    offeredTo,
    summarize: (args) => {
      const sec = str(args.section);
      if (sec) {
        const action =
          args.sectionAction === "append" || args.sectionAction === "delete"
            ? args.sectionAction
            : "replace";
        const verb =
          action === "delete"
            ? "Remove"
            : action === "append"
              ? "Append to"
              : "Update";
        return `${verb} section "${sec.slice(0, 60)}" on wiki page "${str(args.page).slice(0, 80)}"`;
      }
      return `Write the wiki page "${str(args.title).slice(0, 80)}"`;
    },
    async run(args, ctx) {
      if (ctx.bot.userId !== ctx.userId) return notYours("wiki_write");

      // OB-59: scan both raw and `wikiBody()`-cleaned versions of every text field so hidden
      // characters cannot split an injection phrase past the scan.
      for (const raw of [
        str(args.title),
        str(args.summary),
        str(args.content),
        str(args.section),
      ]) {
        for (const candidate of [raw, wikiBody(raw)]) {
          const unsafe = wikiTextProblem(candidate);
          if (unsafe !== null)
            return toolError("rejected_unsafe", `wiki_write: ${unsafe}`);
        }
      }

      // OB-54: a bad folder is a tool error that names the field and never echoes the value,
      // which may be anything the model copied from a page.
      const folder = args.folder === undefined ? undefined : str(args.folder);
      if (folder !== undefined && !WikiFolder.safeParse(folder).success)
        return toolError(
          "bad_name",
          "wiki_write: folder: not a valid wiki folder",
        );

      const sources = Array.isArray(args.sources)
        ? args.sources.filter((s): s is string => typeof s === "string")
        : undefined;

      const sectionArg =
        args.section === undefined ? undefined : str(args.section);

      if (sectionArg !== undefined) {
        const slug = str(args.page).trim();
        if (!slug)
          return toolError(
            "invalid_args",
            "wiki_write: page is required when patching a section",
          );
        const action =
          args.sectionAction === undefined
            ? "replace"
            : args.sectionAction === "replace" ||
                args.sectionAction === "append" ||
                args.sectionAction === "delete"
              ? args.sectionAction
              : null;
        if (action === null)
          return toolError(
            "invalid_args",
            "wiki_write: sectionAction must be replace, append, or delete",
          );
        if (action !== "delete" && !str(args.content))
          return toolError(
            "invalid_args",
            "wiki_write: content is required when replacing or appending a section",
          );

        try {
          const out = await store.patchSection(
            ctx.userId,
            {
              slug,
              section: sectionArg,
              action,
              ...(args.content !== undefined
                ? { content: str(args.content) }
                : {}),
              ...(args.summary !== undefined
                ? { summary: str(args.summary) }
                : {}),
              ...(folder !== undefined ? { folder } : {}),
              ...(sources !== undefined ? { sources } : {}),
            },
            by(ctx),
          );
          const verb =
            out.action === "delete"
              ? "Removed"
              : out.createdSection
                ? "Added"
                : out.action === "append"
                  ? "Appended to"
                  : "Updated";
          return {
            status: "ok",
            output: `${verb} section "## ${wikiLine(out.section, WIKI_LIMITS.title)}" on [[${out.slug}]]. The index and log are up to date.`,
            truncated: false,
          };
        } catch (e) {
          return failed("wiki_write", e);
        }
      }

      if (args.sectionAction !== undefined) {
        return toolError(
          "invalid_args",
          "wiki_write: section is required when sectionAction is set",
        );
      }

      const title = str(args.title);
      const content = str(args.content);
      if (!title.trim()) {
        return toolError("invalid_args", "wiki_write: title is required");
      }
      if (args.summary === undefined) {
        return toolError("invalid_args", "wiki_write: summary is required");
      }
      if (!content.trim()) {
        return toolError("invalid_args", "wiki_write: content is required");
      }

      const slug = str(args.page) || slugify(title);
      try {
        const out = await store.write(
          ctx.userId,
          {
            slug,
            title,
            summary: str(args.summary),
            body: content,
            sources: sources ?? [],
            ...(folder !== undefined ? { folder } : {}),
          },
          by(ctx),
        );
        return {
          status: "ok",
          output: `${out.created ? "Created" : "Updated"} [[${out.slug}]]. The index and log are up to date.`,
          truncated: false,
        };
      } catch (e) {
        return failed("wiki_write", e);
      }
    },
  };

  const ingest: HubTool = {
    def: wikiIngestDef,
    source: "hub",
    taints: false,
    ownWiki: true,
    offeredTo,
    summarize: (args) =>
      `Keep "${str(args.title).slice(0, 80)}" as a wiki source`,
    async run(args, ctx) {
      if (ctx.bot.userId !== ctx.userId) return notYours("wiki_ingest");
      try {
        const { id } = await store.ingest(
          ctx.userId,
          {
            title: str(args.title),
            content: str(args.content),
            ...(str(args.url) ? { url: str(args.url) } : {}),
          },
          by(ctx),
        );
        return {
          status: "ok",
          output: `Kept as [[${id}]]; it won't change. Now fold it in: wiki_read schema (mode: "compact") and index, then update each page it touches with wiki_write (sources: ["${id}"]).`,
          truncated: false,
        };
      } catch (e) {
        return failed("wiki_ingest", e);
      }
    },
  };

  const remove: HubTool = {
    def: wikiDeleteDef,
    source: "hub",
    taints: false,
    ownWiki: true,
    offeredTo,
    summarize: (args) =>
      `Delete the wiki page "${str(args.page).slice(0, 80)}"`,
    async run(args, ctx) {
      if (ctx.bot.userId !== ctx.userId) return notYours("wiki_delete");
      const slug = str(args.page);
      try {
        // The bot deletes what is there now: the revision it is read at here is the one
        // `delete` checks again under the store's lock, so a page another writer changed in
        // between is a conflict and stays (OB-54).
        const doc = await store.read(ctx.userId, slug);
        if (doc.kind !== "page")
          return toolError(
            "reserved",
            "wiki_delete: index, log, schema and sources are kept by BokyBot",
          );
        if (doc.page.platform === true)
          return toolError(
            "reserved",
            "wiki_delete: BokyBot's own pages are read-only",
          );
        const out = await store.delete(
          ctx.userId,
          doc.page.slug,
          wikiRevision(doc.page),
          by(ctx),
        );
        return {
          status: "ok",
          output: `Deleted [[${out.slug}]]. The index and log are up to date.`,
          truncated: false,
        };
      } catch (e) {
        return failed("wiki_delete", e);
      }
    },
  };

  return [search, read, write, ingest, remove];
}

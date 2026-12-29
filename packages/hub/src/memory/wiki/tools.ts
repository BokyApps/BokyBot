/**
 * Wiki bot tools (OB-21): search, read, write, ingest, and delete.
 * Scoped to the run user's own bots (INV-03/04); non-platform reads taint the run (INV-10).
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
  type WikiPage,
  type WikiStore,
  wikiBody,
  wikiLine,
  wikiRevision,
} from "./store.ts";

const READ_CHARS = 40_000;
const AUTO_OUTLINE_THRESHOLD = 3_500;
const AUTO_OUTLINE_INTRO_MAX = 600;
const COMPACT_OUTLINE_THRESHOLD = 1_200;
const LOG_DEFAULT_LINES = 25;

export { wikiTextProblem };

export function assertPinnedMutationAllowed(
  outsideTainted: boolean,
  existingPinned: boolean,
  nextPinned: boolean | undefined,
  toolName: "wiki_write" | "wiki_delete" = "wiki_write",
): HubToolResult | null {
  if (!outsideTainted) return null;
  if (existingPinned || nextPinned === true) {
    return toolError(
      "rejected_unsafe",
      toolName === "wiki_delete"
        ? "wiki_delete: deleting a pinned page is not allowed during a tainted run; use the Wiki screen instead"
        : "wiki_write: pinning or modifying a pinned page is not allowed during a tainted run; use the Wiki screen instead",
    );
  }
  return null;
}

export const wikiSearchDef = defineTool({
  name: "wiki_search",
  description:
    "Check the user's wiki first (BM25 + Porter stemming across pages and BokyBot docs) before answering from scratch or asking the user. Optional filters: scope ('all' | 'user' | 'platform'), folder, and limit (default 5, max 10). Returns ranked page names, folders, matching ## section names, and a short snippet so you can read only the sections you need with wiki_read.",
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
  description:
    "Read one page (`page`), up to 8 pages in one call (`pages`), or \"index\" / \"schema\" / \"log\" / \"raw/<id>\". Token-efficient projection: pass `sections` to read only specific ## sections, `fields` ('meta' | 'outline' | 'links' | 'backlinks' | 'body') for selective metadata/TOC/links, or `mode` ('auto' | 'compact' | 'outline' | 'full'). Default mode returns short pages whole, auto-outlines large multi-section pages (>3500 chars), returns a compact grouped \"index\" (supports `scope` and `folder`), and tails the last 25 \"log\" entries. Use `mode: \"compact\"` on \"schema\" for a quick reference (~800 chars), or default/\"full\" for the full guide. Hub bokybot-* pages are trusted and read-only.",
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
  description:
    "Save durable knowledge to the user's wiki: create/replace a whole page (`title`, `summary`, `content`), patch one ## section of an existing page (`page`, `section`, `sectionAction`: 'replace' | 'append' | 'delete', `content`), or pin/unpin an existing page (`page`, `pinned`: true | false). Prefer section patches when updating an existing page so unchanged sections stay untouched and output tokens stay small. page: lowercase-with-dashes (omit only on new full-page create to derive from title). folder: optional path like 'Projects/Home server' (omit to keep existing; '' moves to top level). pinned: optional boolean — pin sparingly only for compact, evergreen high-signal pages that should auto-load into bots' hot cache; omit to keep current pin state. sources: optional raw/<id> citations. The index and log update themselves; no approval is needed. bokybot-* pages and the BokyBot folder are reserved/read-only.",
  params: z.object({
    page: z.string().min(1).max(80).optional(),
    title: z.string().min(1).max(WIKI_LIMITS.title).optional(),
    summary: z.string().max(WIKI_LIMITS.summary).optional(),
    content: z.string().min(1).max(WIKI_LIMITS.page).optional(),
    section: z.string().min(1).max(WIKI_LIMITS.title).optional(),
    sectionAction: z.enum(["replace", "append", "delete"]).optional(),
    sources: z.array(z.string().max(120)).max(WIKI_LIMITS.sources).optional(),
    folder: z.string().max(500).optional(),
    pinned: z
      .boolean()
      .describe(
        "Set true to pin this page as an auto-loaded hot cache page, false to unpin; omit to keep current pin state.",
      )
      .optional(),
  }),
  targetable: false,
  risk: "write",
});

export const wikiIngestDef = defineTool({
  name: "wiki_ingest",
  description:
    "Keep a source (an article, notes, a transcript, a document's text) in the user's wiki exactly as given, to build pages from. Then fold it in: check the guide/index, update every page it touches with wiki_write (citing it in sources), and tell the user what changed.",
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
  description:
    "Delete one page of the user's wiki by its name (e.g. \"old-router\"), when it is wrong, obsolete or a duplicate. Fold anything still true into the page that stays first (wiki_write), then delete the other. Links to it in other pages stop working, so fix those too. The index and log update themselves; no approval is needed. BokyBot's own bokybot-* pages and the index, log and schema cannot be deleted.",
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

type ReadMode = "auto" | "compact" | "outline" | "full";
type ReadScope = "all" | "user" | "platform";
type ReadField = "meta" | "outline" | "links" | "backlinks" | "body";
const VALID_FIELDS = new Set<ReadField>([
  "meta",
  "outline",
  "links",
  "backlinks",
  "body",
]);
const offeredTo = (userId: string, bot?: { userId: string }) =>
  !bot || bot.userId === userId;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const by = (ctx: HubToolContext) => str(ctx.bot.name) || "a bot";
const strArray = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const okResult = (output: string): HubToolResult => ({
  status: "ok",
  output,
  truncated: false,
});
const parseEnum = <T extends string>(
  v: unknown,
  allowed: readonly T[],
): T | undefined => (allowed.includes(v as T) ? (v as T) : undefined);

const pageHeader = (p: WikiPage) =>
  `${p.platform ? "BokyBot page (read-only, trusted)" : "Page"} [[${p.slug}]]${p.pinned ? " [pinned]" : ""}${p.folder ? `, folder: ${p.folder}` : ", top level"}${p.updated ? `, updated ${p.updated}` : ""}${p.sources.length ? `, sources: ${p.sources.join(", ")}` : ""}`;

const formatOutline = (outline: readonly SectionOutlineEntry[]) =>
  outline
    .map(
      (s) =>
        `- ${s.heading} (${s.chars} chars${s.preview ? `: ${s.preview}` : ""})`,
    )
    .join("\n");

function buildAutoOutlineIntro(body: string): string {
  const parsed = parseSections(body);
  const preamble = parsed.preamble.trim();
  const extraPreamble = preamble
    .split("\n")
    .filter((line, idx) => !(idx === 0 && /^#[ \t]+.+/.test(line)))
    .join("\n")
    .trim();
  const first = parsed.sections[0];
  const intro =
    !extraPreamble && first && first.chars <= AUTO_OUTLINE_INTRO_MAX
      ? [preamble, first.raw].filter(Boolean).join("\n\n")
      : preamble;
  return intro.length > AUTO_OUTLINE_INTRO_MAX
    ? `${intro.slice(0, AUTO_OUTLINE_INTRO_MAX - 1).trimEnd()}…`
    : intro;
}

export function wikiTools(store: WikiStore): HubTool[] {
  const guarded =
    (
      name: string,
      fn: (
        args: Record<string, unknown>,
        ctx: HubToolContext,
      ) => Promise<HubToolResult>,
    ) =>
    async (
      args: Record<string, unknown>,
      ctx: HubToolContext,
    ): Promise<HubToolResult> => {
      if (ctx.bot.userId !== ctx.userId) {
        return toolError(
          "not_your_bot",
          `${name}: only your own bots can use your wiki`,
        );
      }
      try {
        return await fn(args, ctx);
      } catch (e) {
        return e instanceof WikiError
          ? toolError(e.code, e.message)
          : toolError(
              "wiki_unavailable",
              `${name}: the wiki could not be reached`,
            );
      }
    };

  async function readSpecial(
    userId: string,
    lower: "index" | "schema" | "log",
    mode: ReadMode,
    scope: ReadScope | undefined,
    folder: string | undefined,
  ): Promise<string> {
    if (lower === "index" && mode !== "full") {
      return store.renderCompactIndex(userId, { scope, folder });
    }
    const doc = await store.read(userId, lower);
    const fullText = doc.kind !== "page" ? doc.text : doc.page.body;
    if (lower === "schema" && (mode === "compact" || mode === "outline")) {
      return fullText !== "" && fullText !== DEFAULT_SCHEMA
        ? `${COMPACT_SCHEMA}\nNote: This wiki has a customized SCHEMA.md. Call wiki_read({ page: "schema", mode: "full" }) for the custom rules.\n`
        : COMPACT_SCHEMA;
    }
    if (lower === "log" && mode !== "full" && fullText) {
      const lines = fullText.trimEnd().split("\n").filter(Boolean);
      if (lines.length > LOG_DEFAULT_LINES) {
        return `${lines.slice(-LOG_DEFAULT_LINES).join("\n")}\n\n(Showing last ${LOG_DEFAULT_LINES} of ${lines.length} entries. Call wiki_read({ page: "log", mode: "full" }) for more.)`;
      }
    }
    return fullText || `(${lower} is empty)`;
  }

  async function renderPageRead(
    userId: string,
    page: WikiPage,
    opts: {
      mode: ReadMode;
      sectionsArg: string[];
      fieldsArg: ReadField[];
      includeUserBacklinks: boolean;
      visibleLinks: string[];
    },
  ): Promise<string> {
    const { mode, sectionsArg, fieldsArg, includeUserBacklinks, visibleLinks } =
      opts;
    const renderSections = () => {
      const sel = selectSections(page.body, sectionsArg);
      const parts = [
        sel.matched.length
          ? sel.matched.map((s) => s.raw).join("\n\n")
          : `No sections matched (${sectionsArg.join(", ")}).`,
      ];
      if (sel.unmatched.length) {
        parts.push(
          `Unmatched sections: ${sel.unmatched.join(", ")}`,
          sel.available.length
            ? `Available sections:\n${formatOutline(sel.available)}`
            : "Available sections: (none)",
        );
      }
      return parts.join("\n\n");
    };
    const linkLine = (list: string[]) =>
      list.length ? `Links: ${list.map((l) => `[[${l}]]`).join(", ")}` : "";

    if (fieldsArg.length || mode === "outline") {
      const outline = extractOutline(page.body);
      const wantAll = mode === "outline" && !fieldsArg.length;
      const has = (f: ReadField) => wantAll || fieldsArg.includes(f);
      const parts: string[] = [];
      if (has("meta")) {
        parts.push(pageHeader(page));
        if (page.summary) parts.push(`Summary: ${page.summary}`);
        parts.push(`Length: ${page.body.length} chars`);
      } else {
        parts.push(
          `[[${page.slug}]] ${page.title}${page.pinned ? " [pinned]" : ""}${page.platform ? " (BokyBot, read-only, trusted)" : ""}`,
        );
      }
      if (has("outline")) {
        parts.push(
          outline.length
            ? `Sections:\n${formatOutline(outline)}`
            : "Sections: (none)",
        );
      }
      if (has("links") && (!wantAll || visibleLinks.length)) {
        parts.push(linkLine(visibleLinks) || "Links: (none)");
      }
      if (has("backlinks")) {
        const bl = await store.backlinks(userId, page.slug, {
          includeUser: includeUserBacklinks,
        });
        if (!wantAll || bl.length) {
          parts.push(
            bl.length
              ? `Backlinks: ${bl.map((b) => `[[${b.slug}]]`).join(", ")}`
              : "Backlinks: (none)",
          );
        }
      }
      if (!wantAll && has("body")) {
        parts.push(sectionsArg.length ? renderSections() : page.body);
      }
      return parts.join("\n\n");
    }

    if (sectionsArg.length)
      return [pageHeader(page), renderSections()].join("\n\n");
    if (mode === "full") return [pageHeader(page), "", page.body].join("\n");

    const parsed = parseSections(page.body);
    const threshold =
      mode === "compact" ? COMPACT_OUTLINE_THRESHOLD : AUTO_OUTLINE_THRESHOLD;
    if (page.body.length <= threshold || parsed.sections.length < 2) {
      return [pageHeader(page), "", page.body].join("\n");
    }

    const parts = [pageHeader(page)];
    if (page.summary) parts.push(`Summary: ${page.summary}`);
    const intro = buildAutoOutlineIntro(page.body);
    if (intro) parts.push(intro);
    parts.push(`Sections:\n${formatOutline(parsed.sections)}`);
    if (visibleLinks.length) parts.push(linkLine(visibleLinks));
    parts.push(
      `Large page (${page.body.length} chars). Call wiki_read({ page: "${page.slug}", sections: ["..."] }) for specific sections, or mode: "full" for the whole page.`,
    );
    return parts.join("\n\n");
  }

  return [
    {
      def: wikiSearchDef,
      source: "memory",
      offeredTo,
      run: guarded("wiki_search", async (args, ctx) => {
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(Math.trunc(args.limit), WIKI_LIMITS.hits))
            : 5;
        const hits = await store.search(ctx.userId, str(args.query), {
          scope: parseEnum(args.scope, ["all", "user", "platform"] as const),
          folder: str(args.folder).trim() || undefined,
          limit,
        });
        return okResult(
          hits.length
            ? hits
                .map((h, i) => {
                  const meta = [
                    ...(h.folder ? [h.folder] : []),
                    ...(h.updated ? [`updated ${h.updated}`] : []),
                  ];
                  const header = `${i + 1}. [[${h.slug}]] ${h.title}${h.pinned ? " [pinned]" : ""}${meta.length ? ` [${meta.join(", ")}]` : ""}`;
                  const details = [
                    ...(h.matchedSections.length
                      ? [`Sections: ${h.matchedSections.join(", ")}`]
                      : []),
                    ...(h.snippet ? [`…${h.snippet}…`] : []),
                  ];
                  return details.length
                    ? `${header}\n   ${details.join(" | ")}`
                    : header;
                })
                .join("\n")
            : "No wiki pages match. wiki_read index lists them all.",
        );
      }),
    },
    {
      def: wikiReadDef,
      source: "memory",
      taints: false,
      offeredTo,
      run: guarded("wiki_read", async (args, ctx) => {
        const targets = [
          ...new Set(
            [str(args.page), ...strArray(args.pages)]
              .map((p) => p.trim())
              .filter(Boolean),
          ),
        ].slice(0, 8);
        if (!targets.length) {
          return toolError("invalid_args", "wiki_read: provide page or pages");
        }
        const mode =
          parseEnum(args.mode, [
            "auto",
            "compact",
            "outline",
            "full",
          ] as const) ?? "auto";
        const scope = parseEnum(args.scope, [
          "all",
          "user",
          "platform",
        ] as const);
        const folder = str(args.folder).trim() || undefined;
        const sectionsArg = strArray(args.sections)
          .map((s) => s.trim())
          .filter(Boolean);
        const fieldsArg = strArray(args.fields).filter((f): f is ReadField =>
          VALID_FIELDS.has(f as ReadField),
        );
        const maxChars =
          typeof args.maxChars === "number" && Number.isFinite(args.maxChars)
            ? Math.max(200, Math.min(Math.trunc(args.maxChars), READ_CHARS))
            : READ_CHARS;

        let trusted = true;
        let succeeded = 0;
        let firstError: unknown;
        const outputs: string[] = [];

        for (const target of targets) {
          const lower = target.toLowerCase();
          if (lower === "index" || lower === "schema" || lower === "log") {
            trusted = false;
            succeeded++;
            outputs.push(
              await readSpecial(ctx.userId, lower, mode, scope, folder),
            );
            continue;
          }
          let doc: Awaited<ReturnType<WikiStore["read"]>>;
          try {
            doc = await store.read(ctx.userId, target);
          } catch (e) {
            if (
              args.pages !== undefined &&
              e instanceof WikiError &&
              e.code === "not_found"
            ) {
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
          const { page } = doc;
          const isPlatform = page.platform === true;
          if (!isPlatform) trusted = false;
          const includeUserBacklinks =
            !isPlatform || (fieldsArg.includes("backlinks") && scope === "all");
          if (includeUserBacklinks) trusted = false;
          const visibleLinks =
            isPlatform && !includeUserBacklinks
              ? page.links.filter((l) => l.startsWith(PLATFORM_PREFIX))
              : page.links;
          outputs.push(
            await renderPageRead(ctx.userId, page, {
              mode,
              sectionsArg,
              fieldsArg,
              includeUserBacklinks,
              visibleLinks,
            }),
          );
        }
        if (!succeeded && firstError !== undefined) throw firstError;
        return {
          status: "ok",
          ...clipOutput(outputs.join("\n\n---\n\n"), maxChars),
          ...(trusted ? {} : { taintSources: ["memory" as const] }),
        };
      }),
    },
    {
      def: wikiWriteDef,
      source: "hub",
      taints: false,
      ownWiki: true,
      offeredTo,
      summarize: (args) => {
        const sec = str(args.section);
        if (sec) {
          const verb =
            args.sectionAction === "delete"
              ? "Remove"
              : args.sectionAction === "append"
                ? "Append to"
                : "Update";
          return `${verb} section "${sec.slice(0, 60)}" on wiki page "${str(args.page).slice(0, 80)}"`;
        }
        if (
          typeof args.pinned === "boolean" &&
          args.title === undefined &&
          args.summary === undefined &&
          args.content === undefined
        ) {
          return `${args.pinned ? "Pin" : "Unpin"} wiki page "${str(args.page).slice(0, 80)}"`;
        }
        return `Write the wiki page "${str(args.title).slice(0, 80)}"`;
      },
      run: guarded("wiki_write", async (args, ctx) => {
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
        const folder = args.folder === undefined ? undefined : str(args.folder);
        if (folder !== undefined && !WikiFolder.safeParse(folder).success) {
          return toolError(
            "bad_name",
            "wiki_write: folder: not a valid wiki folder",
          );
        }
        const sources = Array.isArray(args.sources)
          ? strArray(args.sources)
          : undefined;
        const pinned =
          typeof args.pinned === "boolean" ? args.pinned : undefined;
        const sectionArg =
          args.section === undefined ? undefined : str(args.section);
        const outsideTainted = ctx.outsideTaint ?? ctx.tainted;
        const isExistingPinned = async (slug: string): Promise<boolean> => {
          if (!outsideTainted || !slug) return false;
          try {
            const doc = await store.read(ctx.userId, slug);
            return doc.kind === "page" && doc.page.pinned === true;
          } catch {
            return false;
          }
        };

        if (sectionArg !== undefined) {
          const slug = str(args.page).trim();
          if (!slug) {
            return toolError(
              "invalid_args",
              "wiki_write: page is required when patching a section",
            );
          }
          const action =
            args.sectionAction === undefined
              ? "replace"
              : parseEnum(args.sectionAction, [
                  "replace",
                  "append",
                  "delete",
                ] as const);
          if (!action) {
            return toolError(
              "invalid_args",
              "wiki_write: sectionAction must be replace, append, or delete",
            );
          }
          if (action !== "delete" && !str(args.content)) {
            return toolError(
              "invalid_args",
              "wiki_write: content is required when replacing or appending a section",
            );
          }
          const blocked = assertPinnedMutationAllowed(
            outsideTainted,
            await isExistingPinned(slug),
            pinned,
            "wiki_write",
          );
          if (blocked) return blocked;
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
              ...(pinned !== undefined ? { pinned } : {}),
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
          return okResult(
            `${verb} section "## ${wikiLine(out.section, WIKI_LIMITS.title)}" on [[${out.slug}]]. The index and log are up to date.`,
          );
        }

        if (args.sectionAction !== undefined) {
          return toolError(
            "invalid_args",
            "wiki_write: section is required when sectionAction is set",
          );
        }

        if (
          pinned !== undefined &&
          args.title === undefined &&
          args.summary === undefined &&
          args.content === undefined &&
          folder === undefined &&
          sources === undefined
        ) {
          const slug = str(args.page).trim();
          if (!slug) {
            return toolError(
              "invalid_args",
              "wiki_write: page is required when pinning or unpinning",
            );
          }
          const blocked = assertPinnedMutationAllowed(
            outsideTainted,
            await isExistingPinned(slug),
            pinned,
            "wiki_write",
          );
          if (blocked) return blocked;
          const out = await store.setPinned(ctx.userId, slug, pinned, by(ctx));
          return okResult(
            `${out.pinned ? "Pinned" : "Unpinned"} [[${out.slug}]]. ${out.pinned ? "It will auto-load into bots' compact hot cache." : "It will no longer auto-load into context."} The index and log are up to date.`,
          );
        }

        const title = str(args.title);
        const content = str(args.content);
        if (!title.trim())
          return toolError("invalid_args", "wiki_write: title is required");
        if (args.summary === undefined)
          return toolError("invalid_args", "wiki_write: summary is required");
        if (!content.trim())
          return toolError("invalid_args", "wiki_write: content is required");

        const targetSlug = str(args.page) || slugify(title);
        const blocked = assertPinnedMutationAllowed(
          outsideTainted,
          await isExistingPinned(targetSlug),
          pinned,
          "wiki_write",
        );
        if (blocked) return blocked;
        const out = await store.write(
          ctx.userId,
          {
            slug: targetSlug,
            title,
            summary: str(args.summary),
            body: content,
            sources: sources ?? [],
            ...(folder !== undefined ? { folder } : {}),
            ...(pinned !== undefined ? { pinned } : {}),
          },
          by(ctx),
        );
        return okResult(
          `${out.created ? "Created" : "Updated"} [[${out.slug}]]. The index and log are up to date.`,
        );
      }),
    },
    {
      def: wikiIngestDef,
      source: "hub",
      taints: false,
      ownWiki: true,
      offeredTo,
      summarize: (args) =>
        `Keep "${str(args.title).slice(0, 80)}" as a wiki source`,
      run: guarded("wiki_ingest", async (args, ctx) => {
        const { id } = await store.ingest(
          ctx.userId,
          {
            title: str(args.title),
            content: str(args.content),
            ...(str(args.url) ? { url: str(args.url) } : {}),
          },
          by(ctx),
        );
        return okResult(
          `Kept as [[${id}]]; it won't change. Now fold it in: wiki_read schema (mode: "compact") and index, then update each page it touches with wiki_write (sources: ["${id}"]).`,
        );
      }),
    },
    {
      def: wikiDeleteDef,
      source: "hub",
      taints: false,
      ownWiki: true,
      offeredTo,
      summarize: (args) =>
        `Delete the wiki page "${str(args.page).slice(0, 80)}"`,
      run: guarded("wiki_delete", async (args, ctx) => {
        const doc = await store.read(ctx.userId, str(args.page));
        if (doc.kind !== "page") {
          return toolError(
            "reserved",
            "wiki_delete: index, log, schema and sources are kept by BokyBot",
          );
        }
        if (doc.page.platform === true) {
          return toolError(
            "reserved",
            "wiki_delete: BokyBot's own pages are read-only",
          );
        }
        const outsideTainted = ctx.outsideTaint ?? ctx.tainted;
        const blocked = assertPinnedMutationAllowed(
          outsideTainted,
          doc.page.pinned === true,
          undefined,
          "wiki_delete",
        );
        if (blocked) return blocked;
        const out = await store.delete(
          ctx.userId,
          doc.page.slug,
          wikiRevision(doc.page),
          by(ctx),
        );
        return okResult(
          `Deleted [[${out.slug}]]. The index and log are up to date.`,
        );
      }),
    },
  ];
}

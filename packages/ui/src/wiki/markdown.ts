/**
 * OB-56: markdown ⇄ TipTap for the wiki page editor.
 *
 * The visual editor is only offered when this module can prove the page survives a round trip.
 * A wiki body is written by a model or a person, and the visual schema knows a small subset of
 * markdown; anything else (raw HTML, footnotes, images, a heading below h3) must keep its source
 * in the plain text box rather than be silently rewritten. `inspectMarkdown` is that gate.
 *
 * Security (AGENTS.md §4, INV-21): the editor never renders untrusted markup as HTML. Raw HTML
 * is refused before the markdown parser can hand it to ProseMirror, links are checked with the
 * same `safeHref` the chat uses, and `sanitizeJson` is the last line of defence for a link mark
 * that `@tiptap/markdown` creates without consulting the Link extension.
 */
import {
  type JSONContent,
  type MarkdownRendererHelpers,
  Node,
} from "@tiptap/core";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import {
  Table,
  TableCell,
  TableHeader,
  TableRow,
} from "@tiptap/extension-table";
import { Markdown, MarkdownManager } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import { safeHref } from "../shared/links.ts";

/** What the visual editor can keep byte for byte (after the table formatting normalisation). */
const HEADING_LEVELS = [1, 2, 3] as const;

type Token = {
  type?: string;
  depth?: number;
  slug?: unknown;
  label?: unknown;
  tokens?: Token[];
  items?: Token[];
  header?: { tokens?: Token[] }[];
  rows?: { tokens?: Token[] }[][];
};

type Rejection = "raw-html" | "unsupported";

/** The first reason a token tree leaves the supported set, at any depth. */
function rejectionIn(tokens: Token[]): Rejection | undefined {
  for (const token of tokens) {
    // Code blocks are `code` tokens, so HTML inside a fence is literal code and stays allowed.
    if (token.type === "html") return "raw-html";
    if (token.type === "image") return "unsupported";
    if (
      token.type === "heading" &&
      typeof token.depth === "number" &&
      token.depth > 3
    ) {
      return "unsupported";
    }
    const nested =
      (token.tokens && rejectionIn(token.tokens)) ||
      (token.items && rejectionIn(token.items));
    if (nested) return nested;
    if (token.header) {
      for (const cell of token.header) {
        const found = cell.tokens && rejectionIn(cell.tokens);
        if (found) return found;
      }
    }
    if (token.rows) {
      for (const row of token.rows) {
        for (const cell of row) {
          const found = cell.tokens && rejectionIn(cell.tokens);
          if (found) return found;
        }
      }
    }
  }
  return undefined;
}

function textOf(attrs: Record<string, unknown>, name: string): string {
  const value = attrs[name];
  return typeof value === "string" ? value : "";
}

function attrsOf(value: unknown): Record<string, unknown> {
  // Tiptap types attrs as `Record<string, any>` in JSON and as `Attrs` on a PM node; both
  // cross this boundary, so read the one property we use and narrow it.
  const attrs = (value as { attrs?: unknown }).attrs;
  return attrs && typeof attrs === "object"
    ? (attrs as Record<string, unknown>)
    : {};
}

/**
 * Drops every link mark whose target is not an allowed scheme. `@tiptap/markdown`'s link
 * `parseMarkdown` copies `token.href` straight into a mark without running the Link extension's
 * `isAllowedUri`, so a `[x](javascript:…)` would otherwise become an `<a href="javascript:…">`.
 * Keeping the link's text (and dropping only the mark) is what the chat's markdown renderer does
 * with a refused link too.
 */
function sanitizeJson(node: JSONContent): JSONContent {
  const out: JSONContent = { ...node };
  const marks = node.marks?.flatMap((mark) => {
    if (mark.type !== "link") return [mark];
    const attrs = attrsOf(mark);
    const href = textOf(attrs, "href");
    if (!href || !safeHref(href)) return [];
    const title = textOf(attrs, "title");
    return [{ ...mark, attrs: title ? { href, title } : { href } }];
  });
  if (marks && marks.length > 0) out.marks = marks;
  else delete out.marks;
  if (node.type === "wikilink") {
    out.attrs = {
      slug: textOf(attrsOf(node), "slug"),
      label: textOf(attrsOf(node), "label") || null,
    };
  }
  if (node.content) out.content = node.content.map(sanitizeJson);
  return out;
}

/** A table row, as the visual editor writes it: pipes at both ends and no cell padding. */
function normalizeTableRow(line: string): string {
  const trimmed = line.trim();
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = inner.split("|").map((cell) => cell.trim());
  const separator = cells.every((cell) => /^:?-+:?$/.test(cell));
  return `| ${cells
    .map((cell) => (separator ? cell.replace(/-+/g, "---") : cell))
    .join(" | ")} |`;
}

function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 2;
}

/**
 * The byte comparison used by the gate. The one thing tolerated is a table's cosmetic layout:
 * TipTap keeps a table's cells and alignment, not the column padding or whether the separator
 * is `---` or `-`. Everything else (a footnote, raw HTML, a reference link) must match exactly.
 */
export function sameMarkdown(left: string, right: string): boolean {
  const normalize = (markdown: string) =>
    markdown
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => (isTableRow(line) ? normalizeTableRow(line) : line))
      .join("\n")
      .replace(/\n+$/, "");
  return normalize(left) === normalize(right);
}

/**
 * OB-56's wikilink: an inline atom, not a link mark, so `[[slug]]` and `[[slug|label]]` keep
 * their exact source and are never rewritten into `[label](slug)`. The chip is a span with
 * `data-wikilink`; a missing page gets a second class (OB-55 can still open the page itself).
 */
function createWikiLink(knownSlugs?: ReadonlySet<string>) {
  return Node.create({
    name: "wikilink",
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    addAttributes() {
      return {
        slug: { default: null },
        label: { default: null },
      };
    },
    parseHTML() {
      return [
        {
          tag: "span[data-wikilink]",
          getAttrs: (element: HTMLElement) => {
            const slug = element.getAttribute("data-wikilink");
            if (!slug) return false;
            return { slug, label: element.textContent || null };
          },
        },
      ];
    },
    renderHTML({ node }) {
      const attrs = attrsOf(node);
      const slug = textOf(attrs, "slug");
      const label = textOf(attrs, "label") || slug;
      const missing = knownSlugs ? !knownSlugs.has(slug) : false;
      return [
        "span",
        {
          class: missing
            ? "wiki-wikilink wiki-wikilink-missing"
            : "wiki-wikilink",
          "data-wikilink": slug,
          title: missing ? `${slug} (page not created yet)` : slug,
        },
        label,
      ];
    },
    // The token is matched before a marked link token can see the inner brackets.
    markdownTokenizer: {
      name: "wikilink",
      level: "inline",
      start: (src: string) => src.indexOf("[["),
      tokenize(src: string) {
        const match = /^\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/.exec(src);
        if (!match) return;
        return {
          type: "wikilink",
          raw: match[0],
          slug: match[1] ?? "",
          label: match[2] ?? null,
        };
      },
    },
    parseMarkdown(token: Token) {
      const slug = typeof token.slug === "string" ? token.slug : "";
      const label = typeof token.label === "string" ? token.label : null;
      return { type: "wikilink", attrs: { slug, label } };
    },
    renderMarkdown(node: JSONContent) {
      const attrs = attrsOf(node);
      const slug = textOf(attrs, "slug");
      const label = textOf(attrs, "label");
      return label ? `[[${slug}|${label}]]` : `[[${slug}]]`;
    },
  });
}

function cellAttributes(HTMLAttributes: Record<string, unknown>) {
  const attrs: Record<string, string> = {};
  const colspan = Number(HTMLAttributes.colspan);
  if (Number.isFinite(colspan) && colspan > 1) attrs.colspan = String(colspan);
  const rowspan = Number(HTMLAttributes.rowspan);
  if (Number.isFinite(rowspan) && rowspan > 1) attrs.rowspan = String(rowspan);
  const align = HTMLAttributes.align;
  if (align === "left" || align === "center" || align === "right") {
    attrs["data-align"] = align;
  }
  return attrs;
}

function renderCell(
  cell: JSONContent,
  helpers: MarkdownRendererHelpers,
): string {
  const raw = cell.content ? helpers.renderChildren(cell.content) : "";
  return raw.replace(/[ \t]*\r?\n[ \t]*/g, "<br>").replace(/\\?\|/g, "\\|");
}

/**
 * The stock table renderer pads every column to width and emits a leading newline. Both are
 * cosmetic, but they make every table fail the round-trip gate and would rewrite a page merely
 * by opening it. This compact writer emits the canonical form the editor itself can read back.
 */
function renderTableMarkdown(
  node: JSONContent,
  helpers: MarkdownRendererHelpers,
): string {
  const rows = (node.content ?? []).map((row) =>
    (row.content ?? []).map((cell) => ({
      text: renderCell(cell, helpers),
      header: cell.type === "tableHeader",
      align: attrsOf(cell).align,
    })),
  );
  if (rows.length === 0) return "";
  const columns = Math.max(...rows.map((row) => row.length));
  const pad = (row: { text: string }[]) =>
    Array.from({ length: columns }, (_, index) => row[index]?.text ?? "");
  const header = pad(rows[0] ?? []);
  const alignments = Array.from({ length: columns }, (_, index) => {
    const align = rows
      .flatMap((row) => row[index]?.align)
      .find(
        (value) => value === "left" || value === "center" || value === "right",
      );
    if (align === "left") return ":---";
    if (align === "right") return "---:";
    if (align === "center") return ":---:";
    return "---";
  });
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${alignments.join(" | ")} |`,
    ...rows.slice(1).map((row) => `| ${pad(row).join(" | ")} |`),
  ];
  return lines.join("\n");
}

const CompactTable = Table.extend({
  renderHTML() {
    return ["table", { class: "wiki-table" }, ["tbody", 0]];
  },
  renderMarkdown: renderTableMarkdown,
});

const CompactTableRow = TableRow.extend({
  renderHTML() {
    return ["tr", {}, 0];
  },
});

const CompactTableCell = TableCell.extend({
  renderHTML({ HTMLAttributes }) {
    return ["td", cellAttributes(HTMLAttributes), 0];
  },
});

const CompactTableHeader = TableHeader.extend({
  renderHTML({ HTMLAttributes }) {
    return ["th", cellAttributes(HTMLAttributes), 0];
  },
});

/**
 * OB-56: the stock task item's node view hides its checkbox label with `style.cssText`, which
 * puts a `style` attribute in the editor DOM. The Hub's CSP allows the stylesheet but not inline
 * styles, so this copy uses the same markup with a `sr-only` class instead. The behaviour is the
 * task list's own: click the checkbox and the node's `checked` attribute changes.
 */
const SafeTaskItem = TaskItem.extend({
  addNodeView() {
    return ({ node, HTMLAttributes, getPos, editor }) => {
      const listItem = document.createElement("li");
      const label = document.createElement("label");
      const hidden = document.createElement("span");
      const checkbox = document.createElement("input");
      const content = document.createElement("div");
      hidden.className = "sr-only";
      label.contentEditable = "false";
      checkbox.type = "checkbox";
      checkbox.addEventListener("mousedown", (event) => event.preventDefault());
      const apply = (current: typeof node) => {
        const checked = Boolean(current.attrs.checked);
        listItem.dataset.checked = String(checked);
        listItem.dataset.type = "taskItem";
        checkbox.checked = checked;
        hidden.textContent = checked ? "Completed task" : "Task";
        checkbox.setAttribute("aria-label", hidden.textContent);
      };
      apply(node);
      checkbox.addEventListener("change", (event) => {
        if (!editor.isEditable) {
          apply(node);
          return;
        }
        const target = event.target as HTMLInputElement;
        if (typeof getPos !== "function") return;
        editor
          .chain()
          .focus()
          .command(({ tr }) => {
            const position = getPos();
            if (typeof position !== "number") return false;
            const current = tr.doc.nodeAt(position);
            if (!current) return false;
            tr.setNodeMarkup(position, undefined, {
              ...current.attrs,
              checked: target.checked,
            });
            return true;
          })
          .run();
      });
      for (const [key, value] of Object.entries(this.options.HTMLAttributes)) {
        if (typeof value === "string") listItem.setAttribute(key, value);
      }
      for (const [key, value] of Object.entries(HTMLAttributes)) {
        if (typeof value === "string") listItem.setAttribute(key, value);
      }
      label.append(checkbox, hidden);
      listItem.append(label, content);
      return {
        dom: listItem,
        contentDOM: content,
        update: (updated) => {
          if (updated.type !== node.type) return false;
          apply(updated);
          return true;
        },
      };
    };
  },
});

const MARKDOWN_OPTIONS = {
  indentation: { style: "space" as const, size: 2 },
  markedOptions: { gfm: true, breaks: false },
};

function baseExtensions(knownSlugs?: ReadonlySet<string>) {
  return [
    StarterKit.configure({
      heading: { levels: [...HEADING_LEVELS] },
      // The supported set has no underline; keeping it would let Ctrl+U write HTML the
      // markdown renderer cannot represent.
      underline: false,
      // StarterKit's trailing node adds an empty paragraph after a table or a code block,
      // which changes the markdown on the first visit without a user edit.
      trailingNode: false,
      link: {
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        protocols: ["http", "https", "mailto"],
        defaultProtocol: "https",
        HTMLAttributes: { target: "_blank", rel: "noopener noreferrer" },
        isAllowedUri: (url: string) => safeHref(url) !== undefined,
      },
    }),
    TaskList,
    SafeTaskItem.configure({ nested: true }),
    CompactTable.configure({ resizable: false, View: null }),
    CompactTableRow,
    CompactTableCell,
    CompactTableHeader,
    createWikiLink(knownSlugs),
  ];
}

/** The extensions the editor mounts. The plain `Markdown` extension provides `getMarkdown`. */
export function editorExtensions(knownSlugs?: ReadonlySet<string>) {
  return [...baseExtensions(knownSlugs), Markdown.configure(MARKDOWN_OPTIONS)];
}

/**
 * The conversion layer on its own, with no view. `parse`/`serialize` are the same functions the
 * editor uses, so the gate and the tests exercise the real parser and serializer.
 */
export const markdownManager = new MarkdownManager({
  extensions: baseExtensions(),
  ...MARKDOWN_OPTIONS,
});

export type MarkdownCheck =
  | { safe: true }
  | { safe: false; reason: "raw-html" | "unsupported" | "invalid" };

/**
 * May this page be opened in the visual editor? `false` means "keep Markdown mode": the page
 * holds something the visual schema would rewrite or drop. The check parses with the same
 * extensions the editor uses, drops refused link marks, serialises, and compares.
 */
export function inspectMarkdown(markdown: string): MarkdownCheck {
  try {
    const tokens = markdownManager.instance.lexer(
      markdown,
    ) as unknown as Token[];
    const rejection = rejectionIn(tokens);
    if (rejection) return { safe: false, reason: rejection };
    const json = sanitizeJson(markdownManager.parse(markdown));
    const rewritten = markdownManager.serialize(json);
    return sameMarkdown(markdown, rewritten)
      ? { safe: true }
      : { safe: false, reason: "unsupported" };
  } catch {
    return { safe: false, reason: "invalid" };
  }
}

/**
 * Markdown to a ProseMirror document with refused links removed. Raw HTML is turned into
 * literal text rather than handed to a DOM parser, even though the editor only calls this after
 * `inspectMarkdown` has refused raw HTML: defence in depth for a second caller.
 */
export function parseMarkdownSafe(markdown: string): JSONContent {
  try {
    const tokens = markdownManager.instance.lexer(
      markdown,
    ) as unknown as Token[];
    if (rejectionIn(tokens) === "raw-html") {
      return {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: markdown }] },
        ],
      };
    }
    return sanitizeJson(markdownManager.parse(markdown));
  } catch {
    return {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: markdown }] },
      ],
    };
  }
}

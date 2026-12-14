/**
 * The chat view's markdown subset (U-03): paragraphs, line breaks, **bold**, *italic*,
 * `inline code`, ~~strikethrough~~, fenced code blocks with a copy button, bullet and
 * numbered lists, links, ATX headings, blockquotes, horizontal rules and GFM pipe tables
 * (live-testing fix 3: a bot's `## Title` and its tables used to land as literal text).
 *
 * Message text is untrusted: it comes from a model, or from another user. So this never builds
 * HTML. It produces React elements whose text is a string child, which React escapes, and it
 * never takes the React escape hatch for raw markup (INV-21; a test greps these files for it).
 * Anything it does not recognise stays literal text, so a raw `<script>` or `<img onerror>` in a
 * message shows up as the characters it is.
 *
 * The wiki renderer (`../wiki/WikiMarkdown.tsx`) sits on the same parser and block views,
 * with one knob: a note caps its headings at three levels, so a deeper one stays ordinary
 * text there.
 */
import { parseXPostUrl } from "@bokybot/protocol";
import { type ReactNode, useEffect, useState } from "react";
import { XPostCard, type XPostEmbeds } from "../chat/XPostCard.tsx";
import { QuarantineChip } from "../quarantine/QuarantineCard.tsx";
import { matchPlaceholder } from "../quarantine/quarantine.ts";
import { slugOf } from "../wiki/slug.ts";
import { safeHref } from "./links.ts";

/**
 * OB-55: what a wiki body's `[[slug]]` links do. Present only for the wiki renderer: a chat
 * message with that syntax keeps it as the literal text it is.
 */
export interface WikiLinkHandlers {
  /** Every page the wiki lists, so a link to a missing one can offer to create it. */
  knownSlugs: ReadonlySet<string>;
  onOpenPage?: ((slug: string) => void) | undefined;
  onCreatePage?: ((slug: string, label: string) => void) | undefined;
}

/**
 * Bounds the work a hostile message can make us do. Emphasis, code spans and link labels only
 * match inside this many characters; a longer span is shown literally. Without a bound, a 64 KB
 * message full of unmatched `*` would rescan the rest of the text for every marker.
 */
const SPAN_WINDOW = 4096;
/** Emphasis nests this deep at most; deeper markers are literal. Keeps recursion shallow. */
const MAX_DEPTH = 3;

// SEC-11's scheme check moved to `links.ts` so the wiki editor (OB-56) uses the same one.
export { safeHref };

/** The index of `needle` at or after `from`, searching only the window, or -1. */
function findWithin(s: string, needle: string, from: number): number {
  const at = s.slice(from, from + SPAN_WINDOW).indexOf(needle);
  return at < 0 ? -1 : from + at;
}

/*
 * Both quantifiers are bounded. Unbounded, a 200 KB run of `[` makes every attempt scan to the
 * end of the message (quadratic); bounded, each attempt costs at most the bound. A longer label
 * or URL is shown as the literal source, which is what a refused link is anyway.
 */
const LINK = /\[([^\]\n]{1,256})\]\(([^)\s]{1,1024})\)/y;
const BARE_URL = /https?:\/\/[^\s<>"'`()[\]]{1,2048}/iy;
/** OB-55: how much of the body a `[[…]]` wikilink may look at, so a run of `[[` stays cheap. */
const WIKI_LINK_WINDOW = 300;

/**
 * Sentence punctuation after a URL belongs to the sentence. A loop, not `/[.,;:!?]+$/`: that
 * regex retries a long run of dots from every start, and 64K of them froze the chat for
 * seconds on every render (SEC-11 review M-1).
 */
function trimTrailingPunctuation(url: string): string {
  let end = url.length;
  while (end > 0 && ".,;:!?".includes(url.charAt(end - 1))) end--;
  return url.slice(0, end);
}

/** Inline markup for one line or paragraph. */
export function inline(
  s: string,
  depth = 0,
  key = "k",
  wiki?: WikiLinkHandlers,
  inLink = false,
): ReactNode[] {
  const out: ReactNode[] = [];
  let text = "";
  let k = 0;
  const flush = () => {
    if (text !== "") out.push(text);
    text = "";
  };
  const node = (n: ReactNode) => {
    flush();
    out.push(n);
  };

  let i = 0;
  while (i < s.length) {
    const c = s.charAt(i);

    if (c === "`") {
      const j = findWithin(s, "`", i + 1);
      if (j > i + 1) {
        node(<code key={`${key}${k++}`}>{s.slice(i + 1, j)}</code>);
        i = j + 1;
        continue;
      }
    }

    if (c === "[") {
      // OB-55: `[[slug]]` and `[[slug|label]]` are wiki page links, not markdown links. They
      // are only offered when the wiki renderer asked for them, so chat text is unchanged.
      // `[[raw/<id>]]` cites an ingested source rather than a page, so it stays literal.
      if (!inLink && wiki !== undefined && s.startsWith("[[", i)) {
        const close = s.slice(i + 2, i + 2 + WIKI_LINK_WINDOW).indexOf("]]");
        if (close > 0) {
          const body = s.slice(i + 2, i + 2 + close);
          const bar = body.indexOf("|");
          const target = (bar < 0 ? body : body.slice(0, bar)).trim();
          const label = (bar < 0 ? body : body.slice(bar + 1)).trim() || target;
          const slug = slugOf(target);
          if (slug !== "" && !target.startsWith("raw/")) {
            const known = wiki.knownSlugs.has(slug);
            node(
              <button
                key={`${key}${k++}`}
                type="button"
                className={
                  known
                    ? "text-accent underline underline-offset-2"
                    : "text-muted underline decoration-dashed underline-offset-2"
                }
                title={known ? `Open ${label}` : `Create ${label}`}
                aria-label={known ? label : `${label} (create page)`}
                onClick={() => {
                  if (known) wiki.onOpenPage?.(slug);
                  else wiki.onCreatePage?.(slug, label);
                }}
              >
                {label}
              </button>,
            );
            i += close + 4;
            continue;
          }
        }
      }
      // A held-secret placeholder (U-34) becomes a chip before the link rule sees it, so a
      // reader can't mistake the placeholder for the value or for a link's label.
      const held = matchPlaceholder(s, i);
      if (held) {
        node(
          <QuarantineChip
            key={`${key}${k++}`}
            label={held.label}
            id={held.id}
          />,
        );
        i += held.length;
        continue;
      }
      if (!inLink) {
        LINK.lastIndex = i;
        const m = LINK.exec(s);
        if (m) {
          const href = safeHref(m[2] ?? "");
          if (href && depth < MAX_DEPTH) {
            node(
              <a
                key={`${key}${k++}`}
                href={href}
                title={href}
                target="_blank"
                rel="noopener noreferrer nofollow"
              >
                {inline(m[1] ?? "", depth + 1, "k", wiki, true)}
              </a>,
            );
          } else {
            // Not a link we will follow: show the source, so the reader sees what it was.
            text += m[0];
          }
          i += m[0].length;
          continue;
        }
      }
    }

    if (c === "~" && s.startsWith("~~", i) && depth < MAX_DEPTH) {
      const j = findWithin(s, "~~", i + 2);
      // A space just inside the markers means they are not strikethrough.
      if (j > i + 2 && s.charAt(i + 2) !== " " && s.charAt(j - 1) !== " ") {
        node(
          <del key={`${key}${k++}`}>
            {inline(s.slice(i + 2, j), depth + 1, "k", wiki, inLink)}
          </del>,
        );
        i = j + 2;
        continue;
      }
    }

    if (c === "*") {
      if (s.startsWith("**", i) && depth < MAX_DEPTH) {
        const j = findWithin(s, "**", i + 2);
        if (j > i + 2) {
          node(
            <strong key={`${key}${k++}`}>
              {inline(s.slice(i + 2, j), depth + 1, "k", wiki, inLink)}
            </strong>,
          );
          i = j + 2;
          continue;
        }
      }
      if (!s.startsWith("**", i) && depth < MAX_DEPTH) {
        const j = findWithin(s, "*", i + 1);
        // A space just inside a marker means it is not emphasis ("2 * 3 * 4").
        if (
          j > i + 1 &&
          s.charAt(i + 1) !== " " &&
          s.charAt(j - 1) !== " " &&
          s.charAt(j + 1) !== "*"
        ) {
          node(
            <em key={`${key}${k++}`}>
              {inline(s.slice(i + 1, j), depth + 1, "k", wiki, inLink)}
            </em>,
          );
          i = j + 1;
          continue;
        }
      }
    }

    if (
      !inLink &&
      (c === "h" || c === "H") &&
      (i === 0 || !/[A-Za-z0-9]/.test(s.charAt(i - 1)))
    ) {
      BARE_URL.lastIndex = i;
      const m = BARE_URL.exec(s);
      if (m) {
        const raw = trimTrailingPunctuation(m[0]);
        const href = safeHref(raw);
        if (href) {
          node(
            <a
              key={`${key}${k++}`}
              href={href}
              title={href}
              target="_blank"
              rel="noopener noreferrer nofollow"
            >
              {raw}
            </a>,
          );
          i += raw.length;
          continue;
        }
        // Refused: the whole match is text. Stepping one character would rescan the rest of
        // it from every later `h` (SEC-11 review L-2).
        text += m[0];
        i += m[0].length;
        continue;
      }
    }

    text += c;
    i++;
  }
  flush();
  return out;
}

/** A paragraph's lines, with a line break between each. */
export function lines(
  text: string,
  depth = 0,
  wiki?: WikiLinkHandlers,
): ReactNode[] {
  let breaks = 0;
  return text.split("\n").flatMap((line, n) => {
    // Each line gets its own key prefix, so the keys of two lines cannot collide.
    const nodes = inline(line, depth, `l${n}-`, wiki);
    if (n === 0) return nodes;
    breaks++;
    return [<br key={`br-${breaks}`} />, ...nodes];
  });
}

/** `start` is the block's first source line: a stable key, since blocks never reorder. */
export type Block =
  | { kind: "paragraph"; start: number; text: string }
  | { kind: "code"; start: number; lang: string; text: string }
  | {
      kind: "list";
      start: number;
      ordered: boolean;
      items: { at: number; text: string }[];
    }
  | {
      kind: "heading";
      start: number;
      /** One to six `#`s. The wiki caps this at three (`maxHeading`). */
      level: HeadingLevel;
      text: string;
    }
  | { kind: "quote"; start: number; text: string }
  | { kind: "rule"; start: number }
  | {
      kind: "table";
      start: number;
      head: readonly string[];
      /** One column's alignment from its delimiter cell; `undefined` when it says none. */
      align: readonly (TableAlign | undefined)[];
      /** `at` is the row's source line: a stable key, since rows never reorder. */
      rows: readonly { at: number; cells: readonly string[] }[];
    };

/** An ATX heading's level, `#` through `######`. */
export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;
/** A GFM table column's alignment, from its delimiter cell. */
export type TableAlign = "left" | "center" | "right";

/*
 * Sol round 2, P1: every block recogniser is a linear string scanner, not a regex. The
 * regex versions each carried quantifiers over overlapping characters: FENCE had two
 * `\s*` around an empty language run ("```" + 128,000 spaces + "!" spent 18 seconds
 * re-splitting the space run between them), and BULLET/NUMBERED's `(.*)$` cannot cross a
 * Unicode line separator, so every split of the leading `\s+` had to be retried. Each
 * scanner below reads a character at most a constant number of times. The one regex
 * left, DELIM_CELL, has disjoint bounded parts (`:?`, `-+`, `:?`), so it cannot
 * backtrack; the inline regexes in `inline()` stay bounded too — their quantifiers are
 * hard-capped (`{1,256}`, `{1,1024}`, `{1,2048}`).
 */
/** One delimiter-row cell: optional colons around one or more hyphens. */
const DELIM_CELL = /^:?-+:?$/;

/** Any character JS `\s` matches — the same set the old block regexes used. */
const isWs = (c: string): boolean => {
  if (c === " " || c === "\t") return true;
  if (c.length === 0) return false;
  const code = c.charCodeAt(0);
  if (code <= 0x7f) {
    return code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d;
  }
  return /\s/.test(c);
};

/** A fence start (``` or ~~~), with its language, or null. */
function fenceOf(line: string): { marker: string; lang: string } | null {
  // Up to three leading whitespace characters.
  let i = 0;
  while (i < 3 && isWs(line.charAt(i))) i++;
  const c = line.charAt(i);
  if (c !== "`" && c !== "~") return null;
  // Exactly three of the same marker character.
  const marks = i;
  while (i < line.length && line.charAt(i) === c && i - marks < 3) i++;
  if (i - marks !== 3) return null;
  // Whitespace, one run of language characters, whitespace to the end — each read
  // once, never re-split (the old `\s*([\w+.#-]*)\s*$` could re-split a space run
  // between its two `\s*` a quadratic number of times).
  while (i < line.length && isWs(line.charAt(i))) i++;
  let end = i;
  while (end < line.length && /[\w+.#-]/.test(line.charAt(end))) end++;
  let after = end;
  while (after < line.length && isWs(line.charAt(after))) after++;
  if (after !== line.length) return null;
  // Only the three marker characters (Sol round 3, P2): `i` has already walked past
  // the whitespace after them, and a marker that carried it ("``` ts") could never
  // match a plain "```" closing fence, so the code block swallowed the rest of the
  // message. The old regex's capture was exactly the three characters.
  return { marker: line.slice(marks, marks + 3), lang: line.slice(i, end) };
}

/** A bullet marker's item text, or null when the line is not one. */
function bulletOf(line: string): string | null {
  let i = 0;
  while (i < line.length && isWs(line.charAt(i))) i++;
  const c = line.charAt(i);
  if (c !== "-" && c !== "*" && c !== "+") return null;
  i++;
  // At least one whitespace character follows the marker (and is not the text).
  if (!isWs(line.charAt(i))) return null;
  while (i < line.length && isWs(line.charAt(i))) i++;
  // The item text is the rest of the line — the old `(.*)$` could not cross a Unicode
  // line separator and failed the whole line; the separator is content, so it stays.
  return line.slice(i);
}

/** A numbered marker's item text, or null when the line is not one. */
function numberedOf(line: string): string | null {
  let i = 0;
  while (i < line.length && isWs(line.charAt(i))) i++;
  const digits = i;
  while (i < line.length && /[0-9]/.test(line.charAt(i)) && i - digits < 9) i++;
  if (i === digits) return null;
  const c = line.charAt(i);
  if (c !== "." && c !== ")") return null;
  i++;
  if (!isWs(line.charAt(i))) return null;
  while (i < line.length && isWs(line.charAt(i))) i++;
  return line.slice(i);
}

/** A horizontal rule (`---`, `***`, `___`, whitespace allowed between), or false. */
function ruleOf(line: string): boolean {
  let i = 0;
  while (i < 3 && isWs(line.charAt(i))) i++;
  const c = line.charAt(i);
  if (c !== "-" && c !== "*" && c !== "_") return false;
  // At least three of the same marker, nothing but whitespace around them.
  let marks = 0;
  while (i < line.length) {
    while (i < line.length && isWs(line.charAt(i))) i++;
    if (line.charAt(i) !== c) break;
    marks++;
    i++;
  }
  return marks >= 3 && i === line.length;
}

/**
 * A quote line: the index its content starts at — after the `>` and at most one
 * whitespace character, exactly what the old `^\s{0,3}>\s?` strip removed — or null.
 */
function quoteOf(line: string): number | null {
  let i = 0;
  while (i < 3 && isWs(line.charAt(i))) i++;
  if (line.charAt(i) !== ">") return null;
  i++;
  return isWs(line.charAt(i)) ? i + 1 : i;
}

/** A space or tab: the only characters ATX headings treat as padding. */
const isSpaceOrTab = (c: string): boolean => c === " " || c === "\t";

/**
 * An ATX heading, parsed in one pass (Sol round 1, P1: the old
 * `^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$` backtracked catastrophically — with
 * `"# a" + " ".repeat(4000) + "\u2028x"` it took 18 seconds, because the lazy `.+?`
 * overlaps all three trailing quantifiers and `.` cannot cross the Unicode line
 * separator, so every split point had to be retried). Each character here is read at
 * most a constant number of times, whatever the line contains.
 */
function headingOf(
  line: string,
  maxHeading: HeadingLevel,
): { level: HeadingLevel; text: string } | null {
  // Up to three leading spaces or tabs.
  let i = 0;
  while (i < 3 && isSpaceOrTab(line.charAt(i))) i++;
  // One to six `#`s.
  const marks = i;
  while (i < line.length && line.charAt(i) === "#" && i - marks < 6) i++;
  const count = i - marks;
  if (count === 0) return null;
  // The scan stops at six, so this is 1..6 by construction.
  const level = count as HeadingLevel;
  // A space or tab must follow the marks, and is not part of the title.
  if (!isSpaceOrTab(line.charAt(i))) return null;
  while (i < line.length && isSpaceOrTab(line.charAt(i))) i++;
  // The title, stripped from the right: trailing whitespace, then closing `#`s, then
  // the whitespace those needed — once each, never rescanned.
  let end = line.length;
  while (end > i && isSpaceOrTab(line.charAt(end - 1))) end--;
  while (end > i && line.charAt(end - 1) === "#") end--;
  while (end > i && isSpaceOrTab(line.charAt(end - 1))) end--;
  // A heading deeper than this renderer shows stays ordinary text.
  return level <= maxHeading ? { level, text: line.slice(i, end) } : null;
}

/**
 * A pipe row as cells. Not full GFM — no escaped pipes — but a `|` inside a `[[slug|label]]`
 * is part of the link, not a cell break, because that is how a wiki note is written (and in
 * chat the whole `[[…]]` is literal text either way).
 */
export function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cell = "";
  let inLink = 0;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed.startsWith("[[", i)) {
      inLink++;
      cell += "[[";
      i++;
      continue;
    }
    if (inLink > 0 && trimmed.startsWith("]]", i)) {
      inLink--;
      cell += "]]";
      i++;
      continue;
    }
    const char = trimmed.charAt(i);
    if (char === "|" && inLink === 0) {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

/**
 * A table's delimiter row (`| --- | :---: | ---: |`) as one alignment per column, or null
 * when the line is not one. A table starts where a pipe row is followed by one of these.
 */
export function tableAlign(row: string): (TableAlign | undefined)[] | null {
  const cells = splitRow(row);
  if (cells.some((cell) => !DELIM_CELL.test(cell))) return null;
  return cells.map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    return right ? "right" : left ? "left" : undefined;
  });
}

/** The shapes of the blocks the shared views below render. */
export type HeadingData = Extract<Block, { kind: "heading" }>;
export type QuoteData = Extract<Block, { kind: "quote" }>;
export type TableData = Extract<Block, { kind: "table" }>;

export interface BlockOptions {
  /**
   * The deepest ATX heading this renderer shows. The chat shows `#` to `######`; the wiki
   * stops at three, so a deeper heading in a note stays ordinary text there.
   */
  maxHeading?: HeadingLevel;
}

/** Splits a message into blocks. Pure, so the structure is testable without React. */
export function parseBlocks(
  source: string,
  { maxHeading = 6 }: BlockOptions = {},
): Block[] {
  const all = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  const at = (n: number) => all[n] ?? "";

  /** A heading this renderer shows (level ≤ `maxHeading`), or null. Linear, per Sol round 1. */
  const headingShown = (line: string): HeadingData | null => {
    const heading = headingOf(line, maxHeading);
    return heading === null
      ? null
      : { kind: "heading", start: 0, level: heading.level, text: heading.text };
  };

  while (i < all.length) {
    const start = i;
    const line = at(i);
    if (line.trim() === "") {
      i++;
      continue;
    }

    const fence = fenceOf(line);
    if (fence) {
      const body: string[] = [];
      i++;
      // An unclosed fence runs to the end of the message, as in CommonMark.
      while (i < all.length && !at(i).trim().startsWith(fence.marker)) {
        body.push(at(i));
        i++;
      }
      i++;
      blocks.push({
        start,
        kind: "code",
        lang: fence.lang,
        text: body.join("\n"),
      });
      continue;
    }

    const heading = headingShown(line);
    if (heading) {
      blocks.push({ ...heading, start });
      i++;
      continue;
    }

    // Before the list rule: `- - -` and `* * *` are rules, not bullet items.
    if (ruleOf(line)) {
      blocks.push({ kind: "rule", start });
      i++;
      continue;
    }

    const quoted = quoteOf(line);
    if (quoted !== null) {
      const text: string[] = [];
      while (i < all.length) {
        const content = quoteOf(at(i));
        if (content === null) break;
        text.push(at(i).slice(content));
        i++;
      }
      blocks.push({ kind: "quote", start, text: text.join("\n") });
      continue;
    }

    const align = line.includes("|") ? tableAlign(at(i + 1)) : null;
    if (align) {
      const head = splitRow(line);
      i += 2;
      const rows: { at: number; cells: string[] }[] = [];
      while (i < all.length && at(i).trim() !== "" && at(i).includes("|")) {
        rows.push({ at: i, cells: splitRow(at(i)) });
        i++;
      }
      blocks.push({ kind: "table", start, head, align, rows });
      continue;
    }

    const bullet = bulletOf(line);
    const item = bullet ?? numberedOf(line);
    if (item !== null) {
      const ordered = bullet === null;
      const marker = ordered ? numberedOf : bulletOf;
      const items: { at: number; text: string }[] = [];
      while (i < all.length) {
        const current = at(i);
        const m = marker(current);
        if (m !== null) {
          items.push({ at: i, text: m });
        } else if (
          current.trim() === "" ||
          fenceOf(current) !== null ||
          headingShown(current) !== null ||
          ruleOf(current) ||
          quoteOf(current) !== null ||
          (current.includes("|") && tableAlign(at(i + 1)) !== null)
        ) {
          // A blank line, a fence or another block construct ends the list; the
          // construct itself is parsed where it stands.
          break;
        } else if (bulletOf(current) !== null || numberedOf(current) !== null) {
          break; // the other kind of list starts here
        } else {
          // A continuation line belongs to the item above it.
          const last = items[items.length - 1];
          if (last) last.text += `\n${current.trim()}`;
        }
        i++;
      }
      blocks.push({ start, kind: "list", ordered, items });
      continue;
    }

    const body: string[] = [];
    while (
      i < all.length &&
      at(i).trim() !== "" &&
      fenceOf(at(i)) === null &&
      headingShown(at(i)) === null &&
      !ruleOf(at(i)) &&
      quoteOf(at(i)) === null &&
      !(at(i).includes("|") && tableAlign(at(i + 1)) !== null) &&
      bulletOf(at(i)) === null &&
      numberedOf(at(i)) === null
    ) {
      body.push(at(i));
      i++;
    }
    blocks.push({ start, kind: "paragraph", text: body.join("\n") });
  }
  return blocks;
}

/**
 * Copies `text` to the clipboard. Resolves to whether it worked: no clipboard (an insecure
 * origin, an old browser) or a refused write is a `false`, never a thrown error in the UI.
 */
export async function copyText(
  text: string,
  clipboard: Clipboard | undefined = globalThis.navigator?.clipboard,
): Promise<boolean> {
  try {
    if (!clipboard) return false;
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  // The confirmation is brief; a stale "Copied" would be a lie about the next copy.
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);

  const label =
    state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy";

  return (
    <div className="my-2 min-w-0 overflow-hidden rounded-card border border-border bg-surface-2">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1 text-xs text-muted">
        <span className="truncate">{lang || "code"}</span>
        <button
          type="button"
          onClick={() =>
            void copyText(text).then((ok) => setState(ok ? "copied" : "failed"))
          }
          className="shrink-0 rounded px-2 py-1 text-fg hover:bg-surface"
          aria-live="polite"
        >
          {label}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 text-sm leading-relaxed">
        <code>{text}</code>
      </pre>
    </div>
  );
}

// ── the shared block views (live-testing fix 3) ──────────────────────────────
// The chat and the wiki render the same safe elements for the same blocks; only the
// wikilink handlers differ. Everything a cell or a heading shows goes through `inline`,
// which never builds HTML (INV-21).

/** Each heading level's typography. The wiki uses the same map, capped at three. */
export const HEADING_CLASS: Record<HeadingLevel, string> = {
  1: "text-xl font-semibold",
  2: "text-lg font-semibold",
  3: "text-base font-semibold",
  4: "text-sm font-semibold",
  5: "text-sm font-semibold",
  6: "text-sm font-semibold",
};

const HEADING_TAG: Record<
  HeadingLevel,
  "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
> = {
  1: "h1",
  2: "h2",
  3: "h3",
  4: "h4",
  5: "h5",
  6: "h6",
};

/** An ATX heading, its inline markup rendered, its closing `#`s already gone. */
export function HeadingBlock({
  block,
  wiki,
}: {
  block: HeadingData;
  wiki?: WikiLinkHandlers | undefined;
}) {
  const Tag = HEADING_TAG[block.level];
  return (
    <Tag className={HEADING_CLASS[block.level]} dir="auto">
      {inline(block.text, 0, "h", wiki)}
    </Tag>
  );
}

/** A `>` quote: its lines keep their breaks, and it shows as borrowed words. */
export function QuoteBlock({
  block,
  wiki,
}: {
  block: QuoteData;
  wiki?: WikiLinkHandlers | undefined;
}) {
  return (
    <blockquote className="border-l-2 border-border pl-3 text-muted">
      {lines(block.text, 0, wiki)}
    </blockquote>
  );
}

/** A `---` rule. */
export function RuleBlock() {
  return <hr className="border-border" />;
}

/** One table cell's classes: the delimiter row's alignment, borders everywhere. */
function cellClass(align: TableAlign | undefined, extra: string): string {
  const side =
    align === "center"
      ? "text-center"
      : align === "right"
        ? "text-right"
        : "text-left";
  return `border border-border px-2 py-1 ${side} ${extra}`;
}

/**
 * A GFM pipe table. The `overflow-x-auto` wrapper keeps a wide table inside its bubble or
 * panel instead of stretching the page; every cell's text is `inline` output, so a cell
 * can carry markup but never an element.
 */
export function TableBlock({
  block,
  wiki,
}: {
  block: TableData;
  wiki?: WikiLinkHandlers | undefined;
}) {
  return (
    <div className="max-w-full overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr>
            {block.head.map((cell, column) => (
              <th
                // biome-ignore lint/suspicious/noArrayIndexKey: a header cell has no identity beyond its column
                key={`h${column}`}
                className={cellClass(block.align[column], "font-semibold")}
                dir="auto"
              >
                {inline(cell, 0, `h${column}-`, wiki)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row) => (
            <tr key={row.at}>
              {row.cells.map((cell, column) => (
                <td
                  // biome-ignore lint/suspicious/noArrayIndexKey: a cell has no identity beyond its column
                  key={`c${column}`}
                  className={cellClass(block.align[column], "align-top")}
                  dir="auto"
                >
                  {inline(cell, 0, `r${row.at}c${column}-`, wiki)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * OB-80: how many standalone X links one message may turn into cards. A fifth stays the
 * link it was, so a bot that pastes a hundred status URLs can't fill a chat.
 */
export const MAX_X_POSTS_PER_MESSAGE = 4;

/** A paragraph split at its standalone X post lines. */
export type XPostSegment =
  | { kind: "text"; text: string }
  | { kind: "post"; url: string };

/**
 * Splits a paragraph into text runs and post links. A line becomes a card only when it is
 * **only** a status link (whitespace around it is fine): a URL inside a sentence stays a
 * link. At most `max` lines become cards; the rest remain text.
 */
export function splitXPostSegments(
  text: string,
  max = MAX_X_POSTS_PER_MESSAGE,
): XPostSegment[] {
  const segments: XPostSegment[] = [];
  let run: string[] = [];
  let posts = 0;
  const flush = () => {
    if (run.length > 0) segments.push({ kind: "text", text: run.join("\n") });
    run = [];
  };
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (posts < max && parseXPostUrl(trimmed)) {
      flush();
      segments.push({ kind: "post", url: trimmed });
      posts++;
    } else {
      run.push(line);
    }
  }
  flush();
  return segments;
}

/** Renders a message's text as the markdown subset. Safe for any untrusted string. */
export function Markdown({
  text,
  xPosts,
}: {
  text: string;
  /** OB-80: when given, standalone X post lines in a bot's reply become cards. */
  xPosts?: XPostEmbeds | undefined;
}) {
  // The cap is per message, across paragraphs: a reply that pastes ten links gets four cards.
  let cardsLeft = MAX_X_POSTS_PER_MESSAGE;
  return (
    <div className="chat-markdown space-y-2 break-words [overflow-wrap:anywhere] [&_a]:font-medium [&_a]:text-[var(--link)] [&_a]:underline [&_a]:underline-offset-2">
      {parseBlocks(text).map((block) => {
        if (block.kind === "code") {
          return (
            <CodeBlock key={block.start} lang={block.lang} text={block.text} />
          );
        }
        if (block.kind === "list") {
          const Tag = block.ordered ? "ol" : "ul";
          return (
            <Tag
              key={block.start}
              className={`${block.ordered ? "list-decimal" : "list-disc"} space-y-1 pl-5`}
            >
              {block.items.map((item) => (
                <li key={item.at}>{lines(item.text)}</li>
              ))}
            </Tag>
          );
        }
        // Live-testing fix 3: headings, quotes, rules and tables render as their own
        // elements instead of landing as literal `## Title` and pipe-row text.
        if (block.kind === "heading") {
          return <HeadingBlock key={block.start} block={block} />;
        }
        if (block.kind === "quote") {
          return <QuoteBlock key={block.start} block={block} />;
        }
        if (block.kind === "rule") {
          return <RuleBlock key={block.start} />;
        }
        if (block.kind === "table") {
          return <TableBlock key={block.start} block={block} />;
        }
        if (xPosts) {
          const segments = splitXPostSegments(block.text, cardsLeft);
          const posts = segments.filter(
            (segment) => segment.kind === "post",
          ).length;
          cardsLeft -= posts;
          if (posts > 0) {
            let keyAt = block.start;
            return (
              <div key={block.start} className="space-y-2">
                {segments.map((segment) => {
                  // A running offset: segments never reorder within one render, so the key
                  // is stable without an array index (Biome's rule).
                  const key = `${keyAt}`;
                  keyAt +=
                    segment.kind === "post" ? 1 : segment.text.length + 1;
                  return segment.kind === "post" ? (
                    <XPostCard key={key} url={segment.url} embeds={xPosts} />
                  ) : (
                    <p key={key}>{lines(segment.text)}</p>
                  );
                })}
              </div>
            );
          }
        }
        return <p key={block.start}>{lines(block.text)}</p>;
      })}
    </div>
  );
}

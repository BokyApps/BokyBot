/**
 * HTML to markdown for `web_fetch` (H-22): enough structure for a model to read a page
 * (headings, paragraphs, lists, links, code), none of its scripts, styles or chrome.
 *
 * The page is hostile input, so this is a single linear scan with no backtracking regex
 * over the document: a tag runs from `<` to the next `>`, and everything inside a script,
 * style or similar element is skipped by searching for its closing tag. Links keep only
 * absolute http(s) targets. The output is text for the model, never rendered as HTML.
 */

/** Elements whose content is never text for the reader. */
const SKIP = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "math",
  "iframe",
  "object",
  "canvas",
  "head",
  "title",
  "nav",
  "footer",
  "aside",
  "form",
  "button",
  "select",
  "textarea",
]);

const BLOCK = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "header",
  "table",
  "thead",
  "tbody",
  "tr",
  "blockquote",
  "figure",
  "figcaption",
  "dl",
  "dt",
  "dd",
  "ul",
  "ol",
  "details",
  "summary",
  "address",
]);

const VOID = new Set(["br", "hr", "img", "input", "meta", "link", "wbr"]);

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  times: "×",
  euro: "€",
  pound: "£",
  laquo: "«",
  raquo: "»",
  deg: "°",
};

export function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});/g,
    (all, body: string) => {
      if (body[0] === "#") {
        const n =
          body[1] === "x" || body[1] === "X"
            ? Number.parseInt(body.slice(2), 16)
            : Number.parseInt(body.slice(1), 10);
        return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)
          ? String.fromCodePoint(n)
          : "";
      }
      return ENTITIES[body.toLowerCase()] ?? all;
    },
  );
}

/** ASCII-only lowercase, so indices line up with the original string. */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]{0,4096})"|'([^']{0,4096})'|([^\\s"'>]{1,4096}))`,
    "i",
  ).exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

export interface Converted {
  title: string;
  markdown: string;
}

/**
 * Bounds that keep a hostile page linear (H-22 review HIGH-1): nesting beyond these depths is
 * read as plain content, and conversion stops once the output reaches `maxChars`.
 */
const MAX_LIST_DEPTH = 16;
const MAX_INDENT = 6;
const MAX_OPEN_LINKS = 16;
const MAX_LABEL = 500;

/** Trailing spaces and tabs off one line, without a backtracking regex. */
function trimLineEnd(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  return end === line.length ? line : line.slice(0, end);
}

export function htmlToMarkdown(
  html: string,
  baseUrl: string,
  options: { maxChars?: number } = {},
): Converted {
  const maxChars = options.maxChars ?? 400_000;
  const lower = asciiLower(html);
  const titleAt = lower.indexOf("<title");
  let title = "";
  if (titleAt !== -1) {
    const open = lower.indexOf(">", titleAt);
    const close = open === -1 ? -1 : lower.indexOf("</title", open);
    if (open !== -1 && close !== -1) {
      title = decodeEntities(
        html.slice(open + 1, Math.min(close, open + 1 + 500)),
      )
        .replace(/\s+/g, " ")
        .trim();
    }
  }

  // Prefer the page's main content when it marks it.
  let start = 0;
  let end = html.length;
  for (const tag of ["main", "article"]) {
    const a = lower.indexOf(`<${tag}`);
    const b = lower.lastIndexOf(`</${tag}`);
    if (a !== -1 && b > a) {
      start = a;
      end = b;
      break;
    }
  }

  // Output as chunks: appending, looking at the tail and wrapping a link's text are all
  // proportional to the piece touched, never to the whole page (no quadratic blow-up).
  const out: string[] = [];
  const lists: { ordered: boolean; n: number }[] = [];
  const links: { href: string | undefined; at: number }[] = [];
  let pre = 0;
  /** Lists and links opened past the depth caps: their closing tags are ignored too. */
  let deepLists = 0;
  let deepLinks = 0;
  let size = 0;

  const push = (s: string) => {
    if (s === "" || size >= maxChars) return;
    const piece = s.length > maxChars - size ? s.slice(0, maxChars - size) : s;
    out.push(piece);
    size += piece.length;
  };
  /** The last `n` characters written (n small). */
  const tail = (n: number): string => {
    let t = "";
    for (let k = out.length - 1; k >= 0 && t.length < n; k--) {
      t = (out[k] ?? "").slice(-(n - t.length)) + t;
    }
    return t.slice(-n);
  };
  const newline = (count: number) => {
    if (out.length === 0) return;
    const t = tail(count);
    let have = 0;
    while (have < t.length && t[t.length - 1 - have] === "\n") have++;
    push("\n".repeat(Math.max(0, count - have)));
  };
  const text = (t: string) => {
    let s = decodeEntities(t);
    if (pre === 0) {
      s = s.replace(/\s+/g, " ");
      const last = tail(1);
      if (last === "" || last === "\n" || last === " ") s = s.trimStart();
    }
    push(s);
  };

  let i = start;
  while (i < end && size < maxChars) {
    const lt = html.indexOf("<", i);
    if (lt === -1 || lt >= end) {
      text(html.slice(i, end));
      break;
    }
    if (lt > i) text(html.slice(i, lt));
    if (lower.startsWith("<!--", lt)) {
      const close = lower.indexOf("-->", lt + 4);
      i = close === -1 ? end : close + 3;
      continue;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) {
      text(html.slice(lt, end));
      break;
    }
    const raw = html.slice(lt + 1, gt);
    i = gt + 1;
    const m = /^(\/?)([a-zA-Z][\w:-]{0,31})/.exec(raw);
    if (!m) {
      // `<!doctype>`, `<?xml>`, or a stray `<` in text.
      if (raw[0] !== "!" && raw[0] !== "?") text(`<${raw}>`);
      continue;
    }
    const closing = m[1] === "/";
    const name = asciiLower(m[2] ?? "");
    const attrs = raw.slice(m[0].length);

    if (!closing && SKIP.has(name)) {
      const close = lower.indexOf(`</${name}`, i);
      if (close === -1) break;
      const after = lower.indexOf(">", close);
      i = after === -1 ? end : after + 1;
      continue;
    }

    const level = /^h([1-6])$/.exec(name)?.[1];
    if (level) {
      newline(2);
      if (!closing) push(`${"#".repeat(Number(level))} `);
      else newline(2);
      continue;
    }
    switch (name) {
      case "br":
        push("\n");
        continue;
      case "hr":
        newline(2);
        push("---");
        newline(2);
        continue;
      case "li": {
        if (closing) continue;
        newline(1);
        const list = lists.at(-1);
        const indent = "  ".repeat(
          Math.min(MAX_INDENT, Math.max(0, lists.length - 1)),
        );
        if (list?.ordered) {
          list.n += 1;
          push(`${indent}${list.n}. `);
        } else push(`${indent}- `);
        continue;
      }
      case "ul":
      case "ol":
        if (closing) {
          if (deepLists > 0) deepLists--;
          else lists.pop();
        } else if (lists.length >= MAX_LIST_DEPTH) deepLists++;
        else lists.push({ ordered: name === "ol", n: 0 });
        newline(lists.length === 0 || closing ? 2 : 1);
        continue;
      case "pre":
        if (closing) {
          pre = Math.max(0, pre - 1);
          if (tail(1) !== "\n") push("\n");
          push("```");
          newline(2);
        } else {
          newline(2);
          pre += 1;
          push("```\n");
        }
        continue;
      case "code":
        if (pre === 0) push("`");
        continue;
      case "strong":
      case "b":
        push("**");
        continue;
      case "em":
      case "i":
        push("_");
        continue;
      case "td":
      case "th":
        if (!closing && !/[\n|]\s*$/.test(tail(8))) push(" | ");
        continue;
      case "img": {
        const alt = attr(attrs, "alt");
        if (alt?.trim()) text(` [image: ${alt.trim()}] `);
        continue;
      }
      case "a": {
        if (!closing) {
          if (links.length >= MAX_OPEN_LINKS) deepLinks++;
          else {
            links.push({
              href: linkTarget(attr(attrs, "href"), baseUrl),
              at: out.length,
            });
          }
          continue;
        }
        if (deepLinks > 0) {
          deepLinks--;
          continue;
        }
        const link = links.pop();
        if (!link?.href || link.at > out.length) continue;
        // Measure before joining: a label past the cap is left as plain text, so the work
        // per closing tag is bounded (every chunk holds at least one character).
        let length = 0;
        for (let k = link.at; k < out.length && length <= MAX_LABEL; k++) {
          length += out[k]?.length ?? 0;
        }
        if (length > MAX_LABEL) continue;
        const label = out.slice(link.at).join("").trim();
        if (label === "" || label.includes("\n")) continue;
        out.splice(
          link.at,
          out.length - link.at,
          `[${label.replace(/[[\]]/g, "")}](${link.href})`,
        );
        continue;
      }
    }
    if (BLOCK.has(name))
      newline(name === "tr" || name === "dd" || name === "dt" ? 1 : 2);
    else if (VOID.has(name)) continue;
  }

  const markdown = out
    .join("")
    .split("\n")
    .map(trimLineEnd)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, markdown };
}

/** An absolute http(s) link target, or nothing (javascript:, data:, mailto: and the rest). */
function linkTarget(
  href: string | undefined,
  base: string,
): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(decodeEntities(href.trim()), base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    url.username = "";
    url.password = "";
    return url.href
      .replace(/\(/g, "%28")
      .replace(/\)/g, "%29")
      .replace(/\s/g, "%20");
  } catch {
    return undefined;
  }
}

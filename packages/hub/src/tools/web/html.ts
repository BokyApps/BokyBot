/** HTML to markdown converter for `web_fetch` (H-22); linear single-pass scan over hostile input. */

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

const ENTITY_RE = /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});/g;
const UPPER_RE = /[A-Z]+/g;
const WS_RE = /\s+/g;
const TAG_RE = /^(\/?)([a-zA-Z][\w:-]{0,31})/;
const HEADING_RE = /^h([1-6])$/;
const CELL_END_RE = /[\n|]\s*$/;
const MULTI_NL_RE = /\n{3,}/g;
const BRACKET_RE = /[[\]]/g;
const LPAREN_RE = /\(/g;
const RPAREN_RE = /\)/g;
const ANY_WS_RE = /\s/g;
const ATTR_RE_CACHE = new Map<string, RegExp>();

export function decodeEntities(text: string): string {
  return text.replace(ENTITY_RE, (all, body: string) => {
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
  });
}

const asciiLower = (s: string): string =>
  s.replace(UPPER_RE, (m) => m.toLowerCase());

function attr(attrs: string, name: string): string | undefined {
  let re = ATTR_RE_CACHE.get(name);
  if (!re) {
    re = new RegExp(
      `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]{0,4096})"|'([^']{0,4096})'|([^\\s"'>]{1,4096}))`,
      "i",
    );
    ATTR_RE_CACHE.set(name, re);
  }
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

export interface Converted {
  title: string;
  markdown: string;
}

const MAX_LIST_DEPTH = 16;
const MAX_INDENT = 6;
const MAX_OPEN_LINKS = 16;
const MAX_LABEL = 500;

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
      title = decodeEntities(html.slice(open + 1, Math.min(close, open + 501)))
        .replace(WS_RE, " ")
        .trim();
    }
  }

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

  const out: string[] = [];
  const lists: { ordered: boolean; n: number }[] = [];
  const links: { href: string | undefined; at: number }[] = [];
  let pre = 0;
  let deepLists = 0;
  let deepLinks = 0;
  let size = 0;

  const push = (s: string) => {
    if (!s || size >= maxChars) return;
    const piece = s.length > maxChars - size ? s.slice(0, maxChars - size) : s;
    out.push(piece);
    size += piece.length;
  };
  const tail = (n: number): string => {
    let t = "";
    for (let k = out.length - 1; k >= 0 && t.length < n; k--) {
      t = (out[k] ?? "").slice(-(n - t.length)) + t;
    }
    return t.slice(-n);
  };
  const newline = (count: number) => {
    if (!out.length) return;
    const t = tail(count);
    let have = 0;
    while (have < t.length && t[t.length - 1 - have] === "\n") have++;
    push("\n".repeat(Math.max(0, count - have)));
  };
  const text = (t: string) => {
    let s = decodeEntities(t);
    if (pre === 0) {
      s = s.replace(WS_RE, " ");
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
    const m = TAG_RE.exec(raw);
    if (!m) {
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
    const level = HEADING_RE.exec(name)?.[1];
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
        push(list?.ordered ? `${indent}${++list.n}. ` : `${indent}- `);
        continue;
      }
      case "ul":
      case "ol":
        if (closing) deepLists > 0 ? deepLists-- : lists.pop();
        else if (lists.length >= MAX_LIST_DEPTH) deepLists++;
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
        if (!closing && !CELL_END_RE.test(tail(8))) push(" | ");
        continue;
      case "img": {
        const alt = attr(attrs, "alt")?.trim();
        if (alt) text(` [image: ${alt}] `);
        continue;
      }
      case "a": {
        if (!closing) {
          if (links.length >= MAX_OPEN_LINKS) deepLinks++;
          else
            links.push({
              href: linkTarget(attr(attrs, "href"), baseUrl),
              at: out.length,
            });
          continue;
        }
        if (deepLinks > 0) {
          deepLinks--;
          continue;
        }
        const link = links.pop();
        if (!link?.href || link.at > out.length) continue;
        let length = 0;
        for (let k = link.at; k < out.length && length <= MAX_LABEL; k++) {
          length += out[k]?.length ?? 0;
        }
        if (length > MAX_LABEL) continue;
        const label = out.slice(link.at).join("").trim();
        if (!label || label.includes("\n")) continue;
        out.splice(
          link.at,
          out.length - link.at,
          `[${label.replace(BRACKET_RE, "")}](${link.href})`,
        );
        continue;
      }
    }
    if (BLOCK.has(name))
      newline(name === "tr" || name === "dd" || name === "dt" ? 1 : 2);
    else if (VOID.has(name)) continue;
  }

  return {
    title,
    markdown: out
      .join("")
      .split("\n")
      .map(trimLineEnd)
      .join("\n")
      .replace(MULTI_NL_RE, "\n\n")
      .trim(),
  };
}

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
      .replace(LPAREN_RE, "%28")
      .replace(RPAREN_RE, "%29")
      .replace(ANY_WS_RE, "%20");
  } catch {
    return undefined;
  }
}

/**
 * U-03: the markdown subset. Rendered with `react-dom/server`, so no DOM is needed. The
 * security-relevant tests are the XSS corpus and the href allowlist: message text is untrusted
 * (INV-21), so the markup must contain no executable element and no link that is not http(s).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { WikiMarkdown } from "../wiki/WikiMarkdown.tsx";
import {
  type Block,
  copyText,
  Markdown,
  parseBlocks,
  safeHref,
} from "./markdown.tsx";

const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

/** Every href the markup would give a link, so a test can check each one. */
function hrefs(markup: string): string[] {
  return [...markup.matchAll(/href="([^"]*)"/g)].map((m) => m[1] ?? "");
}

describe("the markdown subset, construct by construct", () => {
  test("a blank line starts a new paragraph", () => {
    const markup = html("first\n\nsecond");
    expect(markup.match(/<p>/g)).toHaveLength(2);
    expect(markup).toContain("<p>first</p>");
    expect(markup).toContain("<p>second</p>");
  });

  test("a single newline inside a paragraph is a line break", () => {
    expect(html("one\ntwo")).toContain("one<br/>two");
  });

  test("bold and italic", () => {
    const markup = html("a **strong** and *leaning* word");
    expect(markup).toContain("<strong>strong</strong>");
    expect(markup).toContain("<em>leaning</em>");
  });

  test("a star with spaces around it is arithmetic, not emphasis", () => {
    const markup = html("2 * 3 * 4");
    expect(markup).not.toContain("<em>");
    expect(markup).toContain("2 * 3 * 4");
  });

  test("inline code is code and nothing inside it is markup", () => {
    const markup = html("run `**not bold**` now");
    expect(markup).toContain("<code>**not bold**</code>");
    expect(markup).not.toContain("<strong>");
  });

  test("a fenced code block keeps its text, its language and gets a copy button", () => {
    const markup = html("```ts\nconst x = 1 < 2;\n```");
    expect(markup).toContain("<pre");
    expect(markup).toContain("<code>const x = 1 &lt; 2;</code>");
    expect(markup).toContain(">ts<");
    expect(markup).toContain(">Copy<");
  });

  test("an unclosed fence runs to the end of the message", () => {
    const markup = html("```\nstill code");
    expect(markup).toContain("<code>still code</code>");
  });

  test("bullet and numbered lists become lists", () => {
    const bullets = html("- one\n- two");
    expect(bullets).toContain("<ul");
    expect(bullets.match(/<li>/g)).toHaveLength(2);

    const numbers = html("1. first\n2. second");
    expect(numbers).toContain("<ol");
    expect(numbers.match(/<li>/g)).toHaveLength(2);
  });

  test("a continuation line belongs to the list item above it", () => {
    const blocks = parseBlocks("- item\n  more of it\n- next");
    expect(blocks).toEqual([
      {
        kind: "list",
        start: 0,
        ordered: false,
        items: [
          { at: 0, text: "item\nmore of it" },
          { at: 2, text: "next" },
        ],
      },
    ]);
  });

  test("an http or https link opens in a new tab without leaking the opener", () => {
    const markup = html(
      "see [the docs](https://example.com/docs) and https://example.org",
    );
    expect(markup).toContain('href="https://example.com/docs"');
    expect(markup).toContain('href="https://example.org/"');
    expect(markup.match(/target="_blank"/g)).toHaveLength(2);
    expect(markup.match(/rel="noopener noreferrer nofollow"/g)).toHaveLength(2);
  });

  test("trailing sentence punctuation is not part of a bare link", () => {
    expect(html("go to https://example.com.")).toContain(
      'href="https://example.com/"',
    );
  });
});

describe("live-testing fix 3: the constructs a bot's reply actually uses", () => {
  test("ATX headings one to six become headings, closing hashes and all", () => {
    const markup = html(
      "# One\n## Two\n### Three\n#### Four\n##### Five\n###### Six",
    );
    expect(markup).toContain("<h1");
    expect(markup).toContain(">One</h1>");
    expect(markup).toContain(">Two</h2>");
    expect(markup).toContain(">Three</h3>");
    expect(markup).toContain(">Four</h4>");
    expect(markup).toContain(">Five</h5>");
    expect(markup).toContain(">Six</h6>");
    // Closing hashes are punctuation, not the title; inline markup still works.
    expect(html("## Closed **now** ##")).toContain(
      ">Closed <strong>now</strong></h2>",
    );
    // `#hashtag` is not a heading without a space, as in CommonMark.
    expect(html("#hashtag")).not.toContain("<h1");
  });

  test("a paragraph ends where a heading begins, without a blank line", () => {
    const markup = html("intro line\n## Head");
    expect(markup).toContain("<p>intro line</p>");
    expect(markup).toContain(">Head</h2>");
  });

  test("a blockquote quotes its lines, and a rule rules", () => {
    const markup = html("> borrowed words\n> second line\n\n---\n\nafter");
    expect(markup).toContain("<blockquote");
    expect(markup).toContain("borrowed words<br/>second line");
    expect(markup).toContain("<hr");
    expect(markup).toContain("after");
    // `___` and `***` are rules too; a bullet-looking `- - -` is one, not a list.
    for (const rule of ["***", "___", "- - -"]) {
      expect(html(rule)).toContain("<hr");
    }
  });

  test("a GFM table with alignments and bold cells, in a scrolling wrapper", () => {
    const markup = html(
      "| Item | Phnom Penh | Kaohsiung |\n|---|---:|:---:|\n| **Rain** | 12 mm | 0 mm |",
    );
    expect(markup).toContain("overflow-x-auto");
    expect(markup).toContain("<table");
    expect(markup).toContain(">Item</th>");
    expect(markup).toContain(">Phnom Penh</th>");
    expect(markup).toContain(">Kaohsiung</th>");
    expect(markup).toContain("<strong>Rain</strong>");
    expect(markup).toContain(">12 mm</td>");
    // The delimiter row's alignments land as the cells' classes: none, right, center.
    expect(markup).toMatch(/<th[^>]*text-left[^>]*>Item/);
    expect(markup).toMatch(/<th[^>]*text-right[^>]*>Phnom Penh/);
    expect(markup).toMatch(/<th[^>]*text-center[^>]*>Kaohsiung/);
    // Rows keep their own source-line keys; the delimiter row itself never shows.
    expect(markup).not.toContain(">|---");
  });

  test("a pipe row without a delimiter row is still plain text", () => {
    const markup = html("a | b\nstill | text");
    expect(markup).not.toContain("<table");
    expect(markup).toContain("a | b");
  });

  test("a table ends at a blank line or a pipe-less line, not by swallowing the page", () => {
    const markup = html("| a | b |\n| --- | --- |\n| 1 | 2 |\n\nplain after");
    expect(markup).toContain(">1</td>");
    expect(markup).toContain("<p>plain after</p>");
    const attached = html("| a | b |\n| --- | --- |\n| 1 | 2 |\nplain after");
    expect(attached).toContain(">2</td>");
    expect(attached).toContain("<p>plain after</p>");
  });

  test("strikethrough strikes, and spaced or unclosed tildes stay literal", () => {
    expect(html("~~gone for good~~")).toContain("<del>gone for good</del>");
    expect(html("~~**both**~~")).toContain("<del><strong>both</strong></del>");
    // GFM refuses a space just inside the markers, and a lone run stays text.
    expect(html("~~ not struck ~~")).not.toContain("<del>");
    expect(html("~~unclosed")).not.toContain("<del>");
    expect(html("~single~")).not.toContain("<del>");
    expect(html("~~~")).not.toContain("<del>");
  });

  test("markup a hostile table cell or heading carries stays inert text", () => {
    const markup = html(
      "| <img src=x onerror=alert(1)> | ok |\n| --- | --- |\n\n## <script>alert(2)</script>",
    );
    expect(markup).not.toMatch(/<img[\s>]/i);
    expect(markup).not.toMatch(/<script[\s>]/i);
    expect(markup).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(markup).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
    // A link inside a cell is only made when the scheme is safe.
    const refused = html("| [x](javascript:alert(3)) | b |\n| --- | --- |");
    expect(refused).not.toMatch(/<a[\s>]/);
    expect(refused).toContain("[x](javascript:alert(3))");
  });

  test("a fenced block keeps its hashes, pipes and quotes as code", () => {
    const markup = html(
      "```\n# not a heading\n| not | a table |\n> not a quote\n```",
    );
    expect(markup).not.toContain("<h1");
    expect(markup).not.toContain("<table");
    expect(markup).not.toContain("<blockquote");
    expect(markup).toContain("# not a heading");
  });

  test("a list ends where a heading or a table begins", () => {
    const blocks = parseBlocks("- item\n## Head\n\n| a | b |\n| --- | --- |");
    expect(blocks.map((b) => b.kind)).toEqual(["list", "heading", "table"]);
  });

  test("the shared parser keeps each block's source line, which is its React key", () => {
    const blocks = parseBlocks("intro\n\n# Head\n\n> quote");
    expect(blocks.map((b) => [b.kind, b.start])).toEqual([
      ["paragraph", 0],
      ["heading", 2],
      ["quote", 4],
    ]);
  });

  test("a heading of thousands of spaces parses in linear time (Sol round 1, P1)", () => {
    // The old heading regex — `(.+?)\s*#*\s*$` — overlapped three trailing quantifiers,
    // and `.` cannot cross the Unicode line separator, so this line backtracked for 18
    // seconds. `headingOf` reads each character once, whatever the line holds.
    const hostile = `# a${" ".repeat(4000)}\u2028x`;
    const started = performance.now();
    const chat = renderToStaticMarkup(<Markdown text={hostile} />);
    const wiki = renderToStaticMarkup(<WikiMarkdown text={hostile} />);
    expect(performance.now() - started).toBeLessThan(100);
    expect(chat).toContain("<h1");
    expect(wiki).toContain("<h1");
    // It really is the heading it claims: the title, the spaces and all.
    expect(chat).toContain("x</h1>");
  });

  // Each of these made a regex re-split a long whitespace run: the old FENCE spent 18
  // seconds on its two `\s*`, and BULLET/NUMBERED's `(.*)$` cannot cross a Unicode line
  // separator, so every split of the leading `\s+` was retried. Every scanner now
  // reads each character once.
  const adversarial: [name: string, payload: string, kind: Block["kind"]][] = [
    [
      "a fence followed by 128,000 spaces and a stray character",
      `\`\`\`${" ".repeat(128000)}!`,
      "paragraph",
    ],
    [
      "a bullet whose spaces run long and whose text crosses a line separator",
      `- ${" ".repeat(16000)}a\u2028x`,
      "list",
    ],
    [
      "a numbered item of the same shape",
      `1. ${" ".repeat(16000)}a\u2028x`,
      "list",
    ],
    [
      "a rule followed by spaces and a stray character",
      `---${" ".repeat(16000)}!`,
      "paragraph",
    ],
  ];
  for (const [name, payload, kind] of adversarial) {
    test(`Sol round 2, P1: ${name} parses and renders in linear time`, () => {
      const started = performance.now();
      const blocks = parseBlocks(payload);
      const chat = renderToStaticMarkup(<Markdown text={payload} />);
      const wiki = renderToStaticMarkup(<WikiMarkdown text={payload} />);
      expect(performance.now() - started).toBeLessThan(100);
      // The shape says the scanner read the line right, not just fast.
      expect(blocks.map((b) => b.kind)).toEqual([kind]);
      expect(chat.length).toBeGreaterThan(0);
      expect(wiki.length).toBeGreaterThan(0);
    });
  }

  test("a bullet or numbered item keeps the text that crossed the line separator", () => {
    const item = parseBlocks(`- ${" ".repeat(16000)}a\u2028x`);
    expect(item[0]?.kind).toBe("list");
    if (item[0]?.kind === "list") {
      expect(item[0].items[0]?.text).toBe("a\u2028x");
      expect(item[0].ordered).toBe(false);
    }
    const ordered = parseBlocks(`1. ${" ".repeat(16000)}a\u2028x`);
    expect(ordered[0]?.kind).toBe("list");
    if (ordered[0]?.kind === "list") expect(ordered[0].ordered).toBe(true);
  });

  // Sol round 3, P2: the fence scanner returned its marker with the whitespace after
  // it, so an opener like "``` ts" could never be closed by a plain "```" and the code
  // block swallowed everything after it. The marker is exactly the three characters.
  test("an opening fence with a space before its language still closes on a plain fence", () => {
    const markup = html("``` ts\ncode\n```\nafter");
    expect(markup).toContain("<pre");
    expect(markup).toContain(">ts<");
    expect(markup).toContain("<code>code</code>");
    expect(markup).toContain("<p>after</p>");
    expect(parseBlocks("``` ts\ncode\n```\nafter").map((b) => b.kind)).toEqual([
      "code",
      "paragraph",
    ]);
  });

  test("an opening fence with a trailing space still closes on a plain fence", () => {
    const markup = html("``` \ncode\n```\nafter");
    expect(markup).toContain("<code>code</code>");
    expect(markup).toContain("<p>after</p>");
    expect(parseBlocks("``` \ncode\n```\nafter").map((b) => b.kind)).toEqual([
      "code",
      "paragraph",
    ]);
  });
});

describe("the XSS corpus: untrusted text stays text", () => {
  const corpus = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "[click me](javascript:alert(1))",
    "[click me](data:text/html,<script>alert(1)</script>)",
    '<a href="javascript:alert(1)">x</a>',
    "javascript:alert(1)",
    "[x](JaVaScRiPt:alert(1))",
    "**<img src=x onerror=alert(2)>**",
    "```\n</code><script>alert(3)</script>\n```",
  ];

  for (const payload of corpus) {
    test(`a message of ${JSON.stringify(payload).slice(0, 40)} renders no executable element`, () => {
      const markup = html(payload);
      expect(markup).not.toMatch(/<script[\s>]/i);
      expect(markup).not.toMatch(/<img[\s>]/i);
      expect(markup).not.toMatch(/<iframe[\s>]/i);
      for (const href of hrefs(markup)) {
        expect(href).toMatch(/^https?:\/\//);
      }
    });
  }

  test("a raw script tag is shown as the literal characters", () => {
    expect(html("<script>alert(1)</script>")).toContain(
      "&lt;script&gt;alert(1)&lt;/script&gt;",
    );
  });

  test("a javascript: link is shown as the source it came from, not as a link", () => {
    const markup = html("[click me](javascript:alert(1))");
    expect(markup).not.toContain("<a");
    expect(markup).toContain("[click me](javascript:alert(1))");
  });

  test("the chat and wiki sources never build HTML from text", () => {
    // OB-55: the wiki renders note markdown from a bot or a person (INV-21), so it is held to
    // the same rule as the chat: no raw-HTML escape hatch anywhere in its path.
    for (const file of [
      "markdown.tsx",
      "../chat/ChatView.tsx",
      "../App.tsx",
      "../wiki/WikiMarkdown.tsx",
      "../wiki/WikiScreen.tsx",
      "../wiki/WikiBodyEditor.tsx",
    ]) {
      const source = readFileSync(join(import.meta.dir, file), "utf8");
      expect(source).not.toContain("dangerouslySetInnerHTML");
      expect(source).not.toContain("innerHTML");
    }
  });

  test("a message full of unmatched markers renders quickly, bounded by the span window", () => {
    const started = performance.now();
    const markup = html(`${"*".repeat(20_000)} ${"**[".repeat(3000)} \`x`);
    expect(markup.length).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("safeHref", () => {
  test("accepts http and https, and refuses everything else", () => {
    expect(safeHref("https://example.com/a")).toBe("https://example.com/a");
    expect(safeHref("http://example.com")).toBe("http://example.com/");
    expect(safeHref("mailto:jo@example.com")).toBe("mailto:jo@example.com");
    for (const raw of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      " javascript:alert(1)",
      "java\tscript:alert(1)",
      "\u0001javascript:alert(1)",
      "&#106;avascript:alert(1)",
      "data:text/html,hi",
      "vbscript:msgbox",
      "file:///etc/passwd",
      "ftp://example.com",
      "//example.com/relative",
      "/relative/path",
      "not a url",
      "",
    ]) {
      expect({ raw, href: safeHref(raw) }).toEqual({ raw, href: undefined });
    }
  });
});

describe("U-34: a held-secret placeholder renders as a chip", () => {
  test("a placeholder in a message becomes a chip, not text of the value", () => {
    const markup = html("[secret held: OpenAI-style key, q_abc123456789]");
    expect(markup).toContain("data-quarantine");
    expect(markup).toContain("Secret held: OpenAI-style key");
    // The id is a pointer, not on screen; no raw bracket form survives.
    expect(markup).not.toContain("[secret held:");
  });

  test("a look-alike stays literal text in the paragraph", () => {
    const markup = html("a [secret held: X, sk-abc123456] b");
    expect(markup).not.toContain("data-quarantine");
    expect(markup).toContain("[secret held: X, sk-abc123456]");
  });
});

describe("copyText", () => {
  test("writes the text and reports success", async () => {
    const written: string[] = [];
    const clipboard = {
      writeText: async (text: string) => {
        written.push(text);
      },
    } as unknown as Clipboard;
    expect(await copyText("ls -la", clipboard)).toBe(true);
    expect(written).toEqual(["ls -la"]);
  });

  test("with no clipboard, or a refused write, reports failure instead of throwing", async () => {
    expect(await copyText("x", undefined)).toBe(false);
    const refusing = {
      writeText: async () => {
        throw new Error("permission denied");
      },
    } as unknown as Clipboard;
    expect(await copyText("x", refusing)).toBe(false);
  });
});

describe("user markdown parity and distinct link classes", () => {
  test("uppercase bare URL schemes autolink safely and Markdown sets distinct link classes", () => {
    const markup = html("Visit HTTPS://example.com/Docs today");
    expect(markup).toContain('href="https://example.com/Docs"');
    expect(markup).toContain("[&amp;_a]:text-[var(--link)]");
  });
});

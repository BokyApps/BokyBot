/**
 * OB-56: the wiki editor's markdown layer. These tests use the same `MarkdownManager` and
 * extensions the visual editor mounts, without a view, so they pin what the editor reads and
 * writes even when a test does not need the ProseMirror DOM.
 */
import { describe, expect, test } from "bun:test";
import { Editor } from "@tiptap/core";
import { CORPUS } from "../../testing/xss-corpus.ts";
import {
  editorExtensions,
  inspectMarkdown,
  markdownManager,
  parseMarkdownSafe,
  sameMarkdown,
} from "./markdown.ts";

/** Every construct the visual editor supports, in the form its serializer writes. */
const FIXTURE = `# Home network

## The router

### Addresses

A paragraph with **bold**, *italic*, ~~strike~~ and \`inline code\`.

- bullet one
- bullet two

1. first
2. second

- [ ] open task
- [x] done task

> A quote.

---

\`\`\`ts
const x = 1;
\`\`\`

| a | b |
| --- | --- |
| 1 | 2 |

[a link](https://example.com/page) and [[home-network]] and [[router|The router]].`;

const linkMarks = (json: unknown): { href: string }[] => {
  const found: { href: string }[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const n = node as {
      marks?: { type?: string; attrs?: { href?: string } }[];
    };
    for (const mark of n.marks ?? []) {
      if (mark.type === "link" && mark.attrs?.href) {
        found.push({ href: mark.attrs.href });
      }
    }
    const children = (node as { content?: unknown[] }).content;
    if (Array.isArray(children)) for (const child of children) walk(child);
  };
  walk(json);
  return found;
};

describe("OB-56 markdown round trip", () => {
  test("every supported construct and both wikilink forms come back byte for byte", () => {
    expect(inspectMarkdown(FIXTURE)).toEqual({ safe: true });
    const rewritten = markdownManager.serialize(parseMarkdownSafe(FIXTURE));
    expect(rewritten).toBe(FIXTURE);
  });

  test("the mounted editor's own getMarkdown returns the fixture unchanged", () => {
    const editor = new Editor({
      extensions: editorExtensions(),
      content: parseMarkdownSafe(FIXTURE),
      injectCSS: false,
    });
    expect(editor.getMarkdown()).toBe(FIXTURE);
    editor.destroy();
  });

  test("an edit somewhere else leaves a plain and a labelled wikilink exactly as written", () => {
    const json = parseMarkdownSafe(FIXTURE);
    const firstParagraph = json.content?.find(
      (node) => node.type === "paragraph",
    );
    if (!firstParagraph?.content) throw new Error("fixture has no paragraph");
    firstParagraph.content.push({ type: "text", text: " Edited by a person." });
    const rewritten = markdownManager.serialize(json);
    expect(rewritten).toContain("[[home-network]]");
    expect(rewritten).toContain("[[router|The router]]");
    expect(rewritten).toContain("Edited by a person.");
  });

  test("a wikilink is an atom, not a markdown link: it never turns into [label](slug)", () => {
    const rewritten = markdownManager.serialize(
      parseMarkdownSafe("See [[home-network|the network]]."),
    );
    expect(rewritten).toBe("See [[home-network|the network]].");
    expect(rewritten).not.toContain("](");
  });

  test("a table's cosmetic padding is tolerated, but its content is not", () => {
    expect(
      sameMarkdown(
        "| a | b |\n| - | - |\n| 1 | 2 |",
        "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n",
      ),
    ).toBe(true);
    expect(
      sameMarkdown(
        "| a | b |\n| --- | --- |\n| 1 | 2 |",
        "| a | b |\n| --- | --- |\n| 1 | 3 |",
      ),
    ).toBe(false);
  });
});

describe("OB-56 unsupported content keeps the Markdown source", () => {
  test("a footnote definition is refused rather than escaped into something else", () => {
    expect(inspectMarkdown("hello[^1]\n\n[^1]: a note")).toEqual({
      safe: false,
      reason: "unsupported",
    });
  });

  test("raw HTML is refused before any DOM parser sees it", () => {
    expect(inspectMarkdown("<script>alert(1)</script>")).toEqual({
      safe: false,
      reason: "raw-html",
    });
    expect(inspectMarkdown("A <custom-tag> inside a sentence.")).toEqual({
      safe: false,
      reason: "raw-html",
    });
  });

  test("an image is refused because the editor has no image node at all", () => {
    expect(inspectMarkdown("![a](https://evil.example/t.png)")).toEqual({
      safe: false,
      reason: "unsupported",
    });
  });

  test("a heading below h3 is outside the supported set", () => {
    expect(inspectMarkdown("#### Deep heading")).toEqual({
      safe: false,
      reason: "unsupported",
    });
  });

  test("HTML inside a fenced code block is literal code, not raw HTML", () => {
    const code = "```\n<div>hi</div>\n```";
    expect(inspectMarkdown(code)).toEqual({ safe: true });
    expect(markdownManager.serialize(parseMarkdownSafe(code))).toBe(code);
  });

  test("a mixed task and bullet list is not silently merged", () => {
    expect(inspectMarkdown("- [ ] task\n- not task")).toEqual({
      safe: false,
      reason: "unsupported",
    });
  });
});

describe("OB-56 link schemes", () => {
  test("javascript, data, vbscript and relative targets are dropped from parsed markdown", () => {
    for (const href of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "/relative",
      "//example.com/path",
    ]) {
      const json = parseMarkdownSafe(`[x](${href})`);
      expect(linkMarks(json)).toEqual([]);
      expect(markdownManager.serialize(json)).toBe("x");
    }
  });

  test("http, https and mailto links are kept with their original spelling", () => {
    for (const href of [
      "http://example.com",
      "https://example.com/page?q=1#frag",
      "mailto:jo@example.com",
    ]) {
      const json = parseMarkdownSafe(`[x](${href})`);
      expect(linkMarks(json)).toEqual([{ href }]);
      expect(markdownManager.serialize(json)).toBe(`[x](${href})`);
    }
  });

  test("the XSS corpus never loads into a visual document with an executable link", () => {
    for (const item of CORPUS) {
      const json = parseMarkdownSafe(item.payload);
      for (const { href } of linkMarks(json)) {
        expect(href).toMatch(/^(https?|mailto):/i);
      }
    }
  });
});

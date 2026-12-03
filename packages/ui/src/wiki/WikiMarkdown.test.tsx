/**
 * OB-55: the wiki's markdown. The chat subset is tested in `../markdown.test.tsx`; this adds
 * the constructs a note uses — headings, quotes, rules, tables, task lists and wikilinks — and
 * checks that the renderer still makes no HTML from a page's text (INV-21).
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseWikiBlocks, WikiMarkdown } from "./WikiMarkdown.tsx";

const render = (
  text: string,
  options: {
    knownSlugs?: ReadonlySet<string>;
    onOpenPage?: (slug: string) => void;
    onCreatePage?: (slug: string, label: string) => void;
  } = {},
) => renderToStaticMarkup(<WikiMarkdown text={text} {...options} />);

describe("OB-55 the wiki's markdown constructs", () => {
  test("headings one to three become headings, and a fourth level stays text", () => {
    const markup = render("# Plan\n\n## Steps\n\n### Detail\n\n#### Deeper");
    expect(markup).toContain("<h1");
    expect(markup).toContain(">Plan</h1>");
    expect(markup).toContain(">Steps</h2>");
    expect(markup).toContain(">Detail</h3>");
    expect(markup).toContain("#### Deeper");
  });

  test("a quote is a blockquote and a rule is a rule, with their text intact", () => {
    const markup = render("> Ask first\n> then act\n\n---\n\nafter");
    expect(markup).toContain("<blockquote");
    expect(markup).toContain("Ask first");
    expect(markup).toContain("then act");
    expect(markup).toContain("<hr");
    expect(markup).toContain("after");
  });

  test("a pipe table becomes a real table, head and rows, with inline markup inside cells", () => {
    const markup = render(
      "| Name | State |\n| --- | --- |\n| Router | **up** |\n| NAS | down |",
    );
    expect(markup).toContain("<table");
    expect(markup).toContain("<th");
    expect(markup).toContain(">Name</th>");
    expect(markup).toContain(">State</th>");
    expect(markup).toContain(">Router</td>");
    expect(markup).toContain("<strong>up</strong>");
    expect(markup).toContain(">NAS</td>");
    expect(markup).toContain(">down</td>");
    // Not a table when there is no separator line.
    expect(render("a | b")).not.toContain("<table");
  });

  test("a task list is a read-only checkbox: done, not done, and never a toggle", () => {
    const markup = render("- [ ] buy milk\n- [x] pay bill");
    expect(markup.match(/type="checkbox"/g)).toHaveLength(2);
    expect(markup).toContain('aria-label="Not done: buy milk"');
    expect(markup).toContain('aria-label="Done: pay bill"');
    expect(markup.match(/disabled=""/g)).toHaveLength(2);
    expect(markup).toContain('readOnly=""');
    expect(markup).toContain("line-through");
  });

  test("a fenced code block keeps its hashes, quotes and pipes as code", () => {
    const markup = render(
      "```md\n# not a heading\n> not a quote\n| not | a table |\n```",
    );
    expect(markup).toContain("# not a heading");
    expect(markup).toContain("&gt; not a quote");
    expect(markup).not.toContain("<h1");
    expect(markup).not.toContain("<blockquote");
    expect(markup).not.toContain("<table");
  });

  test("a wikilink to a page is a button that opens it, and shows the label after the pipe", () => {
    const opened: string[] = [];
    const markup = render("See [[router|the router]] and [[homelab]].", {
      knownSlugs: new Set(["router", "homelab"]),
      onOpenPage: (slug) => opened.push(slug),
    });
    expect(markup).toContain('aria-label="the router"');
    expect(markup).toContain(">the router</button>");
    expect(markup).toContain('aria-label="homelab"');
    expect(markup).not.toContain("(create page)");
    expect(opened).toEqual([]);
  });

  test("a wikilink to a missing page is styled as missing and offers to create it", () => {
    const created: [string, string][] = [];
    const markup = render("See [[Ghost page]] and [[old-name|Older name]].", {
      knownSlugs: new Set(),
      onCreatePage: (slug, label) => created.push([slug, label]),
    });
    expect(markup).toContain('aria-label="Ghost page (create page)"');
    expect(markup).toContain('aria-label="Older name (create page)"');
    expect(markup).toContain("decoration-dashed");
    expect(created).toEqual([]);
  });

  test("a raw source citation is not a page link, so it stays literal", () => {
    const markup = render("From [[raw/2026-11-04-notes]].", {
      knownSlugs: new Set(),
    });
    expect(markup).not.toContain("<button");
    expect(markup).toContain("[[raw/2026-11-04-notes]]");
  });

  test("a javascript: link in a page is shown as its source, never as a link", () => {
    const markup = render("[x](javascript:alert(1))");
    expect(markup).not.toContain("<a ");
    expect(markup).not.toContain('javascript:alert(1)"');
    expect(markup).toContain("javascript:alert(1)");
  });

  test("parseWikiBlocks keeps each block's source line, which is its React key", () => {
    const blocks = parseWikiBlocks(
      "intro\n\n# Head\n\n| a | b |\n| --- | --- |\n| 1 | 2 |",
    );
    expect(blocks.map((block) => [block.kind, block.start])).toEqual([
      ["paragraph", 0],
      ["heading", 2],
      ["table", 4],
    ]);
  });
});

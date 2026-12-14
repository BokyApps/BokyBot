/**
 * OB-55: the wiki's markdown, beside the chat's (`../markdown.tsx`).
 *
 * A wiki page is written by a bot or a person and is untrusted text (INV-21), so this never
 * builds HTML: every value is a React text child, and a link is only made when `safeHref` —
 * the chat renderer's own scheme check — accepts it. Headings, quotes, rules and tables
 * are parsed and rendered by the chat's own shared implementation (live-testing fix 3 gave
 * the chat the wiki's constructs); one knob differs: a note caps its headings at three
 * levels, so a deeper one stays ordinary text. What is left here is the wiki's own: read-only
 * task checkboxes and `[[wikilinks]]`.
 *
 * The wikilink buttons are the one piece of behaviour: an existing page opens, a missing one
 * offers to create it. A `[[raw/<id>]]` citation is a source, not a page, and stays text.
 */
import {
  type Block,
  CodeBlock,
  HeadingBlock,
  lines,
  parseBlocks,
  QuoteBlock,
  RuleBlock,
  TableBlock,
  type WikiLinkHandlers,
} from "../shared/markdown.tsx";

export interface WikiMarkdownProps {
  text: string;
  /** Every page the wiki lists. A link to anything else is shown as missing. */
  knownSlugs?: ReadonlySet<string>;
  onOpenPage?: ((slug: string) => void) | undefined;
  onCreatePage?: ((slug: string, label: string) => void) | undefined;
}

/** A wiki note stops at three heading levels; the chat renders one to six. */
const MAX_WIKI_HEADING = 3;

/**
 * Splits a page into blocks: the chat's shared parser, with the wiki's heading cap. Pure, so
 * the shape is testable without React. A `#### Deeper` than the cap is not an error — it
 * stays the note's ordinary text.
 */
export function parseWikiBlocks(source: string): Block[] {
  return parseBlocks(source, { maxHeading: MAX_WIKI_HEADING });
}

/** `[ ]`, `[x]` or `[X]` at the start of a list item: a read-only checkbox. */
const TASK = /^\[([ xX])\]\s+(.*)$/s;

function WikiBlockView({
  block,
  wiki,
}: {
  block: Block;
  wiki: WikiLinkHandlers;
}) {
  switch (block.kind) {
    case "heading":
      return <HeadingBlock block={block} wiki={wiki} />;
    case "quote":
      return <QuoteBlock block={block} wiki={wiki} />;
    case "rule":
      return <RuleBlock />;
    case "table":
      return <TableBlock block={block} wiki={wiki} />;
    case "code":
      return <CodeBlock lang={block.lang} text={block.text} />;
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      const anyTask = block.items.some((item) => TASK.test(item.text));
      return (
        <Tag
          className={`${anyTask ? "list-none" : block.ordered ? "list-decimal" : "list-disc"} space-y-1 pl-5`}
        >
          {block.items.map((item) => {
            const task = TASK.exec(item.text);
            if (!task)
              return <li key={item.at}>{lines(item.text, 0, wiki)}</li>;
            const done = task[1] !== " ";
            const text = task[2] ?? "";
            return (
              <li key={item.at} className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={done}
                  disabled
                  readOnly
                  aria-label={`${done ? "Done" : "Not done"}: ${text.slice(0, 80)}`}
                  className="mt-1 accent-accent"
                />
                <span className={done ? "text-muted line-through" : undefined}>
                  {lines(text, 0, wiki)}
                </span>
              </li>
            );
          })}
        </Tag>
      );
    }
    case "paragraph":
      return <p>{lines(block.text, 0, wiki)}</p>;
  }
}

/**
 * Renders a page's body. Safe for any untrusted string: a missing page link is only a
 * button that asks the screen to make one, never a URL.
 */
export function WikiMarkdown({
  text,
  knownSlugs = EMPTY_SLUGS,
  onOpenPage,
  onCreatePage,
}: WikiMarkdownProps) {
  const wiki: WikiLinkHandlers = { knownSlugs, onOpenPage, onCreatePage };
  return (
    <div className="flex flex-col gap-2 break-words [overflow-wrap:anywhere] [&_a]:font-medium [&_a]:text-[var(--link)] [&_a]:underline [&_a]:underline-offset-2">
      {parseWikiBlocks(text).map((block) => (
        <WikiBlockView key={block.start} block={block} wiki={wiki} />
      ))}
    </div>
  );
}

const EMPTY_SLUGS: ReadonlySet<string> = new Set();

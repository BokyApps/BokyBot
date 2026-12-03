/**
 * SEC-11: the XSS corpus. Each payload is untrusted message text (INV-21). It is rendered through
 * the markdown renderer and through the chat view that hosts it, and the markup must be inert:
 * no executable or embedding element, no event-handler attribute, no link or source outside
 * http(s)/mailto, and the payload's own characters still visible as text.
 *
 * Rendered with `react-dom/server`, as the other UI tests are, so no DOM library is needed. React
 * escapes every text node and attribute value, so each `<` in the markup starts a real tag and
 * the tag scan below cannot be fooled by text that merely looks like markup.
 */
import { describe, expect, test } from "bun:test";
import type { Message, SkillProposal } from "@bokybot/protocol";
import { MessageId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { skillProposal } from "../../testing/skill-proposal.ts";
import { CORPUS } from "../../testing/xss-corpus.ts";
import { ChatView } from "../chat/index.ts";
import { SkillsPanel } from "../connectors/SkillsPanel.tsx";
import {
  SignInOption,
  SignInWaiting,
  type WizardClient,
} from "../onboarding/OnboardingWizard.tsx";
import { httpsLink } from "../onboarding/onboarding.ts";
import { authApi } from "../settings/auth-api.ts";
import { WikiMarkdown } from "../wiki/WikiMarkdown.tsx";
import { Markdown } from "./markdown.tsx";

/** Every start tag in the markup, with its attributes. React's output has no other `<`. */
function elements(
  markup: string,
): { name: string; attrs: Map<string, string> }[] {
  return [
    ...markup.matchAll(
      /<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=>/]+="[^"]*")*)\s*\/?>/g,
    ),
  ].map((m) => ({
    name: (m[1] ?? "").toLowerCase(),
    attrs: new Map(
      [...(m[2] ?? "").matchAll(/([^\s=]+)="([^"]*)"/g)].map((a) => [
        (a[1] ?? "").toLowerCase(),
        a[2] ?? "",
      ]),
    ),
  }));
}

/** The text a reader sees: tags removed, React's escapes undone (`&amp;` last). */
function visibleText(markup: string): string {
  return markup
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
}

const EXECUTABLE_OR_EMBEDDING = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "base",
  "meta",
  "link",
  "style",
  "img",
  "svg",
  "math",
]);
const SOURCE_ATTRS = new Set([
  "src",
  "srcdoc",
  "action",
  "formaction",
  "data",
  "poster",
  "background",
  "xlink:href",
]);
const ALLOWED_HREF = /^(https?:\/\/|mailto:)/;

/** The assertions every corpus payload must pass, whichever view rendered it. */
function assertInert(markup: string, visible: string): void {
  for (const el of elements(markup)) {
    expect(EXECUTABLE_OR_EMBEDDING.has(el.name) ? el.name : null).toBeNull();
    for (const [attr, value] of el.attrs) {
      expect(attr.startsWith("on") ? attr : null).toBeNull();
      expect(SOURCE_ATTRS.has(attr) ? attr : null).toBeNull();
      if (attr === "href") {
        expect(ALLOWED_HREF.test(value) ? null : value).toBeNull();
      }
    }
    if (el.name === "a" && el.attrs.has("href")) {
      const rel = el.attrs.get("rel") ?? "";
      expect(rel).toContain("noopener");
      expect(rel).toContain("noreferrer");
    }
  }
  expect(visibleText(markup)).toContain(visible);
}

describe("the XSS corpus through the markdown renderer", () => {
  for (const c of CORPUS) {
    test(`a message with ${c.name} renders as inert text`, () => {
      assertInert(
        renderToStaticMarkup(<Markdown text={c.payload} />),
        c.visible,
      );
    });
  }

  test("a 200 KB run of brackets and parentheses renders within a second", () => {
    const payload = "[(".repeat(100_000);
    const started = performance.now();
    const markup = renderToStaticMarkup(<Markdown text={payload} />);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(markup).not.toContain("<a ");
    expect(visibleText(markup)).toContain("[(");
  });

  // SEC-11 review M-1 and L-2: each took seconds before the fix, at the message size cap.
  for (const [name, payload] of [
    ["a URL ending in 64K dots", `http://${".".repeat(63_000)}a`],
    [
      "a URL ending in 64K dots and nothing after",
      `http://${".".repeat(63_000)}`,
    ],
    ["thousands of refused bare URLs", "/http://%".repeat(7_000)],
  ] as const) {
    test(`${name} renders within a second`, () => {
      const started = performance.now();
      renderToStaticMarkup(<Markdown text={payload} />);
      expect(performance.now() - started).toBeLessThan(1000);
    });
  }

  test("a link's real destination is in its title, whatever its label says", () => {
    const markup = renderToStaticMarkup(
      <Markdown text="[bank.example](https://evil.example/login)" />,
    );
    expect(markup).toContain('title="https://evil.example/login"');
  });

  test("hostile schemes in headings, GFM table cells, blockquotes, strikethrough and unicode whitespace stay inert", () => {
    const cases = [
      "# [h1](javascript:alert(1))",
      "## [h2](java\tscript:alert(1))",
      "### [h3](\u0000javascript:alert(1))",
      "#### [h4](\u00a0javascript:alert(1))",
      "##### [h5](\u200bjavascript:alert(1))",
      "###### [h6](\ufeffvbscript:msgbox(1))",
      "> [q1](javascript:alert(1))\n> [q2](data:text/html,<script>alert(1)</script>)\n> ~~[q3](vbscript:1)~~",
      "| h1 | h2 |\n| --- | --- |\n| [t1](javascript:alert(1)) | ~~[t2](data:text/html,x)~~ |\n| **[t3](\u0009javascript:alert(1))** | *[t4](file:///etc/passwd)* |",
      "~~[strike](javascript:alert(1))~~",
      "[[https://evil.example](https://ok.example)](javascript:alert(1))",
    ];
    for (const payload of cases) {
      const markup = renderToStaticMarkup(<Markdown text={payload} />);
      assertInert(markup, "");
      expect(markup).not.toMatch(/href="(?!https?:|mailto:)[^"]*"/i);
    }
  });

  test("nested links and wiki buttons inside a link label never produce nested interactive elements", () => {
    const bareInLink = renderToStaticMarkup(
      <Markdown text="[https://evil.example](https://ok.example)" />,
    );
    expect(bareInLink).not.toMatch(/<a\b[^>]*>.*?<a\b/i);
    expect(bareInLink).toContain('href="https://ok.example/"');

    const boldBareInLink = renderToStaticMarkup(
      <Markdown text="[**https://evil.example**](https://ok.example)" />,
    );
    expect(boldBareInLink).not.toMatch(/<a\b[^>]*>.*?<a\b/i);

    const wikiInLink = renderToStaticMarkup(
      <WikiMarkdown
        text="[see [[x]]](https://ok.example)"
        knownSlugs={new Set(["x"])}
      />,
    );
    expect(wikiInLink).not.toMatch(/<a\b[^>]*>.*?<button\b/i);
  });

  for (const [name, payload] of [
    [
      "ATX heading with 50K spaces and U+2028",
      `# a${" ".repeat(50_000)}\u2028x`,
    ],
    ["fence with 50K spaces", `\`\`\`${" ".repeat(50_000)}!`],
    ["unclosed wikilinks in a table header", `${"[[".repeat(20_000)}|\n---`],
    ["50K blockquote markers", "> ".repeat(25_000)],
    ["50K unmatched inline markers", "**a *b ~~c ".repeat(4_000)],
  ] as const) {
    test(`ReDoS probe (${name}) renders within a second`, () => {
      const started = performance.now();
      renderToStaticMarkup(<Markdown text={payload} />);
      expect(performance.now() - started).toBeLessThan(1000);
    });
  }
});

describe("OB-55 the XSS corpus through the wiki renderer", () => {
  for (const c of CORPUS) {
    test(`a wiki page with ${c.name} renders as inert text`, () => {
      assertInert(
        renderToStaticMarkup(
          <WikiMarkdown text={c.payload} knownSlugs={new Set(["x"])} />,
        ),
        c.visible,
      );
    });
  }
});

describe("the XSS corpus through the chat view that hosts the message", () => {
  const answer = (text: string): Message => ({
    ...f.answer,
    id: MessageId.parse("msg_xss000000001"),
    text,
  });

  for (const c of CORPUS) {
    test(`a chat answer with ${c.name} renders as inert text`, () => {
      const markup = renderToStaticMarkup(
        <ChatView
          conversations={[f.conversation]}
          selected={f.conversation}
          messages={[answer(c.payload)]}
          onSelect={() => {}}
          onSend={async () => {}}
        />,
      );
      assertInert(markup, c.visible);
    });
  }
});

// U-10: the first-run wizard draws text the Hub hands it (a device's name, a sign-in's label and
// code, the sign-in page's address). A hostile Hub, provider or node controls each one.
describe("the XSS corpus through the first-run wizard", () => {
  const client = {} as unknown as WizardClient;
  const api = authApi({
    fetch: async () => {
      throw new Error("no hub while rendering");
    },
  });

  for (const c of CORPUS) {
    test(`a sign-in labelled with ${c.name} renders as inert text`, () => {
      const markup = renderToStaticMarkup(
        <SignInOption
          client={client}
          api={api}
          totp={false}
          label={c.payload}
          subscription="xai"
          onAdded={() => {}}
        />,
      );
      assertInert(markup, c.visible);
    });

    test(`a sign-in code and page address of ${c.name} render as inert text, and only https is linked`, () => {
      const markup = renderToStaticMarkup(
        <SignInWaiting
          userCode={c.payload}
          link={httpsLink(c.payload)}
          onCancel={() => {}}
        />,
      );
      assertInert(markup, c.visible);
      for (const el of elements(markup)) {
        const href = el.attrs.get("href");
        if (href !== undefined) expect(href).toStartWith("https://");
      }
    });
  }

  test("a sign-in page address that only looks like https is never linked", () => {
    for (const uri of [
      "javascript:alert(1)//https://accounts.x.ai/",
      " javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "http://accounts.x.ai/device",
      "//evil.example/device",
      "https:/\\evil.example",
      "vbscript:msgbox(1)",
    ]) {
      const link = httpsLink(uri);
      if (link !== undefined) expect(new URL(link).protocol).toBe("https:");
      const markup = renderToStaticMarkup(
        <SignInWaiting userCode="ABCD-1234" link={link} onCancel={() => {}} />,
      );
      for (const el of elements(markup)) {
        const href = el.attrs.get("href");
        if (href !== undefined) expect(href).toStartWith("https://");
      }
    }
  });
});

// U-31: the skills panel draws a draft's SKILL.md, description and diff (INV-14). A draft is
// model output about a run that may have read untrusted content (INV-21), so a hostile draft
// must come out as text and never as a live element.
describe("the XSS corpus through the skills panel", () => {
  const never = () => new Promise<never>(() => {});
  for (const c of CORPUS) {
    test(`a draft whose text is ${c.name} renders as inert text`, () => {
      const draft: SkillProposal = {
        ...skillProposal(),
        kind: "refine",
        description: c.payload,
        content: `---\nname: disk-check\n---\n${c.payload}\n`,
        diff: `@@ 1 unchanged line @@\n ${c.payload}\n`,
      };
      const markup = renderToStaticMarkup(
        <SkillsPanel
          client={{
            skillProposals: never,
            skillApproveProposal: never,
            skillRejectProposal: never,
          }}
          api={authApi({
            fetch: async () => {
              throw new Error("no hub while rendering");
            },
          })}
          totp={false}
          initialProposals={[draft]}
        />,
      );
      assertInert(markup, c.visible);
    });
  }
});

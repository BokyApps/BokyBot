import { describe, expect, test } from "bun:test";
import type { Bot, UserId } from "@bokybot/protocol";
import type { Lookup } from "../../providers/hosts.ts";
import type { FetchLike } from "../../providers/types.ts";
import { webFetchTool } from "./fetch.ts";
import { decodeEntities, htmlToMarkdown } from "./html.ts";
import {
  braveSearch,
  cleanHit,
  type SearchBackend,
  searchBackendFor,
  searxngSearch,
  tavilySearch,
  webSearchTool,
} from "./search.ts";

const ctx = () => ({
  userId: "user_test00" as UserId,
  // web tools don't read the bot.
  bot: { skills: [] } as unknown as Bot,
  signal: new AbortController().signal,
  tainted: false,
});

// ── htmlToMarkdown ──────────────────────────────────────────────────────────────

describe("H-22 htmlToMarkdown", () => {
  test("keeps headings, paragraphs, lists, links and code; drops scripts, styles and nav", () => {
    const { title, markdown } = htmlToMarkdown(
      `<html><head><title>The &amp; Page</title><style>p{}</style></head><body>
       <nav><a href="/home">Home</a></nav>
       <h1>Hello</h1><p>Some <b>bold</b> and <em>soft</em> text with a
       <a href="/docs?x=1">relative link</a> and <a href="javascript:alert(1)">bad</a>.</p>
       <script>steal()</script>
       <ul><li>one</li><li>two<ol><li>a</li><li>b</li></ol></li></ul>
       <pre><code>const x = 1;
  indented</code></pre>
       <footer>© me</footer></body></html>`,
      "https://example.com/start",
    );
    expect(title).toBe("The & Page");
    expect(markdown).toContain("# Hello");
    expect(markdown).toContain("**bold**");
    expect(markdown).toContain("_soft_");
    expect(markdown).toContain("[relative link](https://example.com/docs?x=1)");
    expect(markdown).toContain(" bad.");
    expect(markdown).not.toContain("javascript");
    expect(markdown).not.toContain("steal");
    expect(markdown).not.toContain("p{}");
    expect(markdown).not.toContain("Home");
    expect(markdown).not.toContain("© me");
    expect(markdown).toContain("- one");
    expect(markdown).toContain("  1. a");
    expect(markdown).toContain("  2. b");
    expect(markdown).toContain("```\nconst x = 1;\n  indented\n```");
  });

  test("prefers the page's <main> when it has one", () => {
    const { markdown } = htmlToMarkdown(
      "<div>chrome</div><main><p>the article</p></main><div>more chrome</div>",
      "https://example.com/",
    );
    expect(markdown).toBe("the article");
  });

  test("decodes named and numeric entities, and drops invalid code points", () => {
    expect(
      decodeEntities("a&nbsp;b &lt;i&gt; &#x41;&#66; &#xD800; &bogus;"),
    ).toBe("a b <i> AB  &bogus;");
  });

  test("a link's target can't break out of the markdown link syntax", () => {
    const { markdown } = htmlToMarkdown(
      `<a href="https://e.com/a)(b c">x</a>`,
      "https://e.com/",
    );
    expect(markdown).toBe("[x](https://e.com/a%29%28b%20c)");
  });

  test("hostile markup is converted in linear time", () => {
    const inputs = [
      "<".repeat(1_000_000),
      "<a ".repeat(300_000),
      `${"<p>".repeat(200_000)}x`,
      `${'<a href="https://e.com/">'.repeat(50_000)}x${"</a>".repeat(50_000)}`,
      `<script>${"x".repeat(1_000_000)}`,
      `${"y".repeat(1_000_000)}${"<span>a</span>".repeat(50_000)}`,
    ];
    for (const html of inputs) {
      const started = performance.now();
      htmlToMarkdown(html, "https://e.com/");
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });
});

// ── web_fetch ───────────────────────────────────────────────────────────────────

interface Sent {
  url: string;
  headers: Record<string, string>;
  redirect: string | undefined;
}

function fetchHarness(
  pages: Record<
    string,
    { status?: number; body?: string; type?: string; location?: string }
  >,
  addresses: Record<string, string> = {},
) {
  const sent: Sent[] = [];
  const fetch: FetchLike = async (url, init) => {
    sent.push({
      url: String(url),
      headers: { ...(init?.headers as Record<string, string>) },
      redirect: init?.redirect,
    });
    const page = pages[String(url)];
    if (!page) throw new Error("ECONNREFUSED");
    return new Response(page.body ?? "", {
      status: page.status ?? 200,
      headers: {
        "content-type": page.type ?? "text/html; charset=utf-8",
        ...(page.location ? { location: page.location } : {}),
      },
    });
  };
  const lookup: Lookup = async (host) => [addresses[host] ?? "93.184.216.34"];
  return { sent, fetch, lookup };
}

describe("H-22 web_fetch", () => {
  test("fetches a public page as markdown with its title and source, sending no credentials", async () => {
    const h = fetchHarness({
      "https://example.com/": {
        body: "<title>Example</title><h1>Hi</h1><p>Body text</p>",
      },
    });
    const tool = webFetchTool(h);
    const result = await tool.run({ url: "https://example.com/" }, ctx());
    expect(result.status).toBe("ok");
    expect(result.output).toBe(
      "# Example\nSource: https://example.com/\n\n# Hi\n\nBody text",
    );
    expect(h.sent[0]?.redirect).toBe("manual");
    expect(Object.keys(h.sent[0]?.headers ?? {}).sort()).toEqual([
      "accept",
      "user-agent",
    ]);
    expect(tool.source).toBe("web");
    expect(tool.def.spec).toMatchObject({
      targetable: false,
      egress: true,
      risk: "read",
    });
  });

  test("a private, loopback, link-local or metadata address is refused before anything is sent", async () => {
    for (const address of ["127.0.0.1", "10.0.0.2", "169.254.169.254", "::1"]) {
      const h = fetchHarness({}, { "intranet.example": address });
      const result = await webFetchTool(h).run(
        { url: "http://intranet.example/admin" },
        ctx(),
      );
      expect(result.error?.code).toBe("blocked_address");
      expect(result.output).not.toContain("intranet");
      expect(h.sent).toHaveLength(0);
    }
  });

  test("a redirect to a private address is refused at that hop", async () => {
    const h = fetchHarness(
      {
        "https://example.com/go": {
          status: 302,
          location: "http://169.254.169.254/latest/meta-data/",
        },
      },
      {},
    );
    const result = await webFetchTool(h).run(
      { url: "https://example.com/go" },
      ctx(),
    );
    expect(result.error?.code).toBe("blocked_address");
    expect(h.sent.map((s) => s.url)).toEqual(["https://example.com/go"]);
  });

  test("redirects are followed by hand and capped", async () => {
    const pages: Record<string, { status: number; location: string }> = {};
    for (let i = 0; i < 10; i++) {
      pages[`https://example.com/${i}`] = {
        status: 301,
        location: `/${i + 1}`,
      };
    }
    const h = fetchHarness(pages);
    const result = await webFetchTool({ ...h, maxRedirects: 3 }).run(
      { url: "https://example.com/0" },
      ctx(),
    );
    expect(result.error?.code).toBe("too_many_redirects");
    expect(h.sent).toHaveLength(4);
  });

  test("a URL with a user or password is refused", async () => {
    const h = fetchHarness({});
    const result = await webFetchTool(h).run(
      { url: "https://me:secret@example.com/" },
      ctx(),
    );
    expect(result.error?.code).toBe("invalid_url");
    expect(result.output).not.toContain("secret");
    expect(h.sent).toHaveLength(0);
  });

  test("binary content is refused; JSON and plain text come back as they are", async () => {
    const h = fetchHarness({
      "https://example.com/a.png": { body: "PNG", type: "image/png" },
      "https://example.com/a.json": {
        body: '{"a":1}',
        type: "application/json",
      },
    });
    const tool = webFetchTool(h);
    expect(
      (await tool.run({ url: "https://example.com/a.png" }, ctx())).error?.code,
    ).toBe("unsupported_type");
    const json = await tool.run({ url: "https://example.com/a.json" }, ctx());
    expect(json.output).toBe('Source: https://example.com/a.json\n\n{"a":1}');
  });

  test("a large body is read up to the cap and the result says it was cut", async () => {
    const h = fetchHarness({
      "https://example.com/big": {
        body: `<p>${"word ".repeat(100_000)}</p>`,
      },
    });
    const result = await webFetchTool({
      ...h,
      maxBytes: 10_000,
      maxChars: 5_000,
    }).run({ url: "https://example.com/big" }, ctx());
    expect(result.status).toBe("ok");
    expect(result.truncated).toBe(true);
    expect(result.output.length).toBeLessThanOrEqual(5_000);
  });

  test("an HTTP error is a code with the status, never the page's body", async () => {
    const h = fetchHarness({
      "https://example.com/x": { status: 500, body: "stack trace here" },
    });
    const result = await webFetchTool(h).run(
      { url: "https://example.com/x" },
      ctx(),
    );
    expect(result.error?.code).toBe("http_error");
    expect(result.output).toContain("500");
    expect(result.output).not.toContain("stack");
  });

  test("control characters in the page are stripped", async () => {
    const h = fetchHarness({
      "https://example.com/": { body: "<p>a\u0007b\u001bc d</p>" },
    });
    const result = await webFetchTool(h).run(
      { url: "https://example.com/" },
      ctx(),
    );
    expect(result.output.endsWith("abc d")).toBe(true);
  });
});

// ── web_search ──────────────────────────────────────────────────────────────────

function searchFetch(body: unknown, status = 200) {
  const sent: { url: string; init: RequestInit | undefined }[] = [];
  const fetch: FetchLike = async (url, init) => {
    sent.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status });
  };
  return { sent, fetch };
}

describe("H-21 searchBackendFor", () => {
  test("no configured provider means no backend, so web_search is never offered", () => {
    expect(searchBackendFor(undefined)).toBeNull();
  });

  test("each configured provider maps to its own backend, using the configured key or URL", async () => {
    expect(
      searchBackendFor({ provider: "brave", apiKey: "k-12345678" })?.name,
    ).toBe("brave");
    expect(
      searchBackendFor({ provider: "tavily", apiKey: "k-12345678" })?.name,
    ).toBe("tavily");
    const f = searchFetch({ results: [] });
    const searx = searchBackendFor(
      { provider: "searxng", url: "http://searxng:8080" },
      f.fetch,
    );
    expect(searx?.name).toBe("searxng");
    await searx?.search("q", 1, new AbortController().signal);
    expect(new URL(f.sent[0]?.url ?? "").host).toBe("searxng:8080");
  });
});

describe("H-22 web_search backends", () => {
  test("Brave: GET with the key in X-Subscription-Token; web.results mapped", async () => {
    const f = searchFetch({
      web: {
        results: [
          {
            title: "A <strong>hit</strong>",
            url: "https://a.example/",
            description: "first",
          },
          { title: "bad", url: "javascript:alert(1)", description: "x" },
        ],
      },
    });
    const hits = await braveSearch({
      apiKey: "brave-key-123",
      fetch: f.fetch,
    }).search("bokybot", 5, new AbortController().signal);
    expect(hits).toEqual([
      { title: "A hit", url: "https://a.example/", snippet: "first" },
    ]);
    const url = new URL(f.sent[0]?.url ?? "");
    expect(url.origin + url.pathname).toBe(
      "https://api.search.brave.com/res/v1/web/search",
    );
    expect(url.searchParams.get("q")).toBe("bokybot");
    expect(url.searchParams.get("count")).toBe("5");
    const headers = (f.sent[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers["x-subscription-token"]).toBe("brave-key-123");
    expect(f.sent[0]?.init?.redirect).toBe("error");
  });

  test("SearXNG: GET {base}/search with format=json; results mapped and cut to count", async () => {
    const f = searchFetch({
      results: [1, 2, 3].map((i) => ({
        title: `t${i}`,
        url: `https://r${i}.example/`,
        content: `c${i}`,
      })),
    });
    const hits = await searxngSearch({
      baseUrl: "http://searxng:8080/",
      fetch: f.fetch,
    }).search("q", 2, new AbortController().signal);
    expect(hits.map((h) => h.title)).toEqual(["t1", "t2"]);
    const url = new URL(f.sent[0]?.url ?? "");
    expect(url.pathname).toBe("/search");
    expect(url.searchParams.get("format")).toBe("json");
  });

  test("Tavily: POST with a bearer key and max_results", async () => {
    const f = searchFetch({
      results: [{ title: "T", url: "https://t.example/", content: "C" }],
    });
    const hits = await tavilySearch({
      apiKey: "tvly-abc",
      fetch: f.fetch,
    }).search("q", 3, new AbortController().signal);
    expect(hits).toEqual([
      { title: "T", url: "https://t.example/", snippet: "C" },
    ]);
    expect(f.sent[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(f.sent[0]?.init?.body))).toEqual({
      query: "q",
      max_results: 3,
    });
    const headers = (f.sent[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers.authorization).toBe("Bearer tvly-abc");
  });

  test("a rejected key is bad_key, and neither the key nor the body reaches the model", async () => {
    const f = searchFetch({ error: "invalid key brave-key-123" }, 401);
    const tool = webSearchTool(
      braveSearch({ apiKey: "brave-key-123", fetch: f.fetch }),
    );
    const result = await tool.run({ query: "x" }, ctx());
    expect(result.error?.code).toBe("bad_key");
    expect(JSON.stringify(result)).not.toContain("brave-key-123");
    expect(JSON.stringify(result)).not.toContain("invalid key");
  });

  test("the tool lists hits as numbered markdown links", async () => {
    const backend: SearchBackend = {
      name: "fake",
      search: async () => [
        { title: "One [x]", url: "https://one.example/", snippet: "s1" },
        { title: "Two", url: "https://two.example/", snippet: "" },
      ],
    };
    const result = await webSearchTool(backend).run(
      { query: "q", count: 2 },
      ctx(),
    );
    expect(result.output).toBe(
      "1. [One x](https://one.example/)\n   s1\n2. [Two](https://two.example/)",
    );
  });

  test("cleanHit drops non-http links and strips controls and markup", () => {
    expect(cleanHit("t", "data:text/html,x", "s")).toBeNull();
    expect(
      cleanHit(
        "a\u0000b<script>x</script>",
        "https://u:p@e.com/",
        "line1\nline2",
      ),
    ).toEqual({
      title: "abx",
      url: "https://e.com/",
      snippet: "line1 line2",
    });
  });
});

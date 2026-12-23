import { describe, expect, test } from "bun:test";
import type { FetchLike } from "../../providers/types.ts";
import {
  DUCKDUCKGO_LITE_URL,
  duckDuckGoLiteSearch,
  EXA_PUBLIC_MCP_URL,
  exaPublicSearch,
  freeWebSearch,
  parseDuckDuckGoLiteHtml,
  parseExaPublicText,
} from "./free-search.ts";
import { SearchError, searchBackendFor, webSearchTool } from "./search.ts";

describe("parseExaPublicText", () => {
  test("parses structured Title/URL/Highlights blocks, deduplicates URLs, and drops non-http links", () => {
    const sample = [
      "Title: Bun Runtime",
      "URL: https://bun.com/docs/runtime",
      "Published: 2026-12-01",
      "Author: Bun Team",
      "Highlights:",
      "Fast all-in-one JavaScript runtime.",
      "Built on JavaScriptCore.",
      "---",
      "Title: Evil Script",
      "URL: javascript:alert(1)",
      "Highlights:",
      "Should be dropped.",
      "---",
      "Title: Duplicate Bun",
      "URL: https://bun.com/docs/runtime",
      "Highlights:",
      "Duplicate should be skipped.",
      "---",
      "Title: <b>SQLite WAL</b>",
      "URL: https://user:secret@sqlite.org/wal.html",
      "Text: Write-Ahead Logging\u0007 notes.",
    ].join("\n");

    const hits = parseExaPublicText(sample, 5);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toEqual({
      title: "Bun Runtime",
      url: "https://bun.com/docs/runtime",
      snippet: "Fast all-in-one JavaScript runtime. Built on JavaScriptCore.",
    });
    expect(hits[1]).toEqual({
      title: "SQLite WAL",
      url: "https://sqlite.org/wal.html",
      snippet: "Write-Ahead Logging notes.",
    });
  });
});

describe("parseDuckDuckGoLiteHtml", () => {
  test("extracts result-link titles, unwraps uddg redirects, pairs snippets, and drops non-http links", () => {
    const html = `
      <table>
        <tr>
          <td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh%2Fdocs&rut=abc" class='result-link'>Bun &amp; Docs</a></td>
        </tr>
        <tr>
          <td class='result-snippet'>Fast <b>JavaScript</b> runtime &amp; bundler.</td>
        </tr>
        <tr>
          <td><a rel="nofollow" href="javascript:alert(1)" class="result-link">Bad Link</a></td>
        </tr>
        <tr>
          <td class="result-snippet">Should be skipped.</td>
        </tr>
        <tr>
          <td><a rel="nofollow" href="https://example.org/guide" class="result-link">Direct Guide</a></td>
        </tr>
        <tr>
          <td class="result-snippet">Clean direct link snippet.</td>
        </tr>
      </table>
    `;
    const hits = parseDuckDuckGoLiteHtml(html, 5);
    expect(hits).toEqual([
      {
        title: "Bun & Docs",
        url: "https://bun.sh/docs",
        snippet: "Fast JavaScript runtime & bundler.",
      },
      {
        title: "Direct Guide",
        url: "https://example.org/guide",
        snippet: "Clean direct link snippet.",
      },
    ]);
  });

  test("handles hostile repetitive HTML in linear time without ReDoS", () => {
    const hostile = `${"<a ".repeat(40_000)}class='result-link'`;
    const start = performance.now();
    expect(parseDuckDuckGoLiteHtml(hostile, 5)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("exaPublicSearch", () => {
  test("parses SSE JSON-RPC responses cleanly", async () => {
    const calls: { url: string; body: string }[] = [];
    const sse = `event: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          {
            type: "text",
            text: "Title: Example Hit\nURL: https://example.com/a\nHighlights:\nA clean summary.",
          },
        ],
      },
    })}\n\n`;
    const fakeFetch: FetchLike = async (url, init) => {
      calls.push({ url, body: String(init.body ?? "") });
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const backend = exaPublicSearch({ fetch: fakeFetch });
    const hits = await backend.search(
      "bun runtime",
      3,
      new AbortController().signal,
    );
    expect(calls[0]?.url).toBe(EXA_PUBLIC_MCP_URL);
    expect(JSON.parse(calls[0]?.body ?? "{}").params).toEqual({
      name: "web_search_exa",
      arguments: { query: "bun runtime", numResults: 3 },
    });
    expect(hits).toEqual([
      {
        title: "Example Hit",
        url: "https://example.com/a",
        snippet: "A clean summary.",
      },
    ]);
  });

  test("maps HTTP 429 to rate_limited SearchError without leaking upstream body", async () => {
    const fakeFetch: FetchLike = async () =>
      new Response("secret internal trace 12345", { status: 429 });
    const backend = exaPublicSearch({ fetch: fakeFetch });
    try {
      await backend.search("test", 5, new AbortController().signal);
      throw new Error("expected SearchError");
    } catch (err) {
      expect(err).toBeInstanceOf(SearchError);
      expect((err as SearchError).code).toBe("rate_limited");
      expect((err as SearchError).message).not.toContain("12345");
    }
  });
});

describe("duckDuckGoLiteSearch", () => {
  test("fails closed on HTTP 202 anti-bot/anomaly response without bypassing", async () => {
    const fakeFetch: FetchLike = async () =>
      new Response("<html><div class='anomaly-modal'>Challenge</div></html>", {
        status: 202,
        headers: { "content-type": "text/html" },
      });
    const backend = duckDuckGoLiteSearch({ fetch: fakeFetch });
    try {
      await backend.search("test", 5, new AbortController().signal);
      throw new Error("expected SearchError");
    } catch (err) {
      expect(err).toBeInstanceOf(SearchError);
      expect((err as SearchError).code).toBe("rate_limited");
    }
  });

  test("fails closed on HTTP 200 containing a CAPTCHA challenge marker", async () => {
    const fakeFetch: FetchLike = async () =>
      new Response(
        "<html><form id='challenge-form'>Please select all squares</form></html>",
        { status: 200, headers: { "content-type": "text/html" } },
      );
    const backend = duckDuckGoLiteSearch({ fetch: fakeFetch });
    try {
      await backend.search("test", 5, new AbortController().signal);
      throw new Error("expected SearchError");
    } catch (err) {
      expect(err).toBeInstanceOf(SearchError);
      expect((err as SearchError).code).toBe("rate_limited");
    }
  });
});

describe("freeWebSearch fallback & taint", () => {
  test("falls back from Exa public 429 to DuckDuckGo Lite cleanly", async () => {
    const urls: string[] = [];
    const fakeFetch: FetchLike = async (url) => {
      urls.push(url);
      if (url === EXA_PUBLIC_MCP_URL) {
        return new Response("Too many requests", { status: 429 });
      }
      if (url === DUCKDUCKGO_LITE_URL) {
        return new Response(
          `<html><a class="result-link" href="https://fallback.example/hit">Fallback Hit</a><td class="result-snippet">Served by DDG Lite.</td></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const tool = webSearchTool(freeWebSearch({ fetch: fakeFetch }));
    expect(tool.source).toBe("web");
    const res = await tool.run(
      { query: "bun runtime", count: 3 },
      {
        userId: "usr_1" as never,
        bot: {} as never,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(urls).toEqual([EXA_PUBLIC_MCP_URL, DUCKDUCKGO_LITE_URL]);
    expect(res.status).toBe("ok");
    expect(res.output).toContain(
      "[Fallback Hit](https://fallback.example/hit)",
    );
    expect(res.output).toContain("Served by DDG Lite.");
  });

  test("returns empty results cleanly when Exa succeeds with 0 hits and DDG Lite returns 202 rate-limit", async () => {
    const fakeFetch: FetchLike = async (url) => {
      if (url === EXA_PUBLIC_MCP_URL) {
        return new Response(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "" }] } })}\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("<html><div class='anomaly-modal'></div></html>", {
        status: 202,
      });
    };
    const hits = await freeWebSearch({ fetch: fakeFetch }).search(
      "zzzz-nonexistent-query-xyz",
      5,
      new AbortController().signal,
    );
    expect(hits).toEqual([]);
  });

  test("searchBackendFor supports Exa and Tavily with API keys and redacts errors", async () => {
    const exa = searchBackendFor(
      { provider: "exa", apiKey: "exa-secret-token-xyz" },
      async () =>
        new Response("unauthorized exa-secret-token-xyz", { status: 401 }),
    );
    expect(exa?.name).toBe("exa");
    const tavily = searchBackendFor(
      { provider: "tavily", apiKey: "tvly-secret-token-xyz" },
      async () =>
        new Response("unauthorized tvly-secret-token-xyz", { status: 403 }),
    );
    expect(tavily?.name).toBe("tavily");

    for (const backend of [exa, tavily]) {
      if (!backend) throw new Error("missing backend");
      const out = await webSearchTool(backend).run(
        { query: "test" },
        {
          userId: "usr_1" as never,
          bot: {} as never,
          tainted: false,
          signal: new AbortController().signal,
        },
      );
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("bad_key");
      expect(out.output).not.toContain("secret-token-xyz");
    }
  });
});

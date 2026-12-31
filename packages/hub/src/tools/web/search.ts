/** `web_search` (H-22): pluggable backends (Brave, SearXNG, Tavily, Exa) with untrusted result cleaning. */
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";
import type { FetchLike } from "../../providers/types.ts";
import {
  clipOutput,
  type HubTool,
  type HubToolResult,
  stripControls,
  toolError,
} from "../types.ts";
import { readUpTo } from "./fetch.ts";

export const webSearchDef = defineTool({
  name: "web_search",
  description:
    "Search the web and return titles, links, and short snippets. The default way to look something up; runs on the Hub with no key, device, or shell needed. Use web_fetch to read a result page.",
  params: z.object({
    query: z.string().min(1).max(400),
    count: z.number().int().min(1).max(10).optional(),
  }),
  targetable: false,
  risk: "read",
  egress: true,
});

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export class SearchError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SearchError";
  }
}

export interface SearchBackend {
  readonly name: string;
  search(
    query: string,
    count: number,
    signal: AbortSignal,
  ): Promise<SearchHit[]>;
}

const MAX_BODY = 1024 * 1024;
const HTML_TAG_RE = /<[^>]{0,200}>/g;
const WS_RE = /\s+/g;
const TRAILING_SLASH_RE = /\/+$/;
const BRACKET_RE = /[[\]]/g;
const defaultFetch: FetchLike = (u, i) => fetch(u, i);

async function getJson(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchFn(url, { ...init, redirect: "error", signal });
  } catch {
    throw signal.aborted
      ? new SearchError("timeout", "the search did not answer in time")
      : new SearchError(
          "unreachable",
          "the search service could not be reached",
        );
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    const code =
      response.status === 401 || response.status === 403
        ? "bad_key"
        : response.status === 429
          ? "rate_limited"
          : "http_error";
    throw new SearchError(
      code,
      `the search service answered HTTP ${response.status}`,
    );
  }
  const body = await readUpTo(response, MAX_BODY, signal);
  if (body.cut) {
    throw new SearchError("bad_response", "the search answer was too large");
  }
  try {
    return JSON.parse(new TextDecoder().decode(body.bytes));
  } catch {
    throw new SearchError("bad_response", "the search answer was not JSON");
  }
}

function listAt(data: unknown, ...path: string[]): unknown[] {
  let at: unknown = data;
  for (const key of path) {
    at =
      typeof at === "object" && at !== null
        ? (at as Record<string, unknown>)[key]
        : undefined;
  }
  return Array.isArray(at) ? at : [];
}

const field = (item: unknown, key: string): string => {
  const v =
    typeof item === "object" && item !== null
      ? (item as Record<string, unknown>)[key]
      : undefined;
  return typeof v === "string" ? v : "";
};

const cleanText = (s: string, max: number) =>
  stripControls(s.replace(HTML_TAG_RE, ""))
    .replace(WS_RE, " ")
    .trim()
    .slice(0, max);

export function cleanHit(
  title: string,
  url: string,
  snippet: string,
): SearchHit | null {
  let href: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.username = "";
    u.password = "";
    href = u.href;
  } catch {
    return null;
  }
  return {
    title: cleanText(title, 200) || href,
    url: href,
    snippet: cleanText(snippet, 500),
  };
}

function createBackend(
  name: string,
  fetchFn: FetchLike,
  buildReq: (
    query: string,
    count: number,
  ) => { url: string; init: RequestInit },
  resultsPath: readonly string[],
  toHit: (r: unknown) => SearchHit | null,
  capResults = true,
): SearchBackend {
  return {
    name,
    async search(query, count, signal) {
      const { url, init } = buildReq(query, count);
      const data = await getJson(fetchFn, url, init, signal);
      const hits = listAt(data, ...resultsPath)
        .map(toHit)
        .filter((h): h is SearchHit => h !== null);
      return capResults ? hits.slice(0, count) : hits;
    },
  };
}

export const braveSearch = (o: {
  apiKey: string;
  fetch?: FetchLike;
}): SearchBackend =>
  createBackend(
    "brave",
    o.fetch ?? defaultFetch,
    (q, count) => {
      const url = new URL("https://api.search.brave.com/res/v1/web/search");
      url.searchParams.set("q", q);
      url.searchParams.set("count", String(count));
      return {
        url: url.href,
        init: {
          method: "GET",
          headers: {
            accept: "application/json",
            "x-subscription-token": o.apiKey,
          },
        },
      };
    },
    ["web", "results"],
    (r) =>
      cleanHit(field(r, "title"), field(r, "url"), field(r, "description")),
    false,
  );

export const searxngSearch = (o: {
  baseUrl: string;
  fetch?: FetchLike;
}): SearchBackend => {
  const endpoint = `${o.baseUrl.replace(TRAILING_SLASH_RE, "")}/search`;
  return createBackend(
    "searxng",
    o.fetch ?? defaultFetch,
    (q) => {
      const url = new URL(endpoint);
      url.searchParams.set("q", q);
      url.searchParams.set("format", "json");
      return {
        url: url.href,
        init: { method: "GET", headers: { accept: "application/json" } },
      };
    },
    ["results"],
    (r) => cleanHit(field(r, "title"), field(r, "url"), field(r, "content")),
  );
};

export const tavilySearch = (o: {
  apiKey: string;
  fetch?: FetchLike;
}): SearchBackend =>
  createBackend(
    "tavily",
    o.fetch ?? defaultFetch,
    (query, max_results) => ({
      url: "https://api.tavily.com/search",
      init: {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${o.apiKey}`,
        },
        body: JSON.stringify({ query, max_results }),
      },
    }),
    ["results"],
    (r) => cleanHit(field(r, "title"), field(r, "url"), field(r, "content")),
  );

export const exaSearch = (o: {
  apiKey: string;
  fetch?: FetchLike;
}): SearchBackend =>
  createBackend(
    "exa",
    o.fetch ?? defaultFetch,
    (query, numResults) => ({
      url: "https://api.exa.ai/search",
      init: {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-api-key": o.apiKey,
        },
        body: JSON.stringify({ query, numResults }),
      },
    }),
    ["results"],
    (r) => {
      const text = field(r, "text");
      return cleanHit(
        field(r, "title"),
        field(r, "url"),
        text || field(r, "snippet"),
      );
    },
  );

const VAULT_BACKENDS = {
  tavily: tavilySearch,
  brave: braveSearch,
  exa: exaSearch,
} as const;

export function vaultSearchBackend(
  service: string | undefined,
  apiKey: string,
  fetch?: FetchLike,
): SearchBackend | null {
  const factory =
    service && Object.hasOwn(VAULT_BACKENDS, service)
      ? VAULT_BACKENDS[service as keyof typeof VAULT_BACKENDS]
      : undefined;
  return factory ? factory(fetch ? { apiKey, fetch } : { apiKey }) : null;
}

export function searchBackendFor(
  config:
    | { provider: "brave" | "tavily" | "exa"; apiKey: string }
    | { provider: "searxng"; url: string }
    | undefined,
  fetch?: FetchLike,
): SearchBackend | null {
  if (!config) return null;
  const f = fetch ? { fetch } : {};
  if (config.provider === "searxng")
    return searxngSearch({ baseUrl: config.url, ...f });
  if (config.provider === "brave")
    return braveSearch({ apiKey: config.apiKey, ...f });
  if (config.provider === "exa")
    return exaSearch({ apiKey: config.apiKey, ...f });
  return tavilySearch({ apiKey: config.apiKey, ...f });
}

export function webSearchTool(
  backend: SearchBackend,
  options: { timeoutMs?: number; maxChars?: number } = {},
): HubTool {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxChars = options.maxChars ?? 20_000;
  return {
    def: webSearchDef,
    source: "web",
    async run(args, ctx): Promise<HubToolResult> {
      const query = String(args.query ?? "").trim();
      if (!query) return toolError("invalid_args", "web_search: empty query");
      const count = typeof args.count === "number" ? args.count : 5;
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const hits = await backend.search(query, count, controller.signal);
        if (!hits.length) {
          return { status: "ok", output: "No results.", truncated: false };
        }
        const text = hits
          .map(
            (h, i) =>
              `${i + 1}. [${h.title.replace(BRACKET_RE, "")}](${h.url})${h.snippet ? `\n   ${h.snippet}` : ""}`,
          )
          .join("\n");
        return { status: "ok", ...clipOutput(text, maxChars) };
      } catch (e) {
        if (e instanceof SearchError)
          return toolError(e.code, `web_search: ${e.message}`);
        return toolError("search_failed", "web_search: the search failed");
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

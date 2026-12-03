/**
 * `web_search` (H-22): one tool, pluggable backends (Brave, SearXNG, Tavily). The operator
 * picks the backend and supplies its key; the model only ever sends a query.
 *
 * The query leaves the Hub for a third party, so the tool is `egress`; no egress gate yet,
 * see threat-model G3. Results are untrusted text: titles and snippets are stripped of
 * control characters and capped, links are kept only when they are absolute http(s). A
 * backend's error never echoes its response body or the key (INV-07).
 */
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
    "Search the web. Returns titles, links and short snippets; use web_fetch to read a page. Runs on the Hub.",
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
    throw new SearchError(
      response.status === 401 || response.status === 403
        ? "bad_key"
        : response.status === 429
          ? "rate_limited"
          : "http_error",
      `the search service answered HTTP ${response.status}`,
    );
  }
  // Read to the cap and stop: neither a missing content-length nor a chunked body can
  // make the Hub buffer more (review L-1).
  const body = await readUpTo(response, MAX_BODY, signal);
  if (body.cut) {
    throw new SearchError("bad_response", "the search answer was too large");
  }
  const text = new TextDecoder().decode(body.bytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new SearchError("bad_response", "the search answer was not JSON");
  }
}

function list(data: unknown, ...path: string[]): unknown[] {
  let at: unknown = data;
  for (const key of path) {
    at =
      typeof at === "object" && at !== null
        ? (at as Record<string, unknown>)[key]
        : undefined;
  }
  return Array.isArray(at) ? at : [];
}

function field(item: unknown, key: string): string {
  const v =
    typeof item === "object" && item !== null
      ? (item as Record<string, unknown>)[key]
      : undefined;
  return typeof v === "string" ? v : "";
}

/** A hit fit to show the model, or null. */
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
  const one = (s: string, max: number) =>
    stripControls(s.replace(/<[^>]{0,200}>/g, ""))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);
  return {
    title: one(title, 200) || href,
    url: href,
    snippet: one(snippet, 500),
  };
}

/** Brave Search API: `GET /res/v1/web/search`, key in `X-Subscription-Token`. */
export function braveSearch(options: {
  apiKey: string;
  fetch?: FetchLike;
}): SearchBackend {
  const fetchFn: FetchLike = options.fetch ?? ((u, i) => fetch(u, i));
  return {
    name: "brave",
    async search(query, count, signal) {
      const url = new URL("https://api.search.brave.com/res/v1/web/search");
      url.searchParams.set("q", query);
      url.searchParams.set("count", String(count));
      const data = await getJson(
        fetchFn,
        url.href,
        {
          method: "GET",
          headers: {
            accept: "application/json",
            "x-subscription-token": options.apiKey,
          },
        },
        signal,
      );
      return list(data, "web", "results")
        .map((r) =>
          cleanHit(field(r, "title"), field(r, "url"), field(r, "description")),
        )
        .filter((h): h is SearchHit => h !== null);
    },
  };
}

/** A SearXNG instance with the JSON format enabled: `GET {base}/search?format=json`. */
export function searxngSearch(options: {
  baseUrl: string;
  fetch?: FetchLike;
}): SearchBackend {
  const fetchFn: FetchLike = options.fetch ?? ((u, i) => fetch(u, i));
  return {
    name: "searxng",
    async search(query, count, signal) {
      const url = new URL(`${options.baseUrl.replace(/\/+$/, "")}/search`);
      url.searchParams.set("q", query);
      url.searchParams.set("format", "json");
      const data = await getJson(
        fetchFn,
        url.href,
        { method: "GET", headers: { accept: "application/json" } },
        signal,
      );
      return list(data, "results")
        .map((r) =>
          cleanHit(field(r, "title"), field(r, "url"), field(r, "content")),
        )
        .filter((h): h is SearchHit => h !== null)
        .slice(0, count);
    },
  };
}

/** Tavily: `POST /search` with a bearer key. */
export function tavilySearch(options: {
  apiKey: string;
  fetch?: FetchLike;
}): SearchBackend {
  const fetchFn: FetchLike = options.fetch ?? ((u, i) => fetch(u, i));
  return {
    name: "tavily",
    async search(query, count, signal) {
      const data = await getJson(
        fetchFn,
        "https://api.tavily.com/search",
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify({ query, max_results: count }),
        },
        signal,
      );
      return list(data, "results")
        .map((r) =>
          cleanHit(field(r, "title"), field(r, "url"), field(r, "content")),
        )
        .filter((h): h is SearchHit => h !== null)
        .slice(0, count);
    },
  };
}

/**
 * Exa (SV-05): `POST /search` with the key in `x-api-key`. Each result has a title, a url
 * and either the extracted text or a snippet; both are as untrusted as any other result.
 */
export function exaSearch(options: {
  apiKey: string;
  fetch?: FetchLike;
}): SearchBackend {
  const fetchFn: FetchLike = options.fetch ?? ((u, i) => fetch(u, i));
  return {
    name: "exa",
    async search(query, count, signal) {
      const data = await getJson(
        fetchFn,
        "https://api.exa.ai/search",
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            "x-api-key": options.apiKey,
          },
          body: JSON.stringify({ query, numResults: count }),
        },
        signal,
      );
      return list(data, "results")
        .map((r) => {
          const text = field(r, "text");
          return cleanHit(
            field(r, "title"),
            field(r, "url"),
            text !== "" ? text : field(r, "snippet"),
          );
        })
        .filter((h): h is SearchHit => h !== null)
        .slice(0, count);
    },
  };
}

/**
 * A backend for one Secret Vault API key (SV-05), or null for a service web search can't
 * use. The vault item's service decides which endpoint its key goes to, never the model.
 */
export function vaultSearchBackend(
  service: string | undefined,
  apiKey: string,
  fetch?: FetchLike,
): SearchBackend | null {
  const f = fetch ? { fetch } : {};
  switch (service) {
    case "tavily":
      return tavilySearch({ apiKey, ...f });
    case "brave":
      return braveSearch({ apiKey, ...f });
    case "exa":
      return exaSearch({ apiKey, ...f });
    default:
      return null;
  }
}

/** The backend the operator configured (`BOKY_WEB_SEARCH`, config.ts), or null for none. */
export function searchBackendFor(
  config:
    | { provider: "brave" | "tavily"; apiKey: string }
    | { provider: "searxng"; url: string }
    | undefined,
  fetch?: FetchLike,
): SearchBackend | null {
  if (!config) return null;
  const f = fetch ? { fetch } : {};
  if (config.provider === "searxng")
    return searxngSearch({ baseUrl: config.url, ...f });
  return config.provider === "brave"
    ? braveSearch({ apiKey: config.apiKey, ...f })
    : tavilySearch({ apiKey: config.apiKey, ...f });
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
      if (query === "")
        return toolError("invalid_args", "web_search: empty query");
      const count = typeof args.count === "number" ? args.count : 5;
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const hits = await backend.search(query, count, controller.signal);
        if (hits.length === 0) {
          return { status: "ok", output: "No results.", truncated: false };
        }
        const text = hits
          .map(
            (h, i) =>
              `${i + 1}. [${h.title.replace(/[[\]]/g, "")}](${h.url})${h.snippet ? `\n   ${h.snippet}` : ""}`,
          )
          .join("\n");
        const clipped = clipOutput(text, maxChars);
        return { status: "ok", ...clipped };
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

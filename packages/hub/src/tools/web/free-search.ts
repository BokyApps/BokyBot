/**
 * Free, API-key-less web search backend for brains without native web search.
 *
 * Primary: Exa's official public keyless MCP endpoint (`https://mcp.exa.ai/mcp`, `web_search_exa`),
 * which requires no API key, returns structured titles/URLs/highlights, and does not gate server IPs
 * behind HTML CAPTCHAs.
 *
 * Fallback: DuckDuckGo Lite (`https://lite.duckduckgo.com/lite/` POST) used only if Exa public is
 * rate-limited, unreachable, or returns no results. Fails closed immediately on any CAPTCHA,
 * anomaly challenge, or non-200 status (never solves or bypasses anti-bot challenges).
 */
import type { FetchLike } from "../../providers/types.ts";
import { readUpTo } from "./fetch.ts";
import { decodeEntities } from "./html.ts";
import {
  cleanHit,
  type SearchBackend,
  SearchError,
  type SearchHit,
} from "./search.ts";

export const EXA_PUBLIC_MCP_ORIGIN = "https://mcp.exa.ai";
export const EXA_PUBLIC_MCP_URL = `${EXA_PUBLIC_MCP_ORIGIN}/mcp`;
export const DUCKDUCKGO_LITE_ORIGIN = "https://lite.duckduckgo.com";
export const DUCKDUCKGO_LITE_URL = `${DUCKDUCKGO_LITE_ORIGIN}/lite/`;

const MAX_BODY = 1024 * 1024;
const defaultFetch: FetchLike = (u, i) => fetch(u, i);

const DDG_CHALLENGE_RE =
  /anomaly-modal|challenge-form|select all squares|g-recaptcha|hcaptcha|cf-turnstile|bots use duckduckgo/i;

/** Extracts the JSON-RPC response payload from plain JSON or a multi-event SSE stream. */
function extractJsonRpcPayload(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  const blocks = trimmed.split(/\r?\n\r?\n/);
  let fallbackObj: unknown;
  let attempts = 0;
  for (let i = blocks.length - 1; i >= 0 && attempts < 64; i--) {
    const block = blocks[i];
    if (!block) continue;
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const part = line.slice(5).trim();
      if (part && part !== "[DONE]") dataLines.push(part);
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join("\n").trim();
    if (!joined.startsWith("{") || !joined.endsWith("}")) continue;
    attempts++;
    try {
      const parsed: unknown = JSON.parse(joined);
      if (typeof parsed === "object" && parsed !== null) {
        const rec = parsed as Record<string, unknown>;
        if (rec.id === 1 || "result" in rec || "error" in rec) return parsed;
        fallbackObj ??= parsed;
      }
    } catch {
      // keep scanning earlier event blocks
    }
  }
  return fallbackObj;
}

/**
 * Parses Exa MCP `web_search_exa` plain-text result blocks (`Title: ...\nURL: ...\nHighlights:\n...`)
 * into sanitized `SearchHit[]`. Linear scan, no catastrophic regexes.
 */
export function parseExaPublicText(text: string, maxHits: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  let title = "";
  let url = "";
  let snippetLines: string[] = [];
  let snippetChars = 0;
  let inSnippet = false;

  const flush = () => {
    if (!url) return;
    const hit = cleanHit(title, url, snippetLines.join(" "));
    if (hit && !seen.has(hit.url)) {
      seen.add(hit.url);
      hits.push(hit);
    }
    title = "";
    url = "";
    snippetLines = [];
    snippetChars = 0;
    inSnippet = false;
  };

  for (const rawLine of lines) {
    if (hits.length >= maxHits) break;
    const line = rawLine.trim();
    if (line === "---") {
      flush();
      continue;
    }
    if (line.startsWith("Title:")) {
      if (url) flush();
      title = line.slice("Title:".length).trim();
      inSnippet = false;
      continue;
    }
    if (line.startsWith("URL:")) {
      url = line.slice("URL:".length).trim();
      inSnippet = false;
      continue;
    }
    if (line.startsWith("Published:") || line.startsWith("Author:")) {
      continue;
    }
    if (line.startsWith("Highlights:") || line.startsWith("Text:")) {
      const rest = line.slice(line.indexOf(":") + 1).trim();
      inSnippet = true;
      if (rest && snippetChars < 600) {
        const piece = rest.slice(0, 600 - snippetChars);
        snippetLines.push(piece);
        snippetChars += piece.length + 1;
      }
      continue;
    }
    if (inSnippet && line && snippetChars < 600) {
      const piece = line.slice(0, 600 - snippetChars);
      snippetLines.push(piece);
      snippetChars += piece.length + 1;
    }
  }
  if (hits.length < maxHits) flush();
  return hits.slice(0, maxHits);
}

const INLINE_TAG_RE = /<[^>]{0,200}>/g;

function stripInlineTags(raw: string): string {
  return decodeEntities(raw.replace(INLINE_TAG_RE, ""));
}

/** Unwraps DuckDuckGo redirect links (`//duckduckgo.com/l/?uddg=...`) safely with scheme & credential checks. */
function unwrapDuckDuckGoUrl(rawHref: string): string {
  const decoded = decodeEntities(rawHref.trim());
  if (!decoded) return "";
  const normalized = decoded.startsWith("//") ? `https:${decoded}` : decoded;
  try {
    let u = new URL(normalized);
    if (
      (u.hostname === "duckduckgo.com" ||
        u.hostname.endsWith(".duckduckgo.com")) &&
      u.pathname === "/l/"
    ) {
      const target = u.searchParams.get("uddg");
      if (!target) return "";
      u = new URL(target);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    u.username = "";
    u.password = "";
    return u.href;
  } catch {
    return "";
  }
}

/** Extracts a quoted HTML attribute value from an already-sliced tag header (O(n), no ReDoS). */
function readHtmlAttr(tagAttrs: string, attrName: string): string | null {
  const lower = tagAttrs.toLowerCase();
  const target = `${attrName.toLowerCase()}=`;
  let idx = 0;
  while (idx < lower.length) {
    const found = lower.indexOf(target, idx);
    if (found < 0) return null;
    if (found > 0 && !/[\s<]/.test(lower[found - 1] ?? "")) {
      idx = found + target.length;
      continue;
    }
    const quoteIdx = found + target.length;
    const quote = tagAttrs[quoteIdx];
    if (quote !== '"' && quote !== "'") {
      idx = quoteIdx;
      continue;
    }
    const closeIdx = tagAttrs.indexOf(quote, quoteIdx + 1);
    if (closeIdx < 0) return null;
    return tagAttrs.slice(quoteIdx + 1, closeIdx);
  }
  return null;
}

function hasCssClass(classValue: string | null, token: string): boolean {
  if (!classValue) return false;
  return classValue.toLowerCase().split(/\s+/).includes(token.toLowerCase());
}

/**
 * Parses DuckDuckGo Lite HTML result anchors (`class="result-link"` / `class='result-link'`)
 * and nearby `class="result-snippet"` cells into sanitized `SearchHit[]`.
 * Strictly O(n) linear scanning via `indexOf` (zero backtracking regexes).
 */
export function parseDuckDuckGoLiteHtml(
  html: string,
  maxHits: number,
): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const lower = html.toLowerCase();

  const matches: {
    href: string;
    title: string;
    start: number;
    end: number;
  }[] = [];

  let pos = 0;
  while (pos < lower.length && matches.length < maxHits * 3) {
    const open = lower.indexOf("<a", pos);
    if (open < 0) break;
    const after = lower[open + 2];
    if (after !== undefined && !/[\s>/]/.test(after)) {
      pos = open + 2;
      continue;
    }
    const gt = html.indexOf(">", open + 2);
    if (gt < 0) break;
    const close = lower.indexOf("</a>", gt + 1);
    if (close < 0) break;
    pos = close + 4;

    if (gt - open > 2048 || close - gt > 1024) continue;
    const attrs = html.slice(open + 2, gt);
    if (!hasCssClass(readHtmlAttr(attrs, "class"), "result-link")) continue;
    const href = readHtmlAttr(attrs, "href");
    if (!href || href.length > 2000) continue;
    matches.push({
      href,
      title: stripInlineTags(html.slice(gt + 1, close)),
      start: open,
      end: close + 4,
    });
  }

  for (let i = 0; i < matches.length && hits.length < maxHits; i++) {
    const cur = matches[i];
    if (!cur) continue;
    const nextAnchorStart = matches[i + 1]?.start ?? html.length;
    const windowEnd = Math.min(cur.end + 3000, nextAnchorStart);
    let snippet = "";
    let scan = cur.end;
    while (scan < windowEnd) {
      const tdOpen = lower.indexOf("<td", scan);
      if (tdOpen < 0 || tdOpen >= windowEnd) break;
      const tdAfter = lower[tdOpen + 3];
      if (tdAfter !== undefined && !/[\s>/]/.test(tdAfter)) {
        scan = tdOpen + 3;
        continue;
      }
      const tdGt = html.indexOf(">", tdOpen + 3);
      if (tdGt < 0 || tdGt >= windowEnd) break;
      const tdClose = lower.indexOf("</td>", tdGt + 1);
      if (tdClose < 0 || tdClose > windowEnd + 1500) break;
      scan = tdClose + 5;
      const tdAttrs = html.slice(tdOpen + 3, tdGt);
      if (hasCssClass(readHtmlAttr(tdAttrs, "class"), "result-snippet")) {
        snippet = stripInlineTags(html.slice(tdGt + 1, tdClose).slice(0, 1500));
        break;
      }
    }
    const url = unwrapDuckDuckGoUrl(cur.href);
    const hit = cleanHit(cur.title, url, snippet);
    if (hit && !seen.has(hit.url)) {
      seen.add(hit.url);
      hits.push(hit);
    }
  }
  return hits;
}

export function exaPublicSearch(
  options: { fetch?: FetchLike } = {},
): SearchBackend {
  const fetchFn = options.fetch ?? defaultFetch;
  return {
    name: "exa_public",
    async search(query, count, signal) {
      let response: Response;
      try {
        response = await fetchFn(EXA_PUBLIC_MCP_URL, {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "web_search_exa",
              arguments: { query, numResults: count },
            },
          }),
          redirect: "error",
          signal,
        });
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
          response.status === 429
            ? "rate_limited"
            : response.status === 401 || response.status === 403
              ? "rate_limited"
              : "http_error";
        throw new SearchError(
          code,
          `the search service answered HTTP ${response.status}`,
        );
      }
      let body: { bytes: Uint8Array; cut: boolean };
      try {
        body = await readUpTo(response, MAX_BODY, signal);
      } catch {
        throw signal.aborted
          ? new SearchError("timeout", "the search did not answer in time")
          : new SearchError(
              "unreachable",
              "the search service could not be reached",
            );
      }
      if (body.cut) {
        throw new SearchError(
          "bad_response",
          "the search answer was too large",
        );
      }
      const rawText = new TextDecoder().decode(body.bytes);
      const payload = extractJsonRpcPayload(rawText);
      if (typeof payload !== "object" || payload === null) {
        throw new SearchError(
          "bad_response",
          "the search answer could not be read",
        );
      }
      const root = payload as {
        error?: unknown;
        result?: {
          isError?: unknown;
          content?: Array<{ type?: unknown; text?: unknown }>;
        };
      };
      if (root.error || root.result?.isError === true) {
        throw new SearchError(
          "rate_limited",
          "the free search service could not answer right now",
        );
      }
      const text = (root.result?.content ?? [])
        .filter(
          (part): part is { type: string; text: string } =>
            part?.type === "text" && typeof part.text === "string",
        )
        .map((part) => part.text)
        .join("\n");
      return parseExaPublicText(text, count);
    },
  };
}

export function duckDuckGoLiteSearch(
  options: { fetch?: FetchLike } = {},
): SearchBackend {
  const fetchFn = options.fetch ?? defaultFetch;
  return {
    name: "duckduckgo_lite",
    async search(query, count, signal) {
      let response: Response;
      try {
        response = await fetchFn(DUCKDUCKGO_LITE_URL, {
          method: "POST",
          headers: {
            accept: "text/html,application/xhtml+xml",
            "content-type": "application/x-www-form-urlencoded",
            "user-agent":
              "Mozilla/5.0 (compatible; BokyBot/1.0; +https://github.com/sarel-myburgh/BokyBot)",
          },
          body: new URLSearchParams({ q: query }).toString(),
          redirect: "error",
          signal,
        });
      } catch {
        throw signal.aborted
          ? new SearchError("timeout", "the search did not answer in time")
          : new SearchError(
              "unreachable",
              "the search service could not be reached",
            );
      }
      // Fail closed on HTTP 202 (DuckDuckGo anti-bot anomaly page) or any non-200 status.
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        const code =
          response.status === 202 ||
          response.status === 403 ||
          response.status === 429
            ? "rate_limited"
            : "http_error";
        throw new SearchError(
          code,
          `the search service answered HTTP ${response.status}`,
        );
      }
      let body: { bytes: Uint8Array; cut: boolean };
      try {
        body = await readUpTo(response, MAX_BODY, signal);
      } catch {
        throw signal.aborted
          ? new SearchError("timeout", "the search did not answer in time")
          : new SearchError(
              "unreachable",
              "the search service could not be reached",
            );
      }
      if (body.cut) {
        throw new SearchError(
          "bad_response",
          "the search answer was too large",
        );
      }
      const html = new TextDecoder().decode(body.bytes);
      if (DDG_CHALLENGE_RE.test(html)) {
        throw new SearchError(
          "rate_limited",
          "the free search service asked for verification",
        );
      }
      return parseDuckDuckGoLiteHtml(html, count);
    },
  };
}

export interface FreeWebSearchOptions {
  /** Single fetch used for both providers (useful in unit tests). */
  fetch?: FetchLike;
  /** Dedicated host-pinned fetch for Exa public MCP (`https://mcp.exa.ai`). */
  exaFetch?: FetchLike;
  /** Dedicated host-pinned fetch for DuckDuckGo Lite (`https://lite.duckduckgo.com`). */
  ddgFetch?: FetchLike;
}

/**
 * Built-in zero-config free web search: tries Exa public keyless MCP first and falls back to
 * DuckDuckGo Lite if Exa is rate-limited, unreachable, or yields no hits.
 */
export function freeWebSearch(
  options: FreeWebSearchOptions = {},
): SearchBackend {
  const primary = exaPublicSearch(
    (options.exaFetch ?? options.fetch)
      ? { fetch: (options.exaFetch ?? options.fetch) as FetchLike }
      : {},
  );
  const fallback = duckDuckGoLiteSearch(
    (options.ddgFetch ?? options.fetch)
      ? { fetch: (options.ddgFetch ?? options.fetch) as FetchLike }
      : {},
  );
  return {
    name: "free",
    async search(query, count, signal) {
      let primaryError: unknown;
      let primarySucceeded = false;
      const primarySignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(8_000),
      ]);
      try {
        const hits = await primary.search(query, count, primarySignal);
        primarySucceeded = true;
        if (hits.length > 0) return hits;
      } catch (err) {
        if (signal.aborted) throw err;
        primaryError = err;
      }
      if (signal.aborted) {
        throw new SearchError("timeout", "the search did not answer in time");
      }
      try {
        return await fallback.search(query, count, signal);
      } catch (fallbackError) {
        if (signal.aborted) throw fallbackError;
        if (primarySucceeded) return [];
        if (primaryError instanceof SearchError) throw primaryError;
        throw fallbackError;
      }
    },
  };
}

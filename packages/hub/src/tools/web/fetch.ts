/**
 * `web_fetch` (H-22): fetch a public web page on the Hub and hand the model its text as
 * markdown.
 *
 * The URL comes from the model, which may be steered by anything it has read, so this is
 * the Hub's most exposed egress (INV-19, T4.06):
 * - every hop, redirects included, must resolve only to public addresses: link-local
 *   and metadata ranges are always refused, loopback and private ones unless the operator
 *   allow-listed them, and the connection goes to the checked address and no other, so a
 *   second DNS answer can't swap it (SEC-28, `net/egress.ts`);
 * - no credentials ride along: no cookies, no auth header, no user or password in the URL;
 * - redirects are followed by hand (at most 5), each re-checked;
 * - the body is read up to a byte cap and cut, never buffered whole; only text types are read;
 * - the result is untrusted text (INV-10): the loop taints the run with it.
 * Errors name the rule, not the URL or the page.
 */
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";
import {
  egressPolicy,
  type PinnedFetch,
  pinnedFetch,
} from "../../net/egress.ts";
import {
  defaultLookup,
  type Lookup,
  resolveHost,
} from "../../providers/hosts.ts";
import {
  clipOutput,
  type HubTool,
  type HubToolResult,
  stripControls,
  toolError,
} from "../types.ts";
import { htmlToMarkdown } from "./html.ts";

export const webFetchDef = defineTool({
  name: "web_fetch",
  description:
    "Fetch a public web page (http or https) and return its main text as markdown. Runs on the Hub, not on a device. Pages on private networks can't be fetched.",
  params: z.object({
    url: z.url({ protocol: /^https?$/ }).max(2048),
  }),
  targetable: false,
  risk: "read",
  egress: true,
});

export interface WebFetchOptions {
  /** Connects to the given addresses only. Default `pinnedFetch`; tests inject their own. */
  fetch?: PinnedFetch;
  lookup?: Lookup;
  /**
   * Private ranges the operator lets `web_fetch` reach (`192.168.1.0/24`, `fd00::/8`, an
   * address). Empty by default. Metadata and link-local ranges can't be allowed.
   */
  allow?: readonly string[];
  /** Bytes of body read at most. Default 2 MiB. */
  maxBytes?: number;
  /** Characters returned at most. Default 60 000. */
  maxChars?: number;
  /** The whole fetch, redirects included. Default 20 s. */
  timeoutMs?: number;
  maxRedirects?: number;
}

const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const TEXT_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/xml",
  "application/xml",
  "application/json",
  "application/ld+json",
  "application/rss+xml",
  "application/atom+xml",
]);

export function webFetchTool(options: WebFetchOptions = {}): HubTool {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const policy = egressPolicy(options.allow);
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const maxChars = options.maxChars ?? 60_000;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxRedirects = options.maxRedirects ?? 5;

  async function run(
    args: Record<string, unknown>,
    ctx: { signal: AbortSignal },
  ): Promise<HubToolResult> {
    let url: URL;
    try {
      url = new URL(String(args.url));
    } catch {
      return toolError("invalid_url", "web_fetch: not a valid URL");
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      for (let hop = 0; ; hop++) {
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          return toolError("invalid_url", "web_fetch: only http and https");
        }
        if (url.username || url.password) {
          return toolError(
            "invalid_url",
            "web_fetch: a URL with a user or password is refused",
          );
        }
        let addresses: string[] | null;
        try {
          addresses = await withAbort(
            resolveHost(url.hostname, lookup),
            controller.signal,
          );
        } catch {
          addresses = null;
        }
        if (addresses === null || policy.check(addresses) !== "ok") {
          return toolError(
            "blocked_address",
            "web_fetch: that address is on a private or reserved network, or doesn't resolve",
          );
        }
        let response: Response;
        try {
          response = await fetchFn(
            url.href,
            {
              method: "GET",
              headers: {
                accept:
                  "text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.9,*/*;q=0.1",
                "user-agent": "BokyBot/0.1 (web_fetch)",
              },
              redirect: "manual",
              signal: controller.signal,
            },
            addresses,
          );
        } catch {
          return controller.signal.aborted
            ? toolError(
                ctx.signal.aborted ? "cancelled" : "timeout",
                "web_fetch: the page did not answer in time",
              )
            : toolError(
                "unreachable",
                "web_fetch: the page could not be reached",
              );
        }

        if (response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => {});
          const location = response.headers.get("location");
          if (!location || hop >= maxRedirects) {
            return toolError(
              "too_many_redirects",
              "web_fetch: too many redirects, or a redirect with no target",
            );
          }
          try {
            url = new URL(location, url);
          } catch {
            return toolError(
              "invalid_url",
              "web_fetch: a redirect pointed nowhere valid",
            );
          }
          continue;
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          return toolError(
            "http_error",
            `web_fetch: the page answered HTTP ${response.status}`,
          );
        }

        const contentType = response.headers.get("content-type") ?? "";
        const mime = (contentType.split(";")[0] ?? "").trim().toLowerCase();
        const isHtml = HTML_TYPES.has(mime) || mime === "";
        if (!isHtml && !TEXT_TYPES.has(mime)) {
          void response.body?.cancel().catch(() => {});
          return toolError(
            "unsupported_type",
            "web_fetch: that is not a text page (only HTML, text, markdown, JSON and XML)",
          );
        }
        const body = await readUpTo(response, maxBytes, controller.signal);
        const text = decode(body.bytes, contentType);
        if (text.includes("\0")) {
          return toolError(
            "unsupported_type",
            "web_fetch: that is not a text page",
          );
        }
        const converted = isHtml
          ? htmlToMarkdown(text, url.href, { maxChars: maxChars * 2 })
          : { title: "", markdown: text };
        const head = [
          converted.title ? `# ${converted.title}` : undefined,
          `Source: ${url.href}`,
          body.cut
            ? "(the page was longer than web_fetch reads; this is its start)"
            : undefined,
        ]
          .filter((l) => l !== undefined)
          .join("\n");
        const clipped = clipOutput(
          stripControls(`${head}\n\n${converted.markdown}`),
          maxChars,
        );
        return {
          status: "ok",
          output: clipped.output,
          truncated: clipped.truncated || body.cut,
        };
      }
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
    }
  }

  return { def: webFetchDef, source: "web", run };
}

export function withAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Reads at most `max` bytes, then stops reading (the rest is never downloaded). */
export async function readUpTo(
  response: Response,
  max: number,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; cut: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), cut: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let cut = false;
  try {
    for (;;) {
      // A timeout mid-body is a cut page, not a complete one (SEC-28 review L-4).
      if (signal.aborted) {
        cut = true;
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      const room = max - total;
      if (value.byteLength > room) {
        chunks.push(value.subarray(0, room));
        total = max;
        cut = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // A body that fails part way (an abort included) is read as far as it got, and said
    // to be cut: it is not the whole page (SEC-28 review L-4).
    cut = true;
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return { bytes, cut };
}

function decode(bytes: Uint8Array, contentType: string): string {
  const label = /charset\s*=\s*"?([\w-]{1,40})/i.exec(contentType)?.[1];
  try {
    return new TextDecoder(label ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

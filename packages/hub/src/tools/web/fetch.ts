/**
 * `web_fetch` (H-22): pinned public-egress fetch (INV-19, T4.06, SEC-28).
 * Every hop resolves to allowed public addresses only, no credentials/cookies,
 * manual redirects capped, streaming body capped, untrusted output (INV-10).
 */
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";
import {
  DEFAULT_MAX_SCRATCH_DOWNLOAD_BYTES,
  validateScratchPath,
  writeScratchFileAtomic,
} from "../../files/scratch.ts";
import { humanSize } from "../../files/send.ts";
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
  type HubToolContext,
  type HubToolResult,
  stripControls,
  toolError,
} from "../types.ts";
import { htmlToMarkdown } from "./html.ts";

export const webFetchDef = defineTool({
  name: "web_fetch",
  description:
    "Fetch a public web page or file (http or https) directly from the Hub — no key, device, or shell needed. Without saveTo, returns the page text as markdown. With saveTo (a relative path in the bot's isolated scratch folder, e.g. report.pdf), downloads the file safely for send_file. Sends no cookies or sign-in: if a site blocks it, say so and never retry with a Vault API key. Private networks are blocked.",
  params: z.object({
    url: z.url({ protocol: /^https?$/ }).max(2048),
    saveTo: z.string().min(1).max(256).optional(),
  }),
  targetable: false,
  risk: "read",
  egress: true,
});

export interface WebFetchOptions {
  fetch?: PinnedFetch;
  lookup?: Lookup;
  allow?: readonly string[];
  maxBytes?: number;
  maxDownloadBytes?: number;
  maxChars?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  scratchDir?: (ctx: Pick<HubToolContext, "userId" | "bot">) => string | null;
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
const CHARSET_RE = /charset\s*=\s*"?([\w-]{1,40})/i;
const FETCH_HEADERS = {
  accept:
    "text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.9,*/*;q=0.1",
  "user-agent": "BokyBot/0.1 (web_fetch)",
} as const;

export function webFetchTool(options: WebFetchOptions = {}): HubTool {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const policy = egressPolicy(options.allow);
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const maxDownloadBytes =
    options.maxDownloadBytes ?? DEFAULT_MAX_SCRATCH_DOWNLOAD_BYTES;
  const maxChars = options.maxChars ?? 60_000;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxRedirects = options.maxRedirects ?? 5;

  async function run(
    args: Record<string, unknown>,
    ctx: HubToolContext,
  ): Promise<HubToolResult> {
    let url: URL;
    try {
      url = new URL(String(args.url));
    } catch {
      return toolError("invalid_url", "web_fetch: not a valid URL");
    }
    const rawSaveTo = typeof args.saveTo === "string" ? args.saveTo : undefined;
    let validatedSaveTo: string | undefined;
    let scratchRoot: string | null = null;
    if (rawSaveTo !== undefined) {
      const checked = validateScratchPath(rawSaveTo);
      if (!checked.ok) {
        return toolError(checked.code, `web_fetch: saveTo: ${checked.message}`);
      }
      scratchRoot = options.scratchDir?.(ctx) ?? null;
      if (scratchRoot === null) {
        return toolError(
          "no_folders",
          "web_fetch: this bot has no isolated scratch folder available for saveTo",
        );
      }
      validatedSaveTo = checked.relPath;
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
        const addresses = await withAbort(
          resolveHost(url.hostname, lookup),
          controller.signal,
        ).catch(() => null);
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
              headers: FETCH_HEADERS,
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
        if (validatedSaveTo !== undefined && scratchRoot !== null) {
          const downloaded = await readUpTo(
            response,
            maxDownloadBytes,
            controller.signal,
          );
          if (controller.signal.aborted) {
            return toolError(
              ctx.signal.aborted ? "cancelled" : "timeout",
              "web_fetch: the download did not finish in time",
            );
          }
          if (downloaded.cut) {
            return toolError(
              "response_too_large",
              `web_fetch: the download exceeded the ${humanSize(maxDownloadBytes)} scratch limit`,
            );
          }
          const saved = await writeScratchFileAtomic({
            rootDir: scratchRoot,
            relPath: validatedSaveTo,
            bytes: downloaded.bytes,
            maxBytes: maxDownloadBytes,
          });
          if (!saved.ok) {
            return toolError(saved.code, `web_fetch: ${saved.message}`);
          }
          const cleanType = stripControls(
            (contentType.split(";")[0] ?? "").trim(),
          );
          const meta = [
            cleanType ? `Content-Type: ${cleanType}` : undefined,
            humanSize(saved.size),
          ]
            .filter((part): part is string => part !== undefined)
            .join(", ");
          return {
            status: "ok",
            output: [
              `Downloaded ${url.href} (${meta})`,
              `Saved to scratch: ${saved.relPath}`,
              `Use send_file with ${JSON.stringify([saved.relPath])} to share it with the user.`,
            ].join("\n"),
            truncated: false,
          };
        }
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
  const label = CHARSET_RE.exec(contentType)?.[1];
  try {
    return new TextDecoder(label ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

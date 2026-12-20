/**
 * Shared SSRF-safe HTTP, CDN allowlist, bounded streaming download, backoff,
 * and message chunking helpers for all outbound-only gateway adapters.
 */
import {
  PRIVATE_WEBHOOK_RANGES,
  parseRetryAfterMs,
} from "../../bridge/webhook.ts";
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

export { parseRetryAfterMs };

export const TELEGRAM_MEDIA_HOSTS: readonly string[] = ["api.telegram.org"];
export const DISCORD_MEDIA_HOSTS: readonly string[] = [
  "cdn.discordapp.com",
  "media.discordapp.net",
];
export const SLACK_MEDIA_HOSTS: readonly string[] = ["files.slack.com"];
export const SLACK_MEDIA_SUFFIXES: readonly string[] = [".slack-files.com"];

const PUBLIC_ONLY_POLICY = egressPolicy();
const WITH_PRIVATE_POLICY = egressPolicy(PRIVATE_WEBHOOK_RANGES);

/** Verifies an http(s) URL has valid syntax, hostname, and no embedded userinfo. */
export function normalizeHttpBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error("URL is not valid");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("URL must use http:// or https://");
  }
  if (u.username !== "" || u.password !== "") {
    throw new Error("URL must not contain credentials");
  }
  if (!u.hostname) {
    throw new Error("URL must include a hostname");
  }
  return u.origin + u.pathname.replace(/\/+$/, "");
}

/** Verifies an HTTPS download URL matches an explicit CDN hostname/suffix allowlist. */
export function assertAllowedHttpsUrl(
  raw: string,
  exactHosts: readonly string[],
  suffixHosts: readonly string[] = [],
  label = "download",
): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`Invalid ${label} URL`);
  }
  if (u.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS ${label} URL`);
  }
  if (u.username !== "" || u.password !== "") {
    throw new Error(`Refusing ${label} URL with credentials`);
  }
  if (u.port !== "" && u.port !== "443") {
    throw new Error(`Refusing ${label} URL on non-standard port`);
  }
  const host = u.hostname.toLowerCase();
  const allowed =
    exactHosts.some((h) => host === h.toLowerCase()) ||
    suffixHosts.some((s) => host.endsWith(s.toLowerCase()));
  if (!allowed) {
    throw new Error(`Refusing ${label} URL from disallowed host "${host}"`);
  }
  return u;
}

/** Combines multiple AbortSignals and returns a cleanup function to avoid listener leaks. */
export function linkAbortSignals(
  signals: readonly (AbortSignal | undefined)[],
  timeoutMs?: number,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];

  const abortWith = (reason: unknown) => {
    if (!controller.signal.aborted) {
      controller.abort(reason);
    }
  };

  for (const sig of signals) {
    if (!sig) continue;
    if (sig.aborted) {
      abortWith(sig.reason);
      break;
    }
    const onAbort = () => abortWith(sig.reason);
    sig.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => sig.removeEventListener("abort", onAbort));
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(
      () => abortWith(new Error("request timed out")),
      timeoutMs,
    );
  }

  return {
    signal: controller.signal,
    dispose: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const fn of cleanups) fn();
      cleanups.length = 0;
    },
  };
}

/** Reads a Response body into a Uint8Array, aborting immediately if maxBytes is exceeded. */
export async function readResponseBytesBounded(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const declared = res.headers.get("content-length");
  if (declared && /^\d+$/.test(declared.trim())) {
    const len = Number(declared.trim());
    if (Number.isFinite(len) && len > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Attachment exceeds maximum size of ${maxBytes} bytes`);
    }
  }
  if (!res.body) return new Uint8Array(0);

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("download aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Attachment exceeds maximum size of ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore already-released reader locks.
    }
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Reads a Response body as UTF-8 text bounded by maxBytes. */
export async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const bytes = await readResponseBytesBounded(res, maxBytes, signal);
  return new TextDecoder().decode(bytes);
}

/** Downloads an attachment from a strictly allowlisted HTTPS CDN URL with size limits. */
export async function downloadAllowlistedMedia(options: {
  url: string;
  exactHosts: readonly string[];
  suffixHosts?: readonly string[];
  maxBytes: number;
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
  signal: AbortSignal;
  timeoutMs?: number;
  label?: string;
}): Promise<Uint8Array> {
  const parsed = assertAllowedHttpsUrl(
    options.url,
    options.exactHosts,
    options.suffixHosts ?? [],
    options.label ?? "media",
  );
  const fetchFn = options.fetch ?? globalThis.fetch;
  const linked = linkAbortSignals(
    [options.signal],
    options.timeoutMs ?? 30_000,
  );
  try {
    const res = await fetchFn(parsed.href, {
      method: "GET",
      headers: options.headers ?? {},
      redirect: "manual",
      signal: linked.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new Error(
        `Refusing redirect (${res.status}) during media download`,
      );
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Media download failed with HTTP ${res.status}`);
    }
    return await readResponseBytesBounded(res, options.maxBytes, linked.signal);
  } finally {
    linked.dispose();
  }
}

export interface PinnedRequestOptions {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
  allowPrivateHost: boolean;
  pinnedFetch?: PinnedFetch | undefined;
  lookup?: Lookup | undefined;
  signal: AbortSignal;
  timeoutMs?: number | undefined;
}

export interface PinnedResponseHandle {
  response: Response;
  signal: AbortSignal;
  dispose: () => void;
}

/**
 * SSRF-checked, DNS-pinned HTTP request for self-hostable gateways (Matrix, ntfy).
 * Public hosts only by default; `PRIVATE_WEBHOOK_RANGES` permitted only when
 * `allowPrivateHost` is true. Redirects are never followed automatically.
 *
 * Returns a `dispose` callback and the linked `signal` so callers keep the
 * abort/timeout link active until the response body has been fully read or
 * cancelled. Always call `dispose()` in a `finally` block.
 */
export async function performPinnedRequest(
  options: PinnedRequestOptions,
): Promise<PinnedResponseHandle> {
  const u = new URL(options.url);
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("Only http(s) URLs are allowed");
  }
  if (u.username !== "" || u.password !== "") {
    throw new Error("URL must not contain credentials");
  }
  const lookup = options.lookup ?? defaultLookup;
  const fetchFn = options.pinnedFetch ?? pinnedFetch;
  const addresses = await resolveHost(u.hostname, lookup);
  if (addresses === null) {
    throw new Error(`Host "${u.hostname}" did not resolve`);
  }
  const policy = options.allowPrivateHost
    ? WITH_PRIVATE_POLICY
    : PUBLIC_ONLY_POLICY;
  if (policy.check(addresses) !== "ok") {
    throw new Error(
      options.allowPrivateHost
        ? `Host "${u.hostname}" is blocked by egress policy`
        : `Host "${u.hostname}" resolved to a private address; enable allowPrivateHost to connect`,
    );
  }
  const linked = linkAbortSignals([options.signal], options.timeoutMs);
  try {
    const response = await fetchFn(
      u.href,
      {
        method: options.method,
        headers: options.headers ?? {},
        ...(options.body !== undefined ? { body: options.body } : {}),
        redirect: "manual",
        signal: linked.signal,
      },
      addresses,
    );
    return { response, signal: linked.signal, dispose: linked.dispose };
  } catch (err) {
    linked.dispose();
    throw err;
  }
}

/**
 * Alias of {@link performPinnedRequest} for long-lived streaming responses
 * (e.g. ntfy NDJSON stream).
 */
export const openPinnedStream = performPinnedRequest;

/** Bounded exponential backoff with jitter (`0.8..1.2`). */
export function backoffDelayMs(
  attempt: number,
  baseMs = 1_000,
  maxMs = 60_000,
  random: () => number = Math.random,
): number {
  const clampedAttempt = Math.max(0, Math.min(attempt, 20));
  const raw = Math.min(maxMs, baseMs * 2 ** clampedAttempt);
  const jitter = 0.8 + 0.4 * Math.max(0, Math.min(1, random()));
  return Math.round(raw * jitter);
}

/** Sleeps for `ms` milliseconds, returning early without leaking timers if aborted. */
export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Replaces known secret values inside error messages so URLs/tokens never leak. */
export function redactErrorMessage(
  err: unknown,
  secrets: readonly string[],
): string {
  let msg = err instanceof Error ? err.message : String(err);
  for (const s of secrets) {
    if (s && s.length >= 4) {
      msg = msg.replaceAll(s, "[redacted]");
    }
  }
  msg = msg.replace(/\/bot\d+:[A-Za-z0-9_-]+/g, "/bot[redacted]");
  return msg.slice(0, 480);
}

/**
 * Splits text into chunks <= `maxLen` characters, preferring paragraph/line breaks
 * and closing/reopening Markdown triple-backtick fences when splitting inside a block.
 */
export function chunkText(text: string, maxLen: number): string[] {
  if (maxLen <= 0) return [text];
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let remaining = text;
  let openFence: string | null = null;

  while (remaining.length > 0) {
    const prefix = openFence !== null ? `${openFence}\n` : "";
    const budget = Math.max(64, maxLen - prefix.length - 8);
    if (prefix.length + remaining.length <= maxLen) {
      chunks.push(prefix + remaining);
      break;
    }

    let cut = budget;
    const window = remaining.slice(0, budget);
    const doubleNl = window.lastIndexOf("\n\n");
    const singleNl = window.lastIndexOf("\n");
    const space = window.lastIndexOf(" ");
    if (doubleNl >= Math.floor(budget * 0.4)) {
      cut = doubleNl + 2;
    } else if (singleNl >= Math.floor(budget * 0.4)) {
      cut = singleNl + 1;
    } else if (space >= Math.floor(budget * 0.4)) {
      cut = space + 1;
    }

    const piece = remaining.slice(0, cut);
    remaining = remaining.slice(cut);

    // Track triple-backtick fence state across the chunk.
    let nextFence: string | null = openFence;
    const lines = piece.split("\n");
    for (const line of lines) {
      const m = /^\s*(```[^\n]*)/.exec(line);
      if (m?.[1]) {
        if (nextFence === null) {
          nextFence = m[1].trimEnd();
        } else {
          nextFence = null;
        }
      }
    }

    let out = prefix + piece;
    if (nextFence !== null) {
      out += "\n```";
    }
    chunks.push(out.trimEnd());
    openFence = nextFence;
  }

  return chunks.filter((c) => c.length > 0);
}

/** Converts a Uint8Array view into an ArrayBuffer-backed Uint8Array accepted by Blob/BodyInit. */
export function toBodyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

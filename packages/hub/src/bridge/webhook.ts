/**
 * External Bot Bridge webhook delivery: the Hub POSTs to a URL its owner typed, so the URL
 * is an SSRF channel and gets the same treatment as a push endpoint (SEC-28, INV-19):
 *
 * - `http:` or `https:` only, no user or password in the URL;
 * - the host is resolved once and every address checked: public only, unless the owner
 *   opted this app into private hosts (`allowPrivateWebhook`, for a Tailscale or LAN bot),
 *   which then admits private, unique-local and loopback ranges. Link-local, cloud
 *   metadata, multicast and unspecified addresses are refused whatever the opt-in says;
 * - the connection is pinned to the checked addresses (no DNS rebinding), no redirect is
 *   followed, the timeout is short, and the response body is never read.
 */
import { egressPolicy, type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";

/** Ranges an owner's `allowPrivateWebhook` opens: RFC 1918, CGNAT (Tailscale), ULA, loopback. */
export const PRIVATE_WEBHOOK_RANGES: readonly string[] = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "fc00::/7",
  "127.0.0.0/8",
  "::1/128",
];

export interface WebhookDelivery {
  ok: boolean;
  status?: number;
  latencyMs: number;
  /** Plain words, never the response body. */
  error?: string;
  /** Whether a background retry should be scheduled for this failure. */
  retryable?: boolean;
  /** Optional Retry-After hint in milliseconds (clamped to 10 minutes). */
  retryAfterMs?: number;
}

const MAX_RETRY_AFTER_MS = 10 * 60_000;

export function parseRetryAfterMs(
  raw: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs)) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, secs * 1000));
    }
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return Math.min(
      MAX_RETRY_AFTER_MS,
      Math.max(0, Math.round(parsed - nowMs)),
    );
  }
  return undefined;
}

export function isRetryableWebhookStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  );
}

export interface WebhookSenderOptions {
  fetch?: PinnedFetch;
  lookup?: Lookup;
  timeoutMs?: number;
  now?: () => number;
}

export type WebhookSender = (request: {
  url: string;
  allowPrivate: boolean;
  headers: Record<string, string>;
  body: string;
}) => Promise<WebhookDelivery>;

/** Whether `raw` is a URL a webhook may name at all (scheme and credentials only). */
export function webhookUrlShapeOk(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === "" &&
    url.hostname !== ""
  );
}

export function createWebhookSender(
  options: WebhookSenderOptions = {},
): WebhookSender {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const now = options.now ?? Date.now;
  const publicOnly = egressPolicy();
  const withPrivate = egressPolicy(PRIVATE_WEBHOOK_RANGES);

  return async ({ url: raw, allowPrivate, headers, body }) => {
    const started = now();
    const done = (
      result: Omit<WebhookDelivery, "latencyMs">,
    ): WebhookDelivery => ({
      ...result,
      latencyMs: Math.max(0, Math.round(now() - started)),
    });
    if (!webhookUrlShapeOk(raw)) {
      return done({
        ok: false,
        retryable: false,
        error: "the webhook URL is not http(s)",
      });
    }
    const url = new URL(raw);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const addresses = await resolveHost(url.hostname, lookup);
      if (addresses === null) {
        return done({
          ok: false,
          retryable: true,
          error: "the webhook host did not resolve",
        });
      }
      const policy = allowPrivate ? withPrivate : publicOnly;
      if (policy.check(addresses) !== "ok") {
        return done({
          ok: false,
          retryable: false,
          error: allowPrivate
            ? "the webhook host is not reachable under the Hub's egress rules"
            : "the webhook host is private; allow private webhooks for this app to use it",
        });
      }
      const bytes = new TextEncoder().encode(body);
      const response = await fetchFn(
        url.href,
        {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
            "content-length": String(bytes.byteLength),
            "user-agent": "BokyBot-Bridge/1.0",
          },
          body: bytes,
          redirect: "manual",
          signal: controller.signal,
        },
        addresses,
      );
      const retryAfterMs = parseRetryAfterMs(
        response.headers.get("retry-after"),
        now(),
      );
      // The status is all that matters; never buffer the receiver's answer.
      void response.body?.cancel().catch(() => {});
      if (response.status >= 200 && response.status < 300) {
        return done({ ok: true, status: response.status });
      }
      const retryable = isRetryableWebhookStatus(response.status);
      return done({
        ok: false,
        status: response.status,
        retryable,
        ...(retryable && retryAfterMs !== undefined ? { retryAfterMs } : {}),
        error: `the webhook answered ${response.status}`,
      });
    } catch {
      return done({
        ok: false,
        retryable: true,
        error: controller.signal.aborted
          ? "the webhook timed out"
          : "the webhook could not be reached",
      });
    } finally {
      clearTimeout(timer);
    }
  };
}

/** SSRF-checked, DNS-pinned outbound webhook delivery for External Bot Bridge (SEC-28/INV-19). */
import { egressPolicy, type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";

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
  error?: string;
  retryable?: boolean;
  retryAfterMs?: number;
}

const MAX_RETRY_AFTER_MS = 10 * 60_000;

export function parseRetryAfterMs(
  raw: string | null | undefined,
  nowMs: number,
): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs)
      ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, secs * 1000))
      : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed)
    ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(parsed - nowMs)))
    : undefined;
}

export const isRetryableWebhookStatus = (status: number) =>
  status === 408 ||
  status === 425 ||
  status === 429 ||
  (status >= 500 && status <= 599);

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

export function webhookUrlShapeOk(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      (u.protocol === "https:" || u.protocol === "http:") &&
      u.username === "" &&
      u.password === "" &&
      u.hostname !== ""
    );
  } catch {
    return false;
  }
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
    const done = (r: Omit<WebhookDelivery, "latencyMs">): WebhookDelivery => ({
      ...r,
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
      if ((allowPrivate ? withPrivate : publicOnly).check(addresses) !== "ok") {
        return done({
          ok: false,
          retryable: false,
          error: allowPrivate
            ? "the webhook host is not reachable under the Hub's egress rules"
            : "the webhook host is private; allow private webhooks for this app to use it",
        });
      }
      const bytes = new TextEncoder().encode(body);
      const res = await fetchFn(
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
        res.headers.get("retry-after"),
        now(),
      );
      void res.body?.cancel().catch(() => {});
      if (res.status >= 200 && res.status < 300) {
        return done({ ok: true, status: res.status });
      }
      const retryable = isRetryableWebhookStatus(res.status);
      return done({
        ok: false,
        status: res.status,
        retryable,
        ...(retryable && retryAfterMs !== undefined ? { retryAfterMs } : {}),
        error: `the webhook answered ${res.status}`,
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

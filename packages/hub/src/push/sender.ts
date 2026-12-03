/**
 * The one place the Hub makes a request to a client-chosen URL (H-31, SEC-28, INV-19). A
 * push endpoint is an SSRF channel: a member registers it, the Hub POSTs to it. So the
 * endpoint is treated as the most hostile egress:
 * - `https:` only, no user or password in the URL;
 * - resolved first, and every address checked against the SEC-28 egress rules (public
 *   only; loopback, private, link-local, metadata and multicast are refused), then the
 *   connection is pinned to those addresses, so a second DNS answer can't swap in an
 *   internal host (rebinding);
 * - no redirects are followed, the timeout is short, and the response body is never read.
 *
 * A `404`/`410` means the subscription is dead and the caller deletes it; a `429` backs it
 * off. Anything else that isn't a 2xx is a failure, counted by the caller.
 */
import {
  pinnedFetch as defaultPinnedFetch,
  egressPolicy,
  type PinnedFetch,
} from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import { buildPushBody } from "./webpush.ts";

export type PushOutcome = "sent" | "gone" | "throttled" | "failed" | "blocked";

export interface PushRequest {
  endpoint: string;
  p256dh: string;
  auth: string;
  urgency: "high" | "normal";
  /** RFC 8030 `Topic`: subscription-scoped, so a burst collapses to one notification. */
  topic: string;
  /**
   * The plaintext to encrypt (AA-03). Absent sends today's content-free wake-up; a
   * `content: "preview"` subscription sends the v1 JSON. Never put it in a header.
   */
  payload?: Uint8Array;
}

export interface PushSenderOptions {
  /** The VAPID header value for `(audience, subject, nowMs)`. */
  authorization(audience: string, subject: string, nowMs: number): string;
  /** The operator's contact URI for the VAPID `sub` claim. */
  subject: string;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  now?: () => number;
  timeoutMs?: number;
}

export type PushSender = (request: PushRequest) => Promise<PushOutcome>;

/** A short TTL: an expired wake-up is useless (an approval has a 5-minute life). */
const TTL_HIGH_SECONDS = 300;
const TTL_NORMAL_SECONDS = 3600;

export function createPushSender(options: PushSenderOptions): PushSender {
  const fetchFn = options.fetch ?? defaultPinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const policy = egressPolicy();

  return async (request) => {
    let url: URL;
    try {
      url = new URL(request.endpoint);
    } catch {
      return "blocked";
    }
    if (url.protocol !== "https:" || url.username || url.password) {
      return "blocked";
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const addresses = await resolveHost(url.hostname, lookup);
      // A lookup that failed (ENOTFOUND, EAI_AGAIN, Hub briefly offline) is temporary, so
      // count a failure and keep the row; only an address the policy refuses is permanent
      // and deletes it. Mapping a DNS outage to "blocked" wiped valid subscriptions.
      if (addresses === null) return "failed";
      if (policy.check(addresses) !== "ok") return "blocked";
      let body: Uint8Array<ArrayBuffer>;
      try {
        body = new Uint8Array(
          buildPushBody(
            {
              p256dh: request.p256dh,
              auth: request.auth,
            },
            request.payload,
          ),
        );
      } catch {
        return "failed";
      }
      const response = await fetchFn(
        url.href,
        {
          method: "POST",
          headers: {
            authorization: options.authorization(
              url.origin,
              options.subject,
              now(),
            ),
            // Some push services reject a chunked POST; give the exact length.
            "content-length": String(body.length),
            "content-encoding": "aes128gcm",
            "content-type": "application/octet-stream",
            ttl: String(
              request.urgency === "high"
                ? TTL_HIGH_SECONDS
                : TTL_NORMAL_SECONDS,
            ),
            urgency: request.urgency,
            topic: request.topic,
          },
          body,
          redirect: "manual",
          signal: controller.signal,
        },
        addresses,
      );
      // The status is all that matters; never buffer a push service's response.
      void response.body?.cancel().catch(() => {});
      if (response.status === 404 || response.status === 410) return "gone";
      if (response.status === 429) return "throttled";
      return response.ok ? "sent" : "failed";
    } catch {
      return "failed";
    } finally {
      clearTimeout(timer);
    }
  };
}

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
  topic: string;
  payload?: Uint8Array;
}

export interface PushSenderOptions {
  authorization(audience: string, subject: string, nowMs: number): string;
  subject: string;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  now?: () => number;
  timeoutMs?: number;
}

export type PushSender = (request: PushRequest) => Promise<PushOutcome>;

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
      if (addresses === null) return "failed";
      if (policy.check(addresses) !== "ok") return "blocked";
      let body: Uint8Array<ArrayBuffer>;
      try {
        body = new Uint8Array(
          buildPushBody(
            { p256dh: request.p256dh, auth: request.auth },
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

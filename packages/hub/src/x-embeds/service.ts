/**
 * OB-80: X posts as chat cards, fetched once by the Hub.
 *
 * The bot writes a post's link on its own line; the UI asks `embed.xPost` for the card. The
 * Hub is the only thing that talks to X (INV-19, egress policy, pinned hosts), and it
 * downloads the avatar and images into the attachment store, so the browser fetches
 * `/api/attachments/<id>` and never contacts X. No X widget, iframe or script exists
 * anywhere in this path (INV-21): the post is text and typed attachments, and the UI draws
 * it.
 *
 * Rules that hold it together:
 * - only a status link the parser accepts is fetched, and only on the four X hosts below;
 * - every hop is resolved and checked, redirects included, and a redirect off those hosts
 *   is refused;
 * - JSON is capped at 256 KB, an image at 5 MB, and a video is never downloaded — its
 *   poster is shown and the card links out to X;
 * - the cache is per user, because the attachments in a card belong to the user their fetch
 *   stored them for; a shared cache would hand one person ids another person's browser
 *   can't read (INV-03);
 * - a deleted, private or unreachable post answers `unavailable` and the UI keeps the plain
 *   link.
 */
import {
  type Attachment,
  type AttachmentMediaType,
  type ClientToHub,
  type EmbedXPostResult,
  ErrorCode,
  newId,
  RpcError,
  type UserId,
  type XPost,
  type XPostMedia,
  type XPostQuoted,
} from "@bokybot/protocol";
import {
  type AttachmentStore,
  attachmentMediaType,
} from "../attachments/store.ts";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { silentLogger } from "../log.ts";
import { egressPolicy, type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import { readUpTo } from "../tools/web/fetch.ts";
import {
  type ParsedMedia,
  type ParsedPost,
  parseOEmbed,
  parseSyndication,
} from "./parse.ts";
import {
  cacheKey,
  canonicalXPostUrl,
  oEmbedUrl,
  parseXPostUrl,
  syndicationUrl,
  X_EMBED_HOSTS,
} from "./url.ts";

/** X's syndication JSON for one post is a few KB; 256 KB is slack, not a target. */
export const X_POST_JSON_MAX = 256 * 1024;
/** Bytes one card image may be. X's originals can be larger; the small variant fits. */
export const X_POST_IMAGE_MAX = 5 * 1024 * 1024;
/** Bytes an avatar may be. */
export const X_POST_AVATAR_MAX = 1024 * 1024;
/** How long a fetched card is reused. */
export const X_POST_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** A post that failed may come back; don't hammer X for it, and don't hide it for a day. */
export const X_POST_UNAVAILABLE_TTL_MS = 5 * 60 * 1000;
/** One user's budget: a chat redrawing its cards or a script can't turn the Hub into a scraper. */
export const X_POST_PER_MINUTE = 60;
/** The whole `embed.xPost` call, media downloads included. */
const X_POST_TIMEOUT_MS = 15_000;
const RATE_WINDOW_MS = 60_000;
const MAX_REDIRECTS = 3;
const IMAGE_TYPES = new Set<AttachmentMediaType>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export interface XEmbedsOptions {
  /** Where a card's avatar and images are stored. The same store node uploads use. */
  attachments: Pick<AttachmentStore, "save">;
  /** Connects only to addresses checked above. Tests inject a fake. */
  fetch?: PinnedFetch;
  lookup?: Lookup;
  /** Private ranges the operator allows (egress `allow`); empty by default. */
  allow?: readonly string[];
  now?: () => number;
  timeoutMs?: number;
  cacheTtlMs?: number;
  unavailableTtlMs?: number;
  cacheMax?: number;
  perMinute?: number;
  logger?: Logger;
}

export interface XEmbeds {
  /**
   * The card for one URL, or `unavailable`. Throws InvalidParams for a URL that is not an
   * X post link (before any network work) and RateLimited past the per-user budget.
   */
  get(userId: UserId, url: string): Promise<EmbedXPostResult>;
  /** Plug into `startHub({ handler })`, alone or through `composeHandlers`. */
  handler: { client: PeerHandler<typeof ClientToHub, ClientConnection> };
}

interface CacheEntry {
  at: number;
  result: EmbedXPostResult;
}

/** The small variant, so a 4-image card is not four originals. */
function thumbnail(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "pbs.twimg.com" && !parsed.searchParams.has("name"))
      parsed.searchParams.set("name", "small");
    return parsed.href;
  } catch {
    return url;
  }
}

/** A crisper avatar than X's 48 px default, same object. */
function avatarVariant(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "pbs.twimg.com")
      parsed.pathname = parsed.pathname.replace(
        /_normal(\.[a-z]+)$/i,
        "_200x200$1",
      );
    return parsed.href;
  } catch {
    return url;
  }
}

export function createXEmbeds(options: XEmbedsOptions): XEmbeds {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const policy = egressPolicy(options.allow);
  const now = options.now ?? Date.now;
  const log = options.logger ?? silentLogger;
  const timeoutMs = options.timeoutMs ?? X_POST_TIMEOUT_MS;
  const cacheTtlMs = options.cacheTtlMs ?? X_POST_CACHE_TTL_MS;
  const unavailableTtlMs =
    options.unavailableTtlMs ?? X_POST_UNAVAILABLE_TTL_MS;
  const cacheMax = options.cacheMax ?? 256;
  const perMinute = options.perMinute ?? X_POST_PER_MINUTE;

  /** One user's call times, oldest first. Bounded by `perMinute` by construction. */
  const calls = new Map<UserId, number[]>();
  /** `${userId}|${postId}` → the card. Insertion order is the LRU order. */
  const cache = new Map<string, CacheEntry>();

  function enforceRate(userId: UserId): void {
    const at = now();
    const recent = (calls.get(userId) ?? []).filter(
      (t) => at - t < RATE_WINDOW_MS,
    );
    if (recent.length >= perMinute) {
      calls.set(userId, recent);
      throw new RpcError(ErrorCode.RateLimited, "too many X posts in a minute");
    }
    recent.push(at);
    calls.set(userId, recent);
  }

  /**
   * Reads one allow-listed URL. Redirects are followed by hand, each one re-resolved and
   * checked, and a hop to any other host is refused (SEC-28's rule for `web_fetch`).
   */
  async function read(
    url: string,
    accept: string,
    max: number,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    let current = url;
    for (let hop = 0; ; hop++) {
      let parsed: URL;
      try {
        parsed = new URL(current);
      } catch {
        throw new Error("invalid x address");
      }
      if (
        parsed.protocol !== "https:" ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.port !== "" ||
        !X_EMBED_HOSTS.has(parsed.hostname)
      )
        throw new Error("x host not allowed");
      const addresses = await resolveHost(parsed.hostname, lookup);
      if (addresses === null || policy.check(addresses) !== "ok")
        throw new Error("x address blocked");
      const response = await fetchFn(
        parsed.href,
        {
          method: "GET",
          headers: {
            accept,
            "user-agent": "BokyBot/0.1 (x-embed)",
          },
          redirect: "manual",
          signal,
        },
        addresses,
      );
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        const location = response.headers.get("location");
        if (!location || hop >= MAX_REDIRECTS)
          throw new Error("x redirect refused");
        let next: URL;
        try {
          next = new URL(location, parsed);
        } catch {
          throw new Error("x redirect refused");
        }
        if (!X_EMBED_HOSTS.has(next.hostname))
          throw new Error("x redirect off host");
        current = next.href;
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error("x answered an error");
      }
      const body = await readUpTo(response, max, signal);
      if (body.cut) throw new Error("x answer too large");
      return body.bytes;
    }
  }

  async function readJson(url: string, signal: AbortSignal): Promise<unknown> {
    const bytes = await read(
      url,
      "application/json, text/javascript;q=0.9, */*;q=0.1",
      X_POST_JSON_MAX,
      signal,
    );
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return JSON.parse(text) as unknown;
  }

  /** One image, sniffed and stored for `userId`; null when it is not an image. */
  async function storeImage(
    userId: UserId,
    url: string,
    max: number,
    signal: AbortSignal,
  ): Promise<Attachment | null> {
    const bytes = await read(url, "image/*", max, signal);
    const mediaType = attachmentMediaType(bytes);
    if (!mediaType || !IMAGE_TYPES.has(mediaType)) return null;
    return options.attachments.save(userId, newId("toolCall"), {
      bytes,
      mediaType,
      name: "X post image",
    });
  }

  /** The card's media: one attachment per photo, one poster per video or gif. */
  async function mediaFor(
    userId: UserId,
    media: readonly ParsedMedia[],
    signal: AbortSignal,
  ): Promise<XPostMedia[]> {
    const stored = await Promise.all(
      media.map(async (item) => {
        if (!item.imageUrl) return null;
        try {
          const attachment = await storeImage(
            userId,
            thumbnail(item.imageUrl),
            X_POST_IMAGE_MAX,
            signal,
          );
          if (!attachment) return null;
          const entry: XPostMedia = {
            kind: item.kind,
            ...(item.kind === "image"
              ? { attachment }
              : { posterAttachment: attachment }),
            ...(item.width !== undefined ? { width: item.width } : {}),
            ...(item.height !== undefined ? { height: item.height } : {}),
          };
          return entry;
        } catch {
          // One image that can't be had does not sink the post.
          return null;
        }
      }),
    );
    const out: XPostMedia[] = [];
    for (const entry of stored) if (entry) out.push(entry);
    return out;
  }

  async function avatarFor(
    userId: UserId,
    url: string | undefined,
    signal: AbortSignal,
  ): Promise<Attachment | undefined> {
    if (!url) return undefined;
    try {
      const saved = await storeImage(
        userId,
        avatarVariant(url),
        X_POST_AVATAR_MAX,
        signal,
      );
      return saved ?? undefined;
    } catch {
      return undefined;
    }
  }

  async function quotedFor(
    userId: UserId,
    quoted: ParsedPost | undefined,
    signal: AbortSignal,
  ): Promise<XPostQuoted | undefined> {
    if (!quoted) return undefined;
    const [avatar, media] = await Promise.all([
      avatarFor(userId, quoted.avatarUrl, signal),
      mediaFor(userId, quoted.media, signal),
    ]);
    return {
      id: quoted.id,
      url: quoted.url,
      author: quoted.author,
      ...(avatar ? { avatar } : {}),
      text: quoted.text,
      ...(quoted.createdAt !== undefined
        ? { createdAt: quoted.createdAt }
        : {}),
      media,
    };
  }

  /** The parsed post with its bytes stored: the shape `embed.xPost` answers with. */
  async function withAttachments(
    userId: UserId,
    parsed: ParsedPost,
    signal: AbortSignal,
  ): Promise<XPost> {
    const [avatar, media, quoted] = await Promise.all([
      avatarFor(userId, parsed.avatarUrl, signal),
      mediaFor(userId, parsed.media, signal),
      quotedFor(userId, parsed.quoted, signal),
    ]);
    return {
      id: parsed.id,
      url: parsed.url,
      author: parsed.author,
      ...(avatar ? { avatar } : {}),
      text: parsed.text,
      ...(parsed.createdAt !== undefined
        ? { createdAt: parsed.createdAt }
        : {}),
      media,
      ...(quoted ? { quoted } : {}),
      ...(parsed.metrics ? { metrics: parsed.metrics } : {}),
    };
  }

  async function fetchOrFallback(
    userId: UserId,
    url: string,
    signal: AbortSignal,
  ): Promise<EmbedXPostResult> {
    const link = parseXPostUrl(url);
    /* istanbul ignore next -- `get` checked it before any work. */
    if (!link) return { status: "unavailable" };
    const canonical = canonicalXPostUrl(link);
    // Syndication carries the avatar, media and metrics; oEmbed is the text-only fallback.
    try {
      const payload = await readJson(syndicationUrl(link.id), signal);
      const parsed = parseSyndication(payload, link);
      if (parsed)
        return {
          status: "ok",
          post: await withAttachments(userId, parsed, signal),
        };
    } catch {
      // Fall through to oEmbed.
    }
    try {
      const payload = await readJson(oEmbedUrl(canonical), signal);
      const parsed = parseOEmbed(payload, link);
      if (parsed)
        return {
          status: "ok",
          post: await withAttachments(userId, parsed, signal),
        };
    } catch {
      // Nothing usable: the plain link stays.
    }
    return { status: "unavailable" };
  }

  async function get(userId: UserId, raw: string): Promise<EmbedXPostResult> {
    enforceRate(userId);
    const link = parseXPostUrl(raw);
    if (!link)
      throw new RpcError(ErrorCode.InvalidParams, "that is not an X post link");
    const key = cacheKey(userId, link.id);
    const hit = cache.get(key);
    const at = now();
    if (hit) {
      const ttl = hit.result.status === "ok" ? cacheTtlMs : unavailableTtlMs;
      if (at - hit.at < ttl) {
        // Keep the LRU honest: the newest use moves to the end.
        cache.delete(key);
        cache.set(key, hit);
        return hit.result;
      }
      cache.delete(key);
    }
    const signal = AbortSignal.timeout(timeoutMs);
    let result: EmbedXPostResult;
    try {
      result = await fetchOrFallback(userId, raw, signal);
    } catch {
      // A mapping bug must not take chat down: the link stays a link.
      result = { status: "unavailable" };
    }
    if (result.status === "unavailable")
      log.info("an X post could not be shown", { userId });
    cache.set(key, { at, result });
    while (cache.size > cacheMax) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return result;
  }

  const handler: XEmbeds["handler"] = {
    client: {
      methods: {
        "embed.xPost": (conn, p) => get(conn.identity.userId, p.url),
      },
    },
  };
  return { get, handler };
}

// OB-80: Hub-side X post card fetcher with pinned-host egress (INV-19) and per-user attachment storage (INV-03).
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
import { type Logger, silentLogger } from "../log.ts";
import type { PinnedFetch } from "../net/egress.ts";
import type { Lookup } from "../providers/hosts.ts";
import { pinnedPublicGet, UTF8_LOSSY } from "../providers/wire.ts";
import { readUpTo } from "../tools/web/fetch.ts";
import { type ParsedPost, parseOEmbed, parseSyndication } from "./parse.ts";
import {
  cacheKey,
  canonicalXPostUrl,
  oEmbedUrl,
  parseXPostUrl,
  syndicationUrl,
  X_EMBED_HOSTS,
  type XPostLink,
} from "./url.ts";

export const X_POST_JSON_MAX = 256 * 1024;
export const X_POST_IMAGE_MAX = 5 * 1024 * 1024;
export const X_POST_AVATAR_MAX = 1024 * 1024;
export const X_POST_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const X_POST_UNAVAILABLE_TTL_MS = 5 * 60 * 1000;
export const X_POST_PER_MINUTE = 60;

const X_POST_TIMEOUT_MS = 15_000;
const RATE_WINDOW_MS = 60_000;
const MAX_RATE_USERS = 1024;
const AVATAR_SIZE_RE = /_normal(\.[a-z]+)$/i;
const IMAGE_TYPES = new Set<AttachmentMediaType>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export interface XEmbedsOptions {
  attachments: Pick<AttachmentStore, "save">;
  fetch?: PinnedFetch;
  lookup?: Lookup;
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
  get(userId: UserId, url: string): Promise<EmbedXPostResult>;
  handler: { client: PeerHandler<typeof ClientToHub, ClientConnection> };
}

function pbsVariant(url: string, avatar: boolean): string {
  try {
    const u = new URL(url);
    if (u.hostname !== "pbs.twimg.com") return url;
    if (avatar) u.pathname = u.pathname.replace(AVATAR_SIZE_RE, "_200x200$1");
    else if (!u.searchParams.has("name")) u.searchParams.set("name", "small");
    return u.href;
  } catch {
    return url;
  }
}

export function createXEmbeds(options: XEmbedsOptions): XEmbeds {
  const now = options.now ?? Date.now;
  const log = options.logger ?? silentLogger;
  const timeoutMs = options.timeoutMs ?? X_POST_TIMEOUT_MS;
  const cacheTtlMs = options.cacheTtlMs ?? X_POST_CACHE_TTL_MS;
  const unavailableTtlMs =
    options.unavailableTtlMs ?? X_POST_UNAVAILABLE_TTL_MS;
  const cacheMax = options.cacheMax ?? 256;
  const perMinute = options.perMinute ?? X_POST_PER_MINUTE;
  const calls = new Map<UserId, number[]>();
  const cache = new Map<string, { at: number; result: EmbedXPostResult }>();

  function enforceRate(userId: UserId): void {
    const at = now();
    if (calls.size > MAX_RATE_USERS) {
      for (const [uid, ts] of calls)
        if (ts.length === 0 || at - (ts[ts.length - 1] ?? 0) >= RATE_WINDOW_MS)
          calls.delete(uid);
    }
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

  async function read(
    url: string,
    accept: string,
    max: number,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const response = await pinnedPublicGet(url, signal, {
      fetch: options.fetch,
      lookup: options.lookup,
      ...(options.allow && { allow: options.allow }),
      allowedHosts: X_EMBED_HOSTS,
      rejectPort: true,
      headers: { accept, "user-agent": "BokyBot/0.1 (x-embed)" },
    });
    const body = await readUpTo(response, max, signal);
    if (body.cut) throw new Error("x answer too large");
    return body.bytes;
  }

  async function storeImage(
    userId: UserId,
    url: string,
    max: number,
    signal: AbortSignal,
  ): Promise<Attachment | undefined> {
    try {
      const bytes = await read(url, "image/*", max, signal);
      const mediaType = attachmentMediaType(bytes);
      if (!mediaType || !IMAGE_TYPES.has(mediaType)) return undefined;
      return await options.attachments.save(userId, newId("toolCall"), {
        bytes,
        mediaType,
        name: "X post image",
      });
    } catch {
      return undefined;
    }
  }

  async function hydratePost(
    userId: UserId,
    parsed: ParsedPost,
    signal: AbortSignal,
    top: boolean,
  ): Promise<XPost> {
    const [avatar, mediaList, quoted] = await Promise.all([
      parsed.avatarUrl
        ? storeImage(
            userId,
            pbsVariant(parsed.avatarUrl, true),
            X_POST_AVATAR_MAX,
            signal,
          )
        : undefined,
      Promise.all(
        parsed.media.map(async (item): Promise<XPostMedia | null> => {
          if (!item.imageUrl) return null;
          const att = await storeImage(
            userId,
            pbsVariant(item.imageUrl, false),
            X_POST_IMAGE_MAX,
            signal,
          );
          if (!att) return null;
          const m: XPostMedia =
            item.kind === "image"
              ? { kind: "image", attachment: att }
              : { kind: item.kind, posterAttachment: att };
          if (item.width !== undefined) m.width = item.width;
          if (item.height !== undefined) m.height = item.height;
          return m;
        }),
      ),
      top && parsed.quoted
        ? (hydratePost(
            userId,
            parsed.quoted,
            signal,
            false,
          ) as Promise<XPostQuoted>)
        : undefined,
    ]);
    const out: XPost = {
      id: parsed.id,
      url: parsed.url,
      author: parsed.author,
      text: parsed.text,
      media: mediaList.filter((m): m is XPostMedia => m !== null),
    };
    if (avatar) out.avatar = avatar;
    if (parsed.createdAt !== undefined) out.createdAt = parsed.createdAt;
    if (top && quoted) out.quoted = quoted;
    if (top && parsed.metrics) out.metrics = parsed.metrics;
    return out;
  }

  async function fetchOrFallback(
    userId: UserId,
    link: XPostLink,
    signal: AbortSignal,
  ): Promise<EmbedXPostResult> {
    for (const [url, parse] of [
      [syndicationUrl(link.id), parseSyndication],
      [oEmbedUrl(canonicalXPostUrl(link)), parseOEmbed],
    ] as const) {
      try {
        const bytes = await read(
          url,
          "application/json, text/javascript;q=0.9, */*;q=0.1",
          X_POST_JSON_MAX,
          signal,
        );
        const parsed = parse(
          JSON.parse(UTF8_LOSSY.decode(bytes)) as unknown,
          link,
        );
        if (parsed)
          return {
            status: "ok",
            post: await hydratePost(userId, parsed, signal, true),
          };
      } catch {
        /* Try fallback or unavailable. */
      }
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
      if (
        at - hit.at <
        (hit.result.status === "ok" ? cacheTtlMs : unavailableTtlMs)
      ) {
        cache.delete(key);
        cache.set(key, hit);
        return hit.result;
      }
      cache.delete(key);
    }
    let result: EmbedXPostResult;
    try {
      result = await fetchOrFallback(
        userId,
        link,
        AbortSignal.timeout(timeoutMs),
      );
    } catch {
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

  return {
    get,
    handler: {
      client: {
        methods: {
          "embed.xPost": (conn, p) => get(conn.identity.userId, p.url),
        },
      },
    },
  };
}

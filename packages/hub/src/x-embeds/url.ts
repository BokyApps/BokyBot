import type { UserId } from "@bokybot/protocol";

export {
  canonicalXPostUrl,
  parseXPostUrl,
  type XPostLink,
} from "@bokybot/protocol";

export function xPostToken(id: string): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
}

export function syndicationUrl(id: string): string {
  return `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${xPostToken(id)}`;
}

export function oEmbedUrl(url: string): string {
  return `https://publish.twitter.com/oembed?url=${encodeURIComponent(url)}&omit_script=true`;
}

// Per-user key: attachments are scoped per user (INV-03).
export function cacheKey(userId: UserId, id: string): string {
  return `${userId}|${id}`;
}

export const X_EMBED_HOSTS: ReadonlySet<string> = new Set([
  "cdn.syndication.twimg.com",
  "publish.twitter.com",
  "pbs.twimg.com",
  "video.twimg.com",
]);

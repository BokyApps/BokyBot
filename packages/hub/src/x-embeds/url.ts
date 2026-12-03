/**
 * OB-80: X's own addresses and the token its syndication endpoint wants. Which links are a
 * card is decided in `@bokybot/protocol` (`parseXPostUrl`), so the UI and the Hub accept
 * exactly the same ones.
 */
import type { UserId } from "@bokybot/protocol";

export {
  canonicalXPostUrl,
  parseXPostUrl,
  type XPostLink,
} from "@bokybot/protocol";

/**
 * The `token` X's syndication endpoint wants for an id, derived from the id alone.
 * Ported from Vercel's `react-tweet` (`getToken`, MIT licence — see
 * THIRD_PARTY_NOTICES.md). It is a client-side obfuscation, not a secret or a signature:
 * the same id always gives the same token.
 */
export function xPostToken(id: string): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
}

/** The syndication URL for one post. */
export function syndicationUrl(id: string): string {
  return `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${xPostToken(id)}`;
}

/** The oEmbed URL, the fallback when syndication has nothing for us. */
export function oEmbedUrl(url: string): string {
  return `https://publish.twitter.com/oembed?url=${encodeURIComponent(url)}&omit_script=true`;
}

/**
 * The per-user cache key. Attachments belong to the user their fetch stored them for
 * (`INV-03`), so two people asking for the same post must not share one entry: the second
 * would be handed ids its browser can't read.
 */
export function cacheKey(userId: UserId, id: string): string {
  return `${userId}|${id}`;
}

/** The hosts the Hub may connect to for a card: X's syndication, oEmbed and media CDNs. */
export const X_EMBED_HOSTS: ReadonlySet<string> = new Set([
  "cdn.syndication.twimg.com",
  "publish.twitter.com",
  "pbs.twimg.com",
  "video.twimg.com",
]);

/**
 * OB-80: turn X's syndication JSON (or, failing that, its oEmbed answer) into the typed,
 * text-only post the card draws.
 *
 * Everything here is hostile input: a post can contain HTML, script, control characters or
 * a 400 000-character body. Nothing is rendered as markup — the parser only ever produces
 * strings, capped and stripped of controls, and the UI renders them as React text (INV-21).
 * A field that is missing or the wrong type is dropped, never guessed; a body with no text
 * is `null` so the caller falls back to a plain link.
 */
import {
  LIMITS,
  type Timestamp,
  X_POST_MEDIA_MAX,
  X_POST_TEXT_MAX,
} from "@bokybot/protocol";
import { canonicalXPostUrl, type XPostLink } from "./url.ts";

export type ParsedMediaKind = "image" | "video" | "gif";

export interface ParsedMedia {
  kind: ParsedMediaKind;
  /** The photo's bytes, or a video/gif's poster. Undefined: no usable URL. */
  imageUrl?: string;
  width?: number;
  height?: number;
}

export interface ParsedPost {
  id: string;
  url: string;
  author: { name: string; handle: string; verified?: boolean };
  avatarUrl?: string;
  text: string;
  createdAt?: Timestamp;
  media: ParsedMedia[];
  quoted?: ParsedPost;
  metrics?: { replies?: number; reposts?: number; likes?: number };
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Cuts to `max` UTF-16 units without splitting a surrogate pair. */
function cap(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/** Untrusted text as the card may hold it: no controls (newlines kept), capped. */
export function safeText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code < 0x20 && ch !== "\n" && ch !== "\t") || code === 0x7f) continue;
    out += ch;
  }
  return cap(out, max);
}

const positive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0
    ? Math.min(value, 100_000)
    : undefined;

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;

/** A trusted-looking https URL on a host the Hub may fetch from, or undefined. */
export function mediaUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.hostname !== "pbs.twimg.com" && url.hostname !== "video.twimg.com")
    return undefined;
  return url.href;
}

interface ParsedAuthor {
  name: string;
  handle: string;
  verified?: boolean;
  avatarUrl?: string;
}

const HANDLE = /^[A-Za-z0-9_]{1,15}$/;

function parseAuthor(
  value: unknown,
  fallbackHandle: string | undefined,
): ParsedAuthor | undefined {
  const user = object(value);
  const raw = user?.screen_name;
  const handle =
    typeof raw === "string" && HANDLE.test(raw)
      ? raw
      : fallbackHandle !== undefined && HANDLE.test(fallbackHandle)
        ? fallbackHandle
        : undefined;
  if (handle === undefined) return undefined;
  const name = safeText(user?.name, 128)?.trim() || handle;
  const avatarUrl = mediaUrl(user?.profile_image_url_https);
  const verified =
    user?.verified === true || user?.is_blue_verified === true
      ? true
      : undefined;
  return {
    name,
    handle,
    ...(verified ? { verified } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}

function parseCreatedAt(value: unknown): Timestamp | undefined {
  if (typeof value !== "string" || value.length > 64) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > 0 ? at : undefined;
}

function parseMedia(value: unknown): ParsedMedia[] {
  if (!Array.isArray(value)) return [];
  const out: ParsedMedia[] = [];
  for (const entry of value.slice(0, 16)) {
    const media = object(entry);
    if (!media) continue;
    const type = media.type;
    const kind: ParsedMediaKind | undefined =
      type === "photo"
        ? "image"
        : type === "video"
          ? "video"
          : type === "animated_gif"
            ? "gif"
            : undefined;
    if (kind === undefined) continue;
    // A photo's own URL; a video's poster image. Both live on pbs.twimg.com.
    const imageUrl = mediaUrl(media.media_url_https);
    if (!imageUrl) continue;
    const original = object(media.original_info);
    const width = positive(original?.width);
    const height = positive(original?.height);
    out.push({
      kind,
      imageUrl,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    });
    if (out.length >= X_POST_MEDIA_MAX) break;
  }
  return out;
}

function parsePhotos(value: unknown): ParsedMedia[] {
  const photos = object(value)?.photos;
  if (!Array.isArray(photos)) return [];
  const out: ParsedMedia[] = [];
  for (const entry of photos.slice(0, 16)) {
    const photo = object(entry);
    if (!photo) continue;
    const raw = photo.url;
    const imageUrl =
      typeof raw === "string" && raw.startsWith("/")
        ? mediaUrl(`https://pbs.twimg.com${raw}`)
        : mediaUrl(raw);
    if (!imageUrl) continue;
    const width = positive(photo.width);
    const height = positive(photo.height);
    out.push({
      kind: "image",
      imageUrl,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    });
    if (out.length >= X_POST_MEDIA_MAX) break;
  }
  return out;
}

function parseMetrics(
  tweet: Record<string, unknown>,
): ParsedPost["metrics"] | undefined {
  const replies = count(tweet.conversation_count);
  const likes = count(tweet.favorite_count);
  const reposts = count(tweet.retweet_count);
  if (replies === undefined && likes === undefined && reposts === undefined)
    return undefined;
  return {
    ...(replies !== undefined ? { replies } : {}),
    ...(likes !== undefined ? { likes } : {}),
    ...(reposts !== undefined ? { reposts } : {}),
  };
}

/** A tweet object from the syndication endpoint, as the card would draw it. */
function parseTweet(
  value: unknown,
  link: XPostLink,
  depth: number,
): ParsedPost | undefined {
  const tweet = object(value);
  if (!tweet) return undefined;
  const rawId = tweet.id_str;
  const id =
    typeof rawId === "string" && /^[0-9]{1,20}$/.test(rawId) ? rawId : link.id;
  const author = parseAuthor(tweet.user, link.handle);
  if (!author) return undefined;
  const { avatarUrl, ...plainAuthor } = author;
  // A picture-only or quote-only post is a real post: its text is empty, its media or its
  // quote is the point. Only a post with none of the three has nothing a card could show.
  const text = (safeText(tweet.text, X_POST_TEXT_MAX) ?? "").trim();
  const media = parseMedia(tweet.mediaDetails);
  // Older answers carry `photos` instead of `mediaDetails`.
  const mediaWithPhotos = media.length > 0 ? media : parsePhotos(tweet);
  const quoted = depth === 0 ? parseQuoted(tweet.quoted_tweet) : undefined;
  if (text === "" && mediaWithPhotos.length === 0 && quoted === undefined)
    return undefined;
  const url = canonicalXPostUrl({ id, handle: author.handle });
  const createdAt = parseCreatedAt(tweet.created_at);
  const metrics = depth === 0 ? parseMetrics(tweet) : undefined;
  return {
    id,
    url,
    author: plainAuthor,
    text,
    media: mediaWithPhotos,
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(quoted ? { quoted } : {}),
    ...(metrics ? { metrics } : {}),
  };
}

function parseQuoted(value: unknown): ParsedPost | undefined {
  const tweet = object(value);
  if (!tweet) return undefined;
  const rawId = tweet.id_str;
  if (typeof rawId !== "string" || !/^[0-9]{1,20}$/.test(rawId))
    return undefined;
  const user = object(tweet.user);
  const raw = user?.screen_name;
  if (typeof raw !== "string" || !HANDLE.test(raw)) return undefined;
  const parsed = parseTweet(tweet, { id: rawId, handle: raw }, 1);
  if (!parsed) return undefined;
  // A quote is drawn without its own quote and without metrics: the card is already small.
  const { quoted: _quoted, metrics: _metrics, ...shallow } = parsed;
  return shallow;
}

/** X's syndication answer for one post, or null when it has nothing usable. */
export function parseSyndication(
  payload: unknown,
  link: XPostLink,
): ParsedPost | null {
  return parseTweet(payload, link, 0) ?? null;
}

/**
 * Decodes the few entities oEmbed's HTML uses. Numeric forms cover the rest. Only ever
 * applied to an already tag-stripped string.
 */
function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos|nbsp);/g,
    (whole, name: string) => {
      /** A numeric entity must be one Unicode scalar; anything else stays as written. */
      const scalar = (value: number): string =>
        value <= 0x10_ffff && (value < 0xd800 || value > 0xdfff)
          ? String.fromCodePoint(value)
          : whole;
      if (name.startsWith("#x"))
        return scalar(Number.parseInt(name.slice(2), 16));
      if (name.startsWith("#"))
        return scalar(Number.parseInt(name.slice(1), 10));
      switch (name) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "nbsp":
          return " ";
        default:
          return whole;
      }
    },
  );
}

/**
 * oEmbed's `html` as text: the blockquote's paragraph only, tags removed, entities
 * decoded. Its HTML is **never** rendered — this is a text parser, not a sanitizer, and
 * the result is a string the card shows as characters.
 */
export function oEmbedText(html: unknown): string | undefined {
  if (typeof html !== "string" || html.length > 64 * 1024) return undefined;
  const paragraph = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(html)?.[1] ?? html;
  const withBreaks = paragraph.replace(/<br\s*\/?>/gi, "\n");
  const stripped = withBreaks.replace(/<[^>]*>/g, "");
  const text = decodeEntities(stripped)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
  if (text === "") return undefined;
  return safeText(text, Math.min(LIMITS.toolOutput, X_POST_TEXT_MAX));
}

/** The handle in oEmbed's `author_url` (`https://twitter.com/<handle>`), or undefined. */
function oEmbedHandle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      !["x.com", "twitter.com", "www.x.com", "www.twitter.com"].includes(
        url.hostname,
      )
    )
      return undefined;
    const handle = url.pathname.split("/").filter(Boolean).at(-1);
    return handle !== undefined && HANDLE.test(handle) ? handle : undefined;
  } catch {
    return undefined;
  }
}

/** The fallback answer: text and author only, no avatar, media or date. */
export function parseOEmbed(
  payload: unknown,
  link: XPostLink,
): ParsedPost | null {
  const body = object(payload);
  if (!body) return null;
  const handle = oEmbedHandle(body.author_url) ?? link.handle;
  if (handle === undefined || !HANDLE.test(handle)) return null;
  const name = safeText(body.author_name, 128)?.trim() || handle;
  const text = oEmbedText(body.html);
  if (text === undefined) return null;
  return {
    id: link.id,
    url: canonicalXPostUrl({ id: link.id, handle }),
    author: { name, handle },
    text,
    media: [],
  };
}

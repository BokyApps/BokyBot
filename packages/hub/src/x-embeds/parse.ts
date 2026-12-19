// Untrusted X syndication/oEmbed parser: strings only, control-stripped and capped (INV-21).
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

type Json = Record<string, unknown>;
const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
const NUMERIC_ID = /^[0-9]{1,20}$/;
const OEMBED_HOSTS = new Set([
  "x.com",
  "twitter.com",
  "www.x.com",
  "www.twitter.com",
]);
const MEDIA_KIND: Record<string, ParsedMediaKind> = {
  photo: "image",
  video: "video",
  animated_gif: "gif",
};
const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};
const ENTITY_RE =
  /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos|nbsp);/g;
const PARAGRAPH_RE = /<p\b[^>]*>([\s\S]*?)<\/p>/i;
const BR_RE = /<br\s*\/?>/gi;
const TAG_RE = /<[^>]*>/g;

const asObj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Json)
    : undefined;
const posInt = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v > 0
    ? Math.min(v, 100_000)
    : undefined;
const nonNegInt = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;

/** Strips control characters (keeping `\n`/`\t`) and caps UTF-16 length without splitting surrogates. */
export function safeText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code < 0x20 && ch !== "\n" && ch !== "\t") || code === 0x7f) continue;
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/** Validates an https media URL on allowed X CDN hosts. */
export function mediaUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const u = new URL(value);
    return u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      (u.hostname === "pbs.twimg.com" || u.hostname === "video.twimg.com")
      ? u.href
      : undefined;
  } catch {
    return undefined;
  }
}

function parseMediaList(list: unknown, legacy: boolean): ParsedMedia[] {
  if (!Array.isArray(list)) return [];
  const out: ParsedMedia[] = [];
  for (const entry of list.slice(0, 16)) {
    const item = asObj(entry);
    if (!item) continue;
    const kind = legacy
      ? "image"
      : typeof item.type === "string"
        ? MEDIA_KIND[item.type]
        : undefined;
    if (!kind) continue;
    const rawUrl = legacy ? item.url : item.media_url_https;
    const imageUrl =
      legacy && typeof rawUrl === "string" && rawUrl.startsWith("/")
        ? mediaUrl(`https://pbs.twimg.com${rawUrl}`)
        : mediaUrl(rawUrl);
    if (!imageUrl) continue;
    const dims = legacy ? item : asObj(item.original_info);
    const width = posInt(dims?.width);
    const height = posInt(dims?.height);
    const row: ParsedMedia = { kind, imageUrl };
    if (width !== undefined) row.width = width;
    if (height !== undefined) row.height = height;
    out.push(row);
    if (out.length >= X_POST_MEDIA_MAX) break;
  }
  return out;
}

function parseAuthor(value: unknown, fallback?: string) {
  const user = asObj(value);
  const raw = user?.screen_name;
  const handle =
    typeof raw === "string" && HANDLE.test(raw)
      ? raw
      : fallback !== undefined && HANDLE.test(fallback)
        ? fallback
        : undefined;
  if (!handle) return undefined;
  const author: ParsedPost["author"] = {
    name: safeText(user?.name, 128)?.trim() || handle,
    handle,
  };
  if (user?.verified === true || user?.is_blue_verified === true)
    author.verified = true;
  return { author, avatarUrl: mediaUrl(user?.profile_image_url_https) };
}

function parseTweet(
  value: unknown,
  link: XPostLink,
  depth: number,
): ParsedPost | undefined {
  const tweet = asObj(value);
  if (!tweet) return undefined;
  const id =
    typeof tweet.id_str === "string" && NUMERIC_ID.test(tweet.id_str)
      ? tweet.id_str
      : link.id;
  const parsedAuthor = parseAuthor(tweet.user, link.handle);
  if (!parsedAuthor) return undefined;
  const text = (safeText(tweet.text, X_POST_TEXT_MAX) ?? "").trim();
  const detailed = parseMediaList(tweet.mediaDetails, false);
  const media =
    detailed.length > 0 ? detailed : parseMediaList(tweet.photos, true);
  let quoted: ParsedPost | undefined;
  if (depth === 0) {
    const qt = asObj(tweet.quoted_tweet);
    const qtId = qt?.id_str;
    const qtHandle = asObj(qt?.user)?.screen_name;
    if (
      typeof qtId === "string" &&
      NUMERIC_ID.test(qtId) &&
      typeof qtHandle === "string" &&
      HANDLE.test(qtHandle)
    )
      quoted = parseTweet(qt, { id: qtId, handle: qtHandle }, 1);
  }
  if (text === "" && media.length === 0 && !quoted) return undefined;
  const post: ParsedPost = {
    id,
    url: canonicalXPostUrl({ id, handle: parsedAuthor.author.handle }),
    author: parsedAuthor.author,
    text,
    media,
  };
  if (parsedAuthor.avatarUrl) post.avatarUrl = parsedAuthor.avatarUrl;
  const at =
    typeof tweet.created_at === "string" && tweet.created_at.length <= 64
      ? Date.parse(tweet.created_at)
      : Number.NaN;
  if (Number.isFinite(at) && at > 0) post.createdAt = at;
  if (quoted) post.quoted = quoted;
  if (depth === 0) {
    const replies = nonNegInt(tweet.conversation_count);
    const likes = nonNegInt(tweet.favorite_count);
    const reposts = nonNegInt(tweet.retweet_count);
    if (replies !== undefined || likes !== undefined || reposts !== undefined) {
      post.metrics = {};
      if (replies !== undefined) post.metrics.replies = replies;
      if (likes !== undefined) post.metrics.likes = likes;
      if (reposts !== undefined) post.metrics.reposts = reposts;
    }
  }
  return post;
}

export const parseSyndication = (
  payload: unknown,
  link: XPostLink,
): ParsedPost | null => parseTweet(payload, link, 0) ?? null;

function decodeEntities(text: string): string {
  return text.replace(ENTITY_RE, (whole, name: string) => {
    if (!name.startsWith("#")) return ENTITIES[name] ?? whole;
    const code = Number.parseInt(
      name.slice(name.startsWith("#x") ? 2 : 1),
      name.startsWith("#x") ? 16 : 10,
    );
    return code <= 0x10_ffff && (code < 0xd800 || code > 0xdfff)
      ? String.fromCodePoint(code)
      : whole;
  });
}

export function oEmbedText(html: unknown): string | undefined {
  if (typeof html !== "string" || html.length > 64 * 1024) return undefined;
  const paragraph = PARAGRAPH_RE.exec(html)?.[1] ?? html;
  const text = decodeEntities(
    paragraph.replace(BR_RE, "\n").replace(TAG_RE, ""),
  )
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
  return text === ""
    ? undefined
    : safeText(text, Math.min(LIMITS.toolOutput, X_POST_TEXT_MAX));
}

function oEmbedHandle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !OEMBED_HOSTS.has(url.hostname))
      return undefined;
    const handle = url.pathname.split("/").filter(Boolean).at(-1);
    return handle !== undefined && HANDLE.test(handle) ? handle : undefined;
  } catch {
    return undefined;
  }
}

export function parseOEmbed(
  payload: unknown,
  link: XPostLink,
): ParsedPost | null {
  const body = asObj(payload);
  if (!body) return null;
  const handle = oEmbedHandle(body.author_url) ?? link.handle;
  if (!handle || !HANDLE.test(handle)) return null;
  const text = oEmbedText(body.html);
  if (text === undefined) return null;
  return {
    id: link.id,
    url: canonicalXPostUrl({ id: link.id, handle }),
    author: { name: safeText(body.author_name, 128)?.trim() || handle, handle },
    text,
    media: [],
  };
}

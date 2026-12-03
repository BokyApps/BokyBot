/**
 * OB-80: an X (Twitter) post as a chat card. The Hub fetches it once and hands the UI typed
 * text and attachment ids; the browser never contacts X, and no X script runs (INV-21).
 *
 * Every string here is untrusted: it came from X, off the network, and renders as text.
 */
import { z } from "zod";
import { Timestamp } from "./common.ts";
import { Attachment } from "./domain.ts";

/** A post's text: a premium post may be far longer than 280 characters. */
export const X_POST_TEXT_MAX = 8000;
/** The most media one post's card shows; the rest stay on X. */
export const X_POST_MEDIA_MAX = 4;

/**
 * Who wrote the post. `handle` is X's own screen-name alphabet, so the card can build
 * `https://x.com/<handle>` safely; `verified` covers both the old badge and the blue one.
 */
export const XPostAuthor = z.object({
  name: z.string().trim().min(1).max(128),
  handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/),
  verified: z.boolean().optional(),
});
export type XPostAuthor = z.infer<typeof XPostAuthor>;

/**
 * One piece of media. A photo's bytes are an `attachment`; a video or a gif shows its
 * `posterAttachment` and links out to X rather than playing in the page (OB-80). Width and
 * height are X's own hint, for a stable card before the bytes load.
 */
export const XPostMedia = z.object({
  kind: z.enum(["image", "video", "gif"]),
  attachment: Attachment.optional(),
  posterAttachment: Attachment.optional(),
  width: z.number().int().positive().max(100_000).optional(),
  height: z.number().int().positive().max(100_000).optional(),
});
export type XPostMedia = z.infer<typeof XPostMedia>;

/** The small counts under a card. Any of them may be missing from X's answer. */
export const XPostMetrics = z.object({
  replies: z.number().int().nonnegative().optional(),
  reposts: z.number().int().nonnegative().optional(),
  likes: z.number().int().nonnegative().optional(),
});
export type XPostMetrics = z.infer<typeof XPostMetrics>;

/**
 * A post the shown post quotes: the same shallow shape, without its own quote, and only
 * the fields the card draws. Its media is downloaded like the outer post's.
 */
export const XPostQuoted = z.object({
  id: z.string().regex(/^\d{1,20}$/),
  url: z.url({ protocol: /^https$/ }).max(2048),
  author: XPostAuthor,
  avatar: Attachment.optional(),
  text: z.string().max(X_POST_TEXT_MAX),
  createdAt: Timestamp.optional(),
  media: z.array(XPostMedia).max(X_POST_MEDIA_MAX),
});
export type XPostQuoted = z.infer<typeof XPostQuoted>;

/** A post the chat can draw, with its bytes already in the Hub's attachment store. */
export const XPost = XPostQuoted.extend({
  quoted: XPostQuoted.optional(),
  metrics: XPostMetrics.optional(),
});
export type XPost = z.infer<typeof XPost>;

/**
 * `embed.xPost`'s answer. `unavailable` is the fallback for a post that was deleted, is
 * private, or cannot be reached: the UI keeps the plain link the bot wrote (OB-80).
 */
export const EmbedXPostResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), post: XPost }),
  z.object({ status: z.literal("unavailable") }),
]);
export type EmbedXPostResult = z.infer<typeof EmbedXPostResult>;

// ── Which links are a card ──────────────────────────────────────────────────────

/** The post a link names; `handle` is absent for X's `/i/web/status/<id>` form. */
export interface XPostLink {
  id: string;
  handle?: string;
}

/**
 * The X hosts a status link may use: x.com and twitter.com (with their `www.` and
 * `mobile.` forms), plus the `fxtwitter`/`vxtwitter` preview hosts people paste. Shared by
 * the Hub (which will fetch the post) and the UI (which decides whether to ask), so both
 * accept exactly the same links.
 */
const STATUS_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
  "fxtwitter.com",
  "www.fxtwitter.com",
  "vxtwitter.com",
  "www.vxtwitter.com",
]);

/** X ids are digits; a 64-bit id is 19–20 digits, never more. */
const POST_ID = /^[0-9]{1,20}$/;
const POST_HANDLE = /^[A-Za-z0-9_]{1,15}$/;

/**
 * The post a URL names, or null when it is not one. Deliberately strict: the Hub will
 * fetch a URL this accepts, so a lookalike host (`x.com.evil.example`), a port, a
 * credential or an encoded path can't get through. Query strings and fragments are
 * dropped (`?s=20`, `#m`). The scheme may be http — a bot may type it — and every fetch
 * and the card's own link use https.
 */
export function parseXPostUrl(input: string): XPostLink | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.port !== "") return null;
  if (!STATUS_HOSTS.has(url.hostname.toLowerCase())) return null;
  const parts = url.pathname.split("/").filter((part) => part !== "");
  // `/user/status/<id>`, or X's own `/i/web/status/<id>`.
  let id: string | undefined;
  let handle: string | undefined;
  if (parts.length === 3 && POST_HANDLE.test(parts[0] ?? "")) {
    if (parts[1] !== "status") return null;
    handle = parts[0];
    id = parts[2];
  } else if (
    parts.length === 4 &&
    parts[0] === "i" &&
    parts[1] === "web" &&
    parts[2] === "status"
  ) {
    id = parts[3];
  } else {
    return null;
  }
  if (id === undefined || !POST_ID.test(id) || /^0+$/.test(id)) return null;
  return { id, ...(handle ? { handle } : {}) };
}

/** The canonical link the card opens: always x.com, always https, no query. */
export function canonicalXPostUrl(link: XPostLink): string {
  return link.handle
    ? `https://x.com/${link.handle}/status/${link.id}`
    : `https://x.com/i/web/status/${link.id}`;
}

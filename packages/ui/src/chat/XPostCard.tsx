/**
 * OB-80: an X post as a chat card, drawn by BokyBot.
 *
 * No X widget, iframe or script is involved (INV-21): the Hub hands over plain text and
 * typed attachment ids, and this component builds every element itself. Post text,
 * author names and handles are untrusted, so they are React text children — never markup —
 * and the links this draws are built here, http(s) only. A post that X no longer serves
 * falls back to the plain link the bot wrote.
 */

import type {
  Attachment,
  EmbedXPostResult,
  XPost,
  XPostMedia,
  XPostQuoted,
} from "@bokybot/protocol";
import { type ReactNode, useEffect, useState } from "react";
import { safeHref } from "../shared/links.ts";
import { attachmentUrl } from "./AttachmentList.tsx";

/**
 * A card already fetched, by URL. The proof seeds these so a still page can show one; the
 * live app fills it once per post and every re-render reuses it.
 */
const known = new Map<string, EmbedXPostResult>();
/** Fetches in flight, so one message with the same link twice asks the Hub once. */
const pending = new Map<string, Promise<EmbedXPostResult>>();
/** How many fetched cards the app keeps: enough for a long chat, not an endless log. */
const KNOWN_MAX = 64;

/** Remembers a card for the rest of the session, oldest first like the Hub's own cache. */
function remember(url: string, result: EmbedXPostResult): void {
  known.delete(url);
  known.set(url, result);
  while (known.size > KNOWN_MAX) {
    const oldest = known.keys().next().value;
    if (oldest === undefined) break;
    known.delete(oldest);
  }
}

/** How a card gets its data and where its images come from. */
export interface XPostEmbeds {
  /** Results the renderer already has (the proof's seed); a card shows one without asking. */
  initial?: Readonly<Record<string, EmbedXPostResult>>;
  /** Asks the Hub. Absent: an unseeded card stays a plain link. */
  load?: (url: string) => Promise<EmbedXPostResult>;
  /** Where an attachment's bytes are read. Default: the Hub's same-origin route. */
  srcFor?: (attachment: Attachment) => string;
  /** Opens a post image full size, as a message's own image does (OB-48). */
  onOpenImage?: (attachment: Attachment) => void;
}

export interface XPostCardProps {
  url: string;
  embeds: XPostEmbeds;
}

type State =
  | { phase: "loading" }
  | { phase: "ready"; post: XPost }
  | { phase: "unavailable" };

/** "1.2K", "3M". Counts are small enough that one decimal is plenty. */
export function countLabel(value: number): string {
  if (value < 1000) return String(value);
  const scaled = value < 1_000_000 ? value / 1000 : value / 1_000_000;
  const suffix = value < 1_000_000 ? "K" : "M";
  return `${scaled >= 10 ? Math.round(scaled) : scaled.toFixed(1)}${suffix}`;
}

/** The months in the card's own short form, so the label never changes with the locale. */
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/**
 * The post's date in the reader's own time zone (OB-80), in a fixed short form; the exact
 * timestamp stays in the `datetime` attribute. The month names are ours, not the locale's,
 * so a phone set to another language still reads like the rest of the card.
 */
export function postDate(at: number): string {
  const date = new Date(at);
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

/**
 * A post's text with its links, mentions and hashtags as anchors built here. Only http(s)
 * survives (`safeHref`); a mention is 1–15 handle characters and a hashtag is letters,
 * digits and underscores, so neither can smuggle a path or a host. Anything else stays the
 * literal characters it was.
 */
export function xPostTextNodes(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern =
    /(https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)]|[@#][A-Za-z0-9_]+)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const token = match[0];
    const at = match.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    last = at + token.length;
    if (token.startsWith("http")) {
      const href = safeHref(token);
      out.push(
        href ? (
          <a
            key={`u${at}`}
            href={href}
            title={href}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="text-accent underline underline-offset-2"
          >
            {token}
          </a>
        ) : (
          token
        ),
      );
      continue;
    }
    const handle = token.slice(1);
    const href = token.startsWith("@")
      ? `https://x.com/${handle}`
      : `https://x.com/hashtag/${handle}`;
    out.push(
      <a
        key={`m${at}`}
        href={href}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className="text-accent underline underline-offset-2"
      >
        {token}
      </a>,
    );
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function imageSrc(attachment: Attachment, embeds: XPostEmbeds): string {
  return embeds.srcFor?.(attachment) ?? attachmentUrl(attachment.id);
}

/** The verified tick: a glyph with an accessible name, not an image to fetch. */
function Verified() {
  return (
    <span
      role="img"
      aria-label="Verified"
      title="Verified"
      className="shrink-0 text-accent"
    >
      ✓
    </span>
  );
}

/** One image in a media grid; a button that opens the lightbox when there is one. */
function PostImage({
  media,
  post,
  embeds,
  className,
}: {
  media: XPostMedia;
  post: XPost | XPostQuoted;
  embeds: XPostEmbeds;
  className: string;
}) {
  const attachment = media.attachment ?? media.posterAttachment;
  if (!attachment) return null;
  const alt =
    media.kind === "image"
      ? `Image from @${post.author.handle}'s post`
      : `Video preview from @${post.author.handle}'s post`;
  const image = (
    <img
      src={imageSrc(attachment, embeds)}
      alt={alt}
      loading="lazy"
      className={`${className} h-full w-full object-cover`}
    />
  );
  return (
    <div className={`relative overflow-hidden rounded-card ${className}`}>
      {embeds.onOpenImage && media.kind === "image" ? (
        <button
          type="button"
          onClick={() => embeds.onOpenImage?.(attachment)}
          aria-label={`Open ${alt} full size`}
          className="block h-full w-full cursor-pointer"
        >
          {image}
        </button>
      ) : (
        image
      )}
      {media.kind !== "image" ? (
        <a
          href={post.url}
          target="_blank"
          rel="noopener noreferrer"
          className="absolute inset-0 flex items-center justify-center bg-black/35 text-sm font-medium text-white"
        >
          ▶ Play on X
        </a>
      ) : null}
    </div>
  );
}

function MediaGrid({
  post,
  embeds,
}: {
  post: XPost | XPostQuoted;
  embeds: XPostEmbeds;
}) {
  const shown = post.media.filter(
    (media) =>
      media.attachment !== undefined || media.posterAttachment !== undefined,
  );
  if (shown.length === 0) return null;
  const one = shown.length === 1;
  return (
    <ul
      className={`mt-2 grid gap-0.5 ${one ? "" : "grid-cols-2"}`}
      aria-label="Post media"
    >
      {shown.map((media) => (
        <li
          key={
            media.attachment?.id ??
            media.posterAttachment?.id ??
            `${media.kind}-media`
          }
          className="min-w-0"
        >
          <PostImage
            media={media}
            post={post}
            embeds={embeds}
            className={one ? "max-h-80" : "aspect-video max-h-48 min-h-20"}
          />
        </li>
      ))}
    </ul>
  );
}

/** A quoted post: the same card, smaller, without its own quote, media links or metrics. */
function QuotedCard({
  post,
  embeds,
}: {
  post: XPostQuoted;
  embeds: XPostEmbeds;
}) {
  return (
    <div className="mt-2 rounded-card border border-border p-2">
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <span className="truncate font-semibold">{post.author.name}</span>
        <span className="truncate text-muted">@{post.author.handle}</span>
        {post.author.verified ? <Verified /> : null}
      </div>
      {post.text !== "" ? (
        <p className="mt-1 line-clamp-4 whitespace-pre-wrap break-words text-sm text-fg">
          {xPostTextNodes(post.text)}
        </p>
      ) : null}
      <MediaGrid post={post} embeds={embeds} />
      <div className="mt-1 flex items-center gap-3 text-xs text-muted">
        {post.createdAt !== undefined ? (
          <time dateTime={new Date(post.createdAt).toISOString()}>
            {postDate(post.createdAt)}
          </time>
        ) : null}
        <a
          href={post.url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-accent underline underline-offset-2"
        >
          Open on X
        </a>
      </div>
    </div>
  );
}

function LoadingCard() {
  return (
    <div
      role="status"
      aria-label="Loading X post"
      className="w-full max-w-[550px] animate-pulse rounded-card border border-border bg-surface-2 p-3"
    >
      <div className="flex items-center gap-2">
        <div className="size-10 rounded-full bg-border" />
        <div className="h-3 w-32 rounded bg-border" />
      </div>
      <div className="mt-3 h-3 w-full rounded bg-border" />
      <div className="mt-2 h-3 w-3/4 rounded bg-border" />
    </div>
  );
}

/**
 * The card. Loading shows a skeleton; `unavailable` shows the plain link.
 *
 * Sol's review of #498: the state belongs to one URL. Keyed by it, a card whose link
 * changes (a message edited or re-rendered with another post) starts over instead of
 * keeping the previous post when the new one is already cached.
 */
export function XPostCard(props: XPostCardProps) {
  return <XPostCardFor key={props.url} {...props} />;
}

function XPostCardFor({ url, embeds }: XPostCardProps) {
  const seeded = embeds.initial?.[url] ?? known.get(url);
  const [state, setState] = useState<State>(() =>
    seeded === undefined
      ? { phase: "loading" }
      : seeded.status === "ok"
        ? { phase: "ready", post: seeded.post }
        : { phase: "unavailable" },
  );

  useEffect(() => {
    if (seeded !== undefined) {
      remember(url, seeded);
      return;
    }
    const load = embeds.load;
    if (!load) {
      setState({ phase: "unavailable" });
      return;
    }
    let live = true;
    const request =
      pending.get(url) ??
      load(url).finally(() => {
        pending.delete(url);
      });
    pending.set(url, request);
    void request.then(
      (result) => {
        remember(url, result);
        if (!live) return;
        setState(
          result.status === "ok"
            ? { phase: "ready", post: result.post }
            : { phase: "unavailable" },
        );
      },
      () => {
        if (live) setState({ phase: "unavailable" });
      },
    );
    return () => {
      live = false;
    };
  }, [url, seeded, embeds.load]);

  if (state.phase === "loading") return <LoadingCard />;
  if (state.phase === "unavailable") {
    return (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className="break-words text-accent underline underline-offset-2"
      >
        {url}
      </a>
    );
  }

  const post = state.post;
  const metrics = post.metrics;
  return (
    <article
      aria-label={`X post by ${post.author.name}`}
      // The card lives inside a bot's pixel bubble, which is white in both themes and sets
      // its own light tokens (U-12). `surface-2` and the inherited text colour follow it, so
      // a dark-theme page never draws dark text on this card's own dark surface.
      className="w-full max-w-[550px] rounded-card border border-border bg-surface-2 p-3 text-sm"
    >
      <div className="flex min-w-0 items-start gap-2">
        {post.avatar ? (
          <img
            src={imageSrc(post.avatar, embeds)}
            alt=""
            loading="lazy"
            className="size-10 shrink-0 rounded-full bg-surface-2 object-cover"
          />
        ) : (
          <div
            aria-hidden="true"
            className="size-10 shrink-0 rounded-full bg-surface-2"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1">
            <span className="truncate font-semibold" dir="auto">
              {post.author.name}
            </span>
            {post.author.verified ? <Verified /> : null}
            <span className="truncate text-muted">@{post.author.handle}</span>
          </div>
        </div>
        <span aria-hidden="true" className="shrink-0 text-lg text-muted">
          𝕏
        </span>
      </div>
      {post.text !== "" ? (
        <p
          className="mt-2 whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
          dir="auto"
        >
          {xPostTextNodes(post.text)}
        </p>
      ) : null}
      <MediaGrid post={post} embeds={embeds} />
      {post.quoted ? <QuotedCard post={post.quoted} embeds={embeds} /> : null}
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        {post.createdAt !== undefined ? (
          <time dateTime={new Date(post.createdAt).toISOString()}>
            {postDate(post.createdAt)}
          </time>
        ) : null}
        {metrics?.replies !== undefined ? (
          <span>{countLabel(metrics.replies)} replies</span>
        ) : null}
        {metrics?.reposts !== undefined ? (
          <span>{countLabel(metrics.reposts)} reposts</span>
        ) : null}
        {metrics?.likes !== undefined ? (
          <span>{countLabel(metrics.likes)} likes</span>
        ) : null}
        <a
          href={post.url}
          target="_blank"
          rel="noopener noreferrer"
          className="ml-auto text-accent underline underline-offset-2"
        >
          Open on X
        </a>
      </div>
    </article>
  );
}

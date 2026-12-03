/**
 * OB-80: the X post card. The Hub's text and the author's name are untrusted (INV-21), so
 * the card must draw characters, never markup; and a standalone link line becomes a card
 * only in a bot's reply, at most four times.
 */
import { describe, expect, test } from "bun:test";
import type { EmbedXPostResult, XPost } from "@bokybot/protocol";
import { AttachmentId } from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../shared/markdown.tsx";
import {
  countLabel,
  postDate,
  XPostCard,
  type XPostEmbeds,
  xPostTextNodes,
} from "./XPostCard.tsx";

const POST_URL = "https://x.com/sarel/status/1791000000000000000";
const GONE_URL = "https://x.com/sarel/status/1791000000000000001";

const post: XPost = {
  id: "1791000000000000000",
  url: POST_URL,
  author: { name: "Sarel", handle: "sarel", verified: true },
  avatar: {
    id: AttachmentId.parse("att_avatar0001"),
    mediaType: "image/jpeg",
    size: 8192,
  },
  text: "Ship it.\n\nDocs: https://example.com/docs @teammate #launch",
  createdAt: Date.parse("2026-11-13T10:00:00.000Z"),
  media: [
    {
      kind: "image",
      attachment: {
        id: AttachmentId.parse("att_image00001"),
        mediaType: "image/jpeg",
        size: 65_536,
      },
      width: 1200,
      height: 800,
    },
    {
      kind: "video",
      posterAttachment: {
        id: AttachmentId.parse("att_poster0001"),
        mediaType: "image/jpeg",
        size: 32_768,
      },
    },
  ],
  quoted: {
    id: "1780000000000000000",
    url: "https://x.com/teammate/status/1780000000000000000",
    author: { name: "Teammate", handle: "teammate" },
    text: "The original post",
    createdAt: Date.parse("2026-11-12T09:00:00.000Z"),
    media: [],
  },
  metrics: { replies: 56, likes: 1234, reposts: 78 },
};

const ok: EmbedXPostResult = { status: "ok", post };
const unavailable: EmbedXPostResult = { status: "unavailable" };

const embeds = (initial: Record<string, EmbedXPostResult>): XPostEmbeds => ({
  initial,
});

const html = (text: string, initial: Record<string, EmbedXPostResult> = {}) =>
  renderToStaticMarkup(<Markdown text={text} xPosts={embeds(initial)} />);

describe("the card", () => {
  test("draws the author, handle, verified tick, text, media, date, counts and link", () => {
    const markup = renderToStaticMarkup(
      <XPostCard url={POST_URL} embeds={embeds({ [POST_URL]: ok })} />,
    );
    expect(markup).toContain("X post by Sarel");
    expect(markup).toContain("@sarel");
    expect(markup).toContain('aria-label="Verified"');
    expect(markup).toContain("Ship it.");
    // The avatar and the image come from the Hub's attachment route, never from X.
    expect(markup).toContain("/api/attachments/att_avatar0001");
    expect(markup).toContain("/api/attachments/att_image00001");
    expect(markup).not.toContain("twimg.com");
    expect(markup).toContain('dateTime="2026-11-13T10:00:00.000Z"');
    // The label is the post's date in the reader's zone; `postDate` is unit-tested alone.
    expect(markup).toContain(postDate(Date.parse("2026-11-13T10:00:00.000Z")));
    expect(markup).toContain("56 replies");
    expect(markup).toContain("1.2K likes");
    expect(markup).toContain("78 reposts");
    expect(markup).toContain(
      'href="https://x.com/sarel/status/1791000000000000000"',
    );
    expect(markup).toContain('rel="noopener noreferrer"');
    expect(markup).toContain("Open on X");
    expect(markup).toContain("Play on X");
    // A video shows its poster, not a player.
    expect(markup).toContain("/api/attachments/att_poster0001");
    expect(markup).not.toContain("<video");
    // The quote is a smaller nested card.
    expect(markup).toContain(
      'href="https://x.com/teammate/status/1780000000000000000"',
    );
    expect(markup).toContain("The original post");
  });

  test("HTML and script in the text or the name are characters, not elements", () => {
    const { quoted: _quoted, ...base } = post;
    const evil: EmbedXPostResult = {
      status: "ok",
      post: {
        ...base,
        text: '<script>alert("x")</script> <img src=x onerror="alert(1)">',
        author: { name: "<b>Bold</b>", handle: "sarel" },
        media: [],
      },
    };
    const markup = renderToStaticMarkup(
      <XPostCard url={POST_URL} embeds={embeds({ [POST_URL]: evil })} />,
    );
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<img src=x");
    expect(markup).toContain("&lt;script&gt;");
    expect(markup).toContain("&lt;b&gt;Bold&lt;/b&gt;");
  });

  test("a picture-only post draws its image and no empty paragraph", () => {
    const { quoted: _quoted, ...base } = post;
    const pictureOnly: EmbedXPostResult = {
      status: "ok",
      post: { ...base, text: "", media: base.media.slice(0, 1) },
    };
    const markup = renderToStaticMarkup(
      <XPostCard url={POST_URL} embeds={embeds({ [POST_URL]: pictureOnly })} />,
    );
    expect(markup).toContain("/api/attachments/att_image00001");
    expect(markup).not.toContain("<p");
  });

  test("an unavailable post is the plain link the bot wrote", () => {
    const markup = renderToStaticMarkup(
      <XPostCard url={GONE_URL} embeds={embeds({ [GONE_URL]: unavailable })} />,
    );
    expect(markup).toContain(`href="${GONE_URL}"`);
    expect(markup).toContain(GONE_URL);
    expect(markup).not.toContain("<article");
  });

  test("without a seeded result or a loader the card shows its skeleton", () => {
    const markup = renderToStaticMarkup(
      <XPostCard url={GONE_URL} embeds={{}} />,
    );
    // A still render never runs the effect; in the app the effect turns this into the link.
    expect(markup).toContain('role="status"');
    expect(markup).toContain("Loading X post");
  });

  test("mentions, hashtags and links are built here, and only http(s) is linked", () => {
    const markup = renderToStaticMarkup(
      <span>
        {xPostTextNodes(
          "@teammate #launch https://example.com/docs javascript:alert(1)",
        )}
      </span>,
    );
    expect(markup).toContain('href="https://x.com/teammate"');
    expect(markup).toContain('href="https://x.com/hashtag/launch"');
    expect(markup).toContain('href="https://example.com/docs"');
    // A refused scheme is the literal text it was, and never an href.
    expect(markup).not.toMatch(/href="javascript:/i);
    expect(markup).toContain("javascript:alert(1)");
    expect(markup).toContain('rel="noopener noreferrer nofollow"');
  });

  test("counts and dates are short and stable", () => {
    expect(countLabel(999)).toBe("999");
    expect(countLabel(1234)).toBe("1.2K");
    expect(countLabel(12_345)).toBe("12K");
    expect(countLabel(1_200_000)).toBe("1.2M");
    // Local noon: the label is the reader's date, and noon is that date everywhere.
    expect(postDate(new Date(2026, 10, 13, 12, 0, 0).getTime())).toBe(
      "13 Nov 2026",
    );
  });
});

describe("which message lines become cards", () => {
  test("a standalone X status link in a bot's reply is a card", () => {
    const markup = html(`Here is the post:\n\n${POST_URL}`, { [POST_URL]: ok });
    expect(markup).toContain("<article");
    expect(markup).toContain("X post by Sarel");
    expect(markup).toContain("Here is the post:");
  });

  test("a URL inside a sentence stays a link", () => {
    const markup = html(`Have a look at ${POST_URL} for details`, {
      [POST_URL]: ok,
    });
    expect(markup).not.toContain("<article");
    expect(markup).toContain(`href="${POST_URL}"`);
  });

  test("the card is only for bot replies: without the renderer the link is unchanged", () => {
    const markup = renderToStaticMarkup(<Markdown text={POST_URL} />);
    expect(markup).not.toContain("<article");
    expect(markup).toContain(`href="${POST_URL}"`);
  });

  test("at most four lines are cards; the fifth stays the link it was", () => {
    const urls = [0, 1, 2, 3, 4].map(
      (i) => `https://x.com/sarel/status/179100000000000000${i}`,
    );
    const markup = html(urls.join("\n\n"), {
      ...Object.fromEntries(urls.slice(0, 4).map((url) => [url, ok])),
      [urls[4] as string]: ok,
    });
    expect(markup.match(/<article/g) ?? []).toHaveLength(4);
    expect(markup).toContain(`href="${urls[4]}"`);
  });

  test("an unavailable card and a good one can sit in the same reply", () => {
    const markup = html(`${POST_URL}\n\n${GONE_URL}`, {
      [POST_URL]: ok,
      [GONE_URL]: unavailable,
    });
    expect(markup.match(/<article/g) ?? []).toHaveLength(1);
    expect(markup).toContain(`href="${GONE_URL}"`);
  });
});

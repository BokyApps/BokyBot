/**
 * OB-80: X's syndication token, URL and text-only parsing.
 *
 * The parser is the Hub's only view of a post, so these tests are the shape's contract:
 * what the card may hold, what is dropped, and that HTML in a post stays a string.
 */
import { describe, expect, test } from "bun:test";
import { syndicationFixture as fixture } from "../../testing/x-embeds/fixtures.ts";
import { oEmbedText, parseOEmbed, parseSyndication } from "./parse.ts";
import { syndicationUrl, xPostToken } from "./url.ts";

const link = { id: "1791000000000000000", handle: "sarel" };

describe("the token and the syndication URL", () => {
  test("the token is derived from the id alone, as react-tweet does it", () => {
    // A pinned value: the formula is ported, not re-derived by the test.
    expect(xPostToken("1234567890")).toBe("6iio5bzbwyq");
    expect(xPostToken("1234567890")).toBe(xPostToken("1234567890"));
    expect(xPostToken("1234567890")).not.toContain(".");
    expect(xPostToken("1234567890")).not.toContain("0");
  });

  test("the URL carries the id and its token and nothing else", () => {
    const url = new URL(syndicationUrl("1791000000000000000"));
    expect(url.origin).toBe("https://cdn.syndication.twimg.com");
    expect(url.pathname).toBe("/tweet-result");
    expect(url.searchParams.get("id")).toBe("1791000000000000000");
    expect(url.searchParams.get("token")).toBe(
      xPostToken("1791000000000000000"),
    );
  });
});

describe("a syndication answer", () => {
  test("becomes the card's text, author, avatar, date, media, quote and counts", () => {
    const post = parseSyndication(fixture, link);
    expect(post).not.toBeNull();
    if (!post) throw new Error("expected a parsed post");
    expect(post.id).toBe("1791000000000000000");
    expect(post.url).toBe("https://x.com/sarel/status/1791000000000000000");
    expect(post.author).toEqual({
      name: "Sarel",
      handle: "sarel",
      verified: true,
    });
    expect(post.avatarUrl).toContain("pbs.twimg.com/profile_images");
    expect(post.text).toContain("Ship it.");
    expect(post.createdAt).toBe(Date.parse("2026-11-13T10:00:00.000Z"));
    expect(post.media).toEqual([
      {
        kind: "image",
        imageUrl: "https://pbs.twimg.com/media/photo-one.jpg",
        width: 1200,
        height: 800,
      },
      {
        kind: "video",
        imageUrl: "https://pbs.twimg.com/media/poster-two.jpg",
        width: 1280,
        height: 720,
      },
    ]);
    expect(post.quoted?.author.handle).toBe("teammate");
    expect(post.quoted?.url).toBe(
      "https://x.com/teammate/status/1780000000000000000",
    );
    // A quote is shallow: its own quote and counts are not drawn.
    expect(post.quoted && "quoted" in post.quoted).toBe(false);
    expect(post.metrics).toEqual({ replies: 56, likes: 1234, reposts: 78 });
  });

  test("HTML in the text and the name stays the characters it was, never markup", () => {
    const post = parseSyndication(
      {
        ...fixture,
        text: '<script>alert("x")</script> & <b>bold</b>',
        user: { ...fixture.user, name: '<img src=x onerror="alert(1)">' },
      },
      link,
    );
    if (!post) throw new Error("expected a parsed post");
    // Strings out, never a DOM: the UI escapes them when it renders (INV-21).
    expect(typeof post.text).toBe("string");
    expect(post.text).toBe('<script>alert("x")</script> & <b>bold</b>');
    expect(post.author.name).toBe('<img src=x onerror="alert(1)">');
  });

  test("control characters are stripped and a long body is capped", () => {
    const post = parseSyndication(
      { ...fixture, text: `a\u0000b\u0007c${"x".repeat(9000)}` },
      link,
    );
    if (!post) throw new Error("expected a parsed post");
    expect(post.text.startsWith("abc")).toBe(true);
    expect(post.text).not.toContain("\u0000");
    expect(post.text.length).toBe(8000);
  });

  test("a post with no usable author, text or id is refused rather than guessed", () => {
    expect(parseSyndication({ ...fixture, user: {} }, { id: "42" })).toBeNull();
    expect(
      parseSyndication(
        {
          ...fixture,
          text: "   ",
          mediaDetails: [],
          quoted_tweet: undefined,
        },
        link,
      ),
    ).toBeNull();
    expect(parseSyndication({}, link)).toBeNull();
    expect(parseSyndication("not an object", link)).toBeNull();
  });

  test("a picture-only or quote-only post is still a card", () => {
    const picture = parseSyndication(
      { ...fixture, text: "", quoted_tweet: undefined },
      link,
    );
    if (!picture) throw new Error("expected a parsed post");
    expect(picture.text).toBe("");
    expect(picture.media).toHaveLength(2);
    const quote = parseSyndication(
      { ...fixture, text: "", mediaDetails: [] },
      link,
    );
    if (!quote) throw new Error("expected a parsed post");
    expect(quote.text).toBe("");
    expect(quote.quoted?.author.handle).toBe("teammate");
  });

  test("media on a host the Hub may not fetch is dropped, not fetched later", () => {
    const post = parseSyndication(
      {
        ...fixture,
        mediaDetails: [
          {
            type: "photo",
            media_url_https: "https://evil.example/track.gif",
            original_info: { width: 1, height: 1 },
          },
          {
            type: "photo",
            media_url_https: "http://pbs.twimg.com/media/plain.jpg",
          },
        ],
      },
      link,
    );
    if (!post) throw new Error("expected a parsed post");
    expect(post.media).toEqual([]);
  });

  test("at most four media are kept, and unknown kinds are skipped", () => {
    const photos = Array.from({ length: 8 }, (_, i) => ({
      type: i === 0 ? "spaces" : "photo",
      media_url_https: `https://pbs.twimg.com/media/${i}.jpg`,
    }));
    const post = parseSyndication({ ...fixture, mediaDetails: photos }, link);
    if (!post) throw new Error("expected a parsed post");
    expect(post.media).toHaveLength(4);
    expect(post.media.every((media) => media.kind === "image")).toBe(true);
  });
});

describe("the oEmbed fallback", () => {
  const payload = {
    author_name: "Sarel",
    author_url: "https://twitter.com/sarel",
    html: '<blockquote class="twitter-tweet"><p lang="en" dir="ltr">Hello &amp; welcome &lt;b&gt;bold&lt;/b&gt;<br>second line</p>&mdash; Sarel (@sarel) <a href="https://twitter.com/sarel/status/42">November 13, 2026</a></blockquote>',
  };

  test("gives the text and the author, with the blockquote's markup removed", () => {
    const post = parseOEmbed(payload, { id: "42" });
    if (!post) throw new Error("expected a parsed post");
    expect(post.author).toEqual({ name: "Sarel", handle: "sarel" });
    expect(post.text).toBe("Hello & welcome <b>bold</b>\nsecond line");
    expect(post.media).toEqual([]);
    expect(post.avatarUrl).toBeUndefined();
    expect(post.createdAt).toBeUndefined();
  });

  test("an encoded script in the paragraph is characters, never an element", () => {
    const text = oEmbedText(
      "<blockquote><p>&lt;script&gt;alert(1)&lt;/script&gt;</p></blockquote>",
    );
    expect(text).toBe("<script>alert(1)</script>");
  });

  test("a numeric entity that is not a Unicode scalar stays text, never throws", () => {
    expect(oEmbedText("<p>a &#9999999; b</p>")).toBe("a &#9999999; b");
    expect(oEmbedText("<p>a &#xD800; b</p>")).toBe("a &#xD800; b");
  });

  test("no paragraph, no handle or an empty body is refused", () => {
    expect(parseOEmbed({ ...payload, html: "" }, { id: "42" })).toBeNull();
    expect(
      parseOEmbed(
        { ...payload, author_url: "https://evil.example/sarel" },
        { id: "42" },
      ),
    ).toBeNull();
    expect(parseOEmbed({}, { id: "42" })).toBeNull();
  });
});

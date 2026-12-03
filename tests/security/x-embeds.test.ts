/**
 * OB-80 abuse cases: an X post card is fetched by the Hub on a model's say-so (a bot wrote the
 * link) and drawn from untrusted text. What must hold:
 *
 * - only an X status link with a numeric id is fetched; a lookalike host or a bad id does no
 *   network work at all;
 * - every hop stays on the pinned X hosts: a redirect to a private address is refused, and an
 *   image URL on another host is never requested;
 * - an oversized JSON or image answer is refused, not stored;
 * - HTML or script in a post's text or name is rendered as characters, never as elements
 *   (INV-21);
 * - the oEmbed fallback's HTML is only ever a text source, never rendered;
 * - a user's cards are their own attachments (INV-03) and their own rate budget.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAttachmentStore,
  createXEmbeds,
  type PinnedFetch,
  X_POST_IMAGE_MAX,
  X_POST_JSON_MAX,
} from "@bokybot/hub";
import { memoryStorage, seedTenant, T0 } from "@bokybot/hub/testing";
import { ErrorCode, RpcError } from "@bokybot/protocol";
import { renderXPostMarkup } from "../../packages/ui/testing/x-post-markup.tsx";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const URL_OK = "https://x.com/sarel/status/1791000000000000000";
const PNG = Uint8Array.from(
  Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489",
    "hex",
  ),
);

const syndication = (overrides: Record<string, unknown> = {}) => ({
  __typename: "Tweet",
  id_str: "1791000000000000000",
  created_at: "2026-11-13T10:00:00.000Z",
  text: "A post",
  user: {
    name: "Sarel",
    screen_name: "sarel",
    verified: true,
    profile_image_url_https:
      "https://pbs.twimg.com/profile_images/1/avatar_normal.jpg",
  },
  mediaDetails: [
    {
      type: "photo",
      media_url_https: "https://pbs.twimg.com/media/photo.jpg",
      original_info: { width: 1200, height: 800 },
    },
  ],
  favorite_count: 1,
  conversation_count: 2,
  retweet_count: 3,
  ...overrides,
});

function setup(perMinute = 60) {
  const dir = mkdtempSync(join(tmpdir(), "boky-scratch-xsec-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner");
  const member = seedTenant(storage, "member");
  const attachments = createAttachmentStore({
    dir,
    attachments: storage.attachments,
    now: () => T0,
  });
  const requests: string[] = [];
  let syndicationAnswer: () => Response = () => Response.json(syndication());
  let oembedAnswer: () => Response = () => new Response("no", { status: 404 });
  let imageAnswer: () => Response = () =>
    new Response(PNG, { headers: { "content-type": "image/png" } });
  const fetch: PinnedFetch = async (url) => {
    requests.push(url);
    const host = new URL(url).hostname;
    if (host === "cdn.syndication.twimg.com") return syndicationAnswer();
    if (host === "publish.twitter.com") return oembedAnswer();
    if (host === "pbs.twimg.com") return imageAnswer();
    return new Response("bad host", { status: 404 });
  };
  const x = createXEmbeds({
    attachments,
    fetch,
    lookup: async () => ["93.184.216.34"],
    now: () => T0,
    perMinute,
  });
  return {
    x,
    attachments,
    storage,
    owner,
    member,
    requests,
    setSyndication: (next: () => Response) => {
      syndicationAnswer = next;
    },
    setOembed: (next: () => Response) => {
      oembedAnswer = next;
    },
    setImage: (next: () => Response) => {
      imageAnswer = next;
    },
  };
}

describe("only an X post link is fetched", () => {
  test("a non-numeric id, another host and a lookalike host do no network work", async () => {
    const h = setup();
    for (const url of [
      "https://x.com/sarel/status/../../secret",
      "https://x.com/sarel/status/not-numeric",
      "https://evil.example/sarel/status/1791000000000000000",
      "https://x.com.evil.example/sarel/status/1791000000000000000",
      "https://x.com:8443/sarel/status/1791000000000000000",
    ]) {
      await expect(h.x.get(h.owner.user.id, url)).rejects.toBeInstanceOf(
        RpcError,
      );
    }
    expect(h.requests).toEqual([]);
  });

  test("a redirect to a private address is refused, and that address is never contacted", async () => {
    const h = setup();
    h.setSyndication(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data" },
        }),
    );
    expect(await h.x.get(h.owner.user.id, URL_OK)).toEqual({
      status: "unavailable",
    });
    expect(h.requests.every((url) => !url.includes("169.254.169.254"))).toBe(
      true,
    );
  });

  test("a media URL on a host the Hub may not fetch is never requested", async () => {
    const h = setup();
    h.setSyndication(() =>
      Response.json(
        syndication({
          mediaDetails: [
            {
              type: "photo",
              media_url_https: "https://evil.example/track.gif",
              original_info: { width: 1, height: 1 },
            },
          ],
        }),
      ),
    );
    const result = await h.x.get(h.owner.user.id, URL_OK);
    if (result.status !== "ok") throw new Error("expected a card");
    expect(result.post.media).toEqual([]);
    expect(h.requests.every((url) => !url.includes("evil.example"))).toBe(true);
  });
});

describe("oversized answers leave nothing behind", () => {
  test("an over-cap JSON answer is cut and refused", async () => {
    const h = setup();
    h.setSyndication(() => new Response("x".repeat(X_POST_JSON_MAX + 1)));
    expect(await h.x.get(h.owner.user.id, URL_OK)).toEqual({
      status: "unavailable",
    });
    expect(h.storage.attachments.count(h.owner.user.id)).toBe(0);
  });

  test("an over-cap image is not stored, and the card says nothing about it", async () => {
    const h = setup();
    const huge = new Uint8Array(X_POST_IMAGE_MAX + 1);
    huge.set(PNG);
    h.setImage(() => new Response(huge));
    const result = await h.x.get(h.owner.user.id, URL_OK);
    if (result.status !== "ok") throw new Error("expected a card");
    expect(result.post.media).toEqual([]);
    expect(result.post.avatar).toBeUndefined();
    expect(h.storage.attachments.count(h.owner.user.id)).toBe(0);
  });
});

describe("untrusted text is text", () => {
  test("script and HTML in a post's text and name render as characters, not elements", async () => {
    const h = setup();
    h.setSyndication(() =>
      Response.json(
        syndication({
          text: '<script>alert("x")</script>',
          user: {
            name: '<img src=x onerror="alert(1)">',
            screen_name: "sarel",
            profile_image_url_https:
              "https://pbs.twimg.com/profile_images/1/avatar_normal.jpg",
          },
        }),
      ),
    );
    const result = await h.x.get(h.owner.user.id, URL_OK);
    if (result.status !== "ok") throw new Error("expected a card");
    const markup = renderXPostMarkup(URL_OK, result);
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<img src=x");
    expect(markup).toContain("&lt;script&gt;");
    expect(markup).toContain("&lt;img src=x");
  });

  test("oEmbed's HTML is a text source: its markup is never rendered", async () => {
    const h = setup();
    h.setSyndication(() => new Response("gone", { status: 404 }));
    h.setOembed(() =>
      Response.json({
        author_name: "<b>Author</b>",
        author_url: "https://twitter.com/sarel",
        html: '<blockquote class="twitter-tweet"><p>Hello <b>bold</b> &lt;script&gt;alert(1)&lt;/script&gt;</p>&mdash; Sarel</blockquote>',
      }),
    );
    const result = await h.x.get(h.owner.user.id, URL_OK);
    if (result.status !== "ok") throw new Error("expected a card");
    expect(result.post.text).toBe("Hello bold <script>alert(1)</script>");
    const markup = renderXPostMarkup(URL_OK, result);
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<b>Author</b>");
    expect(markup).toContain("&lt;script&gt;");
  });
});

describe("each user's own cards and budget", () => {
  test("another user never receives ids their browser can't read", async () => {
    const h = setup();
    const first = await h.x.get(h.owner.user.id, URL_OK);
    const second = await h.x.get(h.member.user.id, URL_OK);
    if (first.status !== "ok" || second.status !== "ok")
      throw new Error("expected cards");
    const ownerAvatar = first.post.avatar;
    const memberAvatar = second.post.avatar;
    if (!ownerAvatar || !memberAvatar) throw new Error("expected avatars");
    expect(ownerAvatar.id).not.toBe(memberAvatar.id);
    expect(h.attachments.get(h.member.user.id, ownerAvatar.id)).toBeNull();
  });

  test("one user cannot spend another user's budget, or their own past 60 a minute", async () => {
    const h = setup(2);
    await h.x.get(h.owner.user.id, URL_OK);
    await h.x.get(h.owner.user.id, URL_OK);
    try {
      await h.x.get(h.owner.user.id, URL_OK);
      throw new Error("expected a rate limit");
    } catch (error) {
      expect((error as RpcError).code).toBe(ErrorCode.RateLimited);
    }
    expect((await h.x.get(h.member.user.id, URL_OK)).status).toBe("ok");
  });
});

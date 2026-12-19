/**
 * OB-80: the `embed.xPost` service — the fetch path, the cache, the rate limit and what the
 * Hub refuses. Every test injects the fetch and the lookup, so nothing here touches X.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttachmentId,
  ClientToHub,
  ErrorCode,
  RpcError,
} from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import {
  PNG_BYTES,
  syndicationFixture,
} from "../../testing/x-embeds/fixtures.ts";
import { createAttachmentStore } from "../attachments/store.ts";
import type { ClientConnection } from "../connection.ts";
import type { PinnedFetch } from "../net/egress.ts";
import {
  createXEmbeds,
  X_POST_IMAGE_MAX,
  X_POST_JSON_MAX,
  X_POST_UNAVAILABLE_TTL_MS,
} from "./service.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const URL_OK = "https://x.com/sarel/status/1791000000000000000";

function setup(perMinute = 60) {
  const dir = mkdtempSync(join(tmpdir(), "boky-x-embeds-"));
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
  let clock = T0;
  let syndication: () => Response = () => Response.json(syndicationFixture);
  let oembed: () => Response = () => new Response("not found", { status: 404 });
  let image: () => Response = () =>
    new Response(PNG_BYTES, { headers: { "content-type": "image/png" } });
  const requests: string[] = [];
  const fetch: PinnedFetch = async (url) => {
    requests.push(url);
    const host = new URL(url).hostname;
    if (host === "cdn.syndication.twimg.com") return syndication();
    if (host === "publish.twitter.com") return oembed();
    if (host === "pbs.twimg.com") return image();
    return new Response("unexpected host", { status: 404 });
  };
  const x = createXEmbeds({
    attachments,
    fetch,
    lookup: async () => ["93.184.216.34"],
    now: () => clock,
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
      syndication = next;
    },
    setOembed: (next: () => Response) => {
      oembed = next;
    },
    setImage: (next: () => Response) => {
      image = next;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

const conn = (userId: ClientConnection["identity"]["userId"]) =>
  ({ identity: { userId } }) as unknown as ClientConnection;

describe("a post becomes a card", () => {
  test("the avatar and each image are stored for the asking user, and the text is X's own", async () => {
    const h = setup();
    const result = await h.x.get(h.owner.user.id, URL_OK);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("expected a card");
    const { post } = result;
    expect(post.author).toEqual({
      name: "Sarel",
      handle: "sarel",
      verified: true,
    });
    expect(post.text).toContain("Ship it.");
    expect(post.createdAt).toBe(Date.parse("2026-11-13T10:00:00.000Z"));
    expect(post.avatar?.mediaType).toBe("image/png");
    expect(post.media.map((m) => m.kind)).toEqual(["image", "video"]);
    expect(post.media[0]?.attachment?.mediaType).toBe("image/png");
    expect(post.media[1]?.posterAttachment?.mediaType).toBe("image/png");
    expect(post.quoted?.author.handle).toBe("teammate");
    expect(post.metrics).toEqual({ replies: 56, likes: 1234, reposts: 78 });
    // The bytes are in the store, readable by the owner and by nobody else (INV-03).
    if (!post.avatar) throw new Error("expected an avatar");
    const bytes = await h.attachments.read(h.owner.user.id, post.avatar.id);
    expect(bytes?.bytes.byteLength).toBe(PNG_BYTES.byteLength);
    expect(
      await h.attachments.read(h.member.user.id, post.avatar.id),
    ).toBeNull();
  });

  test("a video is never downloaded: its poster is shown and the card links out", async () => {
    const h = setup();
    const result = await h.x.get(h.owner.user.id, URL_OK);
    if (result.status !== "ok") throw new Error("expected a card");
    expect(
      h.requests.some((url) => new URL(url).hostname === "video.twimg.com"),
    ).toBe(false);
    expect(result.post.media[1]?.kind).toBe("video");
    expect(result.post.media[1]?.attachment).toBeUndefined();
    expect(result.post.media[1]?.posterAttachment).toBeDefined();
  });

  test("the oEmbed fallback shows text and author when syndication has nothing", async () => {
    const h = setup();
    h.setSyndication(() => new Response("gone", { status: 404 }));
    h.setOembed(() =>
      Response.json({
        author_name: "Sarel",
        author_url: "https://twitter.com/sarel",
        html: '<blockquote class="twitter-tweet"><p>Fallback text</p>&mdash; Sarel (@sarel)</blockquote>',
      }),
    );
    const result = await h.x.get(h.owner.user.id, URL_OK);
    if (result.status !== "ok") throw new Error("expected a card");
    expect(result.post.text).toBe("Fallback text");
    expect(result.post.author.handle).toBe("sarel");
    expect(result.post.avatar).toBeUndefined();
    expect(result.post.media).toEqual([]);
    expect(result.post.createdAt).toBeUndefined();
  });
});

describe("the cache and the per-user budget", () => {
  test("one user's card is fetched once; another user gets their own copy", async () => {
    const h = setup();
    const first = await h.x.get(h.owner.user.id, URL_OK);
    const fetched = h.requests.length;
    const again = await h.x.get(h.owner.user.id, URL_OK);
    expect(h.requests.length).toBe(fetched);
    expect(again).toEqual(first);
    const other = await h.x.get(h.member.user.id, URL_OK);
    expect(h.requests.length).toBeGreaterThan(fetched);
    if (first.status !== "ok" || other.status !== "ok")
      throw new Error("expected cards");
    // Attachments belong to the user whose fetch stored them: never share an id.
    expect(other.post.avatar?.id).not.toBe(first.post.avatar?.id);
  });

  test("an unavailable post is retried after its short TTL and can come back", async () => {
    const h = setup();
    h.setSyndication(() => new Response("gone", { status: 404 }));
    expect(await h.x.get(h.owner.user.id, URL_OK)).toEqual({
      status: "unavailable",
    });
    const fetched = h.requests.length;
    expect(await h.x.get(h.owner.user.id, URL_OK)).toEqual({
      status: "unavailable",
    });
    expect(h.requests.length).toBe(fetched);
    h.setSyndication(() => Response.json(syndicationFixture));
    h.advance(X_POST_UNAVAILABLE_TTL_MS);
    const back = await h.x.get(h.owner.user.id, URL_OK);
    expect(back.status).toBe("ok");
  });

  test("past 60 calls a minute a user gets RateLimited, cached cards included", async () => {
    const h = setup(2);
    await h.x.get(h.owner.user.id, URL_OK);
    await h.x.get(h.owner.user.id, URL_OK);
    await expect(h.x.get(h.owner.user.id, URL_OK)).rejects.toBeInstanceOf(
      RpcError,
    );
    try {
      await h.x.get(h.owner.user.id, URL_OK);
    } catch (error) {
      expect((error as RpcError).code).toBe(ErrorCode.RateLimited);
    }
    // Another user has their own budget.
    expect((await h.x.get(h.member.user.id, URL_OK)).status).toBe("ok");
  });
});

describe("what is refused, before and after the fetch", () => {
  test("a non-X link or a non-numeric id is refused before any network work", async () => {
    const h = setup();
    for (const url of [
      "https://evil.example/sarel/status/42",
      "https://x.com/sarel/status/not-a-number",
      "https://x.com/sarel",
    ]) {
      await expect(h.x.get(h.owner.user.id, url)).rejects.toBeInstanceOf(
        RpcError,
      );
    }
    expect(h.requests).toEqual([]);
  });

  test("a redirect to a private address is refused off the allowed hosts", async () => {
    const h = setup();
    h.setSyndication(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/admin" },
        }),
    );
    const result = await h.x.get(h.owner.user.id, URL_OK);
    expect(result).toEqual({ status: "unavailable" });
    expect(h.requests.every((url) => !url.includes("127.0.0.1"))).toBe(true);
  });

  test("an oversized JSON answer is cut and refused", async () => {
    const h = setup();
    h.setSyndication(() => new Response("x".repeat(X_POST_JSON_MAX + 1)));
    expect(await h.x.get(h.owner.user.id, URL_OK)).toEqual({
      status: "unavailable",
    });
  });

  test("an oversized image is dropped and the post still shows", async () => {
    const h = setup();
    const huge = new Uint8Array(X_POST_IMAGE_MAX + 1);
    huge.set(PNG_BYTES);
    h.setImage(() => new Response(huge));
    const result = await h.x.get(h.owner.user.id, URL_OK);
    if (result.status !== "ok") throw new Error("expected a card");
    expect(result.post.media).toEqual([]);
    expect(result.post.avatar).toBeUndefined();
    expect(h.storage.attachments.count(h.owner.user.id)).toBe(0);
  });

  test("a media URL on another host is never fetched", async () => {
    const h = setup();
    h.setSyndication(() =>
      Response.json({
        ...syndicationFixture,
        mediaDetails: [
          {
            type: "photo",
            media_url_https: "https://evil.example/track.gif",
            original_info: { width: 1, height: 1 },
          },
        ],
      }),
    );
    const result = await h.x.get(h.owner.user.id, URL_OK);
    if (result.status !== "ok") throw new Error("expected a card");
    expect(result.post.media).toEqual([]);
    expect(h.requests.every((url) => !url.includes("evil.example"))).toBe(true);
  });

  test("a script or HTML in the post stays a string, never an element", async () => {
    const h = setup();
    h.setSyndication(() =>
      Response.json({
        ...syndicationFixture,
        text: '<script>alert("x")</script>',
        user: {
          ...syndicationFixture.user,
          name: '<img src=x onerror="alert(1)">',
        },
      }),
    );
    const result = await h.x.get(h.owner.user.id, URL_OK);
    if (result.status !== "ok") throw new Error("expected a card");
    expect(result.post.text).toBe('<script>alert("x")</script>');
    expect(result.post.author.name).toBe('<img src=x onerror="alert(1)">');
  });
});

describe("the handler", () => {
  test("answers from the authenticated user's identity, never a parameter", async () => {
    const h = setup();
    const methods = h.x.handler.client.methods;
    const method = methods?.["embed.xPost"];
    if (!method) throw new Error("embed.xPost is not handled");
    expect(ClientToHub["embed.xPost"].kind).toBe("request");
    const result = await method(conn(h.member.user.id), { url: URL_OK });
    if (result.status !== "ok") throw new Error("expected a card");
    const avatar = result.post.avatar;
    if (!avatar) throw new Error("expected an avatar");
    const id = AttachmentId.parse(avatar.id);
    // Stored for the member who asked, not the owner the fixture was seeded with.
    expect(h.attachments.get(h.member.user.id, id)).not.toBeNull();
    expect(h.attachments.get(h.owner.user.id, id)).toBeNull();
  });
});

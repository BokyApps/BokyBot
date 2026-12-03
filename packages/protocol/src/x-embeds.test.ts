/**
 * OB-80: which links are an X post card, and the card's schema. The Hub fetches a link this
 * parser accepts, so a lookalike host, a profile URL or a non-numeric id must be refused
 * before any network work.
 */
import { describe, expect, test } from "bun:test";
import { canonicalXPostUrl, EmbedXPostResult, parseXPostUrl } from "./index.ts";

describe("a status link on its own line is a card", () => {
  test("x.com, twitter.com, the mobile forms and the preview hosts all name the same post", () => {
    for (const host of [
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
    ]) {
      expect(
        parseXPostUrl(`https://${host}/sarel/status/1791000000000000000`),
      ).toEqual({ id: "1791000000000000000", handle: "sarel" });
    }
  });

  test("a query string, a fragment and a trailing slash still name the post", () => {
    expect(
      parseXPostUrl("https://x.com/sarel/status/1234567890/?s=20&t=abcdef#m"),
    ).toEqual({ id: "1234567890", handle: "sarel" });
  });

  test("X's own /i/web/status form has no handle, and the canonical link says so", () => {
    const link = parseXPostUrl("https://x.com/i/web/status/1234567890");
    expect(link).toEqual({ id: "1234567890" });
    if (!link) throw new Error("expected a status link");
    expect(canonicalXPostUrl(link)).toBe(
      "https://x.com/i/web/status/1234567890",
    );
  });

  test("the canonical link is always x.com over https, whatever the input host", () => {
    const link = parseXPostUrl("http://mobile.twitter.com/Sarel_X/status/42");
    expect(link).toEqual({ id: "42", handle: "Sarel_X" });
    if (!link) throw new Error("expected a status link");
    expect(canonicalXPostUrl(link)).toBe("https://x.com/Sarel_X/status/42");
  });

  test("a URL inside a sentence is not a card: the parser takes the whole string", () => {
    expect(parseXPostUrl("look at https://x.com/sarel/status/42")).toBeNull();
    expect(
      parseXPostUrl("https://x.com/sarel/status/42 is his post"),
    ).toBeNull();
  });

  test("another host, a lookalike host, a port or a credential is refused", () => {
    for (const url of [
      "https://x.com.evil.example/sarel/status/42",
      "https://evil.example/sarel/status/42",
      "https://x.com:8443/sarel/status/42",
      "https://user:pass@x.com/sarel/status/42",
      "ftp://x.com/sarel/status/42",
      "javascript:alert(1)",
    ]) {
      expect(parseXPostUrl(url)).toBeNull();
    }
  });

  test("a profile, a search, a non-numeric id and an over-long id are refused", () => {
    for (const url of [
      "https://x.com/sarel",
      "https://x.com/search?q=anything",
      "https://x.com/sarel/status/not-a-number",
      "https://x.com/sarel/status/123456789012345678901",
      "https://x.com/sarel/status/0000",
      "https://x.com/sarel/status/42/photo/1",
    ]) {
      expect(parseXPostUrl(url)).toBeNull();
    }
  });
});

describe("the card's result", () => {
  test("an ok answer needs a well-formed post; an unavailable one carries nothing", () => {
    const post = {
      id: "1791000000000000000",
      url: "https://x.com/sarel/status/1791000000000000000",
      author: { name: "Sarel", handle: "sarel" },
      text: "hello",
      media: [],
    };
    expect(EmbedXPostResult.parse({ status: "ok", post }).status).toBe("ok");
    expect(EmbedXPostResult.parse({ status: "unavailable" })).toEqual({
      status: "unavailable",
    });
    // A handle can only be X's own alphabet: the card builds an x.com URL from it.
    expect(() =>
      EmbedXPostResult.parse({
        status: "ok",
        post: { ...post, author: { name: "x", handle: "../evil" } },
      }),
    ).toThrow();
  });
});

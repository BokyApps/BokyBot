import { describe, expect, test } from "bun:test";
import { parseDeepLink } from "./deeplink.ts";

const CONVERSATIONS = [{ id: "cnv_newest" }, { id: "cnv_older" }];

describe("parseDeepLink", () => {
  test("pre-fills the composer with the link's text", () => {
    expect(parseDeepLink("bokybot://chat?text=hello%20there")).toEqual({
      kind: "prefill",
      text: "hello there",
    });
  });

  test("opens a conversation the user has", () => {
    expect(
      parseDeepLink(
        "bokybot://chat?text=hi&conversation=cnv_older",
        CONVERSATIONS,
      ),
    ).toEqual({
      kind: "prefill",
      text: "hi",
      conversationId: "cnv_older",
    });
  });

  test("opens no conversation for one the user doesn't have", () => {
    // Not the newest one either: a link that names a conversation that is gone must not
    // quietly redirect the text into another conversation.
    expect(
      parseDeepLink(
        "bokybot://chat?text=hi&conversation=cnv_someoneelse",
        CONVERSATIONS,
      ),
    ).toEqual({ kind: "prefill", text: "hi" });
  });

  test("refuses another app's scheme", () => {
    expect(parseDeepLink("https://example.com/?text=hi")).toBeNull();
    expect(parseDeepLink("otherapp://chat?text=hi")).toBeNull();
  });

  test("refuses the sign-in callback, which has its own path", () => {
    expect(
      parseDeepLink("bokybot://auth?code=ABCDEFGH&state=abcdefgh"),
    ).toBeNull();
  });

  test("refuses a link with credentials in it", () => {
    expect(parseDeepLink("bokybot://user:pass@chat?text=hi")).toBeNull();
  });

  test("refuses anything that is not a URL", () => {
    expect(parseDeepLink("not a link")).toBeNull();
  });

  test("strips the control and bidi characters a link could hide text with", () => {
    expect(parseDeepLink("bokybot://chat?text=safe%E2%80%AEevil")).toEqual({
      kind: "prefill",
      text: "safeevil",
    });
    expect(parseDeepLink("bokybot://chat?text=a%00b")).toEqual({
      kind: "prefill",
      text: "ab",
    });
  });

  test("caps an oversized link instead of carrying it whole", () => {
    const draft = parseDeepLink(`bokybot://chat?text=${"a".repeat(200_000)}`);
    expect(draft?.text.length).toBeLessThanOrEqual(64_000);
  });

  test("ignores parameters it does not know, so a link cannot ask for more", () => {
    expect(parseDeepLink("bokybot://chat?text=hi&send=1&autoSend=1")).toEqual({
      kind: "prefill",
      text: "hi",
    });
  });

  test("returns nothing for a link with nothing to pre-fill", () => {
    expect(parseDeepLink("bokybot://chat")).toBeNull();
  });
});

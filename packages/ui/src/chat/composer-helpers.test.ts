import { describe, expect, test } from "bun:test";
import {
  composerSubmit,
  draftAfterSend,
  keyVerdict,
  shouldEnterInsertNewline,
} from "./composer-helpers.ts";

/**
 * RF-16: the composer's pure decisions that `chat-view.test.tsx` does not pin yet —
 * what a send leaves in the box (Sol, #461) and OB-48's files-only message.
 */
describe("what a send leaves in the box (OB-48, Sol #461)", () => {
  test("a box untouched since the send is emptied", () => {
    expect(draftAfterSend("hello", "hello")).toBe("");
  });

  test("text typed after the send is kept exactly, without the part that was sent", () => {
    expect(draftAfterSend("hello and more", "hello")).toBe(" and more");
  });

  test("a box edited during the send loses nothing: the whole draft stays", () => {
    expect(draftAfterSend("hell", "hello")).toBe("hell");
    expect(draftAfterSend("a different take", "hello")).toBe(
      "a different take",
    );
  });
});

describe("a message may be only files (OB-48)", () => {
  test("a blank box with an attachment sends empty text rather than nothing", () => {
    expect(composerSubmit("   ", true, 1)).toEqual({
      text: "",
      draftAfter: "",
    });
    expect(composerSubmit("", true, 2)).toEqual({
      text: "",
      draftAfter: "",
    });
  });

  test("a disabled composer sends no files-only message either", () => {
    expect(composerSubmit("", false, 1)).toBeUndefined();
  });
});

describe("mobile & Android Enter-inserts-newline decisions", () => {
  test("detects Android WebView bridge, Android/iOS UAs, and coarse touch pointers", () => {
    expect(shouldEnterInsertNewline({ hasAndroidBridge: true })).toBe(true);
    expect(
      shouldEnterInsertNewline({
        userAgent:
          "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
      }),
    ).toBe(true);
    expect(
      shouldEnterInsertNewline({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
      }),
    ).toBe(true);
    expect(
      shouldEnterInsertNewline({
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
        coarsePointer: true,
      }),
    ).toBe(true);
  });

  test("keeps desktop non-touch browsers using Enter to send", () => {
    expect(
      shouldEnterInsertNewline({
        hasAndroidBridge: false,
        userAgent:
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        coarsePointer: false,
      }),
    ).toBe(false);
    expect(
      shouldEnterInsertNewline({
        hasAndroidBridge: false,
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        coarsePointer: false,
      }),
    ).toBe(false);
  });

  test("keyVerdict inserts newline on Enter when enterInsertsNewline is true", () => {
    expect(
      keyVerdict({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        enterInsertsNewline: true,
      }),
    ).toBe("newline");
    expect(
      keyVerdict({
        key: "Enter",
        shiftKey: true,
        isComposing: false,
        enterInsertsNewline: true,
      }),
    ).toBe("newline");
    expect(
      keyVerdict({
        key: "Enter",
        shiftKey: false,
        isComposing: true,
        enterInsertsNewline: true,
      }),
    ).toBe("ignore");
    expect(
      keyVerdict({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        enterInsertsNewline: false,
      }),
    ).toBe("send");
  });
});

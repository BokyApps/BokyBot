import { describe, expect, test } from "bun:test";
import {
  distanceFromBottom,
  evaluateScrollUpdate,
  isUpwardScrollKey,
  shouldKeepScrollPinnedOnShrink,
  shouldShowJumpToLatest,
} from "./scroll-pin.ts";

describe("shouldKeepScrollPinnedOnShrink", () => {
  test("pins to bottom when the viewport shrinks while already at the latest message", () => {
    expect(
      shouldKeepScrollPinnedOnShrink({
        scrollHeight: 2000,
        scrollTop: 1350,
        prevClientHeight: 650,
        nextClientHeight: 350,
      }),
    ).toBe(true);
  });

  test("pins to bottom when within the bottom threshold before keyboard opens", () => {
    expect(
      shouldKeepScrollPinnedOnShrink({
        scrollHeight: 2000,
        scrollTop: 1250,
        prevClientHeight: 650,
        nextClientHeight: 350,
      }),
    ).toBe(true);
  });

  test("does not yank the viewport when the reader scrolled up into history", () => {
    expect(
      shouldKeepScrollPinnedOnShrink({
        scrollHeight: 2000,
        scrollTop: 400,
        prevClientHeight: 650,
        nextClientHeight: 350,
      }),
    ).toBe(false);
  });

  test("does not trigger when the viewport grows (keyboard closes) or stays the same", () => {
    expect(
      shouldKeepScrollPinnedOnShrink({
        scrollHeight: 2000,
        scrollTop: 1350,
        prevClientHeight: 350,
        nextClientHeight: 650,
      }),
    ).toBe(false);
    expect(
      shouldKeepScrollPinnedOnShrink({
        scrollHeight: 2000,
        scrollTop: 1350,
        prevClientHeight: 650,
        nextClientHeight: 650,
      }),
    ).toBe(false);
  });

  test("ignores initial zero-height layout before first paint", () => {
    expect(
      shouldKeepScrollPinnedOnShrink({
        scrollHeight: 2000,
        scrollTop: 0,
        prevClientHeight: 0,
        nextClientHeight: 0,
      }),
    ).toBe(false);
  });
});

describe("distanceFromBottom", () => {
  test("clamps negative subpixel overscroll to zero", () => {
    expect(
      distanceFromBottom({
        scrollHeight: 2000,
        scrollTop: 1400,
        clientHeight: 600,
      }),
    ).toBe(0);
    expect(
      distanceFromBottom({
        scrollHeight: 2000,
        scrollTop: 1405,
        clientHeight: 600,
      }),
    ).toBe(0);
    expect(
      distanceFromBottom({
        scrollHeight: 2000,
        scrollTop: 1000,
        clientHeight: 600,
      }),
    ).toBe(400);
  });
});

describe("evaluateScrollUpdate", () => {
  test("ignores hidden (display: none) zero-height containers without unpinning", () => {
    const res = evaluateScrollUpdate({
      pinned: true,
      scrollHeight: 0,
      scrollTop: 0,
      clientHeight: 0,
      prevScrollTop: 14000,
      hasUserIntent: false,
      isProgrammatic: false,
    });
    expect(res).toEqual({
      pinned: true,
      distance: 0,
      movedUp: false,
      ignored: true,
    });
  });

  test("stays pinned when content grows (images/cards/fonts) without user intent", () => {
    const res = evaluateScrollUpdate({
      pinned: true,
      scrollHeight: 22000,
      scrollTop: 14400,
      clientHeight: 600,
      prevScrollTop: 14400,
      hasUserIntent: false,
      isProgrammatic: false,
    });
    expect(res.pinned).toBe(true);
    expect(res.movedUp).toBe(false);
    expect(res.distance).toBe(7000);
  });

  test("stays pinned when viewport shrinks (soft keyboard) without user intent", () => {
    const res = evaluateScrollUpdate({
      pinned: true,
      scrollHeight: 15000,
      scrollTop: 14400,
      clientHeight: 320,
      prevScrollTop: 14400,
      hasUserIntent: false,
      isProgrammatic: false,
    });
    expect(res.pinned).toBe(true);
    expect(res.movedUp).toBe(false);
  });

  test("stays pinned on a spurious browser scrollTop=0 reset with no user intent", () => {
    const res = evaluateScrollUpdate({
      pinned: true,
      scrollHeight: 15000,
      scrollTop: 0,
      clientHeight: 600,
      prevScrollTop: 14400,
      hasUserIntent: false,
      isProgrammatic: false,
    });
    expect(res.pinned).toBe(true);
  });

  test("stays pinned during programmatic scroll even if layout grew mid-frame", () => {
    const res = evaluateScrollUpdate({
      pinned: true,
      scrollHeight: 16000,
      scrollTop: 14000,
      clientHeight: 600,
      prevScrollTop: 14400,
      hasUserIntent: true,
      isProgrammatic: true,
    });
    expect(res.pinned).toBe(true);
  });

  test("unpins when genuine user upward intent moves scrollTop above threshold", () => {
    const res = evaluateScrollUpdate({
      pinned: true,
      scrollHeight: 15000,
      scrollTop: 14200,
      clientHeight: 600,
      prevScrollTop: 14400,
      hasUserIntent: true,
      isProgrammatic: false,
    });
    expect(res.pinned).toBe(false);
    expect(res.movedUp).toBe(true);
    expect(res.distance).toBe(200);
  });

  test("does not unpin on tiny accidental jitter within the unpin threshold", () => {
    const res = evaluateScrollUpdate({
      pinned: true,
      scrollHeight: 15000,
      scrollTop: 14370,
      clientHeight: 600,
      prevScrollTop: 14400,
      hasUserIntent: true,
      isProgrammatic: false,
    });
    expect(res.pinned).toBe(true);
  });

  test("re-pins automatically once the user scrolls back near the bottom", () => {
    const stillUp = evaluateScrollUpdate({
      pinned: false,
      scrollHeight: 15000,
      scrollTop: 14300,
      clientHeight: 600,
      prevScrollTop: 10000,
      hasUserIntent: false,
      isProgrammatic: false,
    });
    expect(stillUp.pinned).toBe(false);

    const atBottom = evaluateScrollUpdate({
      pinned: false,
      scrollHeight: 15000,
      scrollTop: 14380,
      clientHeight: 600,
      prevScrollTop: 14300,
      hasUserIntent: false,
      isProgrammatic: false,
    });
    expect(atBottom.pinned).toBe(true);
  });
});

describe("shouldShowJumpToLatest", () => {
  test("never shows while pinned", () => {
    expect(
      shouldShowJumpToLatest({ pinned: true, distance: 500, unseenCount: 3 }),
    ).toBe(false);
  });

  test("shows when unpinned past jump threshold, or past unpin threshold with unseen messages", () => {
    expect(
      shouldShowJumpToLatest({ pinned: false, distance: 80, unseenCount: 0 }),
    ).toBe(false);
    expect(
      shouldShowJumpToLatest({ pinned: false, distance: 150, unseenCount: 0 }),
    ).toBe(true);
    expect(
      shouldShowJumpToLatest({ pinned: false, distance: 80, unseenCount: 1 }),
    ).toBe(true);
  });
});

describe("isUpwardScrollKey", () => {
  test("recognizes upward scroll keys outside inputs and ignores editable targets", () => {
    expect(isUpwardScrollKey({ key: "PageUp" })).toBe(true);
    expect(isUpwardScrollKey({ key: "Home" })).toBe(true);
    expect(isUpwardScrollKey({ key: "ArrowUp" })).toBe(true);
    expect(isUpwardScrollKey({ key: " ", shiftKey: true })).toBe(true);
    expect(isUpwardScrollKey({ key: " ", shiftKey: false })).toBe(false);
    expect(isUpwardScrollKey({ key: "ArrowDown" })).toBe(false);
    expect(
      isUpwardScrollKey({
        key: "ArrowUp",
        target: { tagName: "TEXTAREA" } as unknown as EventTarget,
      }),
    ).toBe(false);
    expect(
      isUpwardScrollKey({
        key: "PageUp",
        target: {
          tagName: "DIV",
          isContentEditable: true,
        } as unknown as EventTarget,
      }),
    ).toBe(false);
  });
});

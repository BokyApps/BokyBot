import { describe, expect, test } from "bun:test";
import { shouldKeepScrollPinnedOnShrink } from "./scroll-pin.ts";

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

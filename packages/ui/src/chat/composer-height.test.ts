/** OB-U4: the message box grows with its text up to five lines, then scrolls. */
import { expect, test } from "bun:test";
import { composerHeight } from "./index.ts";

// A 20px line with 8px padding top and bottom and a 1px border: 18px of chrome.
const LINE = 20;
const CHROME = 18;

test("one line keeps its natural height and doesn't scroll", () => {
  expect(composerHeight(LINE + CHROME, LINE, CHROME)).toEqual({
    height: 38,
    scroll: false,
  });
});

test("three lines grow the box to fit them", () => {
  expect(composerHeight(3 * LINE + CHROME, LINE, CHROME)).toEqual({
    height: 78,
    scroll: false,
  });
});

test("ten lines stop at exactly five lines' height and scroll", () => {
  expect(composerHeight(10 * LINE + CHROME, LINE, CHROME)).toEqual({
    height: 5 * LINE + CHROME,
    scroll: true,
  });
});

test('a line height that isn\'t a number ("normal") counts as 20px', () => {
  expect(composerHeight(500, Number.NaN, CHROME).height).toBe(5 * 20 + CHROME);
});

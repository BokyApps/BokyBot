import { describe, expect, test } from "bun:test";
import { composerSubmit, draftAfterSend } from "./composer-helpers.ts";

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

import { describe, expect, test } from "bun:test";
import { fixtures as f } from "@bokybot/protocol/testing";
import { completeMention, findMentions, mentionQuery } from "./mentions.ts";

/**
 * RF-16: the mention edges `chat-view.test.tsx` leaves unpinned — matching by a name's
 * word rather than the whole name, an empty token, and the text after the cursor.
 */
describe("U-15 @-mentions in the composer", () => {
  test("a token matches a word of the name, or the whole name folded flat", () => {
    // "@sarel" starts the first word of "Sarel's PC"; "@sarelspc" is the whole
    // name with its punctuation folded away.
    expect(findMentions("@sarel", [f.pc, f.vm])).toEqual([f.pc]);
    expect(findMentions("@sarelspc", [f.pc, f.vm])).toEqual([f.pc]);
  });

  test("a bare @ opens the completion list with every device", () => {
    expect(mentionQuery("@", 1)).toBe("");
  });

  test("completing mid-draft keeps the text after the cursor, with its own space", () => {
    expect(completeMention("hi @v tail", 5, f.vm)).toEqual({
      draft: "hi @vm  tail",
      cursor: 7,
    });
  });

  test("renamed devices match both custom display name and original defaultName", () => {
    const devbox = {
      ...f.vm,
      name: "Devbox",
      defaultName: "s39212.dartnode.com",
    };
    expect(findMentions("@devbox check status", [devbox])).toEqual([devbox]);
    expect(findMentions("@s39212 check status", [devbox])).toEqual([devbox]);
    expect(completeMention("@s39", 4, devbox)).toEqual({
      draft: "@devbox ",
      cursor: 8,
    });

    const nonAscii = {
      ...f.vm,
      name: "東京",
      defaultName: "s39212.dartnode.com",
    };
    expect(completeMention("@s39", 4, nonAscii)).toEqual({
      draft: "@s39212-dartnode-com ",
      cursor: 21,
    });
  });
});

/**
 * OB-80, Sol's review of #498: a card whose link changes to another post that is already
 * cached must show that post, not keep the one it drew first.
 */
import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { EmbedXPostResult } from "@bokybot/protocol";
import { XPostCard } from "./XPostCard.tsx";

withDom();
afterEach(() => rtl.cleanup());

const FIRST = "https://x.com/sarel/status/1791000000000000010";
const SECOND = "https://x.com/sarel/status/1791000000000000011";
const post = (id: string, text: string): EmbedXPostResult => ({
  status: "ok",
  post: {
    id,
    url: `https://x.com/sarel/status/${id}`,
    author: { name: "Sarel", handle: "sarel" },
    text,
    media: [],
  },
});

test("a card re-rendered with another cached post's link shows that post", () => {
  const embeds = {
    initial: {
      [FIRST]: post("1791000000000000010", "The first post."),
      [SECOND]: post("1791000000000000011", "The second post."),
    },
  };
  const view = rtl.render(<XPostCard url={FIRST} embeds={embeds} />);
  expect(view.container.textContent).toContain("The first post.");
  view.rerender(<XPostCard url={SECOND} embeds={embeds} />);
  expect(view.container.textContent).toContain("The second post.");
  expect(view.container.textContent).not.toContain("The first post.");
});

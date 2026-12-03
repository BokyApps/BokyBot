/**
 * OB-80: the chat draws an X post card only for a standalone link in a **bot's** reply. A
 * person's own message keeps its link, and a chat with no card renderer (the proof-less
 * default) never draws one.
 */
import { expect, test } from "bun:test";
import type { EmbedXPostResult } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatView, type ChatViewProps } from "./index.ts";

const URL_OK = "https://x.com/sarel/status/1791000000000000000";
const card: EmbedXPostResult = {
  status: "ok",
  post: {
    id: "1791000000000000000",
    url: URL_OK,
    author: { name: "Sarel", handle: "sarel", verified: true },
    text: "BokyBot 1.0 is out.",
    media: [],
  },
};

function view(extra: Partial<ChatViewProps> = {}) {
  return renderToStaticMarkup(
    <ChatView
      conversations={[f.conversation]}
      selected={f.conversation}
      messages={[f.userMessage, f.answer]}
      onSelect={() => {}}
      onSend={async () => {}}
      {...extra}
    />,
  );
}

test("a standalone X link in a bot's reply is a card", () => {
  const html = view({
    messages: [{ ...f.answer, text: URL_OK }],
    xPosts: { initial: { [URL_OK]: card } },
  });
  expect(html).toContain('<article aria-label="X post by Sarel"');
  expect(html).toContain("BokyBot 1.0 is out.");
});

test("a person's own message keeps the plain link", () => {
  const html = view({
    messages: [{ ...f.userMessage, text: URL_OK }],
    xPosts: { initial: { [URL_OK]: card } },
  });
  expect(html).not.toContain("<article");
  expect(html).toContain(`href="${URL_OK}"`);
});

test("without the card renderer every reply keeps its link", () => {
  const html = view({ messages: [{ ...f.answer, text: URL_OK }] });
  expect(html).not.toContain("<article");
  expect(html).toContain(`href="${URL_OK}"`);
});

test("a link inside the reply's sentence stays a link", () => {
  const html = view({
    messages: [{ ...f.answer, text: `See ${URL_OK} for the details` }],
    xPosts: { initial: { [URL_OK]: card } },
  });
  expect(html).not.toContain("<article");
  expect(html).toContain(`href="${URL_OK}"`);
});

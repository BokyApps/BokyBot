/**
 * OB-78d: a "Set up…" entry in Settings asks Boss. The panel supplies the words; this is
 * the App half: Settings closes, the primary bot's main chat opens, and the message waits
 * in the composer. Nothing is sent.
 */
import { afterEach, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { requestBossChat } from "./boss-chat-request.ts";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await rtl.act(async () => {
    rtl.cleanup();
  });
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(hubs.splice(0).map((hub) => hub.stop()));
});

test("OB-78d: asking Boss from Settings opens the primary bot's main chat with the text prefilled, and sends nothing", async () => {
  const hub = await FakeHub.start({
    bots: [f.boss],
    initialEvents: f.events.slice(0, 17),
  });
  hubs.push(hub);
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 2000,
  });
  clients.push(client);
  // The fake Hub serves no `bot.list`; the chat screen asks for it on mount.
  client.botList = async () => ({ bots: [f.boss] });

  const q = rtl.render(
    <App
      client={client}
      initialTab="settings"
      settings={<div>Settings body</div>}
    />,
  );
  await q.findByText("Settings body");

  await rtl.act(async () => {
    requestBossChat("Set up my NanoGPT key for video generation.");
  });

  // Re-query each time: the chat pane remounts when the main chat opens.
  await rtl.waitFor(() =>
    expect(
      (q.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement)
        .value,
    ).toBe("Set up my NanoGPT key for video generation."),
  );
  expect(q.queryByText("Settings body")).toBeNull();
  // Boss's main chat is the fixture conversation, not a fresh draft or a topic.
  expect(q.getByTestId("chat-conversation").textContent).toContain(
    "Files on the VM",
  );
});

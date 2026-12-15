/**
 * External Bot Bridge: a chat that is an external app's dedicated thread
 * (`Conversation.externalApp`) is marked "Bridge" in the bot's topic list, in the rail and in
 * the chat header, so the owner can tell it from their own chats. Ordinary chats stay
 * unmarked.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Conversation,
  ConversationId,
  type ExternalAppId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { BotChatsRail } from "../bots/BotChats.tsx";
import { ChatView } from "./index.ts";

withDom();

afterEach(() => {
  rtl.cleanup();
  window.localStorage.clear();
});

const T0 = 1_791_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const main: Conversation = {
  ...f.conversation,
  kind: "main",
  expiryDays: undefined,
};
const manual: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_topic0001"),
  title: "Trip plan",
  kind: "topic",
  expiryDays: 7,
  updatedAt: T0 + DAY,
};
const bridge: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_bridge001"),
  title: "Hermes",
  kind: "topic",
  expiryDays: null,
  updatedAt: T0 + 2 * DAY,
  externalApp: {
    id: "ext_hermes01" as ExternalAppId,
    name: "Hermes",
    slug: "hermes",
  },
};

function renderChat(selected: Conversation) {
  const view = rtl.render(
    <ChatView
      conversations={[main, manual, bridge]}
      selected={selected}
      messages={[]}
      bots={[f.boss]}
      activeBotId={f.boss.id}
      clock={() => T0 + 3 * DAY}
      onSelect={() => {}}
      onSelectBot={() => {}}
      onSend={async () => {}}
      onCreateTopic={async () => {}}
      onUpdateTopic={async () => {}}
      onDeleteTopic={async () => {}}
    />,
  );
  return rtl.within(view.container);
}

describe("the Bridge badge", () => {
  test("marks the external app's thread in the bot's topic list, and only it", () => {
    const q = renderChat(main);
    const list = rtl.within(q.getByRole("list", { name: "Chats with Boss" }));
    const bridgeRow = list.getByRole("button", { name: /^Hermes,/ });
    expect(bridgeRow.getAttribute("aria-label")).toBe(
      "Hermes, bridge thread with Hermes, yesterday, never expires",
    );
    expect(
      rtl.within(bridgeRow).getByTestId("external-app-badge").textContent,
    ).toContain("Bridge");

    const manualRow = list.getByRole("button", { name: /^Trip plan,/ });
    expect(manualRow.getAttribute("aria-label")).toBe(
      "Trip plan, 2 days ago, expires after 1 week idle",
    );
    expect(
      rtl.within(manualRow).queryByTestId("external-app-badge"),
    ).toBeNull();
  });

  test("shows in the chat header of the external app's thread", () => {
    const q = renderChat(bridge);
    const header = rtl.within(q.getByRole("banner"));
    const badge = header.getByTestId("external-app-badge");
    expect(badge.textContent).toContain("Bridge");
    expect(badge.textContent).toContain("bridge thread with Hermes");
    expect(badge.getAttribute("title")).toContain(
      "messages here come from Hermes (hermes)",
    );
    // The heading still names the bot, as for any chat.
    expect(header.getByRole("heading", { level: 1 }).textContent).toBe("Boss");
  });

  test("is absent from the header of the owner's own chats", () => {
    for (const selected of [main, manual]) {
      const q = renderChat(selected);
      expect(
        rtl.within(q.getByRole("banner")).queryByTestId("external-app-badge"),
      ).toBeNull();
      rtl.cleanup();
    }
  });

  test("the rail names the thread as a bridge thread", () => {
    const view = rtl.render(
      <BotChatsRail
        bot={f.boss}
        topics={[bridge, manual]}
        selectedId={undefined}
        onSelect={() => {}}
        now={T0 + 3 * DAY}
      />,
    );
    const q = rtl.within(view.container);
    const hermes = q.getByRole("button", { name: /^Hermes,/ });
    expect(hermes.getAttribute("aria-label")).toBe(
      "Hermes, bridge thread with Hermes, yesterday",
    );
    expect(hermes.getAttribute("data-external-app")).toBe("true");
    const trip = q.getByRole("button", { name: /^Trip plan,/ });
    expect(trip.getAttribute("data-external-app")).toBeNull();
  });
});

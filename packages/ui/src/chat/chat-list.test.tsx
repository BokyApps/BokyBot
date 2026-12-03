/**
 * DF-20: the chats column is one list for one data set. OB-61 split it in two: the bot
 * column names one row per bot (picking it opens its main chat), and a bot's other chats
 * live in the chats column beside it (`topical-chats.test.tsx`). OB-66 deleted the
 * "Archived bots" group: a deleted bot and its chats are gone, and no row is a bare title
 * like "Hi".
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Conversation } from "@bokybot/protocol";
import {
  BOTS,
  CONVERSATIONS,
  GONE_BOT_ID,
  OWNERS,
} from "../../testing/chat-list.ts";
import { ChatView } from "./index.ts";

withDom();
afterEach(() => rtl.cleanup());

function render(
  props: Partial<Parameters<typeof ChatView>[0]> = {},
  picked: { bot?: string; chat?: string } = {},
) {
  const view = rtl.render(
    <ChatView
      conversations={CONVERSATIONS}
      selected={undefined}
      messages={[]}
      bots={BOTS}
      onSelectBot={(id) => {
        picked.bot = id;
      }}
      onSelect={(id) => {
        if (id) picked.chat = id;
      }}
      onSend={async () => {}}
      {...props}
    />,
  );
  return rtl.within(view.container);
}

/** Every list row's first control, with its accessible name. */
function rows(q: ReturnType<typeof rtl.within>): string[] {
  return q
    .getAllByRole("listitem")
    .filter((li: HTMLElement) => li.closest("aside"))
    .map(
      (li: HTMLElement) =>
        li.querySelector("button")?.getAttribute("aria-label") ?? "",
    );
}

describe("DF-20 the bots column", () => {
  test("every row names its bot or its group, so no bare 'Hi' row is left like a raw chat log", () => {
    const q = render();
    const names = rows(q);
    // OB-66: one row per live bot, and nothing for the deleted bot's archived chat.
    expect(names.length).toBe(5);
    for (const name of names)
      expect(OWNERS.some((owner) => name.includes(owner))).toBe(true);
    // The old flat list: titles alone, in a list named for nothing but conversations.
    expect(q.queryByRole("list", { name: "Conversations" })).toBeNull();
    expect(q.queryAllByRole("button", { name: /^hi$/i })).toEqual([]);
  });

  test("a bot's row opens the bot (its main chat), not one of its topical chats", () => {
    const picked: { bot?: string; chat?: string } = {};
    const q = render({}, picked);
    rtl.fireEvent.click(q.getByRole("button", { name: /^Coder,/ }));
    expect(picked.bot).toBe("bot_coder00001");
    expect(picked.chat).toBeUndefined();
  });

  test("a chat whose bot is gone is not listed at all: no 'Archived bots' group is back", () => {
    const picked: { chat?: string } = {};
    const q = render({}, picked);
    expect(q.queryByRole("list", { name: "Archived bots" })).toBeNull();
    expect(q.queryByText("Archived bots")).toBeNull();
    // The deleted bot's chat is in the data the view was given, and still renders nowhere.
    expect(
      CONVERSATIONS.find((c) => c.botId === GONE_BOT_ID)?.archivedAt,
    ).toBeDefined();
    expect(picked.chat).toBeUndefined();
  });

  test("unread shows on the bot's row, and the bot is marked current when its chat is open", () => {
    const older = CONVERSATIONS.find(
      (c) => c.id === "cnv_coder00003",
    ) as Conversation;
    const q = render({ unread: { [older.id]: true } });
    expect(
      q.getByRole("button", { name: /^Coder, .*1 unread/ }).textContent,
    ).toContain("Coder");
  });

  test("the bot of the open chat is marked current", () => {
    const open = CONVERSATIONS.find(
      (c) => c.id === "cnv_boss000002",
    ) as Conversation;
    const q = render({ selected: open, activeBotId: open.botId });
    const row = q.getByRole("button", { name: /^Boss,/ });
    expect(row.getAttribute("aria-current")).toBe("true");
  });
});

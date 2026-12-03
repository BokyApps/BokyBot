/**
 * OB-61: one main chat per bot, plus topical chats. Sarel: "Each bot has one main,
 * continuous chat. But then the user should also have the option to create topical chats.
 * These chats are to discuss or handle one-off things. They have fresh context, and can
 * expire after no interaction (default 1 week but make adjustable up to indefinite).
 * Replace the 'New Chat' button with 'New Topical Chat'."
 *
 * OB-86 (Sarel 2026-11-17): the chats are no longer a second column but open under the
 * bot's row: "Click a bot and it opens the main chat, and underneath the bot button it shows
 * a list of previous chats. Cap it at 5 lines and make it scrollable."
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  BotId,
  type Conversation,
  ConversationId,
} from "@bokybot/protocol";
import {
  FakeHub,
  fixtures as f,
  type NewEvent,
} from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { ChatView } from "./index.ts";

withDom();

const T0 = 1_791_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const boss: Bot = f.boss;
const topic = (
  id: string,
  title: string,
  updatedAt: number,
  expiryDays: number | null = 7,
): Conversation => ({
  ...f.conversation,
  id: ConversationId.parse(id),
  title,
  kind: "topic",
  expiryDays,
  archivedAt: undefined,
  updatedAt,
});

const main: Conversation = {
  ...f.conversation,
  kind: "main",
  expiryDays: undefined,
};

const TOPICS = [
  topic("cnv_topic0001", "Tax question", T0 + 2 * DAY, 3),
  topic("cnv_topic0002", "Trip plan", T0 + DAY, 7),
];

afterEach(() => {
  rtl.cleanup();
  window.localStorage.clear();
});

function renderChat(
  props: Partial<Parameters<typeof ChatView>[0]> = {},
  calls: {
    created?: { botId: string; input: unknown }[];
    updated?: { id: string; input: unknown }[];
    deleted?: string[];
  } = {},
) {
  const view = rtl.render(
    <ChatView
      conversations={[main, ...TOPICS]}
      selected={main}
      messages={[]}
      bots={[boss]}
      activeBotId={boss.id}
      clock={() => T0 + 3 * DAY}
      onSelect={() => {}}
      onSelectBot={() => {}}
      onSend={async () => {}}
      onCreateTopic={async (botId, input) => {
        calls.created?.push({ botId, input });
      }}
      onUpdateTopic={async (id, input) => {
        calls.updated?.push({ id, input });
      }}
      onDeleteTopic={async (id) => {
        calls.deleted?.push(id);
      }}
      {...props}
    />,
  );
  return { view, q: rtl.within(view.container) };
}

const coder: Bot = {
  ...boss,
  id: BotId.parse("bot_coder00000"),
  name: "Coder",
  primary: undefined,
};

describe("OB-61/OB-86 a bot's chats under its row", () => {
  test("the open bot's row expands to its topical chats, newest first, and the row itself is the main chat", () => {
    const picked: string[] = [];
    const { q } = renderChat({ onSelectBot: (id) => picked.push(id) });
    const bots = q.getByRole("list", { name: "Bots" });
    const row = rtl.within(bots).getByRole("button", { name: /^Boss,/ });
    expect(row.getAttribute("aria-expanded")).toBe("true");
    // The chats sit inside Boss's own list item, under its button: no second column.
    const list = q.getByRole("list", { name: "Chats with Boss" });
    expect(list.closest("li[data-bot-row]")).toBe(row.closest("li"));
    expect(q.queryByRole("separator", { name: /chats column/ })).toBeNull();
    expect(q.queryByRole("button", { name: /^Main chat/ })).toBeNull();
    const names = rtl
      .within(list)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label") ?? "")
      .filter(
        (name) => !name.startsWith("Edit ") && !name.startsWith("Delete "),
      );
    expect(names).toEqual([
      "Tax question, yesterday, expires after 3 days idle",
      "Trip plan, 2 days ago, expires after 1 week idle",
    ]);
    rtl.fireEvent.click(row);
    expect(picked).toEqual([boss.id]);
  });

  test("only the open bot expands, and five lines show before its list scrolls", () => {
    const many = Array.from({ length: 8 }, (_, i) =>
      topic(`cnv_topic00${10 + i}`, `Topic ${i}`, T0 + i * DAY),
    );
    const { q } = renderChat({
      bots: [boss, coder],
      conversations: [main, ...many],
    });
    const bots = q.getByRole("list", { name: "Bots" });
    const coderRow = rtl.within(bots).getByRole("button", { name: /^Coder,/ });
    expect(coderRow.getAttribute("aria-expanded")).toBeNull();
    expect(q.queryByRole("list", { name: "Chats with Coder" })).toBeNull();
    const list = q.getByRole("list", { name: "Chats with Boss" });
    expect(rtl.within(list).getAllByRole("listitem")).toHaveLength(8);
    // 5 rows of 44px (36px on a desktop) and their 2px gaps, then it scrolls.
    expect(list.className).toContain("max-h-[228px]");
    expect(list.className).toContain("md:max-h-[188px]");
    expect(list.className).toContain("overflow-y-auto");
    for (const button of rtl.within(list).getAllByRole("button", {
      name: /^Topic \d, /,
    })) {
      expect(button.className).toContain("h-11");
      expect(button.className).toContain("md:h-9");
    }
  });

  test("a topic row opens that topical chat", () => {
    const picked: string[] = [];
    const { q } = renderChat({ onSelect: (id) => id && picked.push(id) });
    rtl.fireEvent.click(q.getByRole("button", { name: /^Trip plan, / }));
    expect(picked).toEqual(["cnv_topic0002"]);
  });

  test("New topical chat asks for a title and an expiry, then creates it", async () => {
    const calls: { botId: string; input: unknown }[] = [];
    const { q } = renderChat({}, { created: calls });
    rtl.fireEvent.click(q.getByRole("button", { name: "+ New topical chat" }));
    const form = q.getByRole("form", { name: "New topical chat" });
    const input = rtl.within(form).getByRole("textbox", {
      name: "Title (optional)",
    });
    rtl.fireEvent.change(input, { target: { value: "  Trip plan  " } });
    const select = rtl
      .within(form)
      .getByRole("combobox", { name: "Expires after no activity" });
    rtl.fireEvent.change(select, { target: { value: "3" } });
    await rtl.act(async () => {
      rtl.fireEvent.submit(form);
    });
    expect(calls).toEqual([
      { botId: boss.id, input: { title: "Trip plan", expiryDays: 3 } },
    ]);
  });

  test("an empty title is left to the Hub's New topic, and the default is one week", async () => {
    const calls: { botId: string; input: unknown }[] = [];
    const { q } = renderChat({}, { created: calls });
    rtl.fireEvent.click(q.getByRole("button", { name: "+ New topical chat" }));
    const form = q.getByRole("form", { name: "New topical chat" });
    await rtl.act(async () => {
      rtl.fireEvent.submit(form);
    });
    expect(calls).toEqual([{ botId: boss.id, input: { expiryDays: 7 } }]);
  });

  test("a topic's title is edited in its row, and its expiry changed from Never to a month", async () => {
    const calls: { id: string; input: unknown }[] = [];
    const { q } = renderChat({}, { updated: calls });
    const list = q.getByRole("list", { name: "Chats with Boss" });
    rtl.fireEvent.click(
      rtl.within(list).getByRole("button", { name: "Edit Trip plan" }),
    );
    const form = q.getByRole("form", { name: "Edit Trip plan" });
    const input = rtl.within(form).getByRole("textbox", { name: "Title" });
    rtl.fireEvent.change(input, { target: { value: "Trip to Cape Town" } });
    const select = rtl
      .within(form)
      .getByRole("combobox", { name: "Expires after no activity" });
    rtl.fireEvent.change(select, { target: { value: "never" } });
    await rtl.act(async () => {
      rtl.fireEvent.submit(form);
    });
    expect(calls).toEqual([
      {
        id: "cnv_topic0002",
        input: { title: "Trip to Cape Town", expiryDays: null },
      },
    ]);
  });

  test("the open topic's title and expiry are editable from the chat header menu, and a main chat has no such menu", () => {
    const open = renderChat({ selected: TOPICS[0] });
    rtl.fireEvent.click(open.q.getByRole("button", { name: "More" }));
    expect(open.q.getByRole("menuitem", { name: "Edit topic" })).toBeTruthy();
    open.view.unmount();
    const mainChat = renderChat({ selected: main });
    expect(mainChat.q.queryByRole("button", { name: "More" })).toBeNull();
  });

  test("a topic row's trash button asks first, and deletes it only after a yes", async () => {
    const calls: string[] = [];
    const asked: string[] = [];
    const original = window.confirm;
    window.confirm = (message) => {
      asked.push(message ?? "");
      return true;
    };
    try {
      const { q } = renderChat({}, { deleted: calls });
      const list = q.getByRole("list", { name: "Chats with Boss" });
      await rtl.act(async () => {
        rtl.fireEvent.click(
          rtl.within(list).getByRole("button", { name: "Delete Trip plan" }),
        );
      });
      expect(asked).toEqual(["Delete this chat? This can't be undone."]);
      expect(calls).toEqual(["cnv_topic0002"]);
    } finally {
      window.confirm = original;
    }
  });

  test("a no at the confirm deletes nothing", async () => {
    const calls: string[] = [];
    const original = window.confirm;
    window.confirm = () => false;
    try {
      const { q } = renderChat({}, { deleted: calls });
      const list = q.getByRole("list", { name: "Chats with Boss" });
      await rtl.act(async () => {
        rtl.fireEvent.click(
          rtl.within(list).getByRole("button", { name: "Delete Tax question" }),
        );
      });
      expect(calls).toEqual([]);
    } finally {
      window.confirm = original;
    }
  });

  test("Delete chat is in a topical chat's header menu and never a main chat's", () => {
    const open = renderChat({ selected: TOPICS[0] });
    rtl.fireEvent.click(open.q.getByRole("button", { name: "More" }));
    expect(open.q.getByRole("menuitem", { name: "Delete chat" })).toBeTruthy();
    open.view.unmount();
    const mainChat = renderChat({ selected: main });
    expect(mainChat.q.queryByRole("button", { name: "More" })).toBeNull();
  });

  test("the header's More menu asks before it deletes, as the row's trash button does", async () => {
    const calls: string[] = [];
    const asked: string[] = [];
    const original = window.confirm;
    window.confirm = (message) => {
      asked.push(message ?? "");
      return true;
    };
    try {
      const { q } = renderChat({ selected: TOPICS[1] }, { deleted: calls });
      rtl.fireEvent.click(q.getByRole("button", { name: "More" }));
      await rtl.act(async () => {
        rtl.fireEvent.click(q.getByRole("menuitem", { name: "Delete chat" }));
      });
      expect(asked).toEqual(["Delete this chat? This can't be undone."]);
      expect(calls).toEqual(["cnv_topic0002"]);
    } finally {
      window.confirm = original;
    }
  });

  test("the More menu moves between its items with the arrow keys and Escape closes it", () => {
    const { q } = renderChat({ selected: TOPICS[0] });
    const more = q.getByRole("button", { name: "More" });
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    rtl.fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const menu = q.getByRole("menu", { name: "More actions" });
    const items = rtl.within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Edit topic",
      "Delete chat",
    ]);
    // The first item takes focus when the menu opens.
    expect(document.activeElement).toBe(items[0] as HTMLElement);
    rtl.fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1] as HTMLElement);
    rtl.fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0] as HTMLElement);
    rtl.fireEvent.keyDown(menu, { key: "Escape" });
    expect(q.queryByRole("menu", { name: "More actions" })).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  test("the phone header has one Chats button and no second back button", () => {
    const { q } = renderChat();
    expect(q.getAllByRole("button", { name: "Chats" })).toHaveLength(1);
    expect(
      q.queryByRole("button", { name: "Back to conversations" }),
    ).toBeNull();
  });

  test("the brain line is not truncated away, so the model, effort and source stay readable", () => {
    const { q } = renderChat();
    const meta = q.getByTestId("chat-model-meta");
    expect(meta.className).toContain("line-clamp-2");
    expect(meta.className).not.toContain("truncate");
  });

  test("a topic row is one line, and says when it expires in plain words in its tooltip", () => {
    const { q } = renderChat();
    const row = q.getByRole("button", { name: /^Tax question, / });
    expect(row.getAttribute("title")).toBe(
      "Tax question · yesterday · expires after 3 days idle",
    );
    expect(row.textContent).toBe("Tax questionyesterday");
    expect(
      q.getByRole("button", { name: /^Trip plan, / }).getAttribute("title"),
    ).toBe("Trip plan · 2 days ago · expires after 1 week idle");
  });

  test("the open chat's row shows its edit and delete buttons; the others show them on hover", () => {
    const { q } = renderChat({ selected: TOPICS[1] });
    const shown = q.getByRole("button", { name: "Edit Trip plan" });
    expect(shown.className).toMatch(/(^|\s)grid(\s|$)/);
    expect(shown.className).not.toContain("hidden");
    const other = q.getByRole("button", { name: "Edit Tax question" });
    expect(other.className).toContain("hidden");
    expect(other.className).toContain("group-hover:grid");
    expect(
      q
        .getByRole("button", { name: /^Trip plan, / })
        .getAttribute("aria-current"),
    ).toBe("page");
  });

  test("the phone's Chats screen is the bot list with the bot open, and one plain way back", () => {
    const { q } = renderChat({ initialChatsOpen: true });
    expect(q.getByRole("list", { name: "Bots" })).toBeTruthy();
    expect(q.getByRole("list", { name: "Chats with Boss" })).toBeTruthy();
    expect(q.queryByRole("button", { name: "All bots" })).toBeNull();
    const back = q.getByRole("button", { name: "Back to chat" });
    expect(back.textContent).toBe("‹ Back to chat");
    rtl.fireEvent.click(back);
    expect(q.queryByRole("button", { name: "Back to chat" })).toBeNull();
  });
});

describe("OB-61 in the app against the fake Hub", () => {
  const hubs: FakeHub[] = [];
  const clients: HubClient[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await Promise.all(hubs.splice(0).map((h) => h.stop()));
    // OB-81: the next test starts on a fresh entry, not on this test's pushed chat.
    window.history.replaceState(null, "", "/");
  });

  async function until<T>(
    check: () => T | undefined | null | false,
    label: string,
  ): Promise<T> {
    const deadline = Date.now() + 2000;
    for (;;) {
      const value = check();
      if (value !== undefined && value !== null && value !== false)
        return value;
      if (Date.now() > deadline)
        throw new Error(`timed out waiting for ${label}`);
      await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
    }
  }

  async function chatApp(initialEvents: NewEvent[], waitForMain = true) {
    const hub = await FakeHub.start({ bots: [boss], initialEvents });
    hubs.push(hub);
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 2000,
    });
    clients.push(client);
    client.botList = async () => ({ bots: [boss] });
    const view = rtl.render(
      <App client={client} initialTab="chats" initialBotId={boss.id} />,
    );
    const q = rtl.within(view.container);
    if (waitForMain) {
      await until(
        () => client.store.getState().conversations[main.id],
        "the main chat",
      );
    }
    await until(
      () => view.queryByRole("button", { name: /^Boss,/ }),
      "the bot column",
    );
    return { view, q, hub, client };
  }

  const events = (): NewEvent[] => [
    ...(f.events.slice(0, 17) as NewEvent[]),
    ...TOPICS.map(
      (conversation): NewEvent => ({
        type: "conversation.created",
        data: { conversation },
      }),
    ),
  ];

  const openChat = (q: ReturnType<typeof rtl.within>) =>
    q.queryByTestId("chat-conversation")?.textContent ?? undefined;

  test("picking a bot opens its main chat, not its newest topical chat", async () => {
    const { q, client } = await chatApp(events());
    await until(() => openChat(q) === main.title, "the main chat to open");
    // A topic is newer than the main chat, so "newest" would have picked it.
    expect(TOPICS[0]?.updatedAt).toBeGreaterThan(main.updatedAt);
    // Opening a topic and going back to the bot returns to the main chat.
    rtl.fireEvent.click(q.getByRole("button", { name: /^Tax question, / }));
    await until(
      () => openChat(q) === "Tax question",
      "the topical chat to open",
    );
    rtl.fireEvent.click(
      rtl
        .within(q.getByRole("list", { name: "Bots" }))
        .getByRole("button", { name: /^Boss,/ }),
    );
    await until(
      () => openChat(q) === main.title,
      "the main chat after picking the bot",
    );
    expect(
      Object.values(client.store.getState().conversations).some(
        (conversation) => conversation.kind === "main",
      ),
    ).toBe(true);
  });

  test("New topical chat creates a real, titled topic and opens it", async () => {
    const { q, hub } = await chatApp(events());
    rtl.fireEvent.click(q.getByRole("button", { name: "New topical chat" }));
    const form = q.getByRole("form", { name: "New topical chat" });
    rtl.fireEvent.change(
      rtl.within(form).getByRole("textbox", { name: "Title (optional)" }),
      { target: { value: "Dinner ideas" } },
    );
    await rtl.act(async () => {
      rtl.fireEvent.submit(form);
    });
    const call = await until(
      () => hub.received.find((c) => c.method === "conversation.createTopic"),
      "the create call",
    );
    expect(call.params).toMatchObject({
      botId: boss.id,
      title: "Dinner ideas",
      expiryDays: 7,
    });
    await until(() => openChat(q) === "Dinner ideas", "the new topic to open");
  });

  test("a first message with no main chat makes one, named after the bot, and the next goes there", async () => {
    const { q, client } = await chatApp(
      TOPICS.map(
        (conversation): NewEvent => ({
          type: "conversation.created",
          data: { conversation },
        }),
      ),
      false,
    );
    // The fixtures' main chat is absent here: all this user has is topics.
    await until(
      () => client.store.getState().conversations[TOPICS[0]?.id ?? ""],
      "the topic list",
    );
    const box = q.getByRole("textbox") as HTMLTextAreaElement;
    await rtl.act(async () => {
      rtl.fireEvent.change(box, { target: { value: "hello boss" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(box.closest("form") as HTMLFormElement);
    });
    await until(
      () => openChat(q) === boss.name,
      "the main chat to be made and opened",
    );
    expect(
      Object.values(client.store.getState().conversations).some(
        (conversation) =>
          conversation.kind === "main" && conversation.title === boss.name,
      ),
    ).toBe(true);
  });

  test("deleting the open topic asks first, deletes it, and opens the bot's main chat", async () => {
    const original = window.confirm;
    const asked: string[] = [];
    window.confirm = (message) => {
      asked.push(message ?? "");
      return true;
    };
    try {
      const { q, hub } = await chatApp(events());
      await until(() => openChat(q) === main.title, "the main chat to open");
      rtl.fireEvent.click(q.getByRole("button", { name: /^Tax question, / }));
      await until(
        () => openChat(q) === "Tax question",
        "the topical chat to open",
      );
      const list = q.getByRole("list", { name: "Chats with Boss" });
      const length = window.history.length;
      await rtl.act(async () => {
        rtl.fireEvent.click(
          rtl.within(list).getByRole("button", { name: "Delete Tax question" }),
        );
      });
      const call = await until(
        () => hub.received.find((c) => c.method === "conversation.delete"),
        "the delete call",
      );
      expect(call.params).toEqual({ conversationId: TOPICS[0]?.id });
      expect(asked).toEqual(["Delete this chat? This can't be undone."]);
      // OB-81: a deleted chat is a correction, not a move: its entry now names the bot's
      // main chat, and the dead chat adds no Back step. The app moves only once the Hub
      // answers the delete, which can land after the call is seen, so wait for it.
      await until(
        () => window.location.hash === `#chats&bot=${boss.id}`,
        "the entry to name the bot's main chat",
      );
      expect(window.history.length).toBe(length);
      // The open pane falls back to the bot's main chat, and the row is gone.
      await until(
        () => openChat(q) === main.title,
        "the main chat after the delete",
      );
      expect(
        q.queryByRole("button", { name: "Delete Tax question" }),
      ).toBeNull();
    } finally {
      window.confirm = original;
    }
  });
});

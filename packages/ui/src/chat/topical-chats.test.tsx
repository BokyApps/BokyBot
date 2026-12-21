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
  MessageId,
  RunId,
  TaskId,
} from "@bokybot/protocol";
import {
  FakeHub,
  fixtures as f,
  type NewEvent,
} from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { BotChatsRail } from "../bots/BotChats.tsx";
import { Composer } from "./Composer.tsx";
import { readDraft, writeDraft } from "./drafts.ts";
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

  test("+ New chat creates a topic in one click with a 7-day default expiry", async () => {
    const calls: { botId: string; input: unknown }[] = [];
    const { q } = renderChat({}, { created: calls });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "+ New chat" }));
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

  test("the More menu skips hidden items (display: none) on open and arrow-key navigation", () => {
    const { q } = renderChat({
      selected: TOPICS[0],
      onRestart: async () => ({ stopped: 0, cleared: 0 }),
    });
    const originalGetComputedStyle = window.getComputedStyle;
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      const style = originalGetComputedStyle(el, pseudo);
      if (
        typeof el.className === "string" &&
        el.className.includes("@md/chathead:hidden")
      ) {
        return new Proxy(style, {
          get(target, prop) {
            if (prop === "display") return "none";
            if (prop === "getPropertyValue") {
              return (name: string) =>
                name === "display" ? "none" : target.getPropertyValue(name);
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      return style;
    }) as typeof window.getComputedStyle;
    try {
      const more = q.getByRole("button", { name: "More" });
      rtl.fireEvent.click(more);
      const menu = q.getByRole("menu", { name: "More actions" });
      const editTopic = rtl
        .within(menu)
        .getByRole("menuitem", { name: "Edit topic" });
      const deleteChat = rtl
        .within(menu)
        .getByRole("menuitem", { name: "Delete chat" });
      // Hidden Restart item is skipped: initial focus lands on Edit topic.
      expect(document.activeElement).toBe(editTopic);
      rtl.fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(document.activeElement).toBe(deleteChat);
      rtl.fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(document.activeElement).toBe(editTopic);
    } finally {
      window.getComputedStyle = originalGetComputedStyle;
    }
  });

  test("the phone header has one Chats home-icon button and no second back button", () => {
    const { q } = renderChat();
    const chatsButtons = q.getAllByRole("button", { name: "Chats" });
    expect(chatsButtons).toHaveLength(1);
    const chatsBtn = chatsButtons[0];
    expect(chatsBtn?.textContent?.trim()).toBe("");
    expect(chatsBtn?.className).toContain("min-h-11");
    expect(chatsBtn?.className).toContain("min-w-11");
    const icon = chatsBtn?.querySelector(".icon-mask.icon-home");
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(chatsBtn?.querySelector("svg")).toBeNull();
    expect(
      q.queryByRole("button", { name: "Back to conversations" }),
    ).toBeNull();
  });

  test("the brain line truncates cleanly on narrow headers with a full tooltip and wraps up to 2 lines on wide headers", () => {
    const { q } = renderChat();
    const meta = q.getByTestId("chat-model-meta");
    expect(meta.className).toContain("truncate");
    expect(meta.className).toContain("@2xl/chathead:line-clamp-2");
    expect(meta.className).toContain("@2xl/chathead:whitespace-normal");
    expect(meta.getAttribute("title")).toBe(meta.textContent);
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

  test("topical chats display progress indicators next to their names matching avatar states", () => {
    const thinking = topic("cnv_topic0003", "Build check", T0 + 2 * DAY + 1000);
    const done = topic("cnv_topic0004", "Deploy fix", T0 + 2 * DAY + 2000);
    const failed = topic("cnv_topic0005", "Broken run", T0 + 2 * DAY + 3000);
    const review = topic("cnv_topic0006", "Needs ok", T0 + 2 * DAY + 4000);
    const idle = topic("cnv_topic0007", "Quiet chat", T0 + DAY);
    const { q } = renderChat({
      conversations: [main, thinking, done, failed, review, idle],
      selected: main,
      activity: {
        [thinking.id]: {
          run: { ...f.run, status: "running" },
          steps: [],
          streaming: false,
          asking: false,
          seen: false,
        },
        [done.id]: {
          run: { ...f.run, status: "succeeded" },
          steps: [],
          streaming: false,
          asking: false,
          seen: false,
        },
        [failed.id]: {
          run: { ...f.run, status: "failed" },
          steps: [],
          streaming: false,
          asking: false,
          seen: false,
        },
        [review.id]: {
          run: { ...f.run, status: "awaiting_approval" },
          steps: [],
          streaming: false,
          asking: false,
          seen: false,
        },
      },
    });

    const row = (prefix: string) =>
      q.getByRole("button", { name: new RegExp(`^${prefix}, `) });

    const thinkBtn = row("Build check");
    expect(thinkBtn.getAttribute("aria-label")).toContain("Thinking");
    expect(
      thinkBtn.querySelector('[data-topic-state="thinking"]')?.className,
    ).toContain("bg-ok");
    expect(
      thinkBtn.querySelector('[data-state-badge="thinking"]'),
    ).toBeTruthy();

    const doneBtn = row("Deploy fix");
    expect(doneBtn.getAttribute("aria-label")).toContain("Task done");
    expect(
      doneBtn.querySelector('[data-topic-state="done"]')?.className,
    ).toContain("bg-accent");
    expect(doneBtn.querySelector('[data-state-badge="done"]')).toBeTruthy();

    const errorBtn = row("Broken run");
    expect(errorBtn.getAttribute("aria-label")).toContain("Blocked");
    expect(
      errorBtn.querySelector('[data-topic-state="error"]')?.className,
    ).toContain("bg-danger");
    expect(errorBtn.querySelector('[data-state-badge="error"]')).toBeTruthy();

    const reviewBtn = row("Needs ok");
    expect(reviewBtn.getAttribute("aria-label")).toContain("Needs review");
    expect(
      reviewBtn.querySelector('[data-topic-state="review"]')?.className,
    ).toContain("bg-warning");
    expect(reviewBtn.querySelector('[data-state-badge="review"]')).toBeTruthy();

    const idleBtn = row("Quiet chat");
    expect(idleBtn.getAttribute("aria-label")).not.toContain("Idle");
    expect(
      idleBtn.querySelector('[data-topic-state="idle"]')?.className,
    ).toContain("bg-muted");
    expect(idleBtn.querySelector("[data-state-badge]")).toBeNull();
  });

  test("typing in one topical chat marks only that topic as listening, not its siblings", () => {
    const { q } = renderChat({ selected: TOPICS[0] });
    const box = q.getByRole("textbox", { name: "Message" });
    rtl.fireEvent.change(box, { target: { value: "typing here" } });
    const activeRow = q.getByRole("button", { name: /^Tax question, / });
    const siblingRow = q.getByRole("button", { name: /^Trip plan, / });
    expect(activeRow.getAttribute("aria-label")).toContain("Listening");
    expect(
      activeRow.querySelector('[data-state-badge="listening"]'),
    ).toBeTruthy();
    expect(siblingRow.getAttribute("aria-label")).not.toContain("Listening");
    expect(siblingRow.querySelector("[data-state-badge]")).toBeNull();
  });

  test("typing in a topical chat does not mark the bot's idle main row as listening", () => {
    const { q } = renderChat({ selected: TOPICS[0] });
    const box = q.getByRole("textbox", { name: "Message" });
    rtl.fireEvent.change(box, { target: { value: "typing in topic" } });
    const bossRow = rtl
      .within(q.getByRole("list", { name: "Bots" }))
      .getByRole("button", { name: /^Boss,/ });
    expect(bossRow.getAttribute("aria-label")).toContain("Idle");
    expect(bossRow.getAttribute("aria-label")).not.toContain("Listening");
  });

  test("BotChatsRail renders StateBadge for non-idle topics while keeping single-initial text", () => {
    const thinking = topic("cnv_topic0008", "Build check", T0 + 2 * DAY);
    const done = topic("cnv_topic0009", "Deploy fix", T0 + DAY);
    const idle = topic("cnv_topic0010", "Quiet chat", T0);
    const view = rtl.render(
      <BotChatsRail
        bot={boss}
        topics={[thinking, done, idle]}
        selectedId={undefined}
        onSelect={() => {}}
        stateOf={(id) =>
          id === thinking.id ? "thinking" : id === done.id ? "done" : "idle"
        }
        now={T0 + 3 * DAY}
      />,
    );
    const q = rtl.within(view.container);
    const thinkBtn = q.getByRole("button", { name: /^Build check, / });
    expect(thinkBtn.textContent).toBe("B");
    expect(
      thinkBtn.querySelector('[data-topic-state="thinking"]'),
    ).toBeTruthy();
    expect(
      thinkBtn.querySelector('[data-state-badge="thinking"]'),
    ).toBeTruthy();

    const doneBtn = q.getByRole("button", { name: /^Deploy fix, / });
    expect(doneBtn.textContent).toBe("D");
    expect(doneBtn.querySelector('[data-topic-state="done"]')).toBeTruthy();
    expect(doneBtn.querySelector('[data-state-badge="done"]')).toBeTruthy();

    const idleBtn = q.getByRole("button", { name: /^Quiet chat, / });
    expect(idleBtn.textContent).toBe("Q");
    expect(idleBtn.querySelector('[data-topic-state="idle"]')).toBeTruthy();
    expect(idleBtn.querySelector("[data-state-badge]")).toBeNull();
  });

  test("Composer changing draftKey without unmounting reloads the new key without overwriting it", () => {
    writeDraft("cnv_topic0002", "second chat draft", T0);
    const baseProps = {
      voice: undefined,
      enabled: true,
      onSend: async () => {},
      clock: () => T0,
      devices: [],
      onTyping: () => {},
      share: undefined,
      onShareApplied: () => {},
    };
    const view = rtl.render(
      <Composer {...baseProps} draftKey="cnv_topic0001" />,
    );
    const box = () =>
      rtl.within(view.container).getByRole("textbox", {
        name: "Message",
      }) as HTMLTextAreaElement;

    rtl.fireEvent.change(box(), { target: { value: "first chat draft" } });
    expect(readDraft("cnv_topic0001", T0)).toBe("first chat draft");

    view.rerender(<Composer {...baseProps} draftKey="cnv_topic0002" />);
    expect(box().value).toBe("second chat draft");
    expect(readDraft("cnv_topic0002", T0)).toBe("second chat draft");
    expect(readDraft("cnv_topic0001", T0)).toBe("first chat draft");
  });

  test("unsent drafts survive switching chats for 10 minutes, expire after 10 minutes, and clear on send", async () => {
    let now = T0 + 3 * DAY;
    const sent: string[] = [];
    const view = rtl.render(
      <ChatView
        conversations={[main, ...TOPICS]}
        selected={TOPICS[0]}
        messages={[]}
        bots={[boss]}
        activeBotId={boss.id}
        clock={() => now}
        onSelect={() => {}}
        onSelectBot={() => {}}
        onSend={async (text) => {
          sent.push(text);
        }}
      />,
    );
    const q = rtl.within(view.container);
    const box = () =>
      q.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;

    // Type into Topic 1, switch to Topic 2, then return within 10 minutes.
    rtl.fireEvent.change(box(), { target: { value: "draft for topic one" } });
    view.rerender(
      <ChatView
        conversations={[main, ...TOPICS]}
        selected={TOPICS[1]}
        messages={[]}
        bots={[boss]}
        activeBotId={boss.id}
        clock={() => now}
        onSelect={() => {}}
        onSelectBot={() => {}}
        onSend={async (text) => {
          sent.push(text);
        }}
      />,
    );
    expect(box().value).toBe("");
    rtl.fireEvent.change(box(), { target: { value: "draft for topic two" } });

    now += 5 * 60 * 1000;
    view.rerender(
      <ChatView
        conversations={[main, ...TOPICS]}
        selected={TOPICS[0]}
        messages={[]}
        bots={[boss]}
        activeBotId={boss.id}
        clock={() => now}
        onSelect={() => {}}
        onSelectBot={() => {}}
        onSend={async (text) => {
          sent.push(text);
        }}
      />,
    );
    expect(box().value).toBe("draft for topic one");

    // Sending clears the saved draft immediately.
    await rtl.act(async () => {
      rtl.fireEvent.submit(box().closest("form") as HTMLFormElement);
    });
    expect(sent).toEqual(["draft for topic one"]);
    expect(box().value).toBe("");

    // Switching away and back to Topic 1 does not bring back the sent draft.
    view.rerender(
      <ChatView
        conversations={[main, ...TOPICS]}
        selected={TOPICS[1]}
        messages={[]}
        bots={[boss]}
        activeBotId={boss.id}
        clock={() => now}
        onSelect={() => {}}
        onSelectBot={() => {}}
        onSend={async (text) => {
          sent.push(text);
        }}
      />,
    );
    expect(box().value).toBe("draft for topic two");

    // After 10 minutes pass, Topic 2's unsent draft expires.
    now += 10 * 60 * 1000;
    view.rerender(
      <ChatView
        conversations={[main, ...TOPICS]}
        selected={TOPICS[0]}
        messages={[]}
        bots={[boss]}
        activeBotId={boss.id}
        clock={() => now}
        onSelect={() => {}}
        onSelectBot={() => {}}
        onSend={async (text) => {
          sent.push(text);
        }}
      />,
    );
    expect(box().value).toBe("");
    view.rerender(
      <ChatView
        conversations={[main, ...TOPICS]}
        selected={TOPICS[1]}
        messages={[]}
        bots={[boss]}
        activeBotId={boss.id}
        clock={() => now}
        onSelect={() => {}}
        onSelectBot={() => {}}
        onSend={async (text) => {
          sent.push(text);
        }}
      />,
    );
    expect(box().value).toBe("");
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

  async function chatApp(
    initialEvents: NewEvent[],
    waitForMain = true,
    opts: {
      bots?: readonly Bot[];
      clock?: () => number;
      initialBotId?: Bot["id"] | null;
    } = {},
  ) {
    const appBots = opts.bots ?? [boss];
    const hub = await FakeHub.start({ bots: [...appBots], initialEvents });
    hubs.push(hub);
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 2000,
    });
    clients.push(client);
    client.botList = async () => ({ bots: [...appBots] });
    const botProp =
      opts.initialBotId === null
        ? {}
        : { initialBotId: opts.initialBotId ?? boss.id };
    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        {...botProp}
        {...(opts.clock ? { clock: opts.clock } : {})}
      />,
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

  test("clicking an already-expanded bot header while viewing a topical chat returns to its main chat", async () => {
    const { q, client } = await chatApp(events());
    await until(() => openChat(q) === main.title, "the main chat to open");
    // A topic is newer than the main chat.
    expect(TOPICS[0]?.updatedAt).toBeGreaterThan(main.updatedAt);
    // Opening a topic and clicking the already-expanded bot header returns to the main chat.
    rtl.fireEvent.click(q.getByRole("button", { name: /^Tax question, / }));
    await until(
      () => openChat(q) === "Tax question",
      "the topical chat to open",
    );
    const bossRow = rtl
      .within(q.getByRole("list", { name: "Bots" }))
      .getByRole("button", { name: /^Boss,/ });
    expect(bossRow.getAttribute("title")).toBe("Open main chat");
    rtl.fireEvent.click(bossRow);
    await until(
      () => openChat(q) === main.title,
      "the main chat after clicking the expanded bot header",
    );
    expect(
      Object.values(client.store.getState().conversations).some(
        (conversation) => conversation.kind === "main",
      ),
    ).toBe(true);
  });

  test("clicking a collapsed bot card opens its newest chat (topical or main) matching its preview, and clicking the expanded header switches back to main chat", async () => {
    const chuck: Bot = {
      ...boss,
      id: BotId.parse("bot_chuck00001"),
      name: "Chuck",
      primary: undefined,
    };
    const chuckMain: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_chuckmain1"),
      botId: chuck.id,
      title: "Chuck",
      kind: "main",
      expiryDays: undefined,
      createdAt: T0,
      updatedAt: T0 + 1_000,
    };
    const chuckTopic: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_chuckcmp01"),
      botId: chuck.id,
      title: "Comparison",
      kind: "topic",
      expiryDays: 7,
      createdAt: T0 + 2_000,
      updatedAt: T0 + 5_000,
    };
    const coderMain: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_codermain1"),
      botId: coder.id,
      title: "Coder",
      kind: "main",
      expiryDays: undefined,
      createdAt: T0,
      updatedAt: T0 + 9_000,
    };
    const coderOldTopic: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_coderold01"),
      botId: coder.id,
      title: "Old spike",
      kind: "topic",
      expiryDays: 7,
      createdAt: T0 + 1_000,
      updatedAt: T0 + 3_000,
    };
    // Background task conversation for Chuck with an even newer timestamp: must NOT be
    // opened when clicking Chuck's bot card (tasks live in Tasks, not the chat sidebar).
    const chuckTaskConv: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_chucktsk01"),
      botId: chuck.id,
      title: "Hidden background task",
      kind: "topic",
      expiryDays: 7,
      createdAt: T0 + 20_000,
      updatedAt: T0 + 20_000,
    };

    const { q } = await chatApp(
      [
        ...events(),
        { type: "conversation.created", data: { conversation: chuckMain } },
        {
          type: "message.created",
          data: {
            message: {
              ...f.answer,
              id: MessageId.parse("msg_chuckmain1"),
              conversationId: chuckMain.id,
              text: "Earlier main chat message from 7:09 PM",
              createdAt: T0 + 1_000,
            },
          },
        },
        { type: "conversation.created", data: { conversation: chuckTopic } },
        {
          type: "message.created",
          data: {
            message: {
              ...f.answer,
              id: MessageId.parse("msg_chuckcmp01"),
              conversationId: chuckTopic.id,
              text: "Got the code — I'll finish signing in.",
              createdAt: T0 + 5_000,
            },
          },
        },
        { type: "conversation.created", data: { conversation: coderMain } },
        {
          type: "message.created",
          data: {
            message: {
              ...f.answer,
              id: MessageId.parse("msg_codermain1"),
              conversationId: coderMain.id,
              text: "Latest update in Coder main chat",
              createdAt: T0 + 9_000,
            },
          },
        },
        { type: "conversation.created", data: { conversation: coderOldTopic } },
        {
          type: "message.created",
          data: {
            message: {
              ...f.answer,
              id: MessageId.parse("msg_coderold01"),
              conversationId: coderOldTopic.id,
              text: "Older spike notes",
              createdAt: T0 + 3_000,
            },
          },
        },
        { type: "conversation.created", data: { conversation: chuckTaskConv } },
        {
          type: "task.updated",
          data: {
            task: {
              id: TaskId.parse("tsk_chuck00001"),
              userId: f.boss.userId,
              title: "Hidden background task",
              prompt: "Run a background check",
              state: "working",
              conversationId: chuckTaskConv.id,
              sourceConversationId: chuckMain.id,
              botId: chuck.id,
              createdBy: { kind: "bot", botId: chuck.id },
              createdAt: T0 + 20_000,
              updatedAt: T0 + 20_000,
            },
          },
        },
      ],
      true,
      { bots: [boss, chuck, coder] },
    );

    const botsList = () => q.getByRole("list", { name: "Bots" });
    await until(() => openChat(q) === main.title, "Boss main chat open");

    // Chuck's collapsed card shows the preview from its newest non-task chat ("Comparison").
    const chuckRow = () =>
      rtl.within(botsList()).getByRole("button", { name: /^Chuck,/ });
    await until(
      () =>
        chuckRow().textContent?.includes(
          "Got the code — I'll finish signing in.",
        ) ?? false,
      "Chuck preview showing Comparison snippet",
    );

    // Clicking collapsed Chuck opens Comparison (matching its preview), NOT Chuck's main chat
    // and NOT its hidden background task conversation.
    rtl.fireEvent.click(chuckRow());
    await until(
      () => openChat(q) === "Comparison",
      "Chuck's latest topical chat to open",
    );
    expect(chuckRow().getAttribute("aria-expanded")).toBe("true");
    expect(chuckRow().getAttribute("title")).toContain("Open main chat");

    // Clicking the already-expanded Chuck header switches cleanly to Chuck's main chat.
    rtl.fireEvent.click(chuckRow());
    await until(
      () => openChat(q) === "Chuck",
      "Chuck's main chat after clicking expanded header",
    );

    // Clicking Chuck's header again while already on Main chat stays on Main chat
    // (does not jump back into Comparison).
    rtl.fireEvent.click(chuckRow());
    expect(openChat(q)).toBe("Chuck");

    // Clicking collapsed Coder whose newest activity is Main chat opens Coder's main chat
    // and matches its preview snippet.
    const coderRow = () =>
      rtl.within(botsList()).getByRole("button", { name: /^Coder,/ });
    expect(coderRow().textContent).toContain(
      "Latest update in Coder main chat",
    );
    rtl.fireEvent.click(coderRow());
    await until(
      () => openChat(q) === "Coder",
      "Coder's main chat to open as newest chat",
    );

    // Switching back to Chuck (now collapsed again) opens Comparison again.
    rtl.fireEvent.click(chuckRow());
    await until(
      () => openChat(q) === "Comparison",
      "Chuck's latest topical chat to reopen when collapsed",
    );
  });

  test("mobile root Chats list and Chats drawer open the latest chat on bot tap and switch to main chat on expanded header tap", async () => {
    const chuck: Bot = {
      ...boss,
      id: BotId.parse("bot_chuckmob01"),
      name: "Chuck",
      primary: undefined,
    };
    const chuckMain: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_mobchmain1"),
      botId: chuck.id,
      title: "Chuck",
      kind: "main",
      expiryDays: undefined,
      createdAt: T0,
      updatedAt: T0 + 1_000,
    };
    const chuckTopic: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_mobchcmp01"),
      botId: chuck.id,
      title: "Comparison",
      kind: "topic",
      expiryDays: 7,
      createdAt: T0 + 2_000,
      updatedAt: T0 + 5_000,
    };

    // Start on mobile root Chats list (no chat open yet: initialBotId = null).
    const { q } = await chatApp(
      [
        ...events(),
        { type: "conversation.created", data: { conversation: chuckMain } },
        { type: "conversation.created", data: { conversation: chuckTopic } },
        {
          type: "message.created",
          data: {
            message: {
              ...f.answer,
              id: MessageId.parse("msg_mobchcmp01"),
              conversationId: chuckTopic.id,
              text: "Got the code — I'll finish signing in.",
              createdAt: T0 + 5_000,
            },
          },
        },
      ],
      true,
      { bots: [boss, chuck], initialBotId: null },
    );

    const botsList = () => q.getByRole("list", { name: "Bots" });
    expect(openChat(q)).toBeUndefined();

    // 1. Tapping Chuck from the mobile root list opens its latest topical chat (Comparison).
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Chuck,/ }),
    );
    await until(
      () => openChat(q) === "Comparison",
      "Comparison opened from mobile root list",
    );

    // 2. Open mobile Chats drawer while viewing Comparison.
    rtl.fireEvent.click(q.getByRole("button", { name: "Chats" }));
    await until(
      () => q.queryByRole("button", { name: "Back to chat" }),
      "mobile Chats drawer open",
    );

    // Tapping the already-open Comparison row in the drawer closes the drawer cleanly.
    rtl.fireEvent.click(q.getByRole("button", { name: /^Comparison, / }));
    await until(
      () => q.queryByRole("button", { name: "Back to chat" }) === null,
      "drawer closed after tapping open topic",
    );
    expect(openChat(q)).toBe("Comparison");

    // 3. Re-open mobile Chats drawer and tap the already-expanded Chuck header -> opens Main chat.
    rtl.fireEvent.click(q.getByRole("button", { name: "Chats" }));
    await until(
      () => q.queryByRole("button", { name: "Back to chat" }),
      "mobile Chats drawer reopened",
    );
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Chuck,/ }),
    );
    await until(
      () =>
        openChat(q) === "Chuck" &&
        q.queryByRole("button", { name: "Back to chat" }) === null,
      "Chuck main chat opened and drawer closed",
    );

    // 4. Re-open mobile Chats drawer and tap collapsed Boss (whose newest chat is Tax question)
    //    -> closes drawer and opens Tax question.
    rtl.fireEvent.click(q.getByRole("button", { name: "Chats" }));
    await until(
      () => q.queryByRole("button", { name: "Back to chat" }),
      "mobile Chats drawer open from main chat",
    );
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
    );
    await until(
      () =>
        openChat(q) === "Tax question" &&
        q.queryByRole("button", { name: "Back to chat" }) === null,
      "Boss's latest topical chat opened from mobile drawer",
    );
  });

  test("New chat creates a topic in one click, opens it, and immediately enters edit/rename mode", async () => {
    const { q, hub } = await chatApp(events());
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "New chat" }));
    });
    const call = await until(
      () => hub.received.find((c) => c.method === "conversation.createTopic"),
      "the create call",
    );
    expect(call.params).toMatchObject({
      botId: boss.id,
      expiryDays: 7,
    });
    await until(() => openChat(q) === "New topic", "the new topic to open");
    const editForm = await until(
      () => q.queryByRole("form", { name: "Edit New topic" }),
      "the immediate rename form",
    );
    const titleInput = rtl
      .within(editForm)
      .getByRole("textbox", { name: "Title" }) as HTMLInputElement;
    expect(titleInput.value).toBe("New topic");
    expect(document.activeElement).toBe(titleInput);

    // Renaming and saving updates the newly created topic.
    rtl.fireEvent.change(titleInput, { target: { value: "Server upgrade" } });
    await rtl.act(async () => {
      rtl.fireEvent.submit(editForm);
    });
    const updateCall = await until(
      () => hub.received.find((c) => c.method === "conversation.update"),
      "the rename update call",
    );
    expect(updateCall.params).toMatchObject({
      title: "Server upgrade",
      expiryDays: 7,
    });
  });

  test("creating a new topical chat on desktop enters inline row edit mode and Escape keeps the default", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(min-width: 768px)",
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      const { q, hub } = await chatApp(events());
      await until(() => openChat(q) === main.title, "the main chat to open");
      await rtl.act(async () => {
        rtl.fireEvent.click(q.getByRole("button", { name: "+ New chat" }));
      });
      await until(() => openChat(q) === "New topic", "the new topic to open");
      const list = q.getByRole("list", { name: "Chats with Boss" });
      const editForm = await until(
        () => rtl.within(list).queryByRole("form", { name: "Edit New topic" }),
        "the inline row rename form on desktop",
      );
      const titleInput = rtl
        .within(editForm)
        .getByRole("textbox", { name: "Title" }) as HTMLInputElement;
      expect(document.activeElement).toBe(titleInput);
      // Dismissing with Escape leaves the default "New topic" and 1-week expiry untouched.
      rtl.fireEvent.keyDown(editForm, { key: "Escape" });
      expect(q.queryByRole("form", { name: "Edit New topic" })).toBeNull();
      expect(
        hub.received.find((c) => c.method === "conversation.update"),
      ).toBeUndefined();
      expect(openChat(q)).toBe("New topic");
    } finally {
      window.matchMedia = origMatchMedia;
    }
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

  test("in-flight topical chat keeps progress when switched away, turns done when finished, rolls up to collapsed bot, and clears once seen", async () => {
    const { q, hub } = await chatApp(events(), true, { bots: [boss, coder] });
    await until(() => openChat(q) === main.title, "the main chat to open");

    rtl.fireEvent.click(q.getByRole("button", { name: /^Tax question, / }));
    await until(
      () => openChat(q) === "Tax question",
      "the topical chat to open",
    );

    const activeRunId = RunId.parse("run_topic0001");
    const topicId = TOPICS[0]?.id as Conversation["id"];
    const runningRun = {
      ...f.run,
      id: activeRunId,
      conversationId: topicId,
      botId: boss.id,
      status: "running" as const,
      startedAt: Date.now(),
    };
    const { finishedAt: _finishedAt, ...inFlightRun } = runningRun;
    const callStep = {
      ...f.traceSteps[1],
      runId: activeRunId,
      conversationId: topicId,
    } as (typeof f.traceSteps)[number];

    await rtl.act(async () => {
      hub.emit({ type: "run.started", data: { run: inFlightRun } });
      hub.emit({ type: "trace.step", data: { step: callStep } });
    });

    await until(
      () =>
        q
          .getByRole("button", { name: /^Tax question, / })
          .querySelector('[data-state-badge="working"]'),
      "topic working badge while open",
    );

    // Switch back to Boss's main chat while the topical chat run is still working.
    const botsList = () => q.getByRole("list", { name: "Bots" });
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
    );
    await until(
      () => openChat(q) === main.title,
      "main chat open while topic runs",
    );
    expect(
      q
        .getByRole("button", { name: /^Tax question, / })
        .querySelector('[data-state-badge="working"]'),
    ).toBeTruthy();

    // Switch to Coder so Boss collapses: Boss's row rolls up the working topical chat.
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Coder,/ }),
    );
    await until(() => {
      const bossBtn = rtl
        .within(botsList())
        .getByRole("button", { name: /^Boss,/ });
      return (
        bossBtn.getAttribute("aria-label")?.includes("Working") &&
        bossBtn.querySelector('[data-state="working"]')
      );
    }, "collapsed Boss row showing working");

    // Return to Boss (opens its latest chat, Tax question), then click the expanded Boss
    // header to switch to Boss's main chat and finish the topical chat run while away.
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
    );
    await until(
      () => openChat(q) === "Tax question",
      "collapsed Boss opens newest topical chat",
    );
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
    );
    await until(() => openChat(q) === main.title, "back on Boss main chat");
    await rtl.act(async () => {
      hub.emit({
        type: "run.finished",
        data: {
          run: {
            ...inFlightRun,
            status: "succeeded",
            finishedAt: Date.now() + 1000,
          },
        },
      });
    });

    await until(() => {
      const topicBtn = q.getByRole("button", { name: /^Tax question, / });
      return (
        topicBtn.querySelector('[data-state-badge="done"]') &&
        topicBtn.querySelector('[data-topic-state="done"]')
      );
    }, "topic transitioning to done while away");

    // Collapse Boss again: Boss's row rolls up the finished topical chat as Task done.
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Coder,/ }),
    );
    await until(() => {
      const bossBtn = rtl
        .within(botsList())
        .getByRole("button", { name: /^Boss,/ });
      return (
        bossBtn.getAttribute("aria-label")?.includes("Task done") &&
        bossBtn.querySelector('[data-state="done"]')
      );
    }, "collapsed Boss row showing Task done");

    // Clicking collapsed Boss opens the finished topical chat directly; leaving it for
    // Boss's main chat clears the topic cleanly to idle once seen.
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
    );
    await until(() => openChat(q) === "Tax question", "finished topic opened");
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
    );
    await until(() => openChat(q) === main.title, "left finished topic");
    await until(() => {
      const topicBtn = q.getByRole("button", { name: /^Tax question, / });
      return (
        topicBtn.querySelector('[data-topic-state="idle"]') &&
        topicBtn.querySelector("[data-state-badge]") === null
      );
    }, "topic cleared to idle after being seen");
  });

  test("unsent drafts survive switching bots and topical chats for 10 minutes, clear on send or delete, and expire at 10 minutes", async () => {
    let now = Date.now();
    const { q, hub } = await chatApp(events(), true, {
      bots: [boss, coder],
      clock: () => now,
    });
    const box = () =>
      q.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    const botsList = () => q.getByRole("list", { name: "Bots" });

    await until(() => openChat(q) === main.title, "Boss main chat open");
    rtl.fireEvent.change(box(), { target: { value: "draft for boss main" } });

    // Switch to Coder (fresh bot chat without a conversation yet) and type.
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Coder,/ }),
    );
    await until(() => openChat(q) === "New chat", "Coder fresh chat open");
    expect(box().value).toBe("");
    rtl.fireEvent.change(box(), { target: { value: "draft for coder fresh" } });

    // Switch back to Boss (opens newest topic Tax question), then click the expanded Boss
    // header for Boss's main chat: Boss's main draft is restored.
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
    );
    await until(() => openChat(q) === "Tax question", "Boss newest topic open");
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
    );
    await until(() => openChat(q) === main.title, "Boss main chat restored");
    expect(box().value).toBe("draft for boss main");

    // Open a topical chat and type, switch to Coder, then return to Boss (reopens the topic).
    rtl.fireEvent.click(q.getByRole("button", { name: /^Tax question, / }));
    await until(() => openChat(q) === "Tax question", "topic chat open");
    expect(box().value).toBe("");
    rtl.fireEvent.change(box(), { target: { value: "draft for tax topic" } });

    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Coder,/ }),
    );
    await until(() => openChat(q) === "New chat", "back on Coder fresh chat");
    expect(box().value).toBe("draft for coder fresh");

    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
    );
    await until(() => openChat(q) === "Tax question", "topic chat restored");
    expect(box().value).toBe("draft for tax topic");

    // Sending on Boss's main chat clears its draft permanently.
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
    );
    await until(() => openChat(q) === main.title, "Boss main for send");
    await rtl.act(async () => {
      rtl.fireEvent.submit(box().closest("form") as HTMLFormElement);
    });
    await until(
      () => hub.received.some((c) => c.method === "chat.send"),
      "boss chat.send",
    );
    await until(() => box().value === "", "composer cleared on send");

    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Coder,/ }),
    );
    await until(() => openChat(q) === "New chat", "switch to Coder after send");
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
    );
    await until(
      () => openChat(q) === "Tax question" || openChat(q) === main.title,
      "return to Boss after send",
    );
    if (openChat(q) !== main.title) {
      rtl.fireEvent.click(
        rtl.within(botsList()).getByRole("button", { name: /^Boss,/ }),
      );
      await until(() => openChat(q) === main.title, "Boss main after send");
    }
    expect(box().value).toBe("");

    // Deleting a topical chat clears its saved draft.
    const topicId = TOPICS[0]?.id as Conversation["id"];
    expect(readDraft(topicId, now)).toBe("draft for tax topic");
    const originalConfirm = window.confirm;
    window.confirm = () => true;
    try {
      const list = q.getByRole("list", { name: "Chats with Boss" });
      await rtl.act(async () => {
        rtl.fireEvent.click(
          rtl.within(list).getByRole("button", { name: "Delete Tax question" }),
        );
      });
      await until(
        () => readDraft(topicId, now) === undefined,
        "deleted topic draft cleared",
      );
    } finally {
      window.confirm = originalConfirm;
    }

    // After 10 minutes pass, Coder's unsent draft expires.
    now += 10 * 60 * 1000;
    rtl.fireEvent.click(
      rtl.within(botsList()).getByRole("button", { name: /^Coder,/ }),
    );
    await until(() => openChat(q) === "New chat", "Coder after 10 minutes");
    expect(box().value).toBe("");
  });
});

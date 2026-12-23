import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  BotId,
  type Conversation,
  ConversationId,
  type ExternalAppId,
  type Task,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { phoneViewport } from "../../testing/phone.ts";
import { ChatView, type ChatViewProps } from "./index.ts";

withDom();

afterEach(() => {
  rtl.cleanup();
  window.localStorage.clear();
});

const DAY = 86_400_000;
const NOW = 1_760_000_000_000;

const coder: Bot = {
  ...f.boss,
  id: BotId.parse("bot_coder00001"),
  name: "Coder",
  primary: undefined,
};

const mainConv: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_main00001"),
  botId: f.boss.id,
  title: "Boss",
  kind: "main",
  expiryDays: undefined,
  updatedAt: NOW - 10 * 60_000,
};

const topicA: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_topic0001"),
  botId: f.boss.id,
  title: "Deploy checklist",
  kind: "topic",
  expiryDays: 7,
  updatedAt: NOW - 60_000,
};

const topicB: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_topic0002"),
  botId: f.boss.id,
  title: "Tax question",
  kind: "topic",
  expiryDays: 3,
  updatedAt: NOW - DAY,
};

const bridgeConv: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_bridge001"),
  botId: f.boss.id,
  title: "Hermes",
  kind: "topic",
  expiryDays: null,
  updatedAt: NOW - 2 * DAY,
  externalApp: {
    id: "ext_hermes01" as ExternalAppId,
    name: "Hermes",
    slug: "hermes",
  },
};

const linkedTask: Task = {
  ...f.taskWorking,
  botId: f.boss.id,
  title: "Investigate Tailscale routing",
};

const taskConv: Conversation = {
  ...f.conversation,
  id: linkedTask.conversationId,
  botId: f.boss.id,
  title: "Background task conversation",
  kind: "topic",
  updatedAt: NOW - 30_000,
};

function renderView(props: Partial<ChatViewProps> = {}) {
  const view = rtl.render(
    <ChatView
      conversations={[mainConv, topicA, topicB]}
      selected={mainConv}
      messages={[]}
      bots={[f.boss, coder]}
      activeBotId={f.boss.id}
      clock={() => NOW}
      onSelect={() => {}}
      onSelectBot={() => {}}
      onSend={async () => {}}
      onCreateTopic={async () => undefined}
      onUpdateTopic={async () => {}}
      onDeleteTopic={async () => {}}
      onRestart={async () => ({ stopped: 0, cleared: 0 })}
      {...props}
    />,
  );
  return { view, q: rtl.within(view.container) };
}

describe("bot-name header switcher dropdown", () => {
  test("first tap opens dropdown with Main chat, topics newest-first, and New chat action underneath", () => {
    const restore = phoneViewport();
    try {
      const { q } = renderView({ selected: mainConv });
      const header = rtl.within(q.getByRole("banner"));
      const trigger = header.getByTestId("bot-switcher-trigger");

      expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(header.queryByTestId("bot-switcher-menu")).toBeNull();

      rtl.fireEvent.click(trigger);

      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      const menu = header.getByTestId("bot-switcher-menu");
      expect(menu.getAttribute("role")).toBe("menu");
      expect(trigger.getAttribute("aria-controls")).toBe(menu.id);

      const menuScope = rtl.within(menu);
      expect(menuScope.getByTestId("bot-switcher-bot-name").textContent).toBe(
        f.boss.name,
      );
      const mainItem = menuScope.getByTestId("bot-switcher-main");
      expect(mainItem.getAttribute("aria-current")).toBe("page");
      expect(mainItem.textContent).toContain("Main chat");
      // Active item has checkmark icon (state not carried by color alone)
      expect(mainItem.querySelector("svg")).not.toBeNull();

      const topicItems = menuScope.getAllByTestId("bot-switcher-topic");
      expect(topicItems).toHaveLength(2);
      expect(topicItems[0]?.getAttribute("data-conversation-id")).toBe(
        topicA.id,
      );
      expect(topicItems[0]?.textContent).toContain("Deploy checklist");
      expect(topicItems[0]?.textContent).toContain("1 min ago");
      expect(topicItems[0]?.getAttribute("aria-current")).toBeNull();
      expect(topicItems[1]?.getAttribute("data-conversation-id")).toBe(
        topicB.id,
      );
      expect(topicItems[1]?.textContent).toContain("Tax question");
      expect(topicItems[1]?.textContent).toContain("yesterday");

      const newItem = menuScope.getByTestId("bot-switcher-new");
      expect(newItem.textContent).toContain("New chat");
      expect(newItem.className).toContain("min-h-11");

      // Logical CSS classes (RTL-safe) and 44px touch targets on mobile.
      expect(menu.className).not.toMatch(/\b(ml-|mr-|pl-|pr-|left-|right-)/);
      expect(trigger.className).toContain("min-h-11");
      expect(trigger.className).toContain("min-w-11");
      expect(mainItem.className).toContain("min-h-11");
    } finally {
      restore();
    }
  });

  test("clicking a topic in the dropdown selects it and closes the dropdown", () => {
    const restore = phoneViewport();
    try {
      const selectedIds: Array<string | undefined> = [];
      const { q } = renderView({
        selected: mainConv,
        onSelect: (id) => selectedIds.push(id),
      });
      const header = rtl.within(q.getByRole("banner"));
      rtl.fireEvent.click(header.getByTestId("bot-switcher-trigger"));

      const menuScope = rtl.within(header.getByTestId("bot-switcher-menu"));
      const topicRow = menuScope
        .getAllByTestId("bot-switcher-topic")
        .find((el) => el.getAttribute("data-conversation-id") === topicB.id);
      if (!topicRow) throw new Error("topic row missing");
      rtl.fireEvent.click(topicRow);

      expect(selectedIds).toEqual([topicB.id]);
      expect(header.queryByTestId("bot-switcher-menu")).toBeNull();
    } finally {
      restore();
    }
  });

  test("second tap on bot name while open from a topic immediately switches to Main chat and closes", () => {
    const restore = phoneViewport();
    try {
      const selectedIds: Array<string | undefined> = [];
      const { q } = renderView({
        selected: topicA,
        onSelect: (id) => selectedIds.push(id),
      });
      const header = rtl.within(q.getByRole("banner"));
      const trigger = header.getByTestId("bot-switcher-trigger");

      // First tap: opens dropdown, does not switch yet.
      rtl.fireEvent.pointerDown(trigger);
      rtl.fireEvent.click(trigger);
      const menu = header.getByTestId("bot-switcher-menu");
      expect(selectedIds).toEqual([]);

      // Active topic is marked current; Main chat is not current.
      const menuScope = rtl.within(menu);
      expect(
        menuScope.getByTestId("bot-switcher-main").getAttribute("aria-current"),
      ).toBeNull();
      const activeTopic = menuScope
        .getAllByTestId("bot-switcher-topic")
        .find((el) => el.getAttribute("data-conversation-id") === topicA.id);
      expect(activeTopic?.getAttribute("aria-current")).toBe("page");
      expect(activeTopic?.querySelector("svg")).not.toBeNull();

      // Second tap on bot name while open: jumps straight to Main chat and closes.
      rtl.fireEvent.pointerDown(trigger);
      rtl.fireEvent.click(trigger);
      expect(selectedIds).toEqual([mainConv.id]);
      expect(header.queryByTestId("bot-switcher-menu")).toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    } finally {
      restore();
    }
  });

  test("second tap from a topic when no main conversation exists yet calls onSelectBot to open Main draft", () => {
    const restore = phoneViewport();
    try {
      const selectedIds: Array<string | undefined> = [];
      const selectedBots: string[] = [];
      const { q } = renderView({
        conversations: [topicA],
        selected: topicA,
        onSelect: (id) => selectedIds.push(id),
        onSelectBot: (id) => selectedBots.push(id),
      });
      const header = rtl.within(q.getByRole("banner"));
      const trigger = header.getByTestId("bot-switcher-trigger");

      rtl.fireEvent.click(trigger);
      expect(header.getByTestId("bot-switcher-menu")).toBeTruthy();

      rtl.fireEvent.click(trigger);
      expect(selectedIds).toEqual([]);
      expect(selectedBots).toEqual([f.boss.id]);
      expect(header.queryByTestId("bot-switcher-menu")).toBeNull();
    } finally {
      restore();
    }
  });

  test("second tap on bot name from a task or bridge thread jumps straight to Main chat", () => {
    const restore = phoneViewport();
    try {
      const selectedIds: Array<string | undefined> = [];
      const { q, view } = renderView({
        conversations: [mainConv, taskConv],
        selected: taskConv,
        taskByConversation: { [taskConv.id]: linkedTask },
        onSelect: (id) => selectedIds.push(id),
      });
      const trigger = rtl
        .within(q.getByRole("banner"))
        .getByTestId("bot-switcher-trigger");
      rtl.fireEvent.click(trigger);
      rtl.fireEvent.click(trigger);
      expect(selectedIds).toEqual([mainConv.id]);
      view.unmount();

      const bridgeSelected: Array<string | undefined> = [];
      const bridgeView = renderView({
        conversations: [mainConv, bridgeConv],
        selected: bridgeConv,
        onSelect: (id) => bridgeSelected.push(id),
      });
      const bridgeTrigger = rtl
        .within(bridgeView.q.getByRole("banner"))
        .getByTestId("bot-switcher-trigger");
      rtl.fireEvent.click(bridgeTrigger);
      rtl.fireEvent.click(bridgeTrigger);
      expect(bridgeSelected).toEqual([mainConv.id]);
    } finally {
      restore();
    }
  });

  test("second tap on bot name while already in Main chat closes dropdown without navigating", () => {
    const restore = phoneViewport();
    try {
      const selectedIds: Array<string | undefined> = [];
      const selectedBots: string[] = [];
      const { q } = renderView({
        selected: mainConv,
        onSelect: (id) => selectedIds.push(id),
        onSelectBot: (id) => selectedBots.push(id),
      });
      const header = rtl.within(q.getByRole("banner"));
      const trigger = header.getByTestId("bot-switcher-trigger");

      rtl.fireEvent.pointerDown(trigger);
      rtl.fireEvent.click(trigger);
      expect(header.getByTestId("bot-switcher-menu")).toBeTruthy();

      rtl.fireEvent.pointerDown(trigger);
      rtl.fireEvent.click(trigger);
      expect(header.queryByTestId("bot-switcher-menu")).toBeNull();
      expect(selectedIds).toEqual([]);
      expect(selectedBots).toEqual([]);
    } finally {
      restore();
    }
  });

  test("clicking Main chat row inside the dropdown switches to Main chat and closes", () => {
    const restore = phoneViewport();
    try {
      const selectedIds: Array<string | undefined> = [];
      const { q } = renderView({
        selected: topicA,
        onSelect: (id) => selectedIds.push(id),
      });
      const header = rtl.within(q.getByRole("banner"));
      rtl.fireEvent.click(header.getByTestId("bot-switcher-trigger"));
      rtl.fireEvent.click(header.getByTestId("bot-switcher-main"));

      expect(selectedIds).toEqual([mainConv.id]);
      expect(header.queryByTestId("bot-switcher-menu")).toBeNull();
    } finally {
      restore();
    }
  });

  test("clicking New chat in the dropdown closes it and creates a new topical chat via existing flow", async () => {
    const restore = phoneViewport();
    try {
      const created: Array<{ botId: string; expiryDays: number | null }> = [];
      const { q } = renderView({
        selected: mainConv,
        onCreateTopic: async (botId, input) => {
          created.push({ botId, expiryDays: input.expiryDays });
          return undefined;
        },
      });
      const header = rtl.within(q.getByRole("banner"));
      rtl.fireEvent.click(header.getByTestId("bot-switcher-trigger"));

      await rtl.act(async () => {
        rtl.fireEvent.click(header.getByTestId("bot-switcher-new"));
      });

      expect(created).toEqual([{ botId: f.boss.id, expiryDays: 7 }]);
      expect(header.queryByTestId("bot-switcher-menu")).toBeNull();
    } finally {
      restore();
    }
  });

  test("pointerdown outside closes the dropdown cleanly", () => {
    const restore = phoneViewport();
    try {
      const { q } = renderView({ selected: topicA });
      const header = rtl.within(q.getByRole("banner"));
      rtl.fireEvent.click(header.getByTestId("bot-switcher-trigger"));
      expect(header.getByTestId("bot-switcher-menu")).toBeTruthy();

      rtl.fireEvent.pointerDown(document.body);
      expect(header.queryByTestId("bot-switcher-menu")).toBeNull();
    } finally {
      restore();
    }
  });

  test("Escape closes the dropdown, restores focus to trigger, and does not stop an active run", () => {
    const restore = phoneViewport();
    try {
      const stopped: string[] = [];
      const activeRun = { ...f.run, status: "running" as const };
      const { q } = renderView({
        selected: mainConv,
        activeRun,
        onStopRun: (runId) => stopped.push(runId),
      });
      const header = rtl.within(q.getByRole("banner"));
      const trigger = header.getByTestId("bot-switcher-trigger");

      rtl.fireEvent.click(trigger);
      expect(header.getByTestId("bot-switcher-menu")).toBeTruthy();

      rtl.fireEvent.keyDown(document, { key: "Escape" });

      expect(header.queryByTestId("bot-switcher-menu")).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(stopped).toEqual([]);
    } finally {
      restore();
    }
  });

  test("supports keyboard navigation with ArrowDown, ArrowUp, Home, End, and Tab", () => {
    const { q } = renderView({ selected: mainConv });
    const header = rtl.within(q.getByRole("banner"));
    const trigger = header.getByTestId("bot-switcher-trigger");

    trigger.focus();
    rtl.fireEvent.keyDown(trigger, { key: "ArrowDown" });

    const menu = header.getByTestId("bot-switcher-menu");
    const items = rtl.within(menu).getAllByRole("menuitem");
    expect(items).toHaveLength(4); // Main + 2 topics + New chat
    const [firstItem, secondItem, , lastItem] = items;
    if (!firstItem || !secondItem || !lastItem) {
      throw new Error("expected 4 switcher menu items");
    }
    expect(document.activeElement).toBe(firstItem);

    rtl.fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(secondItem);

    rtl.fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(lastItem);

    rtl.fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(firstItem);

    rtl.fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(lastItem);

    rtl.fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(firstItem);

    rtl.fireEvent.keyDown(menu, { key: "Tab" });
    expect(header.queryByTestId("bot-switcher-menu")).toBeNull();
  });

  test("shows clean empty-topics state when the bot has no topical chats yet", () => {
    const restore = phoneViewport();
    try {
      const { q } = renderView({
        conversations: [mainConv],
        selected: mainConv,
      });
      const header = rtl.within(q.getByRole("banner"));
      rtl.fireEvent.click(header.getByTestId("bot-switcher-trigger"));

      const menuScope = rtl.within(header.getByTestId("bot-switcher-menu"));
      expect(menuScope.getByTestId("bot-switcher-main")).toBeTruthy();
      expect(menuScope.getByTestId("bot-switcher-empty").textContent).toBe(
        "No topical chats yet.",
      );
      expect(menuScope.queryByTestId("bot-switcher-topic")).toBeNull();
      expect(menuScope.getByTestId("bot-switcher-new")).toBeTruthy();
    } finally {
      restore();
    }
  });

  test("renders scrollable topic list with overscroll containment, unread/activity cues, bridge badge, and XSS-safe titles", () => {
    const restore = phoneViewport();
    try {
      const hostileTitle = "<img src=x onerror=alert(1)>";
      const manyTopics: Conversation[] = Array.from({ length: 8 }, (_, i) => ({
        ...topicA,
        id: ConversationId.parse(`cnv_many0000${i}`),
        title: i === 0 ? hostileTitle : `Topic number ${i}`,
        updatedAt: NOW - (i + 1) * 60_000,
      }));
      const firstTopic = manyTopics[0];
      const secondTopic = manyTopics[1];
      if (!firstTopic || !secondTopic) throw new Error("topics missing");
      const { q } = renderView({
        conversations: [mainConv, bridgeConv, ...manyTopics],
        selected: mainConv,
        unread: {
          [secondTopic.id]: true,
        },
        activity: {
          [firstTopic.id]: {
            run: { ...f.run, status: "running" },
            steps: [],
            streaming: false,
            asking: false,
            seen: false,
          },
        },
      });
      const header = rtl.within(q.getByRole("banner"));
      rtl.fireEvent.click(header.getByTestId("bot-switcher-trigger"));

      const menu = header.getByTestId("bot-switcher-menu");
      const list = rtl.within(menu).getByTestId("bot-switcher-topics");
      expect(list.className).toContain("overflow-y-auto");
      expect(list.className).toContain("overscroll-contain");
      // New chat button sits outside the scrolling topic list so it stays reachable.
      const newBtn = rtl.within(menu).getByTestId("bot-switcher-new");
      expect(list.contains(newBtn)).toBe(false);

      // Hostile topic title is rendered strictly as text, never as HTML.
      expect(menu.querySelector("img")).toBeNull();
      expect(list.textContent).toContain(hostileTitle);

      // Unread dot + screen-reader label on unread topic.
      const unreadTopic = rtl
        .within(list)
        .getAllByTestId("bot-switcher-topic")
        .find(
          (el) => el.getAttribute("data-conversation-id") === secondTopic.id,
        );
      expect(unreadTopic?.getAttribute("aria-label")).toContain("unread");
      expect(
        unreadTopic?.querySelector('[data-testid="bot-switcher-unread"]'),
      ).not.toBeNull();

      // Active running state dot on working topic.
      const busyTopic = rtl
        .within(list)
        .getAllByTestId("bot-switcher-topic")
        .find(
          (el) => el.getAttribute("data-conversation-id") === firstTopic.id,
        );
      expect(
        busyTopic
          ?.querySelector("[data-switcher-state]")
          ?.getAttribute("data-switcher-state"),
      ).toBe("thinking");

      // External app bridge badge rendered on bridge topic.
      expect(
        rtl.within(list).getByTestId("external-app-badge").textContent,
      ).toContain("Bridge");
    } finally {
      restore();
    }
  });

  test("works cleanly on desktop viewport and closes mutually when More menu opens", () => {
    const { q } = renderView({ selected: topicA });
    const header = rtl.within(q.getByRole("banner"));
    const trigger = header.getByTestId("bot-switcher-trigger");

    rtl.fireEvent.click(trigger);
    expect(header.getByTestId("bot-switcher-menu")).toBeTruthy();

    // Opening the More menu closes the bot switcher dropdown.
    rtl.fireEvent.click(header.getByRole("button", { name: "More" }));
    expect(header.queryByTestId("bot-switcher-menu")).toBeNull();
  });

  test("shows crisp bot pixel avatar instead of visible name text on narrow mobile viewports, with accessible label and full name in dropdown", () => {
    const restore = phoneViewport();
    try {
      const terry: Bot = {
        ...f.boss,
        id: BotId.parse("bot_terry00001"),
        name: "Terry",
        avatar: "preset:coder",
        primary: undefined,
      };
      const terryMain: Conversation = {
        ...mainConv,
        id: ConversationId.parse("cnv_terrymain1"),
        botId: terry.id,
        title: "Terry",
      };
      const { q } = renderView({
        bots: [f.boss, terry],
        conversations: [terryMain],
        selected: terryMain,
        activeBotId: terry.id,
      });
      const header = rtl.within(q.getByRole("banner"));
      const trigger = header.getByTestId("bot-switcher-trigger");

      // Narrow mobile replaces visible bot name text with the bot's pixel-art avatar.
      const avatarWrap = rtl.within(trigger).getByTestId("bot-switcher-avatar");
      const sprite = avatarWrap.querySelector<HTMLElement>("[data-avatar]");
      expect(sprite).not.toBeNull();
      expect(sprite?.className).toContain("pixel-sprite");
      expect(sprite?.className).toContain("size-7");
      expect(sprite?.style.backgroundImage).toContain("data:image/svg+xml");
      expect(trigger.querySelector(".chat-header-title")).toBeNull();

      // Full bot name stays accessible to screen readers, tooltips, and heading queries.
      expect(trigger.getAttribute("aria-label")).toBe("Terry");
      expect(trigger.getAttribute("title")).toContain("Terry");
      expect(header.getByRole("heading", { level: 1 }).textContent).toBe(
        "Terry",
      );
      expect(header.getByTestId("chat-thread-badge").textContent).toBe("Main");

      // 44px touch target and no negative horizontal margin on the button itself.
      expect(trigger.className).toContain("min-h-11");
      expect(trigger.className).toContain("min-w-11");
      expect(trigger.className).not.toMatch(/\B-ms-/);
      expect(trigger.className).not.toMatch(/\b(ml-|mr-|pl-|pr-|left-|right-)/);

      // Opening the dropdown reveals the full bot name cleanly at the top.
      rtl.fireEvent.click(trigger);
      const menu = header.getByTestId("bot-switcher-menu");
      expect(
        rtl.within(menu).getByTestId("bot-switcher-bot-name").textContent,
      ).toBe("Terry");
    } finally {
      restore();
    }
  });

  test("falls back cleanly to the default pixel-art avatar on mobile when a bot has no avatar configured", () => {
    const restore = phoneViewport();
    try {
      const noAvatarBot: Bot = {
        ...f.boss,
        id: BotId.parse("bot_noavt00001"),
        name: "Terry",
        avatar: "",
        primary: undefined,
      };
      const conv: Conversation = {
        ...mainConv,
        id: ConversationId.parse("cnv_noavt00001"),
        botId: noAvatarBot.id,
        title: "Terry",
      };
      const { q } = renderView({
        bots: [noAvatarBot],
        conversations: [conv],
        selected: conv,
        activeBotId: noAvatarBot.id,
      });
      const header = rtl.within(q.getByRole("banner"));
      const trigger = header.getByTestId("bot-switcher-trigger");
      const sprite = trigger.querySelector<HTMLElement>(
        '[data-testid="bot-switcher-avatar"] [data-avatar]',
      );
      expect(sprite).not.toBeNull();
      expect(sprite?.className).toContain("pixel-sprite");
      expect(sprite?.style.backgroundImage).toContain("data:image/svg+xml");
      expect(trigger.querySelector("img")).toBeNull();
      expect(trigger.getAttribute("aria-label")).toBe("Terry");
    } finally {
      restore();
    }
  });

  test("desktop viewport displays the full bot name cleanly without negative-margin button clipping or topic squeeze", () => {
    const longTopic: Conversation = {
      ...topicA,
      title:
        "Investigate Tailscale subnet routing & WireGuard MTU drops across Hilda and Devbox nodes",
    };
    const { q } = renderView({
      conversations: [mainConv, longTopic],
      selected: longTopic,
    });
    const header = rtl.within(q.getByRole("banner"));
    const heading = header.getByRole("heading", { level: 1 });
    const trigger = header.getByTestId("bot-switcher-trigger");

    // Wide desktop keeps the visible bot name and omits the mobile avatar trigger.
    expect(header.queryByTestId("bot-switcher-avatar")).toBeNull();
    const titleSpan = trigger.querySelector(".chat-header-title");
    expect(titleSpan?.textContent).toBe(f.boss.name);

    // Negative start offset lives on <h1> (flex container), never on <button> with max-w-full,
    // preventing Chromium from clipping short names like "Terry" to "Te...".
    expect(trigger.className).not.toMatch(/\B-ms-/);
    expect(heading.className).toContain("-ms-1.5");
    expect(heading.className).toContain("flex");
    // On desktop named threads, <h1> resists shrinking against long topic titles.
    expect(heading.className).toContain("shrink-0");
  });

  test("renders plain heading with no switcher button when bot metadata is unavailable", () => {
    const restore = phoneViewport();
    try {
      const { q } = renderView({
        bots: [],
        activeBotId: undefined,
        selected: topicA,
      });
      const header = rtl.within(q.getByRole("banner"));
      expect(header.queryByTestId("bot-switcher-trigger")).toBeNull();
      expect(header.getByRole("heading", { level: 1 }).textContent).toBe(
        topicA.title,
      );
    } finally {
      restore();
    }
  });
});

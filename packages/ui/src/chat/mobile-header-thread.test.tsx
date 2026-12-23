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
import {
  AndroidBridgeProvider,
  type AndroidNative,
  detectAndroidBridge,
} from "../android/android-bridge.ts";
import { resolveChatThread } from "./header-parts.tsx";
import { ChatView, type ChatViewProps } from "./index.ts";

withDom();

afterEach(() => {
  rtl.cleanup();
  window.localStorage.clear();
});

const coder: Bot = {
  ...f.boss,
  id: BotId.parse("bot_coder00001"),
  name: "Coder",
  primary: undefined,
};

const mainConv: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_main00001"),
  title: "Boss",
  kind: "main",
  expiryDays: undefined,
};

const topicConv: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_topic0001"),
  title: "Mobile chat header indicator",
  kind: "topic",
  expiryDays: 7,
};

const legacyTopicConv: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_legacy001"),
  title: "Legacy topical thread",
  kind: undefined,
  expiryDays: 7,
};

const bridgeConv: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_bridge001"),
  title: "Hermes",
  kind: "topic",
  expiryDays: null,
  externalApp: {
    id: "ext_hermes01" as ExternalAppId,
    name: "Hermes",
    slug: "hermes",
  },
};

const groupConv: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_group0001"),
  title: "Release sync",
  kind: "topic",
  participantBotIds: [f.boss.id, coder.id],
};

const linkedTask: Task = {
  ...f.taskWorking,
  botId: f.boss.id,
  title: "Investigate Tailscale routing on staging",
};

const taskConv: Conversation = {
  ...f.conversation,
  id: linkedTask.conversationId,
  title: "Background task conversation",
  kind: "topic",
};

function renderView(props: Partial<ChatViewProps> = {}) {
  const view = rtl.render(
    <ChatView
      conversations={[mainConv, topicConv, legacyTopicConv, bridgeConv]}
      selected={mainConv}
      messages={[]}
      bots={[f.boss, coder]}
      activeBotId={f.boss.id}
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

describe("resolveChatThread", () => {
  test("classifies draft, main, topic, legacy topic, bridge, task, and group threads", () => {
    expect(resolveChatThread(undefined)).toEqual({
      kind: "main",
      label: "Main",
      tooltip: "Main chat with this bot",
      title: undefined,
    });

    expect(resolveChatThread(mainConv)).toEqual({
      kind: "main",
      label: "Main",
      tooltip: "Main chat with this bot",
      title: undefined,
    });

    expect(resolveChatThread(topicConv)).toEqual({
      kind: "topic",
      label: "Topic",
      tooltip: "Topic chat: Mobile chat header indicator",
      title: "Mobile chat header indicator",
    });

    expect(resolveChatThread(legacyTopicConv)).toEqual({
      kind: "topic",
      label: "Topic",
      tooltip: "Topic chat: Legacy topical thread",
      title: "Legacy topical thread",
    });

    expect(resolveChatThread(bridgeConv)).toEqual({
      kind: "bridge",
      label: "Bridge",
      tooltip: "External bot app thread: Hermes",
      title: "Hermes",
    });

    expect(resolveChatThread(taskConv, { [taskConv.id]: linkedTask })).toEqual({
      kind: "task",
      label: "Task",
      tooltip: "Task thread: Investigate Tailscale routing on staging",
      title: "Investigate Tailscale routing on staging",
    });

    expect(
      resolveChatThread(taskConv, {
        [taskConv.id]: { ...linkedTask, title: "   " },
      }),
    ).toEqual({
      kind: "task",
      label: "Task",
      tooltip: "Task thread: Background task conversation",
      title: "Background task conversation",
    });

    expect(resolveChatThread(groupConv)).toEqual({
      kind: "group",
      label: "Group",
      tooltip: "Group chat: Release sync",
      title: "Release sync",
    });

    expect(resolveChatThread({ ...topicConv, title: "" })).toEqual({
      kind: "topic",
      label: "Topic",
      tooltip: "Topic chat: Untitled conversation",
      title: "Untitled conversation",
    });
  });
});

describe("mobile chat header thread indicator", () => {
  test("shows a compact Main pill next to the bot name on mobile without an extra row", () => {
    const restore = phoneViewport();
    try {
      const { q } = renderView({ selected: mainConv });
      const header = rtl.within(q.getByRole("banner"));

      expect(header.getByRole("heading", { level: 1 }).textContent).toBe(
        "Boss",
      );
      expect(header.getByTestId("bot-switcher-avatar")).toBeTruthy();
      const badge = header.getByTestId("chat-thread-badge");
      expect(badge.textContent).toBe("Main");
      expect(badge.getAttribute("data-thread-kind")).toBe("main");
      expect(badge.className).toContain("shrink-0");
      expect(badge.className).toContain("md:hidden");
      expect(header.queryByTestId("chat-thread-bar")).toBeNull();
      expect(header.getAllByTestId("chat-conversation")).toHaveLength(1);
      expect(header.getByTestId("chat-conversation").textContent).toBe("Boss");

      // Header buttons preserve full 44px touch targets.
      for (const btn of header.getAllByRole("button")) {
        expect(btn.className).toContain("min-h-11");
        expect(btn.className).toContain("min-w-11");
      }
    } finally {
      restore();
    }
  });

  test("shows Main indicator for a fresh bot draft before its first message", () => {
    const restore = phoneViewport();
    try {
      const { q } = renderView({
        conversations: [],
        selected: undefined,
        starting: coder,
        activeBotId: coder.id,
      });
      const header = rtl.within(q.getByRole("banner"));

      expect(header.getByRole("heading", { level: 1 }).textContent).toBe(
        "Coder",
      );
      const badge = header.getByTestId("chat-thread-badge");
      expect(badge.textContent).toBe("Main");
      expect(badge.getAttribute("data-thread-kind")).toBe("main");
      expect(header.queryByTestId("chat-thread-bar")).toBeNull();
      expect(header.getByTestId("chat-conversation").textContent).toBe(
        "New chat",
      );
    } finally {
      restore();
    }
  });

  test("shows a full-width Topic bar on mobile with icon, label, truncation, tooltip, and RTL-safe dir=auto", () => {
    const restore = phoneViewport();
    try {
      const longTitle =
        "Investigate Tailscale subnet routing & WireGuard MTU drops across Hilda and Devbox nodes";
      const longTopic: Conversation = { ...topicConv, title: longTitle };
      const { q } = renderView({
        conversations: [mainConv, longTopic],
        selected: longTopic,
      });
      const header = rtl.within(q.getByRole("banner"));

      const heading = header.getByRole("heading", { level: 1 });
      expect(heading.textContent).toBe("Boss");
      expect(heading.getAttribute("dir")).toBe("auto");

      const bar = header.getByTestId("chat-thread-bar");
      expect(bar.getAttribute("data-thread-kind")).toBe("topic");
      expect(bar.className).toContain("md:hidden");
      expect(bar.className).not.toMatch(/\b(ml-|mr-|pl-|pr-|left-|right-)/);

      const barScope = rtl.within(bar);
      const badge = barScope.getByTestId("chat-thread-badge");
      expect(badge.textContent).toBe("Topic");
      expect(badge.querySelector("svg")).not.toBeNull();
      expect(badge.querySelector("svg")?.getAttribute("aria-hidden")).toBe(
        "true",
      );

      const titleEl = barScope.getByTestId("chat-conversation");
      expect(titleEl.textContent).toBe(longTitle);
      expect(titleEl.getAttribute("title")).toBe(longTitle);
      expect(titleEl.getAttribute("dir")).toBe("auto");
      expect(titleEl.className).toContain("truncate");
      expect(titleEl.className).toContain("min-w-0");
      expect(header.getAllByTestId("chat-conversation")).toHaveLength(1);
    } finally {
      restore();
    }
  });

  test("treats legacy conversations with omitted kind as Topic threads on mobile", () => {
    const restore = phoneViewport();
    try {
      const { q } = renderView({ selected: legacyTopicConv });
      const header = rtl.within(q.getByRole("banner"));
      const bar = header.getByTestId("chat-thread-bar");
      expect(bar.getAttribute("data-thread-kind")).toBe("topic");
      expect(rtl.within(bar).getByTestId("chat-thread-badge").textContent).toBe(
        "Topic",
      );
      expect(rtl.within(bar).getByTestId("chat-conversation").textContent).toBe(
        "Legacy topical thread",
      );
    } finally {
      restore();
    }
  });

  test("shows a single ExternalAppBadge and title inside the mobile thread bar for Bridge threads", () => {
    const restore = phoneViewport();
    try {
      const { q } = renderView({ selected: bridgeConv });
      const header = rtl.within(q.getByRole("banner"));
      const bar = header.getByTestId("chat-thread-bar");
      expect(bar.getAttribute("data-thread-kind")).toBe("bridge");
      expect(header.getAllByTestId("external-app-badge")).toHaveLength(1);
      expect(
        rtl.within(bar).getByTestId("external-app-badge").textContent,
      ).toContain("Bridge");
      expect(rtl.within(bar).getByTestId("chat-conversation").textContent).toBe(
        "Hermes",
      );
      expect(header.queryByTestId("chat-thread-badge")).toBeNull();
    } finally {
      restore();
    }
  });

  test("shows Task and Group badges with their titles inside the mobile thread bar", () => {
    const restore = phoneViewport();
    try {
      const taskView = renderView({
        conversations: [mainConv, taskConv],
        selected: taskConv,
        taskByConversation: { [taskConv.id]: linkedTask },
      });
      const taskHeader = rtl.within(taskView.q.getByRole("banner"));
      const taskBar = taskHeader.getByTestId("chat-thread-bar");
      expect(taskBar.getAttribute("data-thread-kind")).toBe("task");
      expect(
        rtl.within(taskBar).getByTestId("chat-thread-badge").textContent,
      ).toBe("Task");
      expect(
        rtl.within(taskBar).getByTestId("chat-conversation").textContent,
      ).toBe(linkedTask.title);
      taskView.view.unmount();

      const groupView = renderView({
        conversations: [mainConv, groupConv],
        selected: groupConv,
      });
      const groupHeader = rtl.within(groupView.q.getByRole("banner"));
      const groupBar = groupHeader.getByTestId("chat-thread-bar");
      expect(groupBar.getAttribute("data-thread-kind")).toBe("group");
      expect(
        rtl.within(groupBar).getByTestId("chat-thread-badge").textContent,
      ).toBe("Group");
      expect(
        rtl.within(groupBar).getByTestId("chat-conversation").textContent,
      ).toBe("Release sync");
    } finally {
      restore();
    }
  });

  test("falls back cleanly without repeating the title when bot metadata is unavailable", () => {
    const restore = phoneViewport();
    try {
      const { q } = renderView({
        bots: [],
        activeBotId: undefined,
        selected: topicConv,
      });
      const header = rtl.within(q.getByRole("banner"));
      expect(header.getByRole("heading", { level: 1 }).textContent).toBe(
        topicConv.title,
      );
      expect(header.getByTestId("chat-thread-badge").textContent).toBe("Topic");
      expect(header.queryByTestId("chat-thread-bar")).toBeNull();
      expect(header.getAllByTestId("chat-conversation")).toHaveLength(1);
    } finally {
      restore();
    }
  });

  test("updates cleanly when switching between Main chat and a Topic on mobile", () => {
    const restore = phoneViewport();
    try {
      const { view, q } = renderView({ selected: mainConv });
      expect(q.getByTestId("chat-thread-badge").textContent).toBe("Main");
      expect(q.queryByTestId("chat-thread-bar")).toBeNull();

      view.rerender(
        <ChatView
          conversations={[mainConv, topicConv]}
          selected={topicConv}
          messages={[]}
          bots={[f.boss, coder]}
          activeBotId={f.boss.id}
          onSelect={() => {}}
          onSelectBot={() => {}}
          onSend={async () => {}}
          onCreateTopic={async () => undefined}
          onUpdateTopic={async () => {}}
          onDeleteTopic={async () => {}}
          onRestart={async () => ({ stopped: 0, cleared: 0 })}
        />,
      );
      expect(q.getByTestId("chat-thread-bar")).toBeTruthy();
      expect(q.getByTestId("chat-thread-badge").textContent).toBe("Topic");
      expect(q.getByTestId("chat-conversation").textContent).toBe(
        "Mobile chat header indicator",
      );

      view.rerender(
        <ChatView
          conversations={[mainConv, topicConv]}
          selected={mainConv}
          messages={[]}
          bots={[f.boss, coder]}
          activeBotId={f.boss.id}
          onSelect={() => {}}
          onSelectBot={() => {}}
          onSend={async () => {}}
          onCreateTopic={async () => undefined}
          onUpdateTopic={async () => {}}
          onDeleteTopic={async () => {}}
          onRestart={async () => ({ stopped: 0, cleared: 0 })}
        />,
      );
      expect(q.queryByTestId("chat-thread-bar")).toBeNull();
      expect(q.getByTestId("chat-thread-badge").textContent).toBe("Main");
    } finally {
      restore();
    }
  });

  test("works inside the Android WebView bridge alongside the More overflow menu", () => {
    const restore = phoneViewport();
    try {
      const native: AndroidNative = {
        postMessage() {},
        onmessage: null,
      };
      const bridge = detectAndroidBridge({ BokyAndroid: native });
      if (!bridge) throw new Error("bridge missing");
      native.onmessage?.({
        data: JSON.stringify({
          type: "hello",
          version: 1,
          features: ["widget"],
        }),
      });
      const view = rtl.render(
        <AndroidBridgeProvider value={bridge}>
          <ChatView
            conversations={[mainConv, topicConv]}
            selected={topicConv}
            messages={[]}
            bots={[f.boss]}
            activeBotId={f.boss.id}
            onSelect={() => {}}
            onSend={async () => {}}
            onUpdateTopic={async () => {}}
            onDeleteTopic={async () => {}}
          />
        </AndroidBridgeProvider>,
      );
      const header = rtl.within(rtl.within(view.container).getByRole("banner"));
      expect(header.getByTestId("chat-thread-bar")).toBeTruthy();
      expect(header.getByTestId("chat-conversation").textContent).toBe(
        "Mobile chat header indicator",
      );
      expect(header.getByRole("button", { name: "More" })).toBeTruthy();
    } finally {
      restore();
    }
  });

  test("desktop viewport keeps the original inline header layout with no mobile thread bar", () => {
    const mainView = renderView({ selected: mainConv });
    const mainHeader = rtl.within(mainView.q.getByRole("banner"));
    expect(mainHeader.queryByTestId("chat-thread-badge")).toBeNull();
    expect(mainHeader.queryByTestId("chat-thread-bar")).toBeNull();
    expect(mainHeader.getByRole("heading", { level: 1 }).textContent).toBe(
      "Boss",
    );
    expect(mainHeader.queryByTestId("bot-switcher-avatar")).toBeNull();
    mainView.view.unmount();

    const topicView = renderView({ selected: topicConv });
    const topicHeader = rtl.within(topicView.q.getByRole("banner"));
    expect(topicHeader.queryByTestId("chat-thread-bar")).toBeNull();
    expect(topicHeader.queryByTestId("chat-thread-badge")).toBeNull();
    const conv = topicHeader.getByTestId("chat-conversation");
    expect(conv.textContent).toBe("Mobile chat header indicator");
    expect(conv.getAttribute("title")).toBe("Mobile chat header indicator");
  });
});

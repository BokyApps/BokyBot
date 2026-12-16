/**
 * OB-81 (Sarel 2026-11-14): "the back button should send you to whatever the previous state
 * was. Right now it backs out of the entire bokybot. Eg if I go to Boss chat, then go to
 * Researcher, and tap back in android navigation, it should go back to Boss."
 *
 * Through the real `App` and the real address bar of a happy-dom window: a bot switch, a chat
 * pick, Settings, the chats drawer, an image and the chat menu each add one entry, Back and
 * Forward walk them, a refresh keeps its place, and a redirect adds nothing. The controller's
 * own unit tests are in `nav-history.test.tsx`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createStore,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  BotId,
  type Conversation,
  ConversationId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { phoneViewport } from "../../testing/phone.ts";
import { App } from "../App.tsx";
import { SettingsPage } from "../settings/SettingsPage.tsx";
import type { Tab } from "./tabs.ts";

withDom();

// OB-81: each test starts on a fresh entry, not on the one the last test left.
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  window.history.replaceState(null, "", "/");
});

const researcher: Bot = {
  ...f.boss,
  id: BotId.parse("bot_research1"),
  name: "Researcher",
  avatar: "preset:research",
};
const researchChat: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_research1"),
  botId: researcher.id,
  title: "Research notes",
};
const topic: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_topic0001"),
  title: "Tax question",
  kind: "topic",
  expiryDays: 7,
};
const withImage = { ...f.answer, attachments: [f.attachment] };

/** The real store and selectors; the socket is absent, so nothing moves on its own. */
function client(): HubClient {
  const state: HubState = {
    ...initialState,
    conversations: {
      [f.conversation.id]: f.conversation,
      [researchChat.id]: researchChat,
      [topic.id]: topic,
    },
    messages: {
      [f.conversation.id]: {
        all: [f.userMessage, withImage],
        final: [withImage],
      },
      [researchChat.id]: { all: [], final: [] },
      [topic.id]: { all: [], final: [] },
    },
  };
  return {
    store: createStore(state),
    connection: {
      state: "live",
      attempt: 0,
      retryAt: undefined,
      error: undefined,
      user: f.owner,
      headSeq: 1,
    },
    subscribeConnection: () => () => {},
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),
    chatSend: async () => ({
      conversationId: f.conversation.id,
      messageId: f.userMessage.id,
      runId: f.run.id,
    }),
    request: async (method: string) => {
      if (method === "wiki.list")
        return {
          pages: [
            {
              slug: "car",
              title: "Car",
              summary: "The blue wagon",
              updated: "2026-11-10",
            },
          ],
        };
      if (method === "wiki.read")
        return {
          page: {
            slug: "car",
            title: "Car",
            summary: "The blue wagon",
            updated: "2026-11-10",
            body: "The blue wagon needs a service.",
            sources: [],
          },
          revision: `sha256:${"a".repeat(64)}`,
        };
      if (method === "wiki.pending") return { writes: [] };
      if (method === "usage.subscriptions") return { subscriptions: [] };
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as HubClient;
}

function settingsPage() {
  return (
    <SettingsPage
      sections={{
        bots: <p>the bots panel</p>,
        brains: <p>the brains panel</p>,
      }}
    />
  );
}

/** The app with Boss's main chat open, the way a phone or desktop first shows it. */
function app(
  options: {
    hash?: string;
    initialTab?: Tab;
    conversationId?: Conversation["id"];
    initialBotId?: Bot["id"];
    seed?: boolean;
  } = {},
) {
  if (options.seed !== false && options.hash !== undefined)
    window.history.replaceState(null, "", `/${options.hash}`);
  return rtl.render(
    <App
      client={client()}
      initialTab={options.initialTab ?? "chats"}
      {...(options.conversationId === undefined
        ? {}
        : { initialConversationId: options.conversationId })}
      {...(options.initialBotId === undefined
        ? {}
        : { initialBotId: options.initialBotId })}
      initialBots={[f.boss, researcher]}
      settings={settingsPage()}
    />,
  );
}

type View = ReturnType<typeof rtl.render>;

/** The open chat's title: the pane's own hidden line, as a screen reader hears it. */
const openChat = (view: View) =>
  view.container.querySelector('[data-testid="chat-conversation"]')
    ?.textContent ?? undefined;

/** What a person does with the device's Back button, and what the app draws. */
async function back() {
  await rtl.act(async () => {
    window.history.back();
  });
}

async function forward() {
  await rtl.act(async () => {
    window.history.forward();
  });
}

describe("Back goes to the previous screen (OB-81)", () => {
  test("Boss chat → Researcher chat → Back → Boss chat, and Forward goes back to Researcher", async () => {
    const view = app({ conversationId: f.conversation.id });
    expect(openChat(view)).toBe(f.conversation.title);

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: /^Researcher,/ }));
    });
    expect(openChat(view)).toBe(researchChat.title);
    expect(window.location.hash).toBe(`#chats&bot=${researcher.id}`);

    await back();
    expect(openChat(view)).toBe(f.conversation.title);
    expect(window.location.hash).toBe(
      `#chats&conversation=${f.conversation.id}`,
    );
    expect(window.history.state).toMatchObject({
      conversationId: f.conversation.id,
      index: 0,
    });

    await forward();
    expect(openChat(view)).toBe(researchChat.title);
    expect(window.history.state).toMatchObject({ botId: researcher.id });
  });

  test("the chat list → a chat → Back → the list, with no entry left behind", async () => {
    const view = app();
    // The list: no chat is open, so the chat pane has nothing to show.
    expect(openChat(view)).toBeUndefined();

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: /^Boss,/ }));
    });
    expect(openChat(view)).toBe(f.conversation.title);

    await back();
    expect(openChat(view)).toBeUndefined();
    expect(window.history.state).toMatchObject({ screen: "chats" });
    expect(window.history.state.conversationId).toBeUndefined();
    expect(window.history.state.botId).toBeUndefined();
  });

  test("Settings opens as an entry: Back closes it and the same chat is still there", async () => {
    const view = app({ conversationId: f.conversation.id });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Settings" }));
    });
    expect(view.getByRole("dialog", { name: "Settings" })).toBeTruthy();

    await back();
    expect(view.queryByRole("dialog", { name: "Settings" })).toBeNull();
    expect(openChat(view)).toBe(f.conversation.title);
    expect(window.history.state.overlay).toBeUndefined();
  });

  test("a Settings section change replaces the entry: Back still closes Settings in one step", async () => {
    const view = app({ conversationId: f.conversation.id });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Settings" }));
    });
    const length = window.history.length;

    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: /AI Accounts|Brains/ }),
      );
    });
    expect(view.getByText("the brains panel")).toBeTruthy();
    expect(window.location.hash).toBe("#settings/brains");
    // A section is a tab inside one screen, not a screen: no new entry.
    expect(window.history.length).toBe(length);

    await back();
    expect(view.queryByRole("dialog", { name: "Settings" })).toBeNull();
    expect(openChat(view)).toBe(f.conversation.title);
  });

  test("the phone's Chats screen: Back closes it, and a chat picked from it goes back to the list", async () => {
    const view = app({ conversationId: f.conversation.id });
    // OB-86: the Chats screen is the bot list itself, over the chat, with Boss open.
    const drawer = () => view.container.querySelector("aside") as HTMLElement;
    const shown = () => drawer().className.split(" ")[0];
    expect(shown()).toBe("hidden");

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Chats" }));
    });
    expect(shown()).toBe("flex");
    expect(window.history.state.overlay).toBe("chats");

    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(view.getByRole("list", { name: "Chats with Boss" }))
          .getByRole("button", { name: /^Tax question, / }),
      );
    });
    expect(openChat(view)).toBe(topic.title);
    expect(window.history.state.overlay).toBeUndefined();

    // Back lands on the drawer — the chat list — not on the old chat or out of the app.
    await back();
    expect(window.history.state.overlay).toBe("chats");
    expect(shown()).toBe("flex");
    expect(openChat(view)).toBe(f.conversation.title);

    await back();
    expect(window.history.state.overlay).toBeUndefined();
    expect(shown()).toBe("hidden");
    expect(openChat(view)).toBe(f.conversation.title);
  });

  test("an image opens as an entry: Back closes it and keeps the chat", async () => {
    const view = app({ conversationId: f.conversation.id });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Open shot.png full size" }),
      );
    });
    const image = view.getByRole("dialog", { name: "shot.png" });
    expect(image).toBeTruthy();
    expect(window.history.state.overlay).toBe("lightbox");

    await back();
    expect(view.queryByRole("dialog", { name: "shot.png" })).toBeNull();
    expect(openChat(view)).toBe(f.conversation.title);
    expect(window.history.state.overlay).toBeUndefined();

    // Sol's review of #499: Forward reopens the same image, not an invisible entry.
    await forward();
    expect(view.getByRole("dialog", { name: "shot.png" })).toBeTruthy();
    expect(window.history.state.overlay).toBe("lightbox");
    await back();
    expect(view.queryByRole("dialog", { name: "shot.png" })).toBeNull();

    // × is Back's twin: it leaves the overlay's entry instead of leaving it dead.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Open shot.png full size" }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Close image preview" }),
      );
    });
    expect(view.queryByRole("dialog", { name: "shot.png" })).toBeNull();
    expect(window.history.state.overlay).toBeUndefined();
    // The chat is still what Back reached next: no second entry was left behind.
    expect(openChat(view)).toBe(f.conversation.title);
    // And after ×, Forward brings the image back too.
    await forward();
    expect(view.getByRole("dialog", { name: "shot.png" })).toBeTruthy();
  });

  test("the chat menu opens as an entry: Back closes the menu, not the chat", async () => {
    const view = app({ conversationId: f.conversation.id });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(view.getByRole("list", { name: "Chats with Boss" }))
          .getByRole("button", { name: /^Tax question, / }),
      );
    });
    expect(openChat(view)).toBe(topic.title);

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "More" }));
    });
    expect(view.getByRole("menu")).toBeTruthy();
    const url = window.location.hash;
    expect(window.history.state.overlay).toBe("more");

    await back();
    // The menu's markup is gone, the chat and its address are not.
    expect(view.container.querySelector('[role="menu"]')).toBeNull();
    expect(openChat(view)).toBe(topic.title);
    expect(window.location.hash).toBe(url);
    expect(window.history.state.overlay).toBeUndefined();
  });

  test("a refresh lands on the screen named by the address, with no new entry", async () => {
    const first = app({ conversationId: f.conversation.id });
    await rtl.act(async () => {
      rtl.fireEvent.click(first.getByRole("button", { name: /^Researcher,/ }));
    });
    const length = window.history.length;
    const entry = window.history.state;
    first.unmount();

    // A reload: the browser keeps its entries and their state; a new mount reads them.
    const again = rtl.render(
      <App client={client()} initialBots={[f.boss, researcher]} />,
    );
    expect(openChat(again)).toBe(researchChat.title);
    expect(window.history.length).toBe(length);
    expect(window.history.state).toEqual(entry);
  });

  test("a deep link opens on the page's first entry, so Back leaves the app", async () => {
    const length = window.history.length;
    const view = app({ hash: `#chats&conversation=${f.conversation.id}` });
    expect(openChat(view)).toBe(f.conversation.title);
    // No guard entry: one Back is the browser's own step off the page.
    expect(window.history.length).toBe(length);
    expect(window.history.state).toMatchObject({
      conversationId: f.conversation.id,
      index: 0,
    });
  });

  test("an old Brains link redirects in place: Settings opens and no entry is added", async () => {
    const length = window.history.length;
    const view = app({ hash: "#runtimes", initialTab: "settings" });
    expect(view.getByText("the brains panel")).toBeTruthy();
    expect(window.location.hash).toBe("#settings/brains");
    expect(window.history.length).toBe(length);
    expect(window.history.state).toMatchObject({
      overlay: "settings",
      section: "brains",
      index: 0,
    });
  });

  test("picking the screen already showing is not a move: no dead Back step", async () => {
    const view = app({ conversationId: f.conversation.id });
    const start = window.history.state;
    const length = window.history.length;
    // Boss is the open chat; its row in the bot list is still the row for it.
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: /^Boss,/ }));
    });
    expect(window.history.length).toBe(length);
    expect(window.history.state).toEqual(start);

    // The same chat picked a second time is the same screen too.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(view.getByRole("list", { name: "Chats with Boss" }))
          .getByRole("button", { name: /^Tax question, / }),
      );
    });
    const topicLength = window.history.length;
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(view.getByRole("list", { name: "Chats with Boss" }))
          .getByRole("button", { name: /^Tax question, / }),
      );
    });
    expect(window.history.length).toBe(topicLength);
  });

  test("a wiki page is an entry: the phone's Back returns to the tree, Forward reopens the page", async () => {
    const view = app({ initialTab: "wiki" });
    const car = await rtl.waitFor(() =>
      view.getByRole("button", { name: /^Car/ }),
    );
    const length = window.history.length;
    await rtl.act(async () => {
      rtl.fireEvent.click(car);
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("article", { name: "Wiki page" })).toBeTruthy(),
    );
    expect(window.location.hash).toBe("#wiki&page=car");

    // The screen's own "‹ Back" is the device's Back: it leaves the page's entry rather
    // than stacking the tree on top of it.
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Back" }));
    });
    expect(view.queryByRole("article", { name: "Wiki page" })).toBeNull();
    expect(window.location.hash).toBe("#wiki");
    expect(window.history.length).toBe(length + 1);

    await forward();
    await rtl.waitFor(() =>
      expect(view.getByRole("article", { name: "Wiki page" })).toBeTruthy(),
    );
    expect(window.location.hash).toBe("#wiki&page=car");
  });

  test("a chat deleted elsewhere is a correction: the entry is replaced, not pushed", async () => {
    const c = client();
    const view = rtl.render(
      <App
        client={c}
        initialBots={[f.boss, researcher]}
        initialConversationId={f.conversation.id}
      />,
    );
    expect(openChat(view)).toBe(f.conversation.title);
    const length = window.history.length;

    await rtl.act(async () => {
      c.store.applyEvents([
        {
          seq: 2,
          ts: f.conversation.updatedAt,
          type: "conversation.deleted",
          data: { conversationId: f.conversation.id },
        },
      ]);
    });
    // A gone chat is not a screen to go Back to: the entry stops naming it.
    expect(window.history.length).toBe(length);
    expect(openChat(view)).toBeUndefined();
    expect(window.history.state.conversationId).toBeUndefined();
    expect(window.location.hash).toBe("#chats");
  });

  test("sending a message is not a move: the address and its entry stay put", async () => {
    const view = app({ conversationId: f.conversation.id });
    const entry = window.history.state;
    const length = window.history.length;
    const box = view.getByRole("textbox", { name: "Message" });
    await rtl.act(async () => {
      rtl.fireEvent.change(box, { target: { value: "one more thing" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(box.closest("form") as HTMLFormElement);
    });
    expect(window.history.length).toBe(length);
    expect(window.history.state).toEqual(entry);
  });
});

describe("Phone navigation", () => {
  test("the tab bar yields to a conversation and returns with the drawer", async () => {
    const restore = phoneViewport();
    try {
      const view = app();
      const primary = () => view.queryByRole("navigation", { name: "Primary" });
      expect(primary()).toBeTruthy();
      rtl.fireEvent.click(view.getByRole("button", { name: /^Boss,/ }));
      expect(primary()).toBeNull();
      rtl.fireEvent.click(view.getByRole("button", { name: "Chats" }));
      expect(primary()).toBeTruthy();
      await back();
      expect(primary()).toBeNull();
    } finally {
      restore();
    }
  });

  test("Settings has one tab bar inside the dialog, Back walks detail, index, chat list", async () => {
    const restore = phoneViewport();
    try {
      const view = app();
      const primary = () => view.getByRole("navigation", { name: "Primary" });
      rtl.fireEvent.click(
        rtl.within(primary()).getByRole("button", { name: "Settings" }),
      );
      expect(view.getByRole("dialog").contains(primary())).toBe(true);
      expect(
        primary().querySelector('[aria-current="page"]')?.textContent,
      ).toBe("Settings");
      expect(view.queryByText("the bots panel")).toBeNull();
      rtl.fireEvent.click(
        view.getByRole("button", { name: /AI Accounts|Brains/ }),
      );
      expect(window.location.hash).toBe("#settings/brains");
      expect(view.queryByRole("navigation", { name: "Primary" })).toBeNull();
      expect(view.getByText("the brains panel")).toBeTruthy();
      await back();
      expect(window.location.hash).toBe("#settings");
      expect(
        view.getByRole("navigation", { name: "Settings sections" }),
      ).toBeTruthy();
      await back();
      expect(view.queryByRole("dialog")).toBeNull();
      expect(window.location.hash).toBe("#chats");
    } finally {
      restore();
    }
  });

  test("a Settings deep link opens directly and the back row returns to the index", () => {
    const restore = phoneViewport();
    try {
      const view = app({ hash: "#settings/brains", initialTab: "settings" });
      expect(view.getByText("the brains panel")).toBeTruthy();
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Back to Settings" }),
      );
      expect(window.location.hash).toBe("#settings");
      expect(window.history.state.index).toBe(0);
      expect(
        view.getByRole("navigation", { name: "Settings sections" }),
      ).toBeTruthy();
    } finally {
      restore();
    }
  });
});

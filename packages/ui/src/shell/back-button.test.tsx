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
import { HubProvider } from "@bokybot/client/react";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  BotId,
  type Conversation,
  ConversationId,
  ErrorCode,
  type Task,
  TaskId,
  type VaultItem,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import type { ReactNode } from "react";
import { phoneViewport } from "../../testing/phone.ts";
import { App } from "../App.tsx";
import type { AuthApi } from "../settings/auth-api.ts";
import { SettingsPage } from "../settings/SettingsPage.tsx";
import { VaultPanel } from "../vault/VaultPanel.tsx";
import { PowerUserShell } from "./PowerUserShell.tsx";
import type { Tab } from "./tabs.ts";

withDom();

// OB-81: each test starts on a fresh entry, not on the one the last test left.
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  window.history.replaceState(null, "", "/");
  window.localStorage.clear();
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
function client(
  overrides: Partial<HubState> = {},
  hooks: {
    takeoverLeave?: (helpId: string) => void;
    takeoverStart?: (helpId: string) => void;
  } = {},
): HubClient {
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
    runs: {
      [f.run.id]: f.run,
    },
    runIds: {
      [f.conversation.id]: [f.run.id],
    },
    steps: {
      [f.run.id]: f.traceSteps,
    },
    ...overrides,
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
    takeoverStart: async (input: { helpId: string }) => {
      hooks.takeoverStart?.(input.helpId);
      return {};
    },
    takeoverInput: async () => ({}),
    takeoverLeave: async (helpId: string) => {
      hooks.takeoverLeave?.(helpId);
      return {};
    },
    takeoverFinish: async () => ({}),
    onTakeoverFrame: () => () => {},
    onTakeoverEnded: () => () => {},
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
      if (method === "git.workspace.diff") return { entries: [] };
      if (method === "brain.list") return { brains: [] };
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as HubClient;
}

function desktopViewport() {
  const original = window.matchMedia;
  window.matchMedia = ((media: string) => ({
    media,
    matches: true,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

function settingsPage(extraSections: Record<string, ReactNode> = {}) {
  return (
    <SettingsPage
      sections={{
        bots: <p>the bots panel</p>,
        brains: <p>the brains panel</p>,
        vault: <p>the vault panel</p>,
        ...extraSections,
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
    hubClient?: HubClient;
    settings?: ReactNode;
    clock?: () => number;
  } = {},
) {
  if (options.seed !== false && options.hash !== undefined)
    window.history.replaceState(null, "", `/${options.hash}`);
  return rtl.render(
    <App
      client={options.hubClient ?? client()}
      initialTab={options.initialTab ?? "chats"}
      {...(options.conversationId === undefined
        ? {}
        : { initialConversationId: options.conversationId })}
      {...(options.initialBotId === undefined
        ? {}
        : { initialBotId: options.initialBotId })}
      {...(options.clock === undefined ? {} : { clock: options.clock })}
      initialBots={[f.boss, researcher]}
      settings={options.settings ?? settingsPage()}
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

describe("Unified overlay back-stack (Android Back)", () => {
  test("mobile Needs You drawer: Back closes drawer and keeps open chat; tab switches still close in 1 Back; × leaves no dead entry", async () => {
    const restore = phoneViewport();
    try {
      const now = f.run.startedAt + 5_000;
      const hub = client({
        approvals: { [f.approval.id]: f.approval },
      });
      const view = app({
        hubClient: hub,
        conversationId: f.conversation.id,
        clock: () => now,
      });
      expect(openChat(view)).toBe(f.conversation.title);

      // Open Needs You from the mobile brand header
      await rtl.act(async () => {
        rtl.fireEvent.click(
          view.getByRole("button", { name: "Needs You (1)" }),
        );
      });
      expect(
        view.getAllByTestId("split-supervision-drawer").length,
      ).toBeGreaterThan(0);
      expect(window.history.state.layers).toEqual([{ kind: "needs_you" }]);

      // Back closes Needs You and keeps the chat behind it open
      await back();
      expect(view.queryByTestId("split-supervision-drawer")).toBeNull();
      expect(openChat(view)).toBe(f.conversation.title);
      expect(window.history.state.layers).toBeUndefined();

      // Open Needs You, switch tabs multiple times -> still closes in 1 Back
      await rtl.act(async () => {
        rtl.fireEvent.click(
          view.getByRole("button", { name: "Needs You (1)" }),
        );
      });
      const lenAfterOpen = window.history.length;
      await rtl.act(async () => {
        const supervisionTab = view.getAllByRole("tab", {
          name: "Supervision",
        })[0];
        if (!supervisionTab) throw new Error("missing Supervision tab");
        rtl.fireEvent.click(supervisionTab);
      });
      await rtl.act(async () => {
        const diffTab = view.getAllByRole("tab", { name: "Worktree Diff" })[0];
        if (!diffTab) throw new Error("missing Worktree Diff tab");
        rtl.fireEvent.click(diffTab);
      });
      await rtl.act(async () => {
        const needsTab = view.getAllByRole("tab", { name: /Needs You/ })[0];
        if (!needsTab) throw new Error("missing Needs You tab");
        rtl.fireEvent.click(needsTab);
      });
      expect(window.history.length).toBe(lenAfterOpen);
      expect(window.history.state.layers).toEqual([{ kind: "needs_you" }]);

      await back();
      expect(view.queryByTestId("split-supervision-drawer")).toBeNull();
      expect(openChat(view)).toBe(f.conversation.title);

      // Closing via × pops cleanly and leaves no dead entry behind
      await rtl.act(async () => {
        rtl.fireEvent.click(
          view.getByRole("button", { name: "Needs You (1)" }),
        );
      });
      expect(window.history.state.layers).toEqual([{ kind: "needs_you" }]);
      await rtl.act(async () => {
        const closeBtn = view.getAllByRole("button", {
          name: "Close split pane",
        })[0];
        if (!closeBtn) throw new Error("missing Close split pane button");
        rtl.fireEvent.click(closeBtn);
      });
      expect(view.queryByTestId("split-supervision-drawer")).toBeNull();
      expect(window.history.state.layers).toBeUndefined();
      expect(window.history.state.index).toBe(0);
    } finally {
      restore();
    }
  });

  test("mobile Needs You jumps (Jump to thread & Secret Vault) navigate cleanly and close the drawer", async () => {
    const restore = phoneViewport();
    try {
      const now = f.run.startedAt + 5_000;
      const researchApproval = {
        ...f.approval,
        conversationId: researchChat.id,
      };
      // A held secret whose run has no open conversation jumps straight to Secret Vault.
      const orphanQuarantine = {
        ...f.quarantine,
        runId: "run_orphan01" as typeof f.quarantine.runId,
      };
      const hub = client({
        approvals: { [researchApproval.id]: researchApproval },
        quarantines: { [orphanQuarantine.id]: orphanQuarantine },
      });
      const view = app({
        hubClient: hub,
        conversationId: f.conversation.id,
        clock: () => now,
      });

      // Held secrets are non-urgent and do NOT inflate the Needs You badge count (1 approval -> Needs You (1)),
      // while the single compact Vault notice inside Needs You still links directly to Secret Vault.
      await rtl.act(async () => {
        rtl.fireEvent.click(
          view.getByRole("button", { name: "Needs You (1)" }),
        );
      });
      await rtl.act(async () => {
        const jumpBtn = view.getAllByRole("button", {
          name: "Jump to thread →",
        })[0];
        if (!jumpBtn) throw new Error("missing Jump to thread button");
        rtl.fireEvent.click(jumpBtn);
      });
      expect(view.queryByTestId("split-supervision-drawer")).toBeNull();
      expect(openChat(view)).toBe(researchChat.title);
      expect(window.history.state.layers).toBeUndefined();

      // Open Needs You again and click "Secret Vault →"
      await rtl.act(async () => {
        rtl.fireEvent.click(
          view.getByRole("button", { name: "Needs You (1)" }),
        );
      });
      await rtl.act(async () => {
        const vaultBtn = view.getAllByRole("button", {
          name: "Secret Vault →",
        })[0];
        if (!vaultBtn) throw new Error("missing Secret Vault button");
        rtl.fireEvent.click(vaultBtn);
      });
      expect(view.queryByTestId("split-supervision-drawer")).toBeNull();
      expect(view.getByRole("dialog", { name: "Settings" })).toBeTruthy();
      expect(view.getByText("the vault panel")).toBeTruthy();
      expect(window.location.hash).toBe("#settings/vault");
      expect(window.history.state.layers).toBeUndefined();
    } finally {
      restore();
    }
  });

  test("Settings + nested Vault PurgeDialog and Reauth: 1st Back closes only dialog, 2nd Back closes Settings", async () => {
    const restore = phoneViewport();
    try {
      const fakeAuthApi = {
        passkeysAvailable: false,
        state: async () => ({
          claimed: true,
          signedIn: true,
          loginName: "sarel",
          totp: false,
        }),
        passkeys: async () => [],
        addPasskey: async () => ({ ok: true }),
        removePasskey: async () => ({ ok: true }),
        beginTotp: async () => ({ ok: false, code: "invalid" }),
        enableTotp: async () => ({ ok: true }),
        changePassword: async () => ({ ok: true }),
        reauth: async () => ({ ok: true }),
        reauthWithPasskey: async () => ({ ok: true }),
        logout: async () => ({ ok: true }),
        logoutEverywhere: async () => ({ ok: true }),
      } as unknown as AuthApi;
      const vaultItem: VaultItem = {
        id: "sec_0123456789abcdefghjkmnpq" as VaultItem["id"],
        type: "api_key",
        name: "Test API key",
        status: "active",
        source: "settings",
        bots: "all",
        createdAt: f.run.startedAt,
        updatedAt: f.run.startedAt,
      };
      const vaultClient = {
        vaultAdd: async () => ({ item: vaultItem }),
        vaultUpdate: async () => ({ item: vaultItem }),
        vaultReveal: async () => {
          throw { code: ErrorCode.ReauthRequired };
        },
        vaultDelete: async () => ({ deleted: 1 }),
        vaultRevoke: async () => ({ changed: 1 }),
        vaultPurge: async () => ({ deleted: 1 }),
      };
      const view = app({
        settings: settingsPage({
          vault: (
            <VaultPanel
              items={[vaultItem]}
              client={vaultClient}
              api={fakeAuthApi}
              now={f.run.startedAt}
            />
          ),
        }),
      });

      // Open Settings from the phone tab bar, then open Vault section
      await rtl.act(async () => {
        const primary = view.getByRole("navigation", { name: "Primary" });
        rtl.fireEvent.click(
          rtl.within(primary).getByRole("button", { name: "Settings" }),
        );
      });
      await rtl.act(async () => {
        rtl.fireEvent.click(
          view.getByRole("button", { name: /Privacy & Vault|Secret Vault/i }),
        );
      });
      expect(
        view.getAllByRole("region", { name: "Secret Vault" }).length,
      ).toBeGreaterThan(0);

      // 1) Open Delete ConfirmDialog -> 1st Back closes ConfirmDialog, keeps Settings open
      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByRole("button", { name: "Delete" }));
      });
      expect(view.getByRole("dialog", { name: "Delete items" })).toBeTruthy();
      expect(window.history.state.layers).toEqual([
        { kind: "dialog", key: "vault-confirm" },
      ]);

      await back();
      expect(view.queryByRole("dialog", { name: "Delete items" })).toBeNull();
      expect(view.getByRole("dialog", { name: "Settings" })).toBeTruthy();

      // 2) Open Emergency Purge dialog -> 1st Back closes PurgeDialog, keeps Settings open
      await rtl.act(async () => {
        rtl.fireEvent.click(
          view.getByRole("button", { name: "Emergency Purge…" }),
        );
      });
      expect(
        view.getByRole("dialog", { name: "Emergency Purge" }),
      ).toBeTruthy();
      expect(window.history.state.layers).toEqual([
        { kind: "dialog", key: "vault-purge" },
      ]);

      await back();
      expect(
        view.queryByRole("dialog", { name: "Emergency Purge" }),
      ).toBeNull();
      expect(view.getByRole("dialog", { name: "Settings" })).toBeTruthy();
      expect(
        view.getAllByRole("region", { name: "Secret Vault" }).length,
      ).toBeGreaterThan(0);

      // 3) Trigger Reauth via "Show" on vault item -> 1st Back closes Reauth, then Back closes Vault section -> Settings index -> Settings
      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByRole("button", { name: "Show" }));
      });
      await rtl.waitFor(() =>
        expect(
          view.getByRole("dialog", { name: "Confirm it's you" }),
        ).toBeTruthy(),
      );
      expect(window.history.state.layers).toEqual([
        { kind: "dialog", key: "reauth" },
      ]);

      await back();
      expect(
        view.queryByRole("dialog", { name: "Confirm it's you" }),
      ).toBeNull();
      expect(view.getByRole("dialog", { name: "Settings" })).toBeTruthy();

      // Next Back walks phone Settings detail -> Settings index, then next Back closes Settings
      await back();
      expect(
        view.getByRole("navigation", { name: "Settings sections" }),
      ).toBeTruthy();
      await back();
      expect(view.queryByRole("dialog", { name: "Settings" })).toBeNull();
      expect(window.location.hash).toBe("#chats");
    } finally {
      restore();
    }
  });

  test("Command Palette: Back closes it; selecting a command replaces its entry so Back never reopens palette", async () => {
    const restore = phoneViewport();
    try {
      const view = app({ conversationId: f.conversation.id });
      expect(openChat(view)).toBe(f.conversation.title);

      // Open palette via Ctrl+K -> Back closes it
      await rtl.act(async () => {
        rtl.fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      });
      expect(view.getByTestId("command-palette-overlay")).toBeTruthy();
      expect(window.history.state.layers).toEqual([{ kind: "palette" }]);

      await back();
      expect(view.queryByTestId("command-palette-overlay")).toBeNull();
      expect(openChat(view)).toBe(f.conversation.title);

      // Open palette again and execute "Switch to Researcher" -> Back returns to Boss chat, NOT palette
      await rtl.act(async () => {
        rtl.fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      });
      const input = view.getByRole("combobox");
      await rtl.act(async () => {
        rtl.fireEvent.change(input, { target: { value: "Researcher" } });
      });
      await rtl.act(async () => {
        rtl.fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(view.queryByTestId("command-palette-overlay")).toBeNull();
      expect(openChat(view)).toBe(researchChat.title);
      expect(window.history.state.layers).toBeUndefined();

      await back();
      expect(view.queryByTestId("command-palette-overlay")).toBeNull();
      expect(openChat(view)).toBe(f.conversation.title);
    } finally {
      restore();
    }
  });

  test("TracePanel: Back closes trace sheet and keeps open chat", async () => {
    const restore = phoneViewport();
    try {
      const view = app({ conversationId: f.conversation.id });
      expect(openChat(view)).toBe(f.conversation.title);

      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByRole("button", { name: "Show trace" }));
      });
      expect(view.getByRole("dialog", { name: "Trace" })).toBeTruthy();
      expect(window.history.state.layers).toEqual([
        { kind: "trace", key: f.run.id },
      ]);

      await back();
      expect(view.queryByRole("dialog", { name: "Trace" })).toBeNull();
      expect(openChat(view)).toBe(f.conversation.title);
      expect(window.history.state.layers).toBeUndefined();
    } finally {
      restore();
    }
  });

  test("BrowserTakeover: Back closes takeover overlay and calls takeoverLeave", async () => {
    const restore = phoneViewport();
    try {
      const left: string[] = [];
      const activeHelp = {
        ...f.browserHelp,
        expiresAt: Date.now() + 10 * 60_000,
      };
      const hub = client(
        { browserHelps: { [activeHelp.id]: activeHelp } },
        { takeoverLeave: (id) => left.push(id) },
      );
      const view = app({
        hubClient: hub,
        conversationId: f.conversation.id,
      });

      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByRole("button", { name: "Take over" }));
      });
      expect(view.getByRole("region", { name: "Live view" })).toBeTruthy();
      expect(window.history.state.layers).toEqual([
        { kind: "takeover", key: activeHelp.id },
      ]);

      await back();
      expect(view.queryByRole("region", { name: "Live view" })).toBeNull();
      expect(left).toEqual([activeHelp.id]);
      expect(openChat(view)).toBe(f.conversation.title);
      expect(window.history.state.layers).toBeUndefined();
    } finally {
      restore();
    }
  });

  test("Desktop (>= 1024px) split pane stays out of history and survives chat switches", async () => {
    const restore = desktopViewport();
    try {
      const view = app({ conversationId: f.conversation.id });
      const lengthBefore = window.history.length;

      await rtl.act(async () => {
        rtl.fireEvent.click(
          view.getByRole("button", { name: "Toggle split supervision pane" }),
        );
      });
      expect(
        view.getAllByTestId("split-supervision-drawer").length,
      ).toBeGreaterThan(0);
      // Docked desktop split column does NOT push a history layer
      expect(window.history.length).toBe(lengthBefore);
      expect(window.history.state.layers).toBeUndefined();

      // Switching chats in the sidebar keeps the docked right-hand split pane open
      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByRole("button", { name: /^Researcher,/ }));
      });
      expect(openChat(view)).toBe(researchChat.title);
      expect(
        view.getAllByTestId("split-supervision-drawer").length,
      ).toBeGreaterThan(0);

      // Back returns to Boss chat while docked split pane stays open
      await back();
      expect(openChat(view)).toBe(f.conversation.title);
      expect(
        view.getAllByTestId("split-supervision-drawer").length,
      ).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });

  test("standalone PowerUserShell without NavProvider works without crashing", async () => {
    const hub = client();
    const view = rtl.render(
      <HubProvider client={hub}>
        <PowerUserShell
          auth={undefined}
          initialBots={[f.boss]}
          onRequestOpen={() => {}}
        >
          {({ splitPane }) => (
            <div>
              <span>standalone body</span>
              {splitPane}
            </div>
          )}
        </PowerUserShell>
      </HubProvider>,
    );
    expect(view.getByText("standalone body")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    });
    expect(view.getByTestId("command-palette-overlay")).toBeTruthy();

    const input = view.getByRole("combobox");
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(input, { key: "Escape" });
    });
    expect(view.queryByTestId("command-palette-overlay")).toBeNull();
  });

  test("MEDIUM 9: TaskCreateDialog selects created task without undo on desktop and without orphan dialog entry on mobile", async () => {
    const existingTask: Task = {
      id: TaskId.parse("tsk_existing0000000000000001"),
      userId: f.owner.id,
      botId: f.boss.id,
      conversationId: f.conversation.id,
      title: "Existing task",
      prompt: "Existing prompt",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: f.run.startedAt,
      updatedAt: f.run.startedAt,
    };
    const createdTask: Task = {
      id: TaskId.parse("tsk_created00000000000000002"),
      userId: f.owner.id,
      botId: f.boss.id,
      conversationId: researchChat.id,
      title: "Newly created task",
      prompt: "Do the new thing",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: f.run.startedAt + 1000,
      updatedAt: f.run.startedAt + 1000,
    };

    const makeTaskClient = () => {
      const base = client({
        tasks: { [existingTask.id]: existingTask },
      });
      return {
        ...base,
        botList: async () => ({ bots: [f.boss] }),
        taskList: async () => ({ tasks: [existingTask] }),
        taskCreate: async () => {
          base.store.applyEvents([
            {
              seq: 10,
              ts: createdTask.createdAt,
              type: "task.updated",
              data: { task: createdTask },
            },
          ]);
          return { task: createdTask };
        },
        request: async (method: string) => {
          if (method === "provider.list") return { providers: [] };
          if (method === "runtime.scan") return { harnesses: [] };
          if (method === "modelPreset.list") return { modelPresets: [] };
          return (base.request as (m: string) => Promise<unknown>)(method);
        },
      } as unknown as HubClient;
    };

    // 1) Desktop: creating a task keeps the new task selected (no undo back to existingTask)
    const restoreDesktop = desktopViewport();
    try {
      const view = app({
        hubClient: makeTaskClient(),
        initialTab: "tasks",
        hash: `#tasks&task=${existingTask.id}`,
      });
      await rtl.waitFor(() =>
        expect(view.getByRole("button", { name: "+ New task" })).toBeTruthy(),
      );
      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByRole("button", { name: "+ New task" }));
      });
      expect(window.history.state.layers).toEqual([
        { kind: "dialog", key: "task-create" },
      ]);
      const promptBox = view.getByLabelText("Prompt");
      await rtl.act(async () => {
        rtl.fireEvent.change(promptBox, {
          target: { value: "Do the new thing" },
        });
      });
      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByRole("button", { name: "Start task" }));
      });
      await rtl.waitFor(() =>
        expect(view.queryByRole("heading", { name: "New task" })).toBeNull(),
      );
      // Let any microtask cleanup from useBackDismiss settle.
      await rtl.act(async () => {
        await Promise.resolve();
      });
      expect(window.history.state.taskId).toBe(createdTask.id);
      expect(window.history.state.layers).toBeUndefined();
      view.unmount();
    } finally {
      restoreDesktop();
    }

    // Reset history before mobile pass
    window.history.replaceState(null, "", "/");

    // 2) Mobile: creating a task replaces the dialog entry so 1 Back returns to Tasks list
    const restorePhone = phoneViewport();
    try {
      const view = app({
        hubClient: makeTaskClient(),
        initialTab: "tasks",
      });
      await rtl.waitFor(() =>
        expect(view.getByRole("button", { name: "+ New task" })).toBeTruthy(),
      );
      expect(window.history.state.taskId).toBeUndefined();
      expect(window.history.state.index).toBe(0);

      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByRole("button", { name: "+ New task" }));
      });
      expect(window.history.state.layers).toEqual([
        { kind: "dialog", key: "task-create" },
      ]);
      expect(window.history.state.index).toBe(1);

      const promptBox = view.getByLabelText("Prompt");
      await rtl.act(async () => {
        rtl.fireEvent.change(promptBox, {
          target: { value: "Do the new thing" },
        });
      });
      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByRole("button", { name: "Start task" }));
      });
      await rtl.waitFor(() =>
        expect(view.queryByRole("heading", { name: "New task" })).toBeNull(),
      );
      await rtl.act(async () => {
        await Promise.resolve();
      });
      // Dialog entry was consumed in place -> taskId is selected at index 1 with no layers.
      expect(window.history.state.taskId).toBe(createdTask.id);
      expect(window.history.state.layers).toBeUndefined();
      expect(window.history.state.index).toBe(1);

      // One Back returns straight to the Tasks list (index 0), never an orphan dialog.
      await back();
      expect(window.history.state.taskId).toBeUndefined();
      expect(window.history.state.layers).toBeUndefined();
      expect(window.history.state.index).toBe(0);
      view.unmount();
    } finally {
      restorePhone();
    }
  });

  test("MEDIUM 10: crossing the 1024px breakpoint reconciles split drawer in both directions without stranding history", async () => {
    let width = 390;
    const listeners = new Map<string, Set<(e: MediaQueryListEvent) => void>>();
    const originalMatchMedia = window.matchMedia;
    const evalQuery = (media: string): boolean => {
      const m = /min-width:\s*(\d+)px/.exec(media);
      return m ? width >= Number(m[1]) : false;
    };
    window.matchMedia = ((media: string) => {
      const set = listeners.get(media) ?? new Set();
      listeners.set(media, set);
      return {
        media,
        get matches() {
          return evalQuery(media);
        },
        onchange: null,
        addEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => {
          set.add(fn);
        },
        removeEventListener: (
          _: string,
          fn: (e: MediaQueryListEvent) => void,
        ) => {
          set.delete(fn);
        },
        addListener: (fn: (e: MediaQueryListEvent) => void) => {
          set.add(fn);
        },
        removeListener: (fn: (e: MediaQueryListEvent) => void) => {
          set.delete(fn);
        },
        dispatchEvent: () => false,
      } as unknown as MediaQueryList;
    }) as typeof window.matchMedia;

    const resizeTo = async (nextWidth: number) => {
      width = nextWidth;
      await rtl.act(async () => {
        for (const [media, set] of listeners) {
          const event = {
            matches: evalQuery(media),
            media,
          } as MediaQueryListEvent;
          for (const fn of set) fn(event);
        }
      });
    };

    try {
      const now = f.run.startedAt + 5_000;
      const hub = client({
        approvals: { [f.approval.id]: f.approval },
      });
      const view = app({
        hubClient: hub,
        conversationId: f.conversation.id,
        clock: () => now,
      });

      // Start on mobile (390px) and open Needs You drawer.
      await rtl.act(async () => {
        rtl.fireEvent.click(
          view.getByRole("button", { name: "Needs You (1)" }),
        );
      });
      expect(
        view.getAllByTestId("split-supervision-drawer").length,
      ).toBeGreaterThan(0);
      expect(window.history.state.layers).toEqual([{ kind: "needs_you" }]);

      // 1) Mobile -> Desktop (1280px): desktop docked pane stays visible, mobile nav layer is stripped.
      await resizeTo(1280);
      expect(
        view.getAllByTestId("split-supervision-drawer").length,
      ).toBeGreaterThan(0);
      expect(window.history.state.layers).toBeUndefined();
      expect(window.history.state.index).toBe(0);

      // Switch to Worktree Diff on desktop, then resize Desktop -> Mobile (390px).
      await rtl.act(async () => {
        const diffTab = view.getAllByRole("tab", { name: "Worktree Diff" })[0];
        if (!diffTab) throw new Error("missing Worktree Diff tab");
        rtl.fireEvent.click(diffTab);
      });
      await resizeTo(390);
      expect(
        view.getAllByTestId("split-supervision-drawer").length,
      ).toBeGreaterThan(0);
      expect(window.history.state.layers).toEqual([{ kind: "worktree_diff" }]);

      // Close drawer on mobile via Back, then resize back to Desktop (1280px):
      // stale desktop localOpen must NOT resurrect the closed drawer.
      await back();
      expect(view.queryByTestId("split-supervision-drawer")).toBeNull();
      expect(window.history.state.layers).toBeUndefined();

      await resizeTo(1280);
      expect(view.queryByTestId("split-supervision-drawer")).toBeNull();
      expect(window.history.state.layers).toBeUndefined();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});

/**
 * AA-02: the app-level half of the Android bridge. Deep links and a bridge `open`
 * land on the same chat screen, a share waits for a chat, and the bot cache is
 * posted after hello even when the widget feature is absent.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import {
  createStore,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { authApi } from "../settings/auth-api.ts";
import {
  AndroidBridgeProvider,
  type AndroidNative,
  detectAndroidBridge,
} from "./android-bridge.ts";

withDom();

// The avatar ticker holds every avatar's frame and would tick through the bot
// cache's one-second debounce; reduced motion keeps it still (and the test quiet).
const media = globalThis as unknown as Record<string, unknown>;
let savedMatchMedia: unknown;
beforeAll(() => {
  savedMatchMedia = media.matchMedia;
  media.matchMedia = () => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
});
afterAll(() => {
  if (savedMatchMedia === undefined) delete media.matchMedia;
  else media.matchMedia = savedMatchMedia;
});

// OB-81: each test mounts a new App on the same window, so it must start on a fresh entry —
// otherwise the previous test's pushed state (a deep-linked chat) is what the next adopts.
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const auth = {
  api: authApi({ fetch: async () => new Response("{}") }),
  totp: false,
};

function clientWith() {
  const state: HubState = {
    ...initialState,
    conversations: { [f.conversation.id]: f.conversation },
    messages: {
      [f.conversation.id]: {
        all: [f.userMessage, f.answer],
        final: [f.answer],
      },
    },
  };
  const sent: unknown[] = [];
  const client = {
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
    chatSend: (params: unknown) => {
      sent.push(params);
      return Promise.resolve({
        conversationId: f.conversation.id,
        messageId: f.userMessage.id,
        runId: f.run.id,
      });
    },
    projectList: () => Promise.resolve({ projects: [] }),
  } as unknown as HubClient;
  return { client, sent };
}

function android(features: readonly string[]) {
  const posted: Record<string, unknown>[] = [];
  const native: AndroidNative = {
    postMessage(message) {
      posted.push(JSON.parse(message) as Record<string, unknown>);
    },
    onmessage: null,
  };
  const bridge = detectAndroidBridge({ BokyAndroid: native });
  if (!bridge) throw new Error("bridge missing");
  native.onmessage?.({
    data: JSON.stringify({ type: "hello", version: 1, features }),
  });
  return {
    bridge,
    posted,
    send: (message: unknown) =>
      native.onmessage?.({ data: JSON.stringify(message) }),
  };
}

const settle = () => rtl.act(async () => {});

function app(
  client: HubClient,
  bridge: ReturnType<typeof android>["bridge"],
  props: Partial<Parameters<typeof App>[0]> = {},
) {
  return rtl.render(
    <AndroidBridgeProvider value={bridge}>
      <App client={client} auth={auth} initialBots={[f.boss]} {...props} />
    </AndroidBridgeProvider>,
  );
}

describe("deep links and native open (AA-02)", () => {
  test("a conversation deep link opens that chat", async () => {
    const h = clientWith();
    const a = android([]);
    const view = app(h.client, a.bridge, {
      initialDeepLink: { conversationId: f.conversation.id },
    });
    await settle();
    const q = rtl.within(view.container);
    expect(q.getByRole("button", { name: "Chats" })).toBeDefined();
    expect(view.container.textContent).toContain("I created hello.txt");
  });

  test("a bot deep link opens its newest conversation", async () => {
    const h = clientWith();
    const a = android([]);
    const view = app(h.client, a.bridge, {
      initialDeepLink: { botId: f.boss.id },
    });
    await settle();
    const q = rtl.within(view.container);
    expect(q.getByRole("button", { name: "Chats" })).toBeDefined();
  });

  test("a bot deep link on a cold start continues the bot's history once it syncs", async () => {
    // Sol's AA-02 review: the link was consumed against the empty store, so the first
    // send started a second conversation instead of continuing the one that then arrived.
    const h = clientWith();
    const synced = h.client.store.getState();
    const listeners = new Set<() => void>();
    let state: HubState = initialState;
    const connectionListeners = new Set<() => void>();
    const cold = {
      ...h.client,
      store: {
        ...h.client.store,
        getState: () => state,
        subscribe(listener: () => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      connection: { ...h.client.connection, state: "connecting" },
      subscribeConnection(listener: () => void) {
        connectionListeners.add(listener);
        return () => connectionListeners.delete(listener);
      },
    } as unknown as HubClient;
    const a = android([]);
    const view = app(cold, a.bridge, { initialDeepLink: { botId: f.boss.id } });
    await settle();

    await rtl.act(async () => {
      state = synced;
      for (const listener of listeners) listener();
      (cold as unknown as { connection: unknown }).connection =
        h.client.connection;
      for (const listener of connectionListeners) listener();
    });
    await settle();

    const q = rtl.within(view.container);
    const box = q.getByLabelText("Message") as HTMLTextAreaElement;
    const form = box.closest("form");
    if (!form) throw new Error("the composer has no form");
    await rtl.act(async () => {
      rtl.fireEvent.change(box, { target: { value: "carry on" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(form);
    });
    await settle();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ conversationId: f.conversation.id });
  });

  test("an unknown conversation shows the chats list", async () => {
    const h = clientWith();
    const a = android([]);
    const view = app(h.client, a.bridge, {
      initialDeepLink: { conversationId: "cnv_unknown0001" },
    });
    await settle();
    const q = rtl.within(view.container);
    expect(q.queryByTestId("chat-conversation")).toBeNull();
    expect(view.container.textContent).toContain("Choose a conversation");
  });

  test("a bridge open while the page is loaded opens the chat without a reload", async () => {
    const h = clientWith();
    const a = android(["open"]);
    const view = app(h.client, a.bridge);
    await settle();
    const q = rtl.within(view.container);
    expect(q.queryByTestId("chat-conversation")).toBeNull();

    await rtl.act(async () => {
      a.send({ type: "open", conversationId: f.conversation.id });
    });
    await settle();
    expect(q.getByRole("button", { name: "Chats" })).toBeDefined();
  });
});

describe("sharing into the app (AA-02)", () => {
  test("share.ready is posted once the signed-in chat is mounted", async () => {
    const h = clientWith();
    const a = android(["share"]);
    app(h.client, a.bridge);
    await settle();
    expect(a.posted).toContainEqual({ type: "share.ready" });
  });

  test("a token-only tab does not claim it can take a share", async () => {
    const h = clientWith();
    const a = android(["share"]);
    rtl.render(
      <AndroidBridgeProvider value={a.bridge}>
        <App client={h.client} initialBots={[f.boss]} />
      </AndroidBridgeProvider>,
    );
    await settle();
    expect(a.posted).not.toContainEqual({ type: "share.ready" });
  });

  test("a share into the open chat fills the composer and never sends", async () => {
    const h = clientWith();
    const a = android(["share"]);
    const view = app(h.client, a.bridge, {
      initialConversationId: f.conversation.id,
    });
    await settle();

    await rtl.act(async () => {
      a.send({
        type: "share",
        text: "look at this",
        files: [{ name: "photo.png", mime: "image/png", dataBase64: "eA==" }],
      });
    });
    await settle();
    const q = rtl.within(view.container);
    expect((q.getByLabelText("Message") as HTMLTextAreaElement).value).toBe(
      "look at this",
    );
    // OB-48: the shared file is an attachment preview, like a picked one.
    expect(q.getByRole("button", { name: "Remove photo.png" })).toBeTruthy();
    expect(h.sent).toEqual([]);
  });

  test("with no chat open, a share asks for one and applies after a bot is picked", async () => {
    const h = clientWith();
    const a = android(["share"]);
    const view = app(h.client, a.bridge);
    await settle();

    await rtl.act(async () => {
      a.send({ type: "share", text: "for the boss", files: [] });
    });
    await settle();
    const q = rtl.within(view.container);
    expect(view.container.textContent).toContain("Pick a chat to share into");
    expect((q.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("");

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: /^Boss/ }));
    });
    await settle();
    expect((q.getByLabelText("Message") as HTMLTextAreaElement).value).toBe(
      "for the boss",
    );
    expect(h.sent).toEqual([]);
  });
});

describe("the bot cache (AA-02)", () => {
  test("hello without the widget feature still posts the bots after the debounce", async () => {
    const h = clientWith();
    const a = android(["signin"]);
    app(h.client, a.bridge);
    await settle();
    expect(a.posted.some((m) => m.type === "bots")).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const bots = a.posted.find((m) => m.type === "bots");
    expect(bots).toEqual({
      type: "bots",
      bots: [{ id: f.boss.id, name: f.boss.name }],
    });
  });
});

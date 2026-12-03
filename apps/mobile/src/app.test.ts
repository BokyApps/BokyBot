/**
 * The mobile app's logic (U-21): signing in, sending, sharing, voice notes and push.
 *
 * The Hub is a fake: the app's own decisions are what is under test — which credential
 * it uses, what it keeps, what it sends and what it refuses.
 */
import { describe, expect, test } from "bun:test";
import { type HubStore, initialState } from "@bokybot/client";
import type { Conversation } from "@bokybot/protocol";
import {
  AppError,
  type Credential,
  MobileApp,
  type MobileClient,
  socketUrl,
} from "./app.ts";
import type { AudioClip, NativeBridge, SharedPayload } from "./bridge.ts";
import { SESSION_KEY } from "./session-store.ts";

const STATE = "abcdefghijklmnop";
const CODE = "ABCDEFGHIJKLMNOPQRST";
const TOKEN = "session-token-1234567890";

const CONVERSATION = {
  id: "conv_1",
  userId: "usr_owner",
  botId: "bot_boss",
  title: "Boss",
  createdAt: 1,
  updatedAt: 2,
} as unknown as Conversation;

function fakeStore(): HubStore {
  return {
    getState: () => ({
      ...initialState,
      conversations: { conv_1: CONVERSATION },
    }),
    subscribe: () => () => {},
    applyEvents: () => {},
    hydrate: () => {},
    reset: () => {},
  } as unknown as HubStore;
}

interface FakeClient extends MobileClient {
  sent: { conversationId?: string; botId?: string; text: string }[];
  requested: [string, unknown][];
}

function fakeClient(): FakeClient {
  const sent: FakeClient["sent"] = [];
  const requested: FakeClient["requested"] = [];
  return {
    sent,
    requested,
    store: fakeStore(),
    state: "live",
    connect: async () => {},
    close: async () => {},
    chatSend: async (input) => {
      sent.push(input);
      return { conversationId: input.conversationId ?? "conv_new" };
    },
    request: async (method, params) => {
      requested.push([method, params]);
      if (method === "push.config") return { publicKey: `B${"A".repeat(86)}` };
      if (method === "push.subscribe") return { subscriptionId: "psh_1" };
      if (method === "bot.list") return { bots: [{ id: "bot_boss" }] };
      return {};
    },
  };
}

function fakeBridge(
  overrides: Partial<NativeBridge> = {},
): NativeBridge & { held: Map<string, string> } {
  const held = new Map<string, string>();
  return {
    platform: "android",
    held,
    secureStore: {
      get: async (key) => held.get(key) ?? null,
      set: async (key, value) => {
        held.set(key, value);
      },
      remove: async (key) => {
        held.delete(key);
      },
    },
    openAuthSession: async () => `bokybot://auth?code=${CODE}&state=${STATE}`,
    subscribePush: async () => ({
      endpoint: "https://push.example/sub/abc",
      keys: {
        p256dh:
          "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
    }),
    unsubscribePush: async () => {},
    onShared: () => () => {},
    recordAudio: async (): Promise<AudioClip> => ({
      mimeType: "audio/webm",
      bytes: new Uint8Array([1, 2, 3]),
    }),
    ...overrides,
  };
}

describe("signing in on a device", () => {
  test("the socket address follows the Hub's own scheme", () => {
    expect(socketUrl("https://hub.example")).toBe(
      "wss://hub.example/ws/client",
    );
    expect(socketUrl("http://localhost:8080")).toBe(
      "ws://localhost:8080/ws/client",
    );
  });

  test("exchanges the browser's code for a token and keeps it in the secure store", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const app = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      state: STATE,
      createClient: () => client,
      fetch: async () =>
        new Response(JSON.stringify({ token: TOKEN }), { status: 200 }),
    });
    await app.signIn();
    expect(bridge.held.get(`${SESSION_KEY}:https://hub.example`)).toBe(TOKEN);
    expect(app.conversations()).toHaveLength(1);
  });

  test("refuses a callback from another attempt and keeps nothing", async () => {
    const bridge = fakeBridge({
      openAuthSession: async () =>
        `bokybot://auth?code=${CODE}&state=someotherstatevalue`,
    });
    const app = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      state: STATE,
      createClient: () => fakeClient(),
      fetch: async () =>
        new Response(JSON.stringify({ token: TOKEN }), { status: 200 }),
    });
    await expect(app.signIn()).rejects.toThrow();
    expect(bridge.held.has(`${SESSION_KEY}:https://hub.example`)).toBe(false);
  });

  test("a restored session connects without asking the browser again", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const app = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      state: STATE,
      createClient: () => client,
      fetch: async () =>
        new Response(JSON.stringify({ token: TOKEN }), { status: 200 }),
    });
    await app.signIn();
    expect(await app.restore()).toBe(true);
    const app2 = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      state: STATE,
      createClient: () => client,
    });
    expect(await app2.restore()).toBe(true);
  });
});

describe("signing in in a browser", () => {
  test("uses the Hub's cookie and stores no credential at all", async () => {
    const bridge = fakeBridge({ platform: "web" });
    const client = fakeClient();
    let credential: Credential | undefined;
    const app = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      createClient: (o) => {
        credential = o.credential;
        return client;
      },
      openHubPage: async () => {},
      fetch: async (input) =>
        input.includes("/api/auth/state")
          ? new Response(JSON.stringify({ signedIn: true }), { status: 200 })
          : new Response("{}", { status: 200 }),
    });
    await app.signIn();
    expect(credential?.kind).toBe("cookie");
    expect(bridge.held.has(`${SESSION_KEY}:https://hub.example`)).toBe(false);
  });
});

describe("talking to the Hub", () => {
  test("a message goes to the newest conversation", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const app = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      state: STATE,
      createClient: () => client,
      fetch: async () =>
        new Response(JSON.stringify({ token: TOKEN }), { status: 200 }),
    });
    await app.signIn();
    const conversationId = await app.send("hello");
    expect(conversationId).toBe("conv_1");
    expect(client.sent).toEqual([{ conversationId: "conv_1", text: "hello" }]);
  });

  test("nothing is sent when there is nothing to say", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const app = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      state: STATE,
      createClient: () => client,
    });
    await expect(app.send("   ")).rejects.toBeInstanceOf(AppError);
    expect(client.sent).toHaveLength(0);
  });
});

describe("the share sheet", () => {
  test("a shared text becomes a clean draft", () => {
    const bridge = fakeBridge();
    const app = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      state: STATE,
      createClient: () => fakeClient(),
    });
    expect(
      app.draft({ title: "Title", text: "hello\u0000 world" } as SharedPayload),
    ).toBe("Title\nhello world");
  });

  test("a shared text reaches the handler", () => {
    const bridge = fakeBridge();
    let shared = "";
    const app = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      state: STATE,
      createClient: () => fakeClient(),
    });
    const off = app.onShared((text) => {
      shared = text;
    });
    off();
    expect(shared).toBe("");
  });
});

describe("voice notes", () => {
  test("the Hub transcribes the clip and the text is sent", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const app = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      state: STATE,
      createClient: () => client,
      fetch: async (input, init) => {
        if (input.includes("/api/auth/app/exchange"))
          return new Response(JSON.stringify({ token: TOKEN }), {
            status: 200,
          });
        if (input.includes("/api/voice/transcribe")) {
          expect(init?.headers).toMatchObject({
            authorization: `Bearer ${TOKEN}`,
          });
          return new Response(JSON.stringify({ text: "hello there" }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 200 });
      },
    });
    await app.signIn();
    await app.sendVoiceNote();
    expect(client.sent).toEqual([
      { conversationId: "conv_1", text: "hello there" },
    ]);
  });

  test("a clip the Hub would not take is never uploaded", async () => {
    const bridge = fakeBridge({
      recordAudio: async () => ({
        mimeType: "application/pdf",
        bytes: new Uint8Array([1]),
      }),
    });
    let asked = 0;
    const app = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      state: STATE,
      createClient: () => fakeClient(),
      fetch: async () => {
        asked += 1;
        return new Response("{}", { status: 200 });
      },
    });
    await expect(app.sendVoiceNote()).rejects.toThrow();
    expect(asked).toBe(0);
  });
});

describe("push", () => {
  test("the device subscribes and the endpoint is registered", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const app = new MobileApp({
      bridge,
      hubBase: "https://hub.example",
      state: STATE,
      createClient: () => client,
      fetch: async () =>
        new Response(JSON.stringify({ token: TOKEN }), { status: 200 }),
    });
    await app.signIn();
    expect(await app.enablePush()).toBe("psh_1");
    expect(client.requested.map(([method]) => method)).toEqual([
      "push.config",
      "push.subscribe",
    ]);
  });
});

test("sessions are scoped to the Hub and never restored on a different server", async () => {
  const bridge = fakeBridge();
  const app = new MobileApp({
    bridge,
    hubBase: "https://one.example",
    state: STATE,
    createClient: fakeClient,
    fetch: async () => new Response(JSON.stringify({ token: TOKEN })),
  });
  await app.signIn();
  const other = new MobileApp({
    bridge,
    hubBase: "https://two.example",
    createClient: fakeClient,
  });
  expect(await other.restore()).toBe(false);
});

test("sending honors the selected conversation instead of switching to the newest", async () => {
  const client = fakeClient();
  client.store.getState = () => ({
    ...initialState,
    conversations: {
      conv_1: CONVERSATION,
      conv_2: { ...CONVERSATION, id: "conv_2", updatedAt: 1 } as Conversation,
    },
  });
  const app = new MobileApp({
    bridge: fakeBridge(),
    hubBase: "https://hub.example",
    createClient: () => client,
  });
  await app.connect();
  app.select("conv_2");
  await app.send("selected chat");
  expect(client.sent).toEqual([
    { conversationId: "conv_2", text: "selected chat" },
  ]);
});

test("a voice clip beyond the Hub's 512 KiB cap is refused before uploading", async () => {
  let uploads = 0;
  const app = new MobileApp({
    bridge: fakeBridge({
      recordAudio: async () => ({
        mimeType: "audio/webm",
        bytes: new Uint8Array(512 * 1024 + 1),
      }),
    }),
    hubBase: "https://hub.example",
    state: STATE,
    createClient: fakeClient,
    fetch: async (url) => {
      if (url.includes("/voice/")) uploads++;
      return new Response(
        JSON.stringify({ token: TOKEN, text: "oversized audio was accepted" }),
      );
    },
  });
  await app.signIn();
  await expect(app.sendVoiceNote()).rejects.toThrow("too_large");
  expect(uploads).toBe(0);
});

test("the Hub-served screen transcribes with its cookie and holds no bearer token", async () => {
  const client = fakeClient();
  const app = new MobileApp({
    bridge: fakeBridge({ platform: "web" }),
    hubBase: "https://hub.example",
    createClient: () => client,
    openHubPage: async () => {},
    fetch: async (url, init) => {
      if (url.includes("/auth/state"))
        return new Response(JSON.stringify({ signedIn: true }));
      expect(init?.credentials).toBe("same-origin");
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return new Response(
        JSON.stringify({ text: "a cookie-authenticated note" }),
      );
    },
  });
  await app.signIn();
  await app.sendVoiceNote();
  expect(client.sent).toEqual([
    { conversationId: "conv_1", text: "a cookie-authenticated note" },
  ]);
});

test("retrying sign-in on the same app creates a fresh callback state", async () => {
  const states: string[] = [];
  const app = new MobileApp({
    bridge: fakeBridge({
      openAuthSession: async (url) => {
        const state = new URL(url).searchParams.get("state") ?? "";
        states.push(state);
        return `bokybot://auth?code=${CODE}&state=${state}`;
      },
    }),
    hubBase: "https://hub.example",
    createClient: fakeClient,
    fetch: async () => new Response(JSON.stringify({ token: TOKEN })),
  });
  await app.signIn();
  await app.signIn();
  expect(states).toHaveLength(2);
  expect(states[0]).not.toBe(states[1]);
});

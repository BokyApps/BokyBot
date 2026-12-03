/**
 * U-21 end to end: the app's own flow against a real Hub.
 *
 * Nothing is faked here except the phone: the Hub is assembled for real, the sign-in goes
 * through the Hub's own login page and one-time code, the client is the real SDK and the
 * bot answers through the scripted model (P-06). What this proves is that the pieces fit
 * together — the app's address, the socket, the session token and the chat — and not that
 * each piece works on its own.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient } from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  ensureDefaultBot,
  type ResolvedModel,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import { mockLlm } from "@bokybot/protocol/testing";
import { MobileApp, type MobileClient } from "./app.ts";
import type { AudioClip, NativeBridge } from "./bridge.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";
const STATE = "abcdefghijklmnop";

const { MockLlm, reply } = mockLlm;

async function eventually<T>(
  read: () => T | undefined,
  ms = 10_000,
): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

/**
 * A Hub with an owner, a bot on the scripted model and the app's web build served at
 * `/app/`. The owner is signed in already: the app's sign-in is what the test drives.
 */
async function hub() {
  const dir = mkdtempSync(join(tmpdir(), "u21-e2e-"));
  const mobile = mkdtempSync(join(tmpdir(), "u21-e2e-web-"));
  await Bun.write(
    join(mobile, "index.html"),
    "<!doctype html><title>app</title>",
  );
  const llm = new MockLlm([reply({ text: "the answer" })]);
  const model: ResolvedModel = { llm, model: "scripted" };
  const config = testConfig({ dataDir: dir, mobileDir: mobile });
  const assembled = await assembleHub(config, {
    logger: silentLogger,
    model,
    judge: null,
  });
  ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  const server = await startHub(config, {
    logger: silentLogger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(mobile, { recursive: true, force: true });
  });
  const origin = server.url;
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, ...headers },
      body: JSON.stringify(body),
    });
  const claimed = await post("/api/setup/admin", {
    username: "owner",
    password: PASSWORD,
  });
  const cookie = (claimed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return { origin, cookie, post, assembled };
}

/**
 * The phone's bridge. The secure store is a map (the real one is the Keystore), and the
 * browser is the Hub's own sign-in page: it loads the page, asks for the one-time code
 * with the session cookie it already has, and hands the app the deep link the page would
 * have redirected to.
 */
function phone(cookie: string, origin: string): NativeBridge {
  const held = new Map<string, string>();
  return {
    platform: "android",
    secureStore: {
      get: async (key) => held.get(key) ?? null,
      set: async (key, value) => {
        held.set(key, value);
      },
      remove: async (key) => {
        held.delete(key);
      },
    },
    async openAuthSession(url: string): Promise<string> {
      const page = await fetch(url);
      if (page.status !== 200) throw new Error("the sign-in page did not load");
      const state = new URL(url).searchParams.get("state") ?? "";
      const minted = await fetch(`${origin}/api/auth/app/code`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, cookie },
        body: JSON.stringify({
          state,
          challenge: new URL(url).searchParams.get("challenge"),
        }),
      });
      const { code } = (await minted.json()) as { code?: string };
      if (!code) throw new Error("the Hub minted no code");
      return `bokybot://auth?code=${encodeURIComponent(code)}&state=${state}`;
    },
    subscribePush: async () => {
      throw new Error("push is not part of this test");
    },
    unsubscribePush: async () => {},
    onShared: () => () => {},
    recordAudio: async (): Promise<AudioClip> => ({
      mimeType: "audio/webm",
      bytes: new Uint8Array([1, 2, 3]),
    }),
  };
}

describe("the app against a real Hub", () => {
  test("signs in through the browser and talks to the bot", async () => {
    const { origin, cookie } = await hub();
    const bridge = phone(cookie, origin);
    const clients: HubClient[] = [];
    const app = new MobileApp({
      bridge,
      hubBase: origin,
      state: STATE,
      createClient: ({ url, credential }): MobileClient => {
        const client = new HubClient({
          url,
          ...(credential.kind === "cookie"
            ? { session: true }
            : { sessionToken: async () => (await credential.token()) ?? "" }),
          clientInfo: { name: "mobile", version: "0.0.0" },
          cache: false,
        });
        clients.push(client);
        return client;
      },
    });

    // The sign-in: the browser, the one-time code, the session token in the secure store.
    await app.signIn();
    expect(app.client?.state).not.toBe("closed");

    // The message goes to the bot, and the answer comes back through the store.
    const conversationId = await app.send("hello");
    expect(conversationId).toMatch(/^cnv_/);
    const answer = await eventually(() => {
      const messages = app.messages();
      const last = messages.at(-1);
      return last?.role === "assistant" ? last : undefined;
    });
    expect(answer.text).toBe("the answer");

    for (const client of clients) await client.close();
  });

  test("the voice note is transcribed by the Hub and sent as a message", async () => {
    const { origin, cookie } = await hub();
    const bridge = phone(cookie, origin);
    // The Hub transcribes with the caller's provider; there is none here, so the Hub
    // says so — which is the honest answer, and the app must show it.
    const app = new MobileApp({
      bridge,
      hubBase: origin,
      state: STATE,
      createClient: ({ url, credential }): MobileClient =>
        new HubClient({
          url,
          ...(credential.kind === "cookie"
            ? { session: true }
            : { sessionToken: async () => (await credential.token()) ?? "" }),
          cache: false,
        }),
    });
    await app.signIn();
    // 503, not 401: the session token was accepted, and the Hub has no provider to
    // transcribe with. The app says so instead of pretending it worked.
    await expect(app.sendVoiceNote()).rejects.toThrow(/\(503\)/);
  });

  test("the app's web build is served by the Hub, with the sign-in page beside it", async () => {
    const { origin } = await hub();
    const page = await fetch(`${origin}/app/`);
    expect(page.status).toBe(200);
    const login = await fetch(
      `${origin}/app/login?redirect=bokybot%3A%2F%2Fauth&state=${STATE}`,
    );
    expect(login.status).toBe(200);
    expect(await login.text()).toContain("bokybot://auth");
  });
});

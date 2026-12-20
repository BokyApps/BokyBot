/**
 * The mobile app's logic (U-21): sign in, keep the session, talk to the Hub.
 *
 * The app is a client only. It never holds a provider key, never runs a model and never
 * decides what the Hub may do: it signs in, sends what the person typed or shared, and
 * asks the Hub to transcribe a voice note.
 *
 * Two ways in, and the app picks by what the platform can do:
 *
 * - **A device** (the Capacitor shell): the app opens the Hub's login page in the system
 *   browser, where passkeys work, and gets a one-time code back over the app's scheme.
 *   The code becomes a **session token**, which lives in the platform's secure store and
 *   signs the app's WebSocket in (`client.auth { method: "session", token }`).
 * - **A browser** (the web build, served by the Hub): the person signs in on the Hub's own
 *   page and the `HttpOnly` session cookie does the rest, so the app never sees a
 *   credential at all. Nothing is stored.
 *
 * Everything the app shows comes from the client SDK's store, so the app and the web UI
 * read the same state.
 */

import {
  type HubStore,
  selectConversations,
  selectMessages,
} from "@bokybot/client";
import type {
  Conversation,
  Message,
  PushSubscribeParams,
} from "@bokybot/protocol";
import type { AudioClip, NativeBridge, SharedPayload } from "./bridge.ts";
import { loginThroughBrowser, validateHubBase } from "./login.ts";
import { registerPush } from "./push.ts";
import type { Rpc } from "./rpc.ts";
import { createSessionStore, type SessionStore } from "./session-store.ts";
import { SettingsAuth } from "./settings.ts";
import { buildShareDraft, resolveShareTarget } from "./share.ts";
import { recordVoiceNote } from "./voice.ts";

/** The slice of the client SDK the app uses. A test supplies its own. */
export interface MobileClient {
  readonly store: HubStore;
  readonly state: string;
  connect(): Promise<void>;
  close(): Promise<void>;
  chatSend(input: {
    conversationId?: string;
    botId?: string;
    text: string;
  }): Promise<{ conversationId: string }>;
  request(method: string, params: unknown): Promise<unknown>;
}

/** How the app signs in to the Hub. */
export type Credential =
  /** The browser's session cookie: the app never holds a credential. */
  | { kind: "cookie" }
  /** A session token from the secure store: what a device uses. */
  | { kind: "token"; token: () => Promise<string | null> };

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface MobileAppOptions {
  bridge: NativeBridge;
  /** The Hub's address, e.g. `https://hub.example`. */
  hubBase: string;
  /** The client factory. Injected so a test can use a fake Hub. */
  createClient?: (options: {
    url: string;
    credential: Credential;
  }) => MobileClient;
  /**
   * How the person signs in when the app runs in a browser: open the Hub's own sign-in
   * page. The app waits for the cookie to appear.
   */
  openHubPage?: () => Promise<void>;
  /** The sign-in attempt's nonce. Injected so a test is deterministic. */
  state?: string;
  fetch?: Fetch;
  /** How long to wait for a browser sign-in, in ms. Default 120 000. */
  signInTimeoutMs?: number;
  /** How often to ask whether the person is signed in, in ms. Default 500. */
  pollMs?: number;
}

export class AppError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppError";
  }
}

/**
 * The client's socket address for a Hub.
 *
 * The app knows the Hub by its web address (`https://hub.example`), but the client speaks
 * over a WebSocket, and the client SDK refuses anything that is not `ws:`/`wss:` — so the
 * address is translated here, once. `https` becomes `wss`: the Hub's address rule
 * (INV-18) is the same rule the socket follows.
 */
export function socketUrl(hubBase: string): string {
  const url = validateHubBase(hubBase);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws/client";
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** The state a sign-in attempt carries, so a stray callback cannot complete it. */
function randomState(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export class MobileApp {
  readonly bridge: NativeBridge;
  readonly hubBase: string;

  readonly #session: SessionStore;
  readonly #createClient: (options: {
    url: string;
    credential: Credential;
  }) => MobileClient;
  readonly #openHubPage: (() => Promise<void>) | undefined;
  readonly #state: string | undefined;
  readonly #fetch: Fetch;
  readonly #signInTimeoutMs: number;
  readonly #pollMs: number;

  #client: MobileClient | undefined;
  #conversationId: string | undefined;

  constructor(options: MobileAppOptions) {
    this.bridge = options.bridge;
    // The Hub's address is checked here, once: everything else builds on it.
    this.hubBase = validateHubBase(options.hubBase).origin;
    this.#session = createSessionStore(
      options.bridge.secureStore,
      `boky.session:${this.hubBase}`,
    );
    this.#createClient =
      options.createClient ??
      (() => {
        throw new AppError("this app has no client factory");
      });
    this.#openHubPage = options.openHubPage;
    this.#state = options.state;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#signInTimeoutMs = options.signInTimeoutMs ?? 120_000;
    this.#pollMs = options.pollMs ?? 500;
  }

  /** How this app signs in: a device holds a token, a browser uses the cookie. */
  get credential(): Credential {
    return this.bridge.platform === "web"
      ? { kind: "cookie" }
      : { kind: "token", token: () => this.#session.read() };
  }

  /** The client, once it is connected. */
  get client(): MobileClient | undefined {
    return this.#client;
  }

  /** The conversations the Hub knows, newest first. */
  conversations(): readonly Conversation[] {
    return this.#client
      ? selectConversations(this.#client.store.getState())
      : [];
  }

  /** The messages of the open conversation. */
  messages(): readonly Message[] {
    if (!this.#client || !this.#conversationId) return [];
    return selectMessages(this.#client.store.getState(), this.#conversationId, {
      streaming: true,
    });
  }

  /** The conversation the app is talking in. */
  get conversationId(): string | undefined {
    return this.#conversationId;
  }

  /** Opens a conversation, or the newest one when none is named. */
  select(conversationId?: string): string | undefined {
    const conversations = this.conversations();
    const target = resolveShareTarget(conversationId, conversations);
    this.#conversationId = target;
    return target;
  }

  /**
   * Signs in and connects.
   *
   * On a device this opens the Hub's login page in the system browser and exchanges the
   * one-time code it gets back for a session token, which is kept in the secure store. In
   * a browser the person signs in on the Hub's own page and the cookie does the work.
   */
  async signIn(): Promise<void> {
    if (this.credential.kind === "token") {
      const token = await loginThroughBrowser(this.bridge, this.hubBase, {
        state: this.#state ?? randomState(),
        fetch: this.#fetch,
      });
      await this.#session.save(token);
    } else {
      await this.#signInWithCookie();
    }
    await this.connect();
  }

  /** Uses the session in the secure store, if there is one, and connects. */
  async restore(): Promise<boolean> {
    if (this.credential.kind !== "token") return false;
    if ((await this.#session.read()) === null) return false;
    await this.connect();
    return true;
  }

  /** Signs out: the token goes, the connection closes. */
  async signOut(): Promise<void> {
    try {
      await this.bridge.unsubscribePush("");
    } catch {
      /* Local sign-out must remain possible offline. */
    }
    await this.#session.clear();
    await this.#client?.close();
    this.#client = undefined;
  }

  /** Connects to the Hub with this app's credential. */
  async connect(): Promise<void> {
    await this.#client?.close();
    this.#client = undefined;
    const client = this.#createClient({
      url: socketUrl(this.hubBase),
      credential: this.credential,
    });
    try {
      await client.connect();
    } catch (error) {
      await client.close();
      throw error;
    }
    this.#client = client;
    this.select();
  }

  /** Sends a message and answers the conversation it went to. */
  async send(text: string): Promise<string> {
    const client = this.#requireClient();
    const body = text.trim();
    if (body === "") throw new AppError("there is nothing to send");
    const target = await this.#target();
    const sent = await client.chatSend({ ...target, text: body });
    this.#conversationId = sent.conversationId;
    return sent.conversationId;
  }

  /**
   * The share sheet: the shared text, cleaned and capped, ready to send. The conversation
   * is the one that was open, else the newest.
   */
  draft(payload: SharedPayload): string {
    const text = buildShareDraft(payload);
    this.select(this.#conversationId);
    return text;
  }

  /** Watches the share sheet and hands every shared text to `handler`. */
  onShared(handler: (text: string) => void): () => void {
    return this.bridge.onShared((payload) => {
      const text = this.draft(payload);
      if (text !== "") handler(text);
    });
  }

  /** Records a voice note, has the Hub transcribe it and sends the text. */
  async sendVoiceNote(): Promise<string> {
    const clip = await recordVoiceNote(this.bridge);
    const text = await this.#transcribe(clip);
    return this.send(text);
  }

  /**
   * The Hub's account routes (`/api/auth/*`) with this app's credential: the cookie in a
   * browser, the session token as a Bearer header on a device.
   */
  settingsAuth(): SettingsAuth {
    return new SettingsAuth({
      hubBase: this.hubBase,
      fetch: this.#fetch,
      credential: this.credential,
    });
  }

  /** Registers this device for push. The Hub only ever sends a wake-up. */
  async enablePush(): Promise<string> {
    const client = this.#requireClient();
    const rpc: Rpc = async (method, params) => {
      if (method === "push.config") return client.request("push.config", {});
      if (method === "push.subscribe")
        // `push.ts` parsed the subscription with the protocol's own schema before this.
        return client.request("push.subscribe", params as PushSubscribeParams);
      throw new AppError("that method is not something this app calls");
    };
    return registerPush(rpc, this.bridge);
  }

  #requireClient(): MobileClient {
    if (!this.#client) throw new AppError("this app is not connected");
    return this.#client;
  }

  /** Where a message goes: the open conversation, else the newest, else a bot. */
  async #target(): Promise<{ conversationId?: string; botId?: string }> {
    const conversations = this.conversations();
    const first =
      conversations.find((c) => c.id === this.#conversationId) ??
      conversations[0];
    if (first) return { conversationId: first.id };
    const bots = await this.#requireClient().request("bot.list", {});
    const list = (bots as { bots?: unknown }).bots;
    if (Array.isArray(list) && list[0] !== undefined) {
      const id = (list[0] as { id?: unknown }).id;
      if (typeof id === "string") return { botId: id };
    }
    throw new AppError("there is no conversation to talk in");
  }

  /** The Hub transcribes the clip and answers with the text. */
  async #transcribe(clip: AudioClip): Promise<string> {
    const token = await this.#session.read();
    if (this.credential.kind === "token" && token === null)
      throw new AppError("sign in before sending a voice note");
    const res = await this.#fetch(
      new URL("/api/voice/transcribe", this.hubBase).toString(),
      {
        method: "POST",
        headers: {
          "content-type": clip.mimeType,
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        },
        credentials: "same-origin",
        redirect: "error",
        body: clip.bytes,
      },
    );
    if (!res.ok)
      throw new AppError(`the Hub refused the voice note (${res.status})`);
    const body = (await res.json().catch(() => ({}))) as { text?: unknown };
    if (typeof body.text !== "string" || body.text.trim() === "")
      throw new AppError("the Hub sent no transcript");
    return body.text;
  }

  /** The browser sign-in: the Hub's own page, then the cookie it sets. */
  async #signInWithCookie(): Promise<void> {
    if (!this.#openHubPage)
      throw new AppError("this app cannot open the Hub's sign-in page");
    await this.#openHubPage();
    const deadline = Date.now() + this.#signInTimeoutMs;
    for (;;) {
      const res = await this.#fetch(
        new URL("/api/auth/state", this.hubBase).toString(),
        { credentials: "same-origin" },
      );
      const state = (await res.json().catch(() => ({}))) as {
        signedIn?: unknown;
      };
      if (state.signedIn === true) return;
      if (Date.now() >= deadline)
        throw new AppError("the sign-in was not finished in time");
      await new Promise<void>((r) => setTimeout(r, this.#pollMs));
    }
  }
}

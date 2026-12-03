import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import {
  Capacitor,
  type PluginListenerHandle,
  registerPlugin,
} from "@capacitor/core";
import {
  type NativeBridge,
  recordWithMediaRecorder,
  type SharedPayload,
  webBridge,
} from "./bridge.ts";
import { parseAuthCallback, validateHubBase } from "./login.ts";

export interface ShellPlugin {
  get(options: { key: string }): Promise<{ value: string | null }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
  takeShare(): Promise<SharedPayload>;
  microphone(): Promise<void>;
  register(options: { vapid: string }): Promise<unknown>;
  unregister(): Promise<void>;
  addListener(
    event: string,
    listener: (data: SharedPayload) => void,
  ): Promise<PluginListenerHandle>;
}

const shell = registerPlugin<ShellPlugin>("MobileShell");

export function platform(): "android" | "ios" | "web" {
  const name = Capacitor.getPlatform();
  return name === "android" || name === "ios" ? name : "web";
}

export interface AuthPlugins {
  app: Pick<typeof App, "addListener">;
  browser: Pick<typeof Browser, "open">;
}

/** Register before opening the tab, and remove the listener on every exit path. */
export async function openAuthSession(
  url: string,
  plugins: AuthPlugins = { app: App, browser: Browser },
  timeoutMs = 5 * 60_000,
): Promise<string> {
  const state = new URL(url).searchParams.get("state") ?? "";
  let handle: PluginListenerHandle | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  try {
    return await new Promise<string>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("the sign-in was not finished in time")),
        timeoutMs,
      );
      void plugins.app
        .addListener("appUrlOpen", ({ url: callback }) => {
          if (parseAuthCallback(callback, state) !== null) resolve(callback);
        })
        .then(
          async (listener) => {
            handle = listener;
            if (finished) {
              await listener.remove();
              return;
            }
            try {
              await plugins.browser.open({ url });
            } catch {
              reject(new Error("the sign-in page could not be opened"));
            }
          },
          () => reject(new Error("the sign-in callback is unavailable")),
        );
    });
  } finally {
    finished = true;
    clearTimeout(timer);
    await handle?.remove();
  }
}

export function nativeBridge(plugin: ShellPlugin = shell): NativeBridge {
  return {
    platform: platform(),
    secureStore: {
      get: async (key) => (await plugin.get({ key })).value,
      set: (key, value) => plugin.set({ key, value }),
      remove: (key) => plugin.remove({ key }),
    },
    openAuthSession,
    subscribePush: (vapid) => plugin.register({ vapid }),
    unsubscribePush: () => plugin.unregister(),
    onShared(handler) {
      let removed = false;
      let handle: PluginListenerHandle | undefined;
      void plugin
        .addListener("shared", handler)
        .then(async (listener) => {
          if (removed) await listener.remove();
          else {
            handle = listener;
            const initial = await plugin.takeShare();
            if (!removed) handler(initial);
          }
        })
        .catch(() => {});
      return () => {
        removed = true;
        void handle?.remove();
      };
    },
    async recordAudio() {
      await plugin.microphone();
      return recordWithMediaRecorder();
    },
  };
}

export function currentBridge(): NativeBridge {
  return Capacitor.isNativePlatform() ? nativeBridge() : webBridge();
}

export interface TransportPlugin {
  addListener(
    event: "socket",
    listener: (event: { id: string; type: string; data?: string }) => void,
  ): Promise<PluginListenerHandle>;
  open(options: { id: string; url: string }): Promise<void>;
  send(options: { id: string; data: string }): Promise<void>;
  close(options: { id: string }): Promise<void>;
  request(options: {
    url: string;
    body: string;
    contentType: string;
    token?: string;
  }): Promise<{ status: number; data: string }>;
}

const transport = registerPlugin<TransportPlugin>("MobileTransport");

/** Native networking keeps credentials out of redirects and needs no extra Hub origins. */
export async function nativeFetch(
  input: string,
  init?: RequestInit,
): Promise<Response> {
  validateHubBase(input);
  const bytes: Uint8Array =
    init?.body instanceof Uint8Array
      ? (init.body as Uint8Array)
      : new TextEncoder().encode(String(init?.body ?? ""));
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  const headers = new Headers(init?.headers);
  const token = headers.get("authorization")?.replace(/^Bearer /, "");
  const result = await transport.request({
    url: input,
    body: btoa(raw),
    contentType: headers.get("content-type") ?? "application/json",
    ...(token ? { token } : {}),
  });
  return new Response(result.data, { status: result.status });
}

/** Only the SDK's small socket surface crosses the bridge; its codec still validates frames. */
export function nativeSocket(
  url: string,
  plugin: TransportPlugin = transport,
): WebSocket {
  const events = new EventTarget();
  const id = crypto.randomUUID();
  let readyState = 0;
  let listener: PluginListenerHandle | undefined;
  const socket = {
    get readyState() {
      return readyState;
    },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    send(data: string) {
      if (readyState !== 1) throw new Error("the socket is closed");
      void plugin.send({ id, data }).catch(fail);
    },
    close() {
      if (readyState === 3) return;
      readyState = 3;
      void listener?.remove();
      void plugin.close({ id }).catch(() => {});
      events.dispatchEvent(new Event("close"));
    },
  };
  function fail() {
    events.dispatchEvent(new Event("error"));
    socket.close();
  }
  void plugin
    .addListener("socket", (event) => {
      if (event.id !== id || readyState === 3) return;
      if (event.type === "open") {
        readyState = 1;
        events.dispatchEvent(new Event("open"));
      } else if (event.type === "message") {
        events.dispatchEvent(
          new MessageEvent("message", { data: event.data ?? "" }),
        );
      } else if (event.type === "close") socket.close();
      else fail();
    })
    .then(async (handle) => {
      listener = handle;
      if (readyState === 3) await handle.remove();
      else await plugin.open({ id, url });
    })
    .catch(fail);
  return socket as unknown as WebSocket;
}

import { expect, test } from "bun:test";
import type { AppPlugin } from "@capacitor/app";
import type { PluginListenerHandle } from "@capacitor/core";
import {
  nativeBridge,
  nativeSocket,
  openAuthSession,
  type ShellPlugin,
  type TransportPlugin,
} from "./native.ts";

const state = "abcdefghijklmnop";
const callback = `bokybot://auth?state=${state}&code=ABCDEFGHIJKLMNOP`;

test("browser login registers before opening, ignores unrelated links and removes its listener", async () => {
  let listener: ((info: { url: string }) => void) | undefined;
  let removed = 0;
  const app = {
    addListener: async (_: string, fn: (info: { url: string }) => void) => {
      listener = fn;
      return {
        remove: async () => {
          removed++;
        },
      };
    },
  } as Pick<AppPlugin, "addListener">;
  const result = await openAuthSession(
    `https://hub.example/app/login?state=${state}`,
    {
      app,
      browser: {
        open: async () => {
          expect(listener).toBeDefined();
          listener?.({ url: "bokybot://chat?text=hostile" });
          listener?.({
            url: "bokybot://auth?state=anotherstatecode&code=ABCDEFGHIJKLMNOP",
          });
          listener?.({ url: callback });
        },
      },
    },
    100,
  );
  expect(result).toBe(callback);
  expect(removed).toBe(1);
});

test("a login that times out before listener registration removes the late listener without opening a browser", async () => {
  let register: ((handle: PluginListenerHandle) => void) | undefined;
  let removed = 0;
  let opened = false;
  const app = {
    addListener: () =>
      new Promise<PluginListenerHandle>((resolve) => {
        register = resolve;
      }),
  } as Pick<AppPlugin, "addListener">;
  await expect(
    openAuthSession(
      `https://hub.example/app/login?state=${state}`,
      {
        app,
        browser: {
          open: async () => {
            opened = true;
          },
        },
      },
      5,
    ),
  ).rejects.toThrow("in time");
  register?.({
    remove: async () => {
      removed++;
    },
  });
  await Bun.sleep(0);
  expect(removed).toBe(1);
  expect(opened).toBe(false);
});

test("a browser-open failure is bounded and removes its callback listener", async () => {
  let removed = false;
  const app = {
    addListener: async () => ({
      remove: async () => {
        removed = true;
      },
    }),
  } as Pick<AppPlugin, "addListener">;
  await expect(
    openAuthSession(
      `https://hub.example/app/login?state=${state}`,
      {
        app,
        browser: {
          open: async () => {
            throw new Error("private URL");
          },
        },
      },
      100,
    ),
  ).rejects.toThrow("could not be opened");
  expect(removed).toBe(true);
});

test("native push passes the VAPID key and storage failures never fall back to web storage", async () => {
  let vapid = "";
  const bridge = nativeBridge({
    register: async (options: { vapid: string }) => {
      vapid = options.vapid;
      return { endpoint: "https://push.example" };
    },
    get: async () => {
      throw new Error("store locked");
    },
    set: async () => {
      throw new Error("store locked");
    },
  } as unknown as ShellPlugin);
  expect(await bridge.subscribePush("public-key")).toEqual({
    endpoint: "https://push.example",
  });
  expect(vapid).toBe("public-key");
  await expect(bridge.secureStore.set("session", "secret")).rejects.toThrow();
  await expect(bridge.secureStore.get("session")).rejects.toThrow();
});

test("the native socket delivers SDK events and disposes its native listener on close", async () => {
  let event: Parameters<TransportPlugin["addListener"]>[1] | undefined;
  let id = "";
  let removed = 0;
  const sent: string[] = [];
  const plugin: TransportPlugin = {
    addListener: async (_, listener) => {
      event = listener;
      return {
        remove: async () => {
          removed++;
        },
      };
    },
    open: async (options) => {
      id = options.id;
      event?.({ id, type: "open" });
    },
    send: async ({ data }) => {
      sent.push(data);
    },
    close: async () => {},
    request: async () => ({ status: 200, data: "{}" }),
  };
  const socket = nativeSocket("wss://hub.example/ws/client", plugin);
  const messages: string[] = [];
  socket.addEventListener("message", (e) => messages.push(String(e.data)));
  await Bun.sleep(0);
  expect(socket.readyState).toBe(1);
  socket.send("hello");
  event?.({ id: "other", type: "message", data: "hostile" });
  event?.({ id, type: "message", data: "answer" });
  expect(sent).toEqual(["hello"]);
  expect(messages).toEqual(["answer"]);
  socket.close();
  event?.({ id, type: "message", data: "late" });
  expect(messages).toEqual(["answer"]);
  expect(socket.readyState).toBe(3);
  expect(removed).toBe(1);
});

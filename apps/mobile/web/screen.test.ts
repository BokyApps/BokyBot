import { afterEach, expect, test } from "bun:test";
import { createStore } from "@bokybot/client";
import { withDom } from "@bokybot/client/testing/rtl";
import { MobileApp, type MobileClient } from "../src/app.ts";
import { type SharedPayload, webBridge } from "../src/bridge.ts";
import { mountScreen } from "./main.ts";

withDom();
afterEach(() => {
  document.body.replaceChildren();
});
const html = await Bun.file(new URL("./index.html", import.meta.url)).text();

test("the entered Hub is used and a native share stays a draft until the person presses Send", async () => {
  document.documentElement.innerHTML = html;
  const sent: string[] = [];
  let shared: ((payload: SharedPayload) => void) | undefined;
  let selectedHub = "";
  const client: MobileClient = {
    store: createStore(),
    state: "live",
    connect: async () => {},
    close: async () => {},
    request: async () => ({ bots: [{ id: "bot_boss" }] }),
    chatSend: async ({ text }) => {
      sent.push(text);
      return { conversationId: "conv_one" };
    },
  };
  const bridge = {
    ...webBridge(),
    platform: "android" as const,
    onShared: (handler: (payload: SharedPayload) => void) => {
      shared = handler;
      return () => {};
    },
    openAuthSession: async (url: string) =>
      `bokybot://auth?state=${new URL(url).searchParams.get("state")}&code=ABCDEFGHIJKLMNOP`,
  };
  mountScreen(
    bridge,
    (options) => {
      selectedHub = options.hubBase;
      return new MobileApp({
        ...options,
        createClient: () => client,
        fetch: async () =>
          new Response(JSON.stringify({ token: "session-token-1234567890" })),
      });
    },
    "https://localhost",
  );
  const hub = document.getElementById("hub") as HTMLInputElement;
  const signin = document.getElementById("signin") as HTMLButtonElement;
  const draft = document.getElementById("draft") as HTMLTextAreaElement;
  hub.value = "https://entered.example";
  shared?.({ text: "Review\u0000 this <script>bad()</script>" });
  shared?.({});
  expect(draft.value).toBe("Review this <script>bad()</script>");
  expect(document.querySelector("script:not([src])")).toBeNull();
  expect(sent).toEqual([]);
  signin.click();
  for (
    let i = 0;
    i < 100 && document.getElementById("status")?.textContent !== "Signed in";
    i++
  )
    await Bun.sleep(5);
  expect(selectedHub).toBe("https://entered.example");
  expect(sent).toEqual([]);
  expect((document.getElementById("send") as HTMLButtonElement).disabled).toBe(
    false,
  );
  document
    .getElementById("composer")
    ?.dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }),
    );
  await Bun.sleep(0);
  expect(sent).toEqual(["Review this <script>bad()</script>"]);
  expect(draft.value).toBe("");
  (document.getElementById("signout") as HTMLButtonElement).click();
  await Bun.sleep(0);
  expect((document.getElementById("send") as HTMLButtonElement).disabled).toBe(
    true,
  );
});

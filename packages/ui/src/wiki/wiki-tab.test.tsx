/**
 * OB-55: the Wiki is a screen of its own, reached from the bot bar (every signed-in user) and
 * from Settings → Memory. Through the real `App` and a stub client, so the tab, its pane and
 * the bar button are wired as shipped; the screen's own behaviour is in `wiki-screen.test.tsx`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createStore,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { WikiMemorySection } from "../connectors/KnowledgePanel.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  // OB-81: a fresh entry per test, not the previous test's pushed screen.
  window.history.replaceState(null, "", "/");
});

/**
 * The real store and selectors; the socket is absent. Only `wiki.list` matters here, plus the
 * calls the bar's own panels make on mount (usage and the bot list).
 */
function wikiClient(): HubClient {
  const state: HubState = { ...initialState, lastSeq: 1 };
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
    botList: () => Promise.resolve({ bots: [] }),
    request: async (method: string) => {
      if (method === "wiki.list") {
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
      }
      if (method === "usage.subscriptions") return { subscriptions: [] };
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as HubClient;
}

describe("OB-55 the Wiki tab", () => {
  test("a signed-in user has a Wiki button that opens the screen and marks itself current", async () => {
    const view = rtl.render(<App client={wikiClient()} initialTab="chats" />);
    const button = await rtl.waitFor(() =>
      view.getByRole("button", { name: "Wiki" }),
    );
    expect(button.getAttribute("aria-current")).toBeNull();
    await rtl.act(async () => {
      rtl.fireEvent.click(button);
    });
    await rtl.waitFor(() =>
      expect(
        view.getByRole("complementary", { name: "Wiki folders" }),
      ).toBeTruthy(),
    );
    expect(
      view.getByRole("button", { name: "Wiki" }).getAttribute("aria-current"),
    ).toBe("page");
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Car" })).toBeTruthy(),
    );
  });

  test("Settings → Memory's Open the wiki opens the same screen", async () => {
    const view = rtl.render(
      <App
        client={wikiClient()}
        initialTab="settings"
        settings={<WikiMemorySection />}
      />,
    );
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Open the wiki" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Open the wiki" }));
    });
    await rtl.waitFor(() =>
      expect(
        view.getByRole("complementary", { name: "Wiki folders" }),
      ).toBeTruthy(),
    );
  });
});

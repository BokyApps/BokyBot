/**
 * OB-77: Settings opens as a dialog over the app. Sarel (2026-11-14, with a screenshot of
 * Settings beside the still-visible bot list and chats column, crossed out): "Settings can
 * open in a popover window that can be closed with a little X in the corner."
 *
 * These drive the real `App` and the real `SettingsPage`: how it opens, every way it closes,
 * where focus goes, and that a fragment or a link inside a chat still lands on its section.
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
import { SettingsOverlay } from "./SettingsOverlay.tsx";
import { SettingsPage } from "./SettingsPage.tsx";

withDom();

// OB-81: the app now owns its history entries (push for a move, replace for a correction),
// so a test reads the entry itself rather than a recorded `replaceState` call.
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  // OB-81: a fresh entry per test, not the previous test's pushed overlay.
  window.history.replaceState(null, "", "/");
});

/** The real store and selectors, no socket; a chat with Boss is already open. */
function client(): HubClient {
  const state: HubState = {
    ...initialState,
    conversations: { [f.conversation.id]: f.conversation },
    messages: {
      [f.conversation.id]: { all: [f.userMessage], final: [f.userMessage] },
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
  } as unknown as HubClient;
}

/** Settings with two sections, enough for deep links and the focus trap. */
function settingsPage(urls: string[] = []) {
  return (
    <SettingsPage
      replaceUrl={(url) => urls.push(url)}
      sections={{
        bots: <p>the bots panel</p>,
        brains: <p>the brains panel</p>,
      }}
    />
  );
}

/** The app with a chat open, the way a phone or desktop shows it when the gear is tapped. */
function app(
  options: { hash?: string; initialTab?: "chats" | "settings" } = {},
) {
  if (options.hash !== undefined) window.location.hash = options.hash;
  return rtl.render(
    <App
      client={client()}
      initialTab={options.initialTab ?? "chats"}
      initialConversationId={f.conversation.id}
      initialBots={[f.boss]}
      settings={settingsPage()}
    />,
  );
}

const dialog = (view: ReturnType<typeof rtl.render>) =>
  view.getByRole("dialog", { name: "Settings" });

const main = (view: ReturnType<typeof rtl.render>) =>
  view.container.querySelector("main") as HTMLElement;

describe("Settings opens as a dialog over the chat", () => {
  test("the gear opens a modal that names Settings, dims the app and makes it inert", () => {
    const view = app();
    expect(view.queryByRole("dialog", { name: "Settings" })).toBeNull();

    const gear = view.getByRole("button", { name: "Settings" });
    rtl.fireEvent.click(gear);

    const sheet = dialog(view);
    expect(sheet.getAttribute("aria-modal")).toBe("true");
    expect(view.getByText("the bots panel")).toBeTruthy();
    // The chat behind is still mounted (so × can land back on it) but nothing there is usable.
    expect(main(view).hasAttribute("inert")).toBe(true);
    expect(
      main(view).contains(view.getByRole("button", { name: /^Boss/ })),
    ).toBe(true);
    // Nearly full size on desktop, full screen on a phone, with a dimmed backdrop.
    expect(sheet.className).toContain("max-w-[1200px]");
    expect(sheet.className).toContain("h-full");
    expect(sheet.className).toContain("md:rounded-card");
    expect(sheet.parentElement?.className).toContain("bg-black/50");
    expect(sheet.parentElement?.className).toContain("md:p-8");
    // The page itself cannot scroll under the sheet.
    expect(document.body.style.overflow).toBe("hidden");
  });

  test("× closes it, gives focus back to the gear and leaves the same chat open", () => {
    const view = app();
    const gear = view.getByRole("button", { name: "Settings" });
    gear.focus();
    rtl.fireEvent.click(gear);
    const close = view.getByRole("button", { name: "Close settings" });
    expect(document.activeElement).toBe(close);
    // OB-81: opening Settings is a history entry of its own.
    expect(window.history.state).toMatchObject({ overlay: "settings" });

    rtl.fireEvent.click(close);

    expect(view.queryByRole("dialog", { name: "Settings" })).toBeNull();
    expect(main(view).hasAttribute("inert")).toBe(false);
    expect(document.body.style.overflow).toBe("");
    expect(document.activeElement).toBe(gear);
    // OB-77: not the chat list cleared by the old pane's "‹ Chats"; the same chat is there.
    expect(view.queryByRole("textbox", { name: "Message" })).toBeTruthy();
    // OB-81: × goes back to the chat's own entry, so a refresh and Forward land there too.
    expect(window.history.state).toMatchObject({
      screen: "chats",
      conversationId: f.conversation.id,
    });
    expect(window.history.state.overlay).toBeUndefined();
    expect(window.location.hash).toBe(
      `#chats&conversation=${f.conversation.id}`,
    );
  });

  test("Escape closes it", () => {
    const view = app();
    rtl.fireEvent.click(view.getByRole("button", { name: "Settings" }));
    const close = view.getByRole("button", { name: "Close settings" });
    rtl.fireEvent.keyDown(close, { key: "Escape" });
    expect(view.queryByRole("dialog", { name: "Settings" })).toBeNull();
  });

  test("Escape while a nested confirmation is open leaves Settings open, even if focus stayed on its opener", () => {
    // Sol's review of #492: the vault's confirmations opened without taking focus, so the
    // event target was the opener inside Settings and Escape closed all of Settings.
    let closed = 0;
    const view = rtl.render(
      <SettingsOverlay onClose={() => closed++}>
        <button type="button">Delete selected</button>
        <div role="dialog" aria-modal="true" aria-label="Delete items">
          <button type="button">Cancel</button>
        </div>
      </SettingsOverlay>,
    );
    const opener = view.getByRole("button", { name: "Delete selected" });
    opener.focus();
    rtl.fireEvent.keyDown(opener, { key: "Escape" });
    expect(closed).toBe(0);
    expect(view.getByRole("dialog", { name: "Settings" })).toBeTruthy();
  });

  test("Escape while a native <dialog open> is open leaves Settings open", () => {
    let closed = 0;
    const view = rtl.render(
      <SettingsOverlay onClose={() => closed++}>
        <button type="button">Your avatar</button>
        <dialog open aria-label="Your avatar">
          <button type="button">Cancel</button>
        </dialog>
      </SettingsOverlay>,
    );
    const opener = view.getByRole("button", { name: "Your avatar" });
    opener.focus();
    rtl.fireEvent.keyDown(opener, { key: "Escape" });
    expect(closed).toBe(0);
    expect(view.getByRole("dialog", { name: "Settings" })).toBeTruthy();
  });

  test("a click on the dimmed backdrop closes it", () => {
    const view = app();
    rtl.fireEvent.click(view.getByRole("button", { name: "Settings" }));
    // The dialog has its own "Close settings"; the backdrop is the mouse-only "Close".
    rtl.fireEvent.click(view.getByRole("button", { name: "Close" }));
    expect(view.queryByRole("dialog", { name: "Settings" })).toBeNull();
  });

  test("Tab and Shift+Tab stay inside the dialog", () => {
    const view = app();
    rtl.fireEvent.click(view.getByRole("button", { name: "Settings" }));
    const buttons = [...dialog(view).querySelectorAll("button")];
    const first = buttons[0] as HTMLButtonElement;
    const last = buttons.at(-1) as HTMLButtonElement;
    expect(buttons.length).toBeGreaterThan(2);

    last.focus();
    rtl.fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    first.focus();
    rtl.fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  test("a token-only tab says it needs an account inside the dialog, not in a pane", () => {
    const view = rtl.render(<App client={client()} initialTab="settings" />);
    expect(dialog(view)).toBeTruthy();
    expect(
      view.getByText(/Settings belongs to a signed-in account/),
    ).toBeTruthy();
    rtl.fireEvent.click(view.getByRole("button", { name: "Close settings" }));
    expect(view.queryByRole("dialog", { name: "Settings" })).toBeNull();
  });
});

describe("deep links still open the right section", () => {
  test("a #settings/brains link opens the dialog on Brains", () => {
    const view = app({ hash: "#settings/brains", initialTab: "settings" });
    expect(dialog(view)).toBeTruthy();
    expect(
      view.getByRole("region", { name: /AI Accounts|Brains/ }),
    ).toBeTruthy();
    expect(view.queryByText("the bots panel")).toBeNull();
  });

  test("a link followed inside a chat opens the dialog without reloading", async () => {
    const view = app();
    expect(view.queryByRole("dialog", { name: "Settings" })).toBeNull();
    // What ProviderModels' "#settings/brains" link and the bot-edit request do.
    await rtl.act(async () => {
      window.location.hash = "#settings/brains";
      window.dispatchEvent(new window.Event("hashchange"));
    });
    expect(dialog(view)).toBeTruthy();
    expect(
      view.getByRole("region", { name: /AI Accounts|Brains/ }),
    ).toBeTruthy();
  });

  test("an old #devices link opens the Devices section in the dialog", () => {
    window.location.hash = "#devices";
    const view = rtl.render(
      <App
        client={client()}
        initialTab="settings"
        initialConversationId={f.conversation.id}
        initialBots={[f.boss]}
        settings={
          <SettingsPage
            replaceUrl={() => {}}
            sections={{
              devices: <p>the devices panel</p>,
              registry: <p>the registry panel</p>,
            }}
          />
        }
      />,
    );
    expect(dialog(view)).toBeTruthy();
    expect(view.getByRole("region", { name: "Devices" }).textContent).toContain(
      "the devices panel",
    );
  });

  test("closing after a deep link returns to the chat behind it", () => {
    const view = app({ hash: "#settings/brains", initialTab: "settings" });
    expect(window.location.hash).toBe("#settings/brains");
    rtl.fireEvent.click(view.getByRole("button", { name: "Close settings" }));
    expect(view.queryByRole("dialog", { name: "Settings" })).toBeNull();
    expect(view.queryByRole("textbox", { name: "Message" })).toBeTruthy();
    // The first entry of a reload cannot go back inside the app: it is replaced with the
    // chat it was opened over, so the address still says where the person is.
    expect(window.history.state).toMatchObject({
      screen: "chats",
      conversationId: f.conversation.id,
    });
    expect(window.history.state.overlay).toBeUndefined();
  });
});

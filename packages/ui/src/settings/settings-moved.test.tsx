/**
 * OB-44: Devices, Registry and the profile moved into Settings, and their old fragments land
 * on the matching section. The other half of "one sidebar" (the bot bar itself) is
 * `mobile-nav-usage.test.tsx`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createStore, type HubClient, initialState } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { fixtures as f } from "@bokybot/protocol/testing";
import { App, DevicesTab, RegistryTab } from "../App.tsx";
import { AccountPanel } from "./AccountPanel.tsx";
import { authApi } from "./auth-api.ts";
import { ChatFontControl } from "./ChatFontControl.tsx";
import { ProfileCard } from "./ProfileCard.tsx";
import { SettingsPage } from "./SettingsPage.tsx";
import { ThemeControl } from "./ThemeControl.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  // OB-81: a test starts on a fresh entry, not on the previous test's pushed state.
  window.history.replaceState(null, "", "/");
});

const never = () => new Promise<never>(() => {});
const api = authApi({ fetch: never });

/** The real store and selectors, no socket; both panels read through the SDK. */
function client(): HubClient {
  return {
    store: createStore(initialState),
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
    botList: async () => ({ bots: [f.boss] }),
    registryList: async () => ({ entries: [] }),
    request: async (method: string) => {
      if (method === "usage.subscriptions" || method === "usage.apiBrains")
        return { accounts: [], providers: [] };
      throw new Error(`unmocked ${method}`);
    },
  } as unknown as HubClient;
}

/** The sections `boot.tsx` builds, with the account flow but no network behind it. */
function settingsPage(urls: string[] = []) {
  return (
    <SettingsPage
      replaceUrl={(url) => urls.push(url)}
      sections={{
        devices: (
          <DevicesTab auth={undefined} initialManageDeviceId={undefined} />
        ),
        registry: <RegistryTab auth={{ api, totp: false }} />,
        account: (
          <>
            <ProfileCard />
            <ThemeControl />
            <ChatFontControl />
            <AccountPanel api={api} onSignedOut={() => {}} />
          </>
        ),
      }}
    />
  );
}

async function until<T>(
  check: () => T | undefined | null | false,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${label}`);
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

describe("what moved into Settings", () => {
  test("Settings offers Devices, Registry and My account, each with its screen", async () => {
    const view = rtl.render(
      <App client={client()} initialTab="settings" settings={settingsPage()} />,
    );
    const q = rtl.within(view.container);
    const nav = rtl.within(
      q.getByRole("navigation", { name: "Settings sections" }),
    );
    // Basic mode hides Registry until switched to Advanced.
    expect(nav.queryByRole("button", { name: /Registry/ })).toBeNull();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Advanced" }));
    });
    for (const name of ["Devices", "Registry", "My account"])
      expect(nav.getByRole("button", { name: new RegExp(name) })).toBeTruthy();

    // The first section is the whole Devices screen, not a link to one.
    expect(q.getByRole("region", { name: "Devices" })).toBeTruthy();
    await until(
      () =>
        q.queryByText(
          "No devices yet. A device appears here after it joins the Hub.",
        ),
      "the devices list",
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(nav.getByRole("button", { name: /Registry/ }));
    });
    expect(q.getByRole("region", { name: "Registry" })).toBeTruthy();
    await until(
      () => q.queryByText("The registry is empty."),
      "the registry list",
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(nav.getByRole("button", { name: /My account/ }));
    });
    const account = q.getByRole("region", { name: "My account" });
    expect(account.textContent).toContain(f.owner.displayName);
    expect(
      rtl.within(account).getByRole("button", { name: "Your avatar" }),
    ).toBeTruthy();
    // Everyone who can sign in can still sign out, from the same section.
    expect(
      rtl.within(account).getByRole("button", { name: "Sign out" }),
    ).toBeTruthy();
    // The theme control the old shell's button used to be.
    for (const name of ["Light", "Dark", "System"])
      expect(rtl.within(account).getByRole("button", { name })).toBeTruthy();
    // Chat font size control sits below Theme in My account.
    for (const name of ["XS", "S", "M", "L", "XL"])
      expect(rtl.within(account).getByRole("button", { name })).toBeTruthy();
  });

  test("#devices lands on the Devices section", async () => {
    window.location.hash = "#devices";
    const view = rtl.render(
      <App client={client()} initialTab="settings" settings={settingsPage()} />,
    );
    expect(
      rtl.within(view.container).getByRole("region", { name: "Devices" }),
    ).toBeTruthy();
    // OB-81: the old link is canonicalised into the Settings entry itself — a correction,
    // so it replaces the entry and Back still leaves rather than walking the old address.
    expect(window.location.hash).toBe("#settings/devices");
    expect(window.history.state).toMatchObject({
      overlay: "settings",
      section: "devices",
      index: 0,
    });
    await rtl.act(async () => {});
  });

  for (const [hash, section] of [
    ["#tab=devices", "Devices"],
    ["#tab=registry", "Registry"],
  ] as const) {
    test(`the old ${hash} link lands on the ${section} section, not the first one (Sol, #440)`, async () => {
      window.location.hash = hash;
      const view = rtl.render(
        <App
          client={client()}
          initialTab="settings"
          settings={settingsPage()}
        />,
      );
      expect(
        rtl.within(view.container).getByRole("region", { name: section }),
      ).toBeTruthy();
      expect(window.location.hash).toBe(`#settings/${section.toLowerCase()}`);
      expect(window.history.state).toMatchObject({
        overlay: "settings",
        section: section.toLowerCase(),
      });
      await rtl.act(async () => {});
    });
  }

  test("#registry lands on the Registry section", async () => {
    window.location.hash = "#registry";
    const view = rtl.render(
      <App client={client()} initialTab="settings" settings={settingsPage()} />,
    );
    expect(
      rtl.within(view.container).getByRole("region", { name: "Registry" }),
    ).toBeTruthy();
    expect(window.location.hash).toBe("#settings/registry");
    await rtl.act(async () => {});
  });
});

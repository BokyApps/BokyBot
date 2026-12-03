/**
 * DF-18: a list's Add or Edit opens its editor where it was clicked. The browser measurement
 * (bounding boxes inside the scroll pane, at desktop and phone sizes) is
 * `testing/inline-editor-e2e.ts`; these pin the document order in the default suite, and fail
 * on the old behaviour, where the bot form and the device settings opened outside the row.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createStore,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Bot, BotId, Device } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { App, DevicesTab } from "../App.tsx";
import { BotsPanel } from "../bots/BotsPanel.tsx";
import { authApi } from "../settings/auth-api.ts";
import { SettingsPage } from "../settings/SettingsPage.tsx";

withDom();
afterEach(() => rtl.cleanup());

const never = () => new Promise<never>(() => {});
const api = authApi({ fetch: never });

// Not primary, so every row has the same buttons.
const { primary: _primary, ...plain } = f.boss;
const bot = (n: number): Bot => ({
  ...plain,
  id: `bot_inline${String(n).padStart(4, "0")}` as BotId,
  name: `Bot ${n}`,
});
const BOTS = [bot(1), bot(2), bot(3)];

function renderBots() {
  const view = rtl.render(
    <BotsPanel
      client={{
        botList: async () => ({ bots: BOTS }),
        botCreate: never,
        botUpdate: never,
        botDelete: never,
        skillCuratorStatus: never,
        providerList: never,
        providerTest: never,
      }}
      api={api}
      owner
      initialBots={BOTS}
      initialProviders={[]}
    />,
  );
  const q = rtl.within(view.container);
  const card = (name: string) =>
    q.getByRole("button", { name: `Configure ${name}` });
  return { q, card };
}

describe("the bots list (OB-40)", () => {
  for (const name of ["Bot 1", "Bot 2", "Bot 3"]) {
    test(`Configure on ${name} replaces the list with ${name}'s config, with focus in it`, async () => {
      const { q, card } = renderBots();
      await rtl.act(async () => {
        rtl.fireEvent.click(card(name));
      });
      const heading = q.getByRole("heading", { name: `Edit ${name}` });
      expect(heading).toBeTruthy();
      // The list is gone, and only one config is open.
      expect(q.queryByRole("button", { name: `Configure ${name}` })).toBeNull();
      expect(q.getAllByRole("heading", { name: /^Edit / })).toHaveLength(1);
      expect(
        heading
          .closest("form")
          ?.parentElement?.contains(document.activeElement),
      ).toBe(true);
    });
  }

  test("New bot replaces the list with the new bot's config", async () => {
    const { q } = renderBots();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "New bot" }));
    });
    expect(q.getByRole("heading", { name: "New bot" })).toBeTruthy();
    expect(q.queryByRole("button", { name: "Configure Bot 1" })).toBeNull();
  });

  test("Cancel closes the config, gives focus back to the card that opened it, and shows the list again", async () => {
    const { q, card } = renderBots();
    const opener = card("Bot 2");
    await rtl.act(async () => {
      rtl.fireEvent.click(opener);
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    });
    expect(q.queryByRole("heading", { name: "Edit Bot 2" })).toBeNull();
    expect(document.activeElement).toBe(
      q.getByRole("button", { name: "Configure Bot 2" }),
    );
  });
});

/** The app on the devices tab: the real store, and a Hub that never answers. */
function renderDevices(devices: readonly Device[]) {
  const state: HubState = {
    ...initialState,
    devices: Object.fromEntries(devices.map((d) => [d.id as string, d])),
  };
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
    deviceFacts: never,
  } as unknown as HubClient;
  const view = rtl.render(
    <App
      client={client}
      initialTab="devices"
      settings={
        <SettingsPage
          replaceUrl={() => {}}
          sections={{
            devices: (
              <DevicesTab auth={undefined} initialManageDeviceId={undefined} />
            ),
          }}
        />
      }
    />,
  );
  const q = rtl.within(view.container);
  const row = (name: string) =>
    (q.getByText(name, { selector: "span" }).closest("li") as HTMLElement) ??
    undefined;
  return { q, row };
}

describe("the devices list (DF-18)", () => {
  for (const device of [f.vm, f.pc, f.phone]) {
    test(`Settings on ${device.name} opens inside ${device.name}'s row, not above the list`, async () => {
      const { q, row } = renderDevices([f.vm, f.pc, f.phone]);
      const settings = rtl
        .within(row(device.name))
        .getByRole("button", { name: "Settings" });
      await rtl.act(async () => {
        rtl.fireEvent.click(settings);
      });
      const close = q.getByRole("button", { name: "Done" });
      expect(row(device.name).contains(close)).toBe(true);
      await rtl.act(async () => {
        rtl.fireEvent.click(close);
      });
      expect(q.queryByRole("button", { name: "Done" })).toBeNull();
      expect(document.activeElement).toBe(settings);
    });
  }
});

import { afterEach, expect, test } from "bun:test";
import { createStore, type HubClient } from "@bokybot/client";
import { HubProvider } from "@bokybot/client/react";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { HubSettingKey, HubSettings } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { BrainCards } from "../brains/BrainCards.tsx";
import { authApi } from "../settings/auth-api.ts";
import {
  DEFAULT_SETTINGS,
  FeaturesPanel,
  HubSettingsProvider,
  SCOPE_CUT_NOTE,
} from "./features.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});
const api = authApi({
  fetch: async () => {
    throw new Error("no network");
  },
});

function hub(
  settings: HubSettings = structuredClone(DEFAULT_SETTINGS),
  owner = true,
) {
  const calls: string[] = [];
  const store = createStore();
  const client = {
    store,
    connect: async () => {},
    close: async () => {},
    connection: {
      state: "live",
      user: owner ? f.owner : { ...f.owner, role: "member" },
    },
    subscribeConnection: () => () => {},
    botList: async () => ({ bots: [f.boss] }),
    request: async (
      method: string,
      params: { key?: HubSettingKey; value?: boolean },
    ) => {
      calls.push(method);
      if (method === "hub.settings.get") return structuredClone(settings);
      if (
        method === "hub.settings.set" &&
        params.key &&
        params.value !== undefined
      ) {
        if (params.key === "runtimeSandbox")
          settings.runtimeSandbox = params.value;
        else settings.features[params.key] = params.value;
        return structuredClone(settings);
      }
      if (method === "runtime.scan")
        return {
          harnesses: [
            {
              id: "codex",
              found: "system",
              tooOld: false,
              adapter: "ready",
              signIn: "signed-out",
            },
            {
              id: "claude-code",
              found: "system",
              tooOld: false,
              adapter: "ready",
              signIn: "signed-out",
            },
          ],
        };
      throw new Error(`unexpected method ${method}`);
    },
  } as unknown as HubClient;
  return { client, store, calls, settings };
}

const ALL_OFF: HubSettings = {
  features: {
    sharing: false,
    routines: false,
    projects: false,
    devices: false,
  },
  runtimeSandbox: true,
};

test("out-of-the-box defaults keep routines, projects and devices on and sharing off", () => {
  expect(DEFAULT_SETTINGS.features).toEqual({
    sharing: false,
    routines: true,
    projects: true,
    devices: true,
  });
});

test("an area that is off has no button in the bar, and its fragment falls back to Chats without calling it", async () => {
  for (const tab of ["routines", "tasks"] as const) {
    const h = hub(structuredClone(ALL_OFF));
    const view = rtl.render(
      <App client={h.client} initialTab={tab} initialBots={[f.boss]} />,
    );
    await rtl.act(async () => {});
    const q = rtl.within(view.container);
    // OB-44: the Primary nav is gone; a switched-off area has no icon beside the gear.
    expect(q.queryByRole("navigation", { name: "Primary" })).toBeNull();
    expect(q.queryByRole("button", { name: /Routines|Tasks/ })).toBeNull();
    expect(q.getByRole("button", { name: "Settings" })).toBeTruthy();
    // The off screen fell back to the chats, and nothing of the refused area was asked for.
    expect(q.getByText(/No conversations yet/)).toBeTruthy();
    expect(
      h.calls.filter((m) => /^(routine|task|project|device)\./.test(m)),
    ).toEqual([]);
    expect(h.calls.filter((m) => m === "hub.settings.get")).toHaveLength(1);
    await rtl.act(async () => view.unmount());
  }
});

test("Devices moved into Settings, so its old fragment opens Settings instead of a tab", async () => {
  const h = hub(structuredClone(ALL_OFF));
  const view = rtl.render(<App client={h.client} initialTab="devices" />);
  await rtl.act(async () => {});
  const q = rtl.within(view.container);
  // A token-only tab has no account to show, and no Devices RPC is sent for a hidden area.
  expect(q.getByText(/Settings belongs to a signed-in account/)).toBeTruthy();
  expect(h.calls.filter((m) => /^device\./.test(m))).toEqual([]);
});

test("the owner's feature toggles restore the bar icons and settings stream changes hide them in another connected client", async () => {
  const h = hub(structuredClone(ALL_OFF));
  const view = rtl.render(
    <App
      client={h.client}
      initialTab="settings"
      settings={<FeaturesPanel totp={false} />}
    />,
  );
  await rtl.act(async () => {});
  const q = rtl.within(view.container);
  // FeaturesPanel lives inside Settings → Features & labs, so it shows "Off" rather than
  // pointing back to Settings → Advanced.
  expect(q.getAllByText(/· Off/)).toHaveLength(4);
  expect(
    q.queryByText(new RegExp(SCOPE_CUT_NOTE.replace(/[()]/g, "\\$&"))),
  ).toBeNull();
  for (const name of ["Routines", "Tasks"]) {
    await rtl.act(async () =>
      rtl.fireEvent.click(
        q.getByRole("switch", { name: new RegExp(`^${name}`) }),
      ),
    );
    expect(q.getByRole("button", { name: new RegExp(name) })).toBeTruthy();
  }
  // Once Tasks is enabled for the owner, Routines lives inside Tasks instead of duplicating in the sidebar.
  expect(q.queryByRole("button", { name: /Routines/ })).toBeNull();
  await rtl.act(async () =>
    h.store.applyEvents([
      {
        seq: 1,
        ts: 1,
        type: "hub.settings.changed",
        data: { settings: structuredClone(ALL_OFF) },
      },
    ]),
  );
  expect(q.queryByRole("button", { name: /Routines/ })).toBeNull();
  expect(q.queryByRole("button", { name: /Tasks/ })).toBeNull();
});

test("OB-105: the brain cards have no Hub-wide sandbox switch or badge, even with the old setting stored off", async () => {
  const h = hub({
    ...structuredClone(DEFAULT_SETTINGS),
    runtimeSandbox: false,
  });
  const view = rtl.render(
    <HubProvider client={h.client}>
      <HubSettingsProvider>
        <BrainCards client={h.client} api={api} totp={false} />
      </HubSettingsProvider>
    </HubProvider>,
  );
  await rtl.act(async () => {});
  const q = rtl.within(view.container);
  for (const name of ["Codex", "Claude Code"])
    expect(q.getByRole("heading", { name })).toBeTruthy();
  expect(q.queryByText("Sandbox off")).toBeNull();
  expect(
    q.queryByRole("switch", {
      name: "Run Codex and Claude Code in their OS sandbox",
    }),
  ).toBeNull();
});

test("a member sees no owner settings section", async () => {
  const h = hub(undefined, false);
  const view = rtl.render(
    <HubProvider client={h.client}>
      <HubSettingsProvider>
        <FeaturesPanel totp={false} />
      </HubSettingsProvider>
    </HubProvider>,
  );
  await rtl.act(async () => {});
  expect(rtl.within(view.container).queryByRole("switch")).toBeNull();
  expect(h.calls).toEqual(["hub.settings.get"]);
});

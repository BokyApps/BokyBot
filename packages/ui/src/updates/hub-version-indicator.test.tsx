import { afterEach, describe, expect, test } from "bun:test";
import { createStore, HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { HubUpdateStatus } from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { phoneViewport } from "../../testing/phone.ts";
import { App } from "../App.tsx";
import { SettingsPage } from "../settings/SettingsPage.tsx";
import { UiModeProvider } from "../shared/ui-mode.tsx";
import { HubUpdatesPanel } from "./HubUpdateControl.tsx";
import {
  formatHubVersionDisplay,
  HubVersionIndicator,
  SOFTWARE_UPDATES_SECTION_ID,
} from "./HubVersionIndicator.tsx";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

function baseStatus(over: Partial<HubUpdateStatus> = {}): HubUpdateStatus {
  return {
    state: "idle",
    mode: "docker-compose",
    channel: "release",
    canApply: true,
    currentVersion: "v0.8.3.0",
    currentCommit: "1ff44ce9999",
    latestVersion: "v0.8.3.0",
    latestCommit: "1ff44ce9999",
    releaseNotes: null,
    releaseUrl: null,
    publishedAt: null,
    checkedAt: 1_791_000_000_000,
    dismissedVersion: null,
    error: null,
    progressMessage: null,
    requestId: null,
    ...over,
  };
}

function makeMockClient(
  initial: HubUpdateStatus | null,
  options: { reject?: boolean; pending?: boolean } = {},
) {
  let seq = 1;
  const store = createStore();
  const connListeners = new Set<() => void>();
  let resolveStatus: ((v: HubUpdateStatus | null) => void) | undefined;

  const pushEvent = (next: HubUpdateStatus) => {
    seq += 1;
    store.applyEvents([
      {
        seq,
        ts: Date.now(),
        type: "hub.update.changed",
        data: { status: next },
      },
    ]);
  };

  const client = {
    store,
    get state() {
      return "live" as const;
    },
    subscribeConnection(cb: () => void) {
      connListeners.add(cb);
      return () => connListeners.delete(cb);
    },
    hubUpdateStatus: async () => {
      if (options.reject) throw new Error("Method not found");
      if (options.pending) {
        return await new Promise<HubUpdateStatus | null>((resolve) => {
          resolveStatus = resolve;
        });
      }
      return initial ? structuredClone(initial) : null;
    },
  } as unknown as HubClient;

  return {
    client,
    pushEvent,
    resolvePending: (next: HubUpdateStatus | null) => resolveStatus?.(next),
  };
}

async function until<T>(
  check: () => T | undefined | null | false,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

async function connectWithVersion(
  status: HubUpdateStatus,
  user = f.owner,
): Promise<HubClient> {
  const hub = await FakeHub.start({
    bots: [f.boss],
    devices: [f.pc],
    user,
    initialEvents: f.events.slice(0, 17) as never,
  });
  hubs.push(hub);
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 2000,
  });
  clients.push(client);
  client.botList = async () => ({ bots: [f.boss] });
  client.hubUpdateStatus = async () => structuredClone(status);
  return client;
}

describe("formatHubVersionDisplay", () => {
  test("formats 4-part and 3-part tagged releases cleanly with tooltip and WCAG 2.5.3 label", () => {
    const v4 = formatHubVersionDisplay(
      baseStatus({ currentVersion: "v0.8.3.0", currentCommit: "abc1234dead" }),
    );
    expect(v4).toEqual({
      label: "v0.8.3.0",
      tooltip: "BokyBot v0.8.3.0 (abc1234) — Open Software updates",
      ariaLabel: "v0.8.3.0 — Open Software updates",
    });

    const bare = formatHubVersionDisplay(
      baseStatus({ currentVersion: "0.8.2", currentCommit: null }),
    );
    expect(bare).toEqual({
      label: "v0.8.2",
      tooltip: "BokyBot v0.8.2 — Open Software updates",
      ariaLabel: "v0.8.2 — Open Software updates",
    });

    const mainRelease = formatHubVersionDisplay(
      baseStatus({
        channel: "branch",
        currentVersion: "v0.9.0.0",
        currentCommit: "f294382d92b7624e",
      }),
    );
    expect(mainRelease).toEqual({
      label: "v0.9.0.0",
      tooltip: "BokyBot v0.9.0.0 (f294382) — Open Software updates",
      ariaLabel: "v0.9.0.0 — Open Software updates",
    });

    const withBuildMeta = formatHubVersionDisplay(
      baseStatus({
        channel: "branch",
        currentVersion: "v0.9.0.0+f294382",
        currentCommit: null,
      }),
    );
    expect(withBuildMeta).toEqual({
      label: "v0.9.0.0",
      tooltip: "BokyBot v0.9.0.0 (f294382) — Open Software updates",
      ariaLabel: "v0.9.0.0 — Open Software updates",
    });
  });

  test("formats untagged dev commits cleanly", () => {
    expect(
      formatHubVersionDisplay(
        baseStatus({ currentVersion: "dev-9876543210", currentCommit: null }),
      ),
    ).toEqual({
      label: "dev-9876543",
      tooltip: "BokyBot dev (9876543) — Open Software updates",
      ariaLabel: "dev-9876543 — Open Software updates",
    });

    expect(
      formatHubVersionDisplay(
        baseStatus({ currentVersion: "dev", currentCommit: "1ff44ce000" }),
      ),
    ).toEqual({
      label: "dev-1ff44ce",
      tooltip: "BokyBot dev (1ff44ce) — Open Software updates",
      ariaLabel: "dev-1ff44ce — Open Software updates",
    });

    expect(
      formatHubVersionDisplay(
        baseStatus({ currentVersion: "dev", currentCommit: null }),
      ),
    ).toEqual({
      label: "dev",
      tooltip: "BokyBot dev — Open Software updates",
      ariaLabel: "dev — Open Software updates",
    });
  });

  test("returns null when metadata is missing or empty", () => {
    expect(formatHubVersionDisplay(undefined)).toBeNull();
    expect(
      formatHubVersionDisplay(
        baseStatus({ currentVersion: null, currentCommit: null }),
      ),
    ).toBeNull();
  });

  test("includes update info in tooltip for z-level updates, stays quiet for a-only updates", () => {
    const zUpdate = formatHubVersionDisplay(
      baseStatus({
        state: "available",
        currentVersion: "v0.8.2.0",
        currentCommit: "1ff44ce",
        latestVersion: "v0.8.3.0",
        bumpLevel: "z",
        notifyInApp: true,
      }),
    );
    expect(zUpdate?.tooltip).toContain("Update v0.8.3.0 available");
    expect(zUpdate?.ariaLabel).toBe(
      "v0.8.2.0 (v0.8.3.0 available) — Open Software updates",
    );

    const aOnly = formatHubVersionDisplay(
      baseStatus({
        state: "available",
        currentVersion: "v0.8.3.0",
        currentCommit: "1ff44ce",
        latestVersion: "v0.8.3.1",
        bumpLevel: "a",
        notifyInApp: false,
      }),
    );
    expect(aOnly?.tooltip).not.toContain("available");
    expect(aOnly?.ariaLabel).toBe("v0.8.3.0 — Open Software updates");
  });
});

describe("HubVersionIndicator", () => {
  test("renders running version with tabular-nums, tooltip, and invokes onOpenUpdates on click", async () => {
    const { client } = makeMockClient(
      baseStatus({ currentVersion: "v0.8.3.0", currentCommit: "1ff44ce" }),
    );
    let opened = 0;
    const view = rtl.render(
      <HubVersionIndicator
        client={client}
        isOwner
        onOpenUpdates={() => {
          opened += 1;
        }}
      />,
    );

    const btn = await until(
      () => view.queryByTestId("hub-version-indicator"),
      "version indicator button",
    );
    expect(btn.textContent).toBe("v0.8.3.0");
    expect(btn.className).toContain("tabular-nums");
    expect(btn.getAttribute("title")).toBe(
      "BokyBot v0.8.3.0 (1ff44ce) — Open Software updates",
    );
    expect(btn.getAttribute("aria-label")).toBe(
      "v0.8.3.0 — Open Software updates",
    );

    rtl.fireEvent.click(btn);
    expect(opened).toBe(1);
  });

  test("falls back gracefully before version metadata loads, on RPC error, and for non-owners", async () => {
    const pending = makeMockClient(null, { pending: true });
    const pendingView = rtl.render(
      <HubVersionIndicator
        client={pending.client}
        isOwner
        onOpenUpdates={() => {}}
      />,
    );
    expect(pendingView.queryByTestId("hub-version-indicator")).toBeNull();

    // Once metadata resolves, it appears cleanly.
    await rtl.act(async () => {
      pending.resolvePending(baseStatus({ currentVersion: "v0.8.3.0" }));
    });
    const loaded = await until(
      () => pendingView.queryByTestId("hub-version-indicator"),
      "resolved version indicator",
    );
    expect(loaded.textContent).toBe("v0.8.3.0");
    pendingView.unmount();

    // Older Hub / RPC error stays empty without crashing.
    const failing = makeMockClient(null, { reject: true });
    const failView = rtl.render(
      <HubVersionIndicator
        client={failing.client}
        isOwner
        onOpenUpdates={() => {}}
      />,
    );
    await rtl.act(() => new Promise((r) => setTimeout(r, 20)));
    expect(failView.queryByTestId("hub-version-indicator")).toBeNull();
    failView.unmount();

    // Non-owner never renders the owner-only version/updates shortcut.
    const member = makeMockClient(baseStatus({ currentVersion: "v0.8.3.0" }));
    const memberView = rtl.render(
      <HubVersionIndicator
        client={member.client}
        isOwner={false}
        onOpenUpdates={() => {}}
      />,
    );
    await rtl.act(() => new Promise((r) => setTimeout(r, 20)));
    expect(memberView.queryByTestId("hub-version-indicator")).toBeNull();
  });

  test("updates reactively when hub.update.changed arrives in store", async () => {
    const { client, pushEvent } = makeMockClient(
      baseStatus({ currentVersion: "v0.8.2" }),
    );
    const view = rtl.render(
      <HubVersionIndicator client={client} isOwner onOpenUpdates={() => {}} />,
    );
    const btn = await until(
      () => view.queryByTestId("hub-version-indicator"),
      "initial version",
    );
    expect(btn.textContent).toBe("v0.8.2");

    await rtl.act(async () => {
      pushEvent(baseStatus({ currentVersion: "v0.8.3.0" }));
    });
    expect(btn.textContent).toBe("v0.8.3.0");
  });

  test("HubUpdatesPanel renders release version with commit once and avoids duplicating SHA on legacy dev-<sha>", async () => {
    const modern = makeMockClient(
      baseStatus({
        channel: "branch",
        currentVersion: "v0.9.0.0",
        currentCommit: "f294382d92b7624e",
      }),
    );
    const v1 = rtl.render(
      <HubUpdatesPanel client={modern.client} totp={false} />,
    );
    await rtl.within(v1.container).findByText("v0.9.0.0 (f294382)");
    v1.unmount();

    const legacy = makeMockClient(
      baseStatus({
        channel: "branch",
        currentVersion: "dev-f294382",
        currentCommit: "f294382d92b7624e",
      }),
    );
    const v2 = rtl.render(
      <HubUpdatesPanel client={legacy.client} totp={false} />,
    );
    const dd2 = await rtl.within(v2.container).findByText("dev-f294382");
    expect(dd2.textContent).toBe("dev-f294382");
    v2.unmount();
  });

  test("clicking version indicator in App opens Settings directly to Software updates on desktop and mobile", async () => {
    for (const mobile of [false, true]) {
      const restore = mobile ? phoneViewport() : undefined;
      window.history.replaceState(null, "", "/");
      window.localStorage.removeItem("bokybot:ui-mode");
      try {
        const client = await connectWithVersion(
          baseStatus({ currentVersion: "v0.8.3.0", currentCommit: "abc1234" }),
        );
        const view = rtl.render(
          <UiModeProvider>
            <App
              client={client}
              initialTab="chats"
              settings={
                <SettingsPage
                  title={false}
                  sections={{
                    bots: <p>Bots section</p>,
                    advanced: <HubUpdatesPanel client={client} totp={false} />,
                  }}
                />
              }
            />
          </UiModeProvider>,
        );

        await until(
          () => client.connection.state === "live",
          "live connection",
        );
        const btn = await until(
          () => view.queryByTestId("hub-version-indicator"),
          `version indicator (${mobile ? "mobile" : "desktop"})`,
        );
        expect(btn.textContent).toBe("v0.8.3.0");

        // On mobile, verify it lives inside the sidebar footer (above MobileTabBar, never inside it).
        const aside = view.container.querySelector("aside");
        expect(aside?.contains(btn)).toBe(true);
        if (mobile) {
          const tabBar = view.getByRole("navigation", { name: "Primary" });
          expect(tabBar.contains(btn)).toBe(false);
        }

        await rtl.act(async () => {
          rtl.fireEvent.click(btn);
        });

        // Opens Settings overlay directly to the Software updates panel even in Basic mode.
        const dialog = await until(
          () => view.queryByRole("dialog", { name: "Settings" }),
          "Settings dialog",
        );
        const updatesSection = await until(
          () => dialog.querySelector(`#${SOFTWARE_UPDATES_SECTION_ID}`),
          "Software updates section",
        );
        expect(updatesSection.textContent).toContain("Software updates");
        expect(updatesSection.textContent).toContain("v0.8.3.0");
        view.unmount();
      } finally {
        restore?.();
      }
    }
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import {
  createStore,
  DesktopOpenError,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  type DesktopBoxId,
  type DesktopBoxView,
  type DesktopDeviceView,
  type Device,
  DeviceId,
  ErrorCode,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import {
  ChatDesktopControl,
  ChatView,
  DESKTOP_NO_RUNTIME_TEXT,
  DESKTOP_UNSUPPORTED_TEXT,
  desktopStateText,
  FIRST_PULL_NOTE,
  selectBotDesktopTargets,
  summarizeDesktopTargets,
} from "./index.ts";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const onlinePc: Device = { ...f.pc, status: "online" };
const onlineVm: Device = { ...f.vm, status: "online" };
const offlineVm: Device = { ...f.vm, status: "offline" };
const onlinePhone: Device = { ...f.phone, status: "online" };
const sharedDevice: Device = {
  ...f.pc,
  id: DeviceId.parse("dev_shared001"),
  userId: f.member.id,
  name: "Partner's PC",
  status: "online",
};

function makeBox(
  deviceId: Device["id"],
  overrides: Partial<DesktopBoxView> = {},
): DesktopBoxView {
  return {
    id: "dsb_desk0000001" as DesktopBoxId,
    deviceId,
    name: "Desktop",
    state: "running",
    createdAt: 1_791_000_000_000,
    ...overrides,
  };
}

function makeDesktop(
  deviceId: Device["id"],
  overrides: Partial<DesktopDeviceView> = {},
): DesktopDeviceView {
  return {
    deviceId,
    online: true,
    runtime: "podman",
    boxes: [],
    ...overrides,
  };
}

describe("desktop-control pure helpers", () => {
  test("maps every box state to a fixed plain-English label", () => {
    expect(
      desktopStateText(
        makeBox(onlinePc.id, { state: "pulling", progress: 42 }),
      ),
    ).toBe("Downloading 42%");
    expect(desktopStateText(makeBox(onlinePc.id, { state: "pulling" }))).toBe(
      "Downloading",
    );
    expect(desktopStateText(makeBox(onlinePc.id, { state: "starting" }))).toBe(
      "Starting",
    );
    expect(desktopStateText(makeBox(onlinePc.id, { state: "running" }))).toBe(
      "Running",
    );
    expect(desktopStateText(makeBox(onlinePc.id, { state: "stopped" }))).toBe(
      "Stopped",
    );
    expect(desktopStateText(makeBox(onlinePc.id, { state: "error" }))).toBe(
      "Needs attention",
    );
  });

  test("filters to owned, online, non-mobile, non-revoked devices allowed for the bot", () => {
    const revoked: Device = {
      ...onlinePc,
      id: DeviceId.parse("dev_revoked01"),
      revokedAt: 1_791_000_000_000,
    };
    const restrictedBot: Bot = {
      ...f.boss,
      allowedDevices: [onlinePc.id, sharedDevice.id],
    };
    const targets = selectBotDesktopTargets({
      bot: restrictedBot,
      me: f.owner.id,
      devices: [
        onlinePc,
        onlineVm,
        offlineVm,
        onlinePhone,
        sharedDevice,
        revoked,
      ],
      desktops: { [onlinePc.id]: makeDesktop(onlinePc.id) },
    });
    expect(targets.map((t) => t.device.id)).toEqual([onlinePc.id]);
  });

  test("drops non-runnable devices when another eligible device can run a desktop", () => {
    const targets = selectBotDesktopTargets({
      bot: f.boss,
      me: f.owner.id,
      devices: [onlinePc, onlineVm],
      desktops: {
        [onlinePc.id]: makeDesktop(onlinePc.id, { runtime: null, boxes: [] }),
        [onlineVm.id]: makeDesktop(onlineVm.id, {
          runtime: "podman",
          boxes: [],
        }),
      },
    });
    expect(targets.map((t) => t.device.id)).toEqual([onlineVm.id]);
  });

  test("sorts running devices ahead of starting and stopped devices", () => {
    const targets = selectBotDesktopTargets({
      bot: f.boss,
      me: f.owner.id,
      devices: [onlinePc, onlineVm],
      desktops: {
        [onlinePc.id]: makeDesktop(onlinePc.id, {
          boxes: [makeBox(onlinePc.id, { state: "stopped" })],
        }),
        [onlineVm.id]: makeDesktop(onlineVm.id, {
          boxes: [makeBox(onlineVm.id, { state: "running" })],
        }),
      },
    });
    expect(targets.map((t) => t.device.id)).toEqual([onlineVm.id, onlinePc.id]);
    expect(summarizeDesktopTargets(targets)).toEqual({
      hasRunning: true,
      hasSettling: false,
      runningCount: 1,
      defaultDeviceId: onlineVm.id,
    });
  });
});

describe("ChatDesktopControl interactive flows", () => {
  test("running state shows live active dot, Open Desktop, and Turn Off Desktop", async () => {
    const box = makeBox(onlinePc.id, { state: "running" });
    const openedRefs: Array<{ deviceId?: string | undefined; boxId: string }> =
      [];
    const openedUrls: string[] = [];
    const stopped: Array<{ deviceId: string; boxId: string }> = [];

    const view = rtl.render(
      <ChatDesktopControl
        bot={f.boss}
        me={f.owner.id}
        devices={[onlinePc]}
        desktops={{ [onlinePc.id]: makeDesktop(onlinePc.id, { boxes: [box] }) }}
        onStart={async () => {}}
        onStop={async (deviceId, boxId) => {
          stopped.push({ deviceId, boxId });
        }}
        openBox={async (ref) => {
          openedRefs.push(ref);
          return { url: `/desktop/${ref.boxId}/` };
        }}
        openWindow={(url) => {
          openedUrls.push(url);
          return {} as Window;
        }}
      />,
    );

    const trigger = view.getByTestId("chat-desktop-button");
    expect(trigger.getAttribute("data-desktop-state")).toBe("running");
    expect(trigger.getAttribute("aria-label")).toBe("Desktop (running)");
    expect(view.getByTestId("chat-desktop-live-dot")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(trigger);
    });

    const openBtn = view.getByRole("button", { name: "Open Desktop" });
    const stopBtn = view.getByRole("button", { name: "Turn Off Desktop" });
    expect(openBtn).toBeTruthy();
    expect(stopBtn).toBeTruthy();
    expect(view.queryByRole("button", { name: "Turn on desktop" })).toBeNull();
    // Single-device default has no device switcher chrome.
    expect(view.queryByRole("group", { name: "Choose device" })).toBeNull();

    // Open Desktop mints the session, opens a tab, and closes the popover.
    await rtl.act(async () => {
      rtl.fireEvent.click(openBtn);
    });
    expect(openedRefs).toEqual([{ deviceId: onlinePc.id, boxId: box.id }]);
    expect(openedUrls).toEqual([`/desktop/${box.id}/`]);
    expect(view.queryByTestId("chat-desktop-popover")).toBeNull();

    // Reopen and click Turn Off Desktop.
    await rtl.act(async () => {
      rtl.fireEvent.click(trigger);
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Turn Off Desktop" }),
      );
    });
    expect(stopped).toEqual([{ deviceId: onlinePc.id, boxId: box.id }]);
  });

  test("stopped state offers Turn on desktop and transitions live through pulling to running", async () => {
    const started: string[] = [];
    const props = {
      bot: f.boss,
      me: f.owner.id,
      devices: [onlinePc],
      onStart: async (deviceId: Device["id"]) => {
        started.push(deviceId);
      },
      onStop: async () => {},
    };

    const view = rtl.render(
      <ChatDesktopControl
        {...props}
        desktops={{ [onlinePc.id]: makeDesktop(onlinePc.id, { boxes: [] }) }}
      />,
    );

    const trigger = view.getByTestId("chat-desktop-button");
    expect(trigger.getAttribute("data-desktop-state")).toBe("idle");
    expect(view.queryByTestId("chat-desktop-live-dot")).toBeNull();

    await rtl.act(async () => {
      rtl.fireEvent.click(trigger);
    });
    expect(view.container.textContent).toContain(FIRST_PULL_NOTE);
    const turnOn = view.getByRole("button", { name: "Turn on desktop" });
    expect(view.queryByRole("button", { name: "Open Desktop" })).toBeNull();
    expect(view.queryByRole("button", { name: "Turn Off Desktop" })).toBeNull();

    await rtl.act(async () => {
      rtl.fireEvent.click(turnOn);
    });
    expect(started).toEqual([onlinePc.id]);

    // Live update: image downloading at 42%
    view.rerender(
      <ChatDesktopControl
        {...props}
        desktops={{
          [onlinePc.id]: makeDesktop(onlinePc.id, {
            boxes: [makeBox(onlinePc.id, { state: "pulling", progress: 42 })],
          }),
        }}
      />,
    );
    expect(
      view
        .getByTestId("chat-desktop-button")
        .getAttribute("data-desktop-state"),
    ).toBe("starting");
    expect(view.getByTestId("chat-desktop-starting-dot")).toBeTruthy();
    expect(view.getByTestId("chat-desktop-popover").textContent).toContain(
      "Downloading 42%",
    );
    expect(view.queryByRole("button", { name: "Turn on desktop" })).toBeNull();

    // Live update: desktop is now running -> immediately switches to Open Desktop & Turn Off Desktop
    view.rerender(
      <ChatDesktopControl
        {...props}
        desktops={{
          [onlinePc.id]: makeDesktop(onlinePc.id, {
            boxes: [makeBox(onlinePc.id, { state: "running" })],
          }),
        }}
      />,
    );
    expect(view.getByTestId("chat-desktop-live-dot")).toBeTruthy();
    expect(view.getByRole("button", { name: "Open Desktop" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Turn Off Desktop" })).toBeTruthy();

    // Live update: desktop turned off -> dot disappears and Turn on desktop returns
    view.rerender(
      <ChatDesktopControl
        {...props}
        desktops={{
          [onlinePc.id]: makeDesktop(onlinePc.id, {
            boxes: [makeBox(onlinePc.id, { state: "stopped" })],
          }),
        }}
      />,
    );
    expect(view.queryByTestId("chat-desktop-live-dot")).toBeNull();
    expect(view.getByRole("button", { name: "Turn on desktop" })).toBeTruthy();
  });

  test("handles popup-blocked fallback and safe error messages", async () => {
    const box = makeBox(onlinePc.id, { state: "running" });
    const view = rtl.render(
      <ChatDesktopControl
        bot={f.boss}
        me={f.owner.id}
        devices={[onlinePc]}
        desktops={{ [onlinePc.id]: makeDesktop(onlinePc.id, { boxes: [box] }) }}
        onStart={async () => {}}
        onStop={async () => {}}
        openBox={async () => ({ url: `/desktop/${box.id}/` })}
        openWindow={() => null}
        initialOpen
      />,
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Open Desktop" }));
    });
    const fallback = view.getByRole("link", {
      name: "tap here to open desktop",
    });
    expect(fallback.getAttribute("href")).toBe(`/desktop/${box.id}/`);

    // Signed-out DesktopOpenError shows safe account guidance.
    view.rerender(
      <ChatDesktopControl
        bot={f.boss}
        me={f.owner.id}
        devices={[onlinePc]}
        desktops={{ [onlinePc.id]: makeDesktop(onlinePc.id, { boxes: [box] }) }}
        onStart={async () => {}}
        onStop={async () => {}}
        openBox={async () => {
          throw new DesktopOpenError(401, "signed_out", "Sign in again");
        }}
        initialOpen
      />,
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Open Desktop" }));
    });
    expect(view.getByRole("alert").textContent).toContain("Sign in");
  });

  test("supports multi-device switching cleanly and defaults to the running device", async () => {
    const runningBox = makeBox(onlineVm.id, { state: "running" });
    const view = rtl.render(
      <ChatDesktopControl
        bot={f.boss}
        me={f.owner.id}
        devices={[onlinePc, onlineVm]}
        desktops={{
          [onlinePc.id]: makeDesktop(onlinePc.id, { boxes: [] }),
          [onlineVm.id]: makeDesktop(onlineVm.id, { boxes: [runningBox] }),
        }}
        onStart={async () => {}}
        onStop={async () => {}}
        initialOpen
      />,
    );

    const group = view.getByRole("group", { name: "Choose device" });
    expect(group).toBeTruthy();
    // Defaults to onlineVm because it has the running desktop.
    expect(view.getByRole("button", { name: "Open Desktop" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Turn Off Desktop" })).toBeTruthy();

    // Switch to onlinePc -> shows Turn on desktop.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(group).getByRole("button", { name: onlinePc.name }),
      );
    });
    expect(view.getByRole("button", { name: "Turn on desktop" })).toBeTruthy();
    expect(view.queryByRole("button", { name: "Open Desktop" })).toBeNull();
  });

  test("explains missing runtime or outdated node cleanly and hides when no eligible device is online", async () => {
    const noDevices = rtl.render(
      <ChatDesktopControl
        bot={f.boss}
        me={f.owner.id}
        devices={[offlineVm, onlinePhone, sharedDevice]}
        desktops={{}}
        onStart={async () => {}}
        onStop={async () => {}}
      />,
    );
    expect(noDevices.queryByTestId("chat-desktop-button")).toBeNull();

    const noRuntime = rtl.render(
      <ChatDesktopControl
        bot={f.boss}
        me={f.owner.id}
        devices={[onlinePc]}
        desktops={{
          [onlinePc.id]: makeDesktop(onlinePc.id, { runtime: null }),
        }}
        onStart={async () => {}}
        onStop={async () => {}}
        initialOpen
      />,
    );
    expect(noRuntime.container.textContent).toContain(DESKTOP_NO_RUNTIME_TEXT);
    expect(
      noRuntime.queryByRole("button", { name: "Turn on desktop" }),
    ).toBeNull();

    const unsupported = rtl.render(
      <ChatDesktopControl
        bot={f.boss}
        me={f.owner.id}
        devices={[onlinePc]}
        desktops={{
          [onlinePc.id]: makeDesktop(onlinePc.id, {
            runtime: null,
            supported: false,
          }),
        }}
        onStart={async () => {}}
        onStop={async () => {}}
        initialOpen
      />,
    );
    expect(unsupported.container.textContent).toContain(
      DESKTOP_UNSUPPORTED_TEXT,
    );

    // MethodNotFound on start maps to the safe update message.
    const startUnsupported = rtl.render(
      <ChatDesktopControl
        bot={f.boss}
        me={f.owner.id}
        devices={[onlinePc]}
        desktops={{ [onlinePc.id]: makeDesktop(onlinePc.id) }}
        onStart={async () => {
          throw { code: ErrorCode.MethodNotFound };
        }}
        onStop={async () => {}}
        initialOpen
      />,
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(
        startUnsupported.getByRole("button", { name: "Turn on desktop" }),
      );
    });
    expect(startUnsupported.getByRole("alert").textContent).toBe(
      DESKTOP_UNSUPPORTED_TEXT,
    );
  });

  test("renders inside ChatView header with mobile-safe layout, Escape focus return, and escaped device name", async () => {
    const hostileDevice: Device = {
      ...onlinePc,
      name: "<img src=x onerror=alert(1)>",
    };
    const stoppedRuns: string[] = [];
    const view = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[f.answer]}
        bots={[f.boss]}
        activeBotId={f.boss.id}
        me={f.owner.id}
        devices={[hostileDevice]}
        desktops={{
          [hostileDevice.id]: makeDesktop(hostileDevice.id, {
            boxes: [makeBox(hostileDevice.id, { state: "running" })],
          }),
        }}
        activeRun={{ ...f.run, status: "running" }}
        onStopRun={(id) => stoppedRuns.push(id)}
        onSelect={() => {}}
        onSend={async () => {}}
        onCreateTopic={async () => undefined}
        onRestart={async () => ({ stopped: 0, cleared: 0 })}
        onDesktopStart={async () => {}}
        onDesktopStop={async () => {}}
      />,
    );

    const trigger = view.getByTestId("chat-desktop-button");
    expect(trigger.className).toContain("min-h-11");
    expect(trigger.className).toContain("min-w-11");
    expect(trigger.className).toContain("shrink-0");

    await rtl.act(async () => {
      rtl.fireEvent.click(trigger);
    });
    const popover = view.getByTestId("chat-desktop-popover");
    // Mobile-safe full-width inset + scroll containment; no raw HTML injection.
    expect(popover.className).toContain("fixed inset-x-3");
    expect(popover.className).toContain("overscroll-contain");
    expect(popover.querySelector("img")).toBeNull();
    expect(popover.textContent).toContain("<img src=x onerror=alert(1)>");

    // Pressing Escape closes the popover without cancelling the active run.
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(view.queryByTestId("chat-desktop-popover")).toBeNull();
    expect(stoppedRuns).toEqual([]);
    expect(document.activeElement).toBe(trigger);
  });
});

describe("ChatTab live desktop sync", () => {
  test("fetches desktop status on live connect and reacts immediately to desktop.updated events", async () => {
    let seq = 1;
    const listed: string[] = [];
    const state: HubState = {
      ...initialState,
      conversations: { [f.conversation.id]: f.conversation },
      devices: { [onlinePc.id]: onlinePc },
    };
    const store = createStore(state);
    const client = {
      store,
      connection: {
        state: "live" as const,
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
      conversationMessages: async () => ({
        messages: [f.answer],
        hasMore: false,
      }),
      desktopList: async (deviceId: Device["id"]) => {
        listed.push(deviceId);
        const desktop = makeDesktop(deviceId, { boxes: [] });
        store.putDesktop(desktop);
        return { desktop };
      },
      desktopStart: async (deviceId: Device["id"]) => {
        const desktop = makeDesktop(deviceId, {
          boxes: [makeBox(deviceId, { state: "running" })],
        });
        store.putDesktop(desktop);
        return { desktop };
      },
      desktopStop: async (deviceId: Device["id"], boxId: DesktopBoxId) => {
        const desktop = makeDesktop(deviceId, {
          boxes: [makeBox(deviceId, { id: boxId, state: "stopped" })],
        });
        store.putDesktop(desktop);
        return { desktop };
      },
    } as unknown as HubClient;

    const view = rtl.render(
      <App
        client={client}
        initialBots={[f.boss]}
        initialProviders={[]}
        clock={() => 1_791_000_000_000}
      />,
    );

    await rtl.waitFor(() => {
      expect(listed).toEqual([onlinePc.id]);
    });

    // Open Boss's chat from the bot list if not already selected.
    const botList = view.queryByRole("list", { name: "Bots" });
    if (botList && !view.queryByTestId("chat-desktop-button")) {
      const bossRow = rtl
        .within(botList)
        .getByRole("button", { name: new RegExp(`^${f.boss.name},`) });
      await rtl.act(async () => {
        rtl.fireEvent.click(bossRow);
      });
    }

    const trigger = await view.findByTestId("chat-desktop-button");
    expect(trigger.getAttribute("data-desktop-state")).toBe("idle");

    // Simulate a bot turning on the desktop in the background via live desktop.updated.
    await rtl.act(async () => {
      store.applyEvents([
        {
          seq: ++seq,
          ts: 1_791_000_000_000 + seq,
          type: "desktop.updated",
          data: {
            desktop: makeDesktop(onlinePc.id, {
              boxes: [makeBox(onlinePc.id, { state: "running" })],
            }),
          },
        },
      ]);
    });
    expect(view.getByTestId("chat-desktop-live-dot")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(trigger);
    });
    expect(view.getByRole("button", { name: "Open Desktop" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Turn Off Desktop" })).toBeTruthy();

    // Turn Off Desktop from the header updates live to stopped.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Turn Off Desktop" }),
      );
    });
    await rtl.waitFor(() => {
      expect(view.queryByTestId("chat-desktop-live-dot")).toBeNull();
      expect(
        view.getByRole("button", { name: "Turn on desktop" }),
      ).toBeTruthy();
    });
  });
});

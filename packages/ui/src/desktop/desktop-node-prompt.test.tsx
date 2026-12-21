import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { TokenStorage } from "../shared/hub-config.ts";
import {
  DesktopNodePrompt,
  desktopNodePromptDismissKey,
} from "./DesktopNodePrompt.tsx";
import {
  createDesktopBridge,
  DESKTOP_STATUS_EVENT,
  DESKTOP_STATUS_GLOBAL,
  DesktopBridgeProvider,
  type DesktopNativeWindow,
  type DesktopStatus,
} from "./desktop-bridge.ts";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

function makeStatus(overrides: Partial<DesktopStatus> = {}): DesktopStatus {
  return {
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    mode: "remote",
    hubId: "hub_one",
    hubOrigin: "https://hub-one.example.com",
    node: {
      state: "not_installed",
      serviceMode: "none",
    },
    ...overrides,
  };
}

function makeMemoryStorage(): TokenStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function setupBridge(initial?: DesktopStatus) {
  const target = new EventTarget() as EventTarget & DesktopNativeWindow;
  if (initial) {
    target[DESKTOP_STATUS_GLOBAL] = initial;
  }
  const navigated: string[] = [];
  const bridge = createDesktopBridge(target, (url) => navigated.push(url));
  const push = (next: DesktopStatus) => {
    target[DESKTOP_STATUS_GLOBAL] = next;
    target.dispatchEvent(
      new CustomEvent(DESKTOP_STATUS_EVENT, { detail: next }),
    );
  };
  return { bridge, navigated, push };
}

describe("DesktopNodePrompt", () => {
  test("is hidden in a plain browser", () => {
    const { bridge } = setupBridge();
    const view = rtl.render(
      <DesktopBridgeProvider value={bridge}>
        <DesktopNodePrompt rail={false} />
      </DesktopBridgeProvider>,
    );
    expect(view.container.textContent).toBe("");
    bridge.destroy();
  });

  test("is hidden when node state is running, stopped, or error", () => {
    for (const state of ["running", "stopped", "error"] as const) {
      const { bridge } = setupBridge(
        makeStatus({
          node: {
            state,
            serviceMode: "service",
            ...(state === "error" ? { error: "boom" } : {}),
          },
        }),
      );
      const view = rtl.render(
        <DesktopBridgeProvider value={bridge}>
          <DesktopNodePrompt rail={false} />
        </DesktopBridgeProvider>,
      );
      expect(view.container.textContent).toBe("");
      rtl.cleanup();
      bridge.destroy();
    }
  });

  test("shows when not_installed and Install button triggers node.install", async () => {
    const { bridge, navigated } = setupBridge(makeStatus());
    const storage = makeMemoryStorage();
    const view = rtl.render(
      <DesktopBridgeProvider value={bridge}>
        <DesktopNodePrompt rail={false} storage={storage} />
      </DesktopBridgeProvider>,
    );
    const q = rtl.within(view.container);
    expect(q.getByText("Add this computer as a control node?")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Install control node" }),
      );
    });
    expect(navigated).toEqual(["bokydesktop://action/node.install"]);
    bridge.destroy();
  });

  test("dismiss persists per Hub in storage and stays visible for another Hub", async () => {
    const hub1 = makeStatus({
      hubId: "hub_1",
      hubOrigin: "https://hub-1.example.com",
    });
    const hub2 = makeStatus({
      hubId: "hub_2",
      hubOrigin: "https://hub-2.example.com",
    });
    const { bridge, push } = setupBridge(hub1);
    const storage = makeMemoryStorage();

    const view = rtl.render(
      <DesktopBridgeProvider value={bridge}>
        <DesktopNodePrompt rail={false} storage={storage} />
      </DesktopBridgeProvider>,
    );
    const q = rtl.within(view.container);

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Dismiss control node prompt" }),
      );
    });
    expect(
      storage.getItem(desktopNodePromptDismissKey("https://hub-1.example.com")),
    ).toBe("1");
    expect(view.container.textContent).toBe("");

    // Switching to Hub 2 re-reads dismissal and shows the prompt for Hub 2.
    await rtl.act(async () => {
      push(hub2);
    });
    expect(q.getByText("Add this computer as a control node?")).toBeTruthy();

    // Switching back to Hub 1 keeps it hidden.
    await rtl.act(async () => {
      push(hub1);
    });
    expect(view.container.textContent).toBe("");

    // When Hub 1 starts installing, live progress is visible even though dismissed!
    await rtl.act(async () => {
      push(
        makeStatus({
          hubId: "hub_1",
          hubOrigin: "https://hub-1.example.com",
          node: { state: "installing", serviceMode: "none" },
        }),
      );
    });
    expect(q.getByRole("status").textContent).toContain("Installing");
    const installingBtn = q.getByRole("button", { name: "Installing…" });
    expect(installingBtn.hasAttribute("disabled")).toBe(true);

    bridge.destroy();
  });

  test("rail={true} opens anchored popover, triggers install, dismisses, and closes on Escape or outside click", async () => {
    const { bridge, navigated, push } = setupBridge(makeStatus());
    const storage = makeMemoryStorage();
    const view = rtl.render(
      <div>
        <div data-testid="outside">Outside</div>
        <DesktopBridgeProvider value={bridge}>
          <DesktopNodePrompt rail={true} storage={storage} />
        </DesktopBridgeProvider>
      </div>,
    );
    const q = rtl.within(view.container);

    const triggerBtn = q.getByRole("button", { name: "Control node setup" });
    expect(q.queryByRole("dialog", { name: "Control node setup" })).toBeNull();

    // Open popover and close with Escape.
    await rtl.act(async () => {
      rtl.fireEvent.click(triggerBtn);
    });
    expect(q.getByRole("dialog", { name: "Control node setup" })).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(q.queryByRole("dialog", { name: "Control node setup" })).toBeNull();

    // Open popover and close with outside mousedown.
    await rtl.act(async () => {
      rtl.fireEvent.click(triggerBtn);
    });
    expect(q.getByRole("dialog", { name: "Control node setup" })).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.mouseDown(q.getByTestId("outside"));
    });
    expect(q.queryByRole("dialog", { name: "Control node setup" })).toBeNull();

    // Reopen popover, trigger install, and verify live installing state.
    await rtl.act(async () => {
      rtl.fireEvent.click(triggerBtn);
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Install control node" }),
      );
    });
    expect(navigated).toEqual(["bokydesktop://action/node.install"]);

    await rtl.act(async () => {
      push(makeStatus({ node: { state: "installing", serviceMode: "none" } }));
    });
    expect(q.getByRole("status").textContent).toContain("Installing");
    expect(
      q.getByRole("button", { name: "Installing…" }).hasAttribute("disabled"),
    ).toBe(true);

    // Back to not_installed and dismiss from rail popover.
    await rtl.act(async () => {
      push(
        makeStatus({ node: { state: "not_installed", serviceMode: "none" } }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Dismiss" }));
    });
    expect(
      storage.getItem(
        desktopNodePromptDismissKey("https://hub-one.example.com"),
      ),
    ).toBe("1");
    expect(q.queryByRole("button", { name: "Control node setup" })).toBeNull();

    bridge.destroy();
  });

  test("is hidden in Local Hub mode while the bundled node silently auto-enrolls", () => {
    const { bridge } = setupBridge(
      makeStatus({
        mode: "local",
        hubId: "local",
        hubOrigin: "http://127.0.0.1:18080",
        node: { state: "installing", serviceMode: "sidecar" },
      }),
    );
    const view = rtl.render(
      <DesktopBridgeProvider value={bridge}>
        <DesktopNodePrompt rail={false} />
      </DesktopBridgeProvider>,
    );
    expect(view.container.textContent).toBe("");
    bridge.destroy();
  });
});

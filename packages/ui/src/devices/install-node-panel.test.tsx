/**
 * RA-15: Settings > Devices > "Add a device" shows this Hub's install one-liners and the
 * plain downloads, with the Hub's own address in each, and says when they can't work.
 * Inside the BokyBot Desktop app, a prominent "This computer" card appears above and CLI/manual
 * options tuck into a collapsed disclosure.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createDesktopBridge,
  DESKTOP_STATUS_EVENT,
  DESKTOP_STATUS_GLOBAL,
  DesktopBridgeProvider,
  type DesktopNativeWindow,
  type DesktopStatus,
} from "../desktop/desktop-bridge.ts";
import {
  DesktopNodeCard,
  isNodeUpdateAvailable,
  loadNodeVersion,
  type NodeVersionInfo,
} from "./DesktopNodeCard.tsx";
import {
  InstallNodePanel,
  installCommands,
  NODE_DOWNLOADS,
  originIsSafe,
} from "./InstallNodePanel.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const HUB = "https://hub.example.com";

function makeDesktopStatus(
  overrides: Partial<DesktopStatus> = {},
): DesktopStatus {
  return {
    version: "0.1.0",
    os: "macos",
    arch: "arm64",
    mode: "remote",
    hubId: "hub_1",
    hubOrigin: HUB,
    node: {
      state: "not_installed",
      serviceMode: "none",
    },
    ...overrides,
  };
}

function setupDesktop(initial: DesktopStatus) {
  const target = new EventTarget() as EventTarget & DesktopNativeWindow;
  target[DESKTOP_STATUS_GLOBAL] = initial;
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

describe("InstallNodePanel (browser mode)", () => {
  test("the Linux, macOS, and PowerShell one-liners fetch this Hub's own installer scripts", () => {
    const c = installCommands(HUB);
    expect(c.linux).toBe(
      "curl -fsSL https://hub.example.com/install/node.sh | sh",
    );
    expect(c.macos).toBe(
      "curl -fsSL https://hub.example.com/install/node.sh | sh",
    );
    expect(c.windows).toBe(
      "irm https://hub.example.com/install/node.ps1 | iex",
    );
    const html = renderToStaticMarkup(<InstallNodePanel origin={HUB} />);
    expect(html).toContain(c.linux);
    expect(html).toContain(c.macos);
    expect(html).toContain(c.windows);
    // Terminal one-liners and manual downloads start collapsed so non-tech users aren't
    // greeted with a wall of shell commands.
    expect(html).not.toMatch(/<details open/);
    // No token rides in a command: approval happens in the signed-in browser (H-12).
    expect(html).not.toMatch(/token/i);
  });

  test("every manual download links all 6 builds the Hub serves, with checksums beside them", () => {
    const html = renderToStaticMarkup(<InstallNodePanel origin={HUB} />);
    expect(NODE_DOWNLOADS.map((d) => d.file)).toEqual([
      "bokybot-node-linux-x64",
      "bokybot-node-linux-arm64",
      "bokybot-node-darwin-arm64",
      "bokybot-node-darwin-x64",
      "bokybot-node-windows-x64.exe",
      "bokybot-node-windows-arm64.exe",
    ]);
    for (const d of NODE_DOWNLOADS) {
      expect(html).toContain(`href="${HUB}/install/${d.file}"`);
      expect(html).toContain(`href="${HUB}/install/${d.file}.sha256"`);
    }
    expect(html).toContain(
      "./bokybot-node-linux-x64 login --hub https://hub.example.com",
    );
    expect(html).toContain(
      "./bokybot-node-darwin-arm64 login --hub https://hub.example.com",
    );
    expect(html).toContain(
      ".\\bokybot-node-windows-x64.exe login --hub https://hub.example.com",
    );
  });

  test("a page open over LAN http warns that the downloads would be in the clear; loopback and https don't", () => {
    expect(originIsSafe("https://hub.example.com")).toBe(true);
    expect(originIsSafe("http://localhost:8080")).toBe(true);
    expect(originIsSafe("http://127.0.0.1:8080")).toBe(true);
    expect(originIsSafe("http://192.168.1.20:8080")).toBe(false);
    expect(originIsSafe("not a url")).toBe(false);
    const warn = "open over plain http";
    expect(
      renderToStaticMarkup(
        <InstallNodePanel origin="http://192.168.1.20:8080" />,
      ),
    ).toContain(warn);
    expect(
      renderToStaticMarkup(<InstallNodePanel origin={HUB} />),
    ).not.toContain(warn);
  });

  test("Copy puts the exact command on the clipboard and says so", async () => {
    const copied: string[] = [];
    const view = rtl.render(
      <InstallNodePanel
        origin={HUB}
        copy={async (t) => {
          copied.push(t);
        }}
      />,
    );
    const [linuxCopy] = view.getAllByRole("button", { name: "Copy" });
    if (!linuxCopy) throw new Error("no Copy button");
    await rtl.act(async () => {
      rtl.fireEvent.click(linuxCopy);
    });
    expect(copied).toEqual([installCommands(HUB).linux]);
    expect(view.getByRole("button", { name: "Copied" })).toBeTruthy();
  });

  test("with no page address there is nothing to fill in, so the panel isn't shown", () => {
    expect(renderToStaticMarkup(<InstallNodePanel origin="" />)).toBe("");
  });
});

describe("DesktopNodeCard & InstallNodePanel (Desktop App mode)", () => {
  test("renders This computer card above collapsed CLI & manual downloads disclosure", () => {
    const { bridge } = setupDesktop(makeDesktopStatus());
    const view = rtl.render(
      <DesktopBridgeProvider value={bridge}>
        <InstallNodePanel origin={HUB} />
      </DesktopBridgeProvider>,
    );
    const q = rtl.within(view.container);
    const card = q.getByRole("region", { name: "This computer" });
    const summary = q.getByText(
      "Install on another computer (CLI & manual downloads)",
    );
    const details = summary.closest("details");
    expect(details).not.toBeNull();
    expect(details?.hasAttribute("open")).toBe(false);
    // Card appears before the collapsed CLI/manual details in DOM order.
    expect(
      Boolean(
        card.compareDocumentPosition(details as Node) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    bridge.destroy();
  });

  test("handles not_installed, installing, running, stopped, and error states and all action buttons", async () => {
    const { bridge, navigated, push } = setupDesktop(makeDesktopStatus());
    const versionCalls: string[] = [];
    const view = rtl.render(
      <DesktopBridgeProvider value={bridge}>
        <InstallNodePanel
          origin={HUB}
          loadDesktopNodeVersion={async (o) => {
            versionCalls.push(o);
            return null;
          }}
        />
      </DesktopBridgeProvider>,
    );
    const q = rtl.within(view.container);

    // 1. Not installed -> no version fetch, Install + Manage Hubs.
    expect(q.getByText("Not installed")).toBeTruthy();
    expect(q.getByText("macOS (arm64)")).toBeTruthy();
    expect(q.getByText(HUB)).toBeTruthy();
    expect(versionCalls).toEqual([]);

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Install control node on this device" }),
      );
      rtl.fireEvent.click(q.getByRole("button", { name: "Manage Hubs" }));
    });
    expect(navigated).toEqual([
      "bokydesktop://action/node.install",
      "bokydesktop://action/desktop.openHubManager",
    ]);

    // 2. Installing -> disabled button & status message.
    await rtl.act(async () => {
      push(
        makeDesktopStatus({
          node: { state: "installing", serviceMode: "none" },
        }),
      );
    });
    expect(q.getByRole("status").textContent).toBe(
      "Installing and pairing control node…",
    );
    expect(
      q.getByRole("button", { name: "Installing…" }).hasAttribute("disabled"),
    ).toBe(true);

    // 3. Running -> metadata & Restart / Update / Uninstall / Manage Hubs.
    await rtl.act(async () => {
      push(
        makeDesktopStatus({
          node: {
            state: "running",
            version: "0.1.0",
            deviceId: "dev_mac1",
            serviceMode: "service",
          },
        }),
      );
    });
    expect(q.getByText("Running")).toBeTruthy();
    expect(q.getByText("0.1.0")).toBeTruthy();
    expect(q.getByText("dev_mac1")).toBeTruthy();
    expect(q.getByText("Service")).toBeTruthy();

    navigated.length = 0;
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Restart" }));
      rtl.fireEvent.click(q.getByRole("button", { name: "Update" }));
      rtl.fireEvent.click(q.getByRole("button", { name: "Uninstall" }));
      rtl.fireEvent.click(q.getByRole("button", { name: "Manage Hubs" }));
    });
    expect(navigated).toEqual([
      "bokydesktop://action/node.restart",
      "bokydesktop://action/node.update",
      "bokydesktop://action/node.uninstall",
      "bokydesktop://action/desktop.openHubManager",
    ]);

    // 4. Stopped -> Stopped badge & management actions remain available.
    await rtl.act(async () => {
      push(
        makeDesktopStatus({
          node: {
            state: "stopped",
            version: "0.1.0",
            serviceMode: "sidecar",
          },
        }),
      );
    });
    expect(q.getByText("Stopped")).toBeTruthy();
    expect(q.getByText("Sidecar")).toBeTruthy();
    expect(q.getByRole("button", { name: "Restart" })).toBeTruthy();

    // 5. Error -> Error badge + alert.
    await rtl.act(async () => {
      push(
        makeDesktopStatus({
          node: {
            state: "error",
            version: "0.1.0",
            serviceMode: "service",
            error: "Service failed to start",
          },
        }),
      );
    });
    expect(q.getByText("Error")).toBeTruthy();
    expect(q.getByRole("alert").textContent).toBe("Service failed to start");

    bridge.destroy();
  });

  test("loadNodeVersion fetches with cache: no-store and DesktopNodeCard shows Update available badge when newer target exists", async () => {
    const requested: Array<{ url: string; cache: RequestCache | undefined }> =
      [];
    const info: NodeVersionInfo = {
      version: "0.2.0",
      targets: [
        { os: "darwin", arch: "arm64", available: true },
        { os: "linux", arch: "x64", available: false },
      ],
    };
    const loaded = await loadNodeVersion(HUB, async (input, init) => {
      requested.push({ url: String(input), cache: init?.cache });
      return new Response(JSON.stringify(info), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    expect(requested).toEqual([
      { url: `${HUB}/install/node-version.json`, cache: "no-store" },
    ]);
    expect(loaded).toEqual(info);

    const runningMac = makeDesktopStatus({
      os: "macos",
      arch: "arm64",
      node: { state: "running", version: "0.1.0", serviceMode: "service" },
    });
    expect(isNodeUpdateAvailable(runningMac, info)).toBe(true);
    expect(
      isNodeUpdateAvailable(runningMac, { ...info, version: "0.1.0" }),
    ).toBe(false);
    expect(isNodeUpdateAvailable(runningMac, { ...info, version: "dev" })).toBe(
      false,
    );
    expect(
      isNodeUpdateAvailable(
        makeDesktopStatus({
          os: "linux",
          arch: "x64",
          node: { state: "running", version: "0.1.0", serviceMode: "service" },
        }),
        info,
      ),
    ).toBe(false);

    const { bridge } = setupDesktop(runningMac);
    const view = rtl.render(
      <DesktopBridgeProvider value={bridge}>
        <DesktopNodeCard origin={HUB} loadVersion={async () => info} />
      </DesktopBridgeProvider>,
    );
    const q = rtl.within(view.container);
    await q.findByText("Update available");
    bridge.destroy();
  });
});

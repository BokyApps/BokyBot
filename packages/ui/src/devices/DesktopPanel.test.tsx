/**
 * RD-03: the Desktop section's words for each device state.
 *
 * The card asks for three plain answers: no container runtime, a node too old to have the
 * box at all, and a box that is running. A person must never see a silent empty section or
 * a generic failure for either of the first two.
 */
import { describe, expect, test } from "bun:test";
import type { DesktopBoxView, DesktopDeviceView } from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DESKTOP_NO_RUNTIME_TEXT,
  DESKTOP_UNSUPPORTED_TEXT,
  DesktopPanel,
  desktopStateText,
} from "./DesktopPanel.tsx";

const DEVICE = "dev_pc000001" as DesktopDeviceView["deviceId"];

const noop = () => {};

function view(desktop: DesktopDeviceView | undefined): string {
  return renderToStaticMarkup(
    <DesktopPanel
      desktop={desktop}
      onRefresh={noop}
      onStart={noop}
      onStop={noop}
      onDelete={noop}
      onOpen={noop}
    />,
  );
}

function device(overrides: Partial<DesktopDeviceView> = {}): DesktopDeviceView {
  return {
    deviceId: DEVICE,
    online: true,
    runtime: "podman",
    boxes: [],
    ...overrides,
  };
}

function box(overrides: Partial<DesktopBoxView> = {}): DesktopBoxView {
  return {
    id: "dsb_desk0000001" as DesktopBoxView["id"],
    deviceId: DEVICE,
    name: "Desktop",
    state: "running",
    createdAt: 1_791_000_000_000,
    ...overrides,
  };
}

describe("DesktopPanel", () => {
  test("a device with no container runtime is told to install one, not left silent", () => {
    const html = view(device({ runtime: null }));
    expect(html).toContain(DESKTOP_NO_RUNTIME_TEXT);
    expect(html).toContain("Podman or Docker");
    expect(html).not.toContain("Start desktop");
  });

  test("a node too old for the desktop box is told to update, not that it has no runtime", () => {
    const html = view(device({ supported: false }));
    expect(html).toContain(DESKTOP_UNSUPPORTED_TEXT);
    expect(html).toContain("Update BokyBot on this device");
    expect(html).not.toContain("Podman or Docker");
    expect(html).not.toContain("Start desktop");
  });

  test("a running box offers Open desktop, Stop and Delete, and says Running", () => {
    const html = view(device({ boxes: [box()] }));
    expect(html).toContain("Running");
    expect(html).toContain("Open desktop");
    expect(html).toContain("Stop");
    expect(html).toContain("Delete");
  });

  test("a downloading box shows its percentage and no retry button", () => {
    const html = view(
      device({ boxes: [box({ state: "pulling", progress: 42 })] }),
    );
    expect(html).toContain("Downloading 42%");
    expect(html).not.toContain("Try again");
    expect(html).not.toContain("Open desktop");
  });

  test("the state line is a fixed sentence per state, never a runtime's own text", () => {
    expect(desktopStateText(box({ state: "starting" }))).toBe("Starting");
    expect(desktopStateText(box({ state: "error" }))).toBe("Needs attention");
    expect(desktopStateText(box({ state: "stopped" }))).toBe("Stopped");
    expect(desktopStateText(box({ state: "pulling" }))).toBe("Downloading");
  });
});

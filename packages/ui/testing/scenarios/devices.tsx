/**
 * The Devices section of Settings (U-05/U-13/RD-02/RD-03/RA-18): the list in every state,
 * the account-wide approval mode, one device's settings, and the Desktop box's stopped,
 * pulling, running, unsupported and no-runtime states (RF-17 scenario module).
 */
import type { DesktopBoxView } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { authApi } from "../../src/settings/auth-api.ts";
import { client, deviceSettings } from "./clients.tsx";
import { customDevices, devices } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

export const deviceScreens: readonly Screen[] = [
  {
    name: "devices",
    tab: "settings",
    render: () => {
      const c = client(devices, "live");
      return renderToStaticMarkup(
        <App client={c} initialTab="settings" settings={deviceSettings(c)} />,
      );
    },
  },
  // RA-18: signed in, so the install one-liners, downloads and the pairing form show.
  {
    name: "devices-add",
    tab: "settings",
    render: () => {
      const g = globalThis as { location?: unknown };
      const before = Object.getOwnPropertyDescriptor(g, "location");
      Object.defineProperty(g, "location", {
        configurable: true,
        value: { origin: "https://hub.example.com" },
      });
      try {
        const c = client(devices, "live");
        const auth = {
          api: authApi({ fetch: async () => new Response() }),
          totp: false,
        };
        return renderToStaticMarkup(
          <App
            client={c}
            initialTab="settings"
            auth={auth}
            settings={deviceSettings(c, { auth })}
          />,
        );
      } finally {
        if (before) Object.defineProperty(g, "location", before);
        else delete g.location;
      }
    },
  },
  // RD-02: a device's Desktop section, in its stopped, pulling and running states, and on a
  // device with no container runtime.
  ...(
    [
      ["devices-desktop-stopped", "stopped"],
      ["devices-desktop-pulling", "pulling"],
      ["devices-desktop-running", "running"],
    ] as const
  ).map(([name, state]) => ({
    name,
    tab: "settings" as const,
    render: () => {
      const box: DesktopBoxView = {
        id: f.ids.desktopBox,
        deviceId: f.pc.id,
        name: "Desktop",
        state,
        ...(state === "pulling" ? { progress: 42 } : {}),
        createdAt: 1_791_000_000_000,
      };
      const c = client(devices, "live", undefined, {
        deviceId: f.pc.id,
        online: true,
        runtime: "podman",
        boxes: [box],
      });
      return renderToStaticMarkup(
        <App
          client={c}
          initialTab="settings"
          settings={deviceSettings(c, { manage: f.pc.id })}
        />,
      );
    },
  })),
  {
    name: "devices-desktop-no-runtime",
    tab: "settings",
    render: () => {
      const c = client(devices, "live", undefined, {
        deviceId: f.pc.id,
        online: true,
        runtime: null,
        boxes: [],
      });
      return renderToStaticMarkup(
        <App
          client={c}
          initialTab="settings"
          settings={deviceSettings(c, { manage: f.pc.id })}
        />,
      );
    },
  },
  // RD-03: a node from before the desktop box answers MethodNotFound; Devices says update it.
  {
    name: "devices-desktop-unsupported",
    tab: "settings",
    render: () => {
      const c = client(devices, "live", undefined, {
        deviceId: f.pc.id,
        online: true,
        runtime: null,
        boxes: [],
        supported: false,
      });
      return renderToStaticMarkup(
        <App
          client={c}
          initialTab="settings"
          settings={deviceSettings(c, { manage: f.pc.id })}
        />,
      );
    },
  },
  {
    name: "devices-reconnecting",
    tab: "settings",
    render: () => {
      const c = client(devices, "reconnecting");
      return renderToStaticMarkup(
        <App client={c} initialTab="settings" settings={deviceSettings(c)} />,
      );
    },
  },
  {
    name: "devices-empty",
    tab: "settings",
    render: () => {
      const c = client([], "live");
      return renderToStaticMarkup(
        <App client={c} initialTab="settings" settings={deviceSettings(c)} />,
      );
    },
  },
  // U-13: the device settings panel, open without a click because static HTML has no JS.
  {
    name: "devices-settings",
    tab: "settings",
    render: () => {
      const c = client(devices, "live");
      return renderToStaticMarkup(
        <App
          client={c}
          initialTab="settings"
          settings={deviceSettings(c, { manage: f.pc.id })}
        />,
      );
    },
  },
  {
    name: "devices-settings-custom",
    tab: "settings",
    render: () => {
      const c = client(customDevices, "live");
      return renderToStaticMarkup(
        <App
          client={c}
          initialTab="settings"
          settings={deviceSettings(c, { manage: f.pc.id })}
        />,
      );
    },
  },
];

/**
 * The Devices section of Settings (U-05/U-13/RA-18): the list in every state,
 * the account-wide approval mode, and one device's settings (RF-17 scenario module).
 */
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
  {
    name: "devices-manage",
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

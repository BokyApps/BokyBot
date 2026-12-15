/**
 * AA-07a: Settings > You & people > "Get the Android app". The section only appears when the
 * Hub has a build to hand out and the page is not already inside the app, and it links the
 * Hub's own download routes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createStore, type HubClient, initialState } from "@bokybot/client";
import { HubProvider } from "@bokybot/client/react";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { fixtures as f } from "@bokybot/protocol/testing";
import { DevicesSettingsSection } from "../devices/DevicesSettingsSection.tsx";
import { authApi } from "../settings/auth-api.ts";
import { SettingsPage } from "../settings/SettingsPage.tsx";
import { DEFAULT_SETTINGS, HubSettingsProvider } from "../shared/features.tsx";
import { AndroidAppPanel, loadAndroidApp } from "./AndroidAppPanel.tsx";
import {
  AndroidBridgeProvider,
  type AndroidNative,
  detectAndroidBridge,
} from "./android-bridge.ts";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const HUB = "https://hub.example.com";

const settle = () => rtl.act(async () => {});

function bridge() {
  const native: AndroidNative = { postMessage: () => {}, onmessage: null };
  const value = detectAndroidBridge({ BokyAndroid: native });
  if (!value) throw new Error("bridge missing");
  return value;
}

describe("loadAndroidApp metadata loader", () => {
  test("parses unified release metadata", async () => {
    const res = await loadAndroidApp((async () =>
      Response.json({
        available: true,
        versionName: "0.6.0",
        versionCode: 7,
        downloadPath: "/install/android/bokybot.apk",
        play: true,
        foss: true,
      })) as unknown as typeof fetch);
    expect(res).toEqual({
      available: true,
      versionName: "0.6.0",
      versionCode: 7,
      downloadPath: "/install/android/bokybot.apk",
      play: true,
      foss: true,
    });
  });

  test("stays compatible with legacy { play, foss } Hub responses and rejects invalid paths", async () => {
    const legacy = await loadAndroidApp((async () =>
      Response.json({
        play: true,
        foss: false,
      })) as unknown as typeof fetch);
    expect(legacy).toEqual({
      available: true,
      versionName: null,
      versionCode: null,
      downloadPath: "/install/android/play.apk",
      play: true,
      foss: false,
    });

    const rejectedPath = await loadAndroidApp((async () =>
      Response.json({
        available: true,
        downloadPath: "/install/android/../secret",
      })) as unknown as typeof fetch);
    expect(rejectedPath?.downloadPath).toBe("/install/android/bokybot.apk");

    expect(
      await loadAndroidApp((async () =>
        Response.json({
          available: false,
          play: false,
          foss: false,
        })) as unknown as typeof fetch),
    ).toBeNull();
  });
});

describe("the Android app section (AA-07a)", () => {
  test("with no builds on the Hub, the section is not there", async () => {
    const view = rtl.render(
      <AndroidAppPanel origin={HUB} load={async () => null} />,
    );
    await settle();
    expect(view.container.textContent).toBe("");
  });

  test("unified build is linked with version label and QR code", async () => {
    const view = rtl.render(
      <AndroidAppPanel
        origin={HUB}
        load={async () => ({
          available: true,
          versionName: "0.6.0",
          versionCode: 7,
          downloadPath: "/install/android/bokybot.apk",
        })}
      />,
    );
    await settle();
    const q = rtl.within(view.container);
    expect(
      q.getByRole("heading", { name: "Get the Android app" }),
    ).toBeTruthy();
    const link = q.getByRole("link", {
      name: "Download for Android (v0.6.0)",
    });
    expect(link.getAttribute("href")).toBe("/install/android/bokybot.apk");
    expect(link.hasAttribute("download")).toBe(true);
    expect(view.container.textContent).toContain(
      "Direct APK with built-in notifications, Device Access (Levels 1–4), and automatic updates from this Hub.",
    );
    const qr = q.getByRole("img", { name: "Scan with your phone" });
    expect(qr.tagName.toLowerCase()).toBe("svg");
    expect(view.container.textContent).toContain("Scan with your phone");
    expect(view.container.textContent).toContain(
      "Android will ask you to allow installs from your browser the first time.",
    );
  });

  test("inside the Android app the section is hidden: there is nothing to install", async () => {
    const view = rtl.render(
      <AndroidBridgeProvider value={bridge()}>
        <AndroidAppPanel
          origin={HUB}
          load={async () => ({
            available: true,
            downloadPath: "/install/android/bokybot.apk",
          })}
        />
      </AndroidBridgeProvider>,
    );
    await settle();
    expect(view.container.textContent).toBe("");
  });

  test("card variant in Settings > Devices renders download button, Hub address pairing hint, and responsive QR", async () => {
    const view = rtl.render(
      <AndroidAppPanel
        origin={HUB}
        variant="card"
        showWhenUnavailable
        load={async () => ({
          available: true,
          versionName: "0.6.0",
          versionCode: 7,
          downloadPath: "/install/android/bokybot.apk",
        })}
      />,
    );
    await settle();
    const q = rtl.within(view.container);
    const section = q.getByRole("region", { name: "Get the Android app" });
    expect(section.className).toContain("rounded-card");
    expect(section.className).toContain("border");
    expect(section.className).toContain("bg-surface");
    expect(section.className).toContain("p-4");

    const layoutRow = section.firstElementChild as HTMLElement;
    expect(layoutRow.className).toContain("flex-col");
    expect(layoutRow.className).toContain("sm:flex-row");

    const download = q.getByRole("link", {
      name: "Download for Android (v0.6.0)",
    });
    expect(download.getAttribute("href")).toBe("/install/android/bokybot.apk");
    expect(download.hasAttribute("download")).toBe(true);
    expect(download.className).toContain("bg-accent");
    expect(download.className).toContain("min-h-11");

    expect(section.textContent).toContain(HUB);
    expect(section.textContent).toContain(
      "Android will ask you to allow installs from your browser the first time.",
    );
    expect(q.getByRole("img", { name: "Scan with your phone" })).toBeTruthy();
  });

  test("card variant with showWhenUnavailable explains setup referencing bokybot.apk when Hub hosts no APKs yet", async () => {
    for (const answer of [null, { available: false }] as const) {
      const view = rtl.render(
        <AndroidAppPanel
          origin={HUB}
          variant="card"
          showWhenUnavailable
          load={async () => answer}
        />,
      );
      await settle();
      const q = rtl.within(view.container);
      const section = q.getByRole("region", { name: "Get the Android app" });
      expect(section.textContent).toContain("Add to Home Screen");
      expect(section.textContent).toContain("bokybot.apk");
      expect(section.textContent).toContain("BOKY_ANDROID_DIR");
      expect(section.textContent).toContain(HUB);
      await rtl.act(async () => rtl.cleanup());
    }
  });

  test("card variant with showWhenUnavailable stays hidden inside the Android app", async () => {
    const view = rtl.render(
      <AndroidBridgeProvider value={bridge()}>
        <AndroidAppPanel
          origin={HUB}
          variant="card"
          showWhenUnavailable
          load={async () => null}
        />
      </AndroidBridgeProvider>,
    );
    await settle();
    expect(view.container.textContent).toBe("");
  });

  test("DevicesSettingsSection surfaces Android app card under Settings > Devices even when Devices feature is off", async () => {
    const store = createStore(initialState);
    const client = {
      store,
      connection: { state: "live" as const, user: f.owner },
      subscribeConnection: () => () => {},
      connect: async () => {},
      close: async () => {},
      request: async (method: string) => {
        if (method === "hub.settings.get") {
          return {
            ...DEFAULT_SETTINGS,
            features: { ...DEFAULT_SETTINGS.features, devices: false },
          };
        }
        if (method === "folder.roots.get") {
          return { deviceId: undefined, roots: [], unreadable: [] };
        }
        throw new Error(`unexpected method ${method}`);
      },
    } as unknown as HubClient;
    const api = authApi({ fetch: async () => new Response("[]") });

    window.location.hash = "#settings/devices";
    const view = rtl.render(
      <HubProvider client={client} autoConnect={false}>
        <HubSettingsProvider>
          <SettingsPage
            replaceUrl={() => {}}
            sections={{
              devices: (
                <DevicesSettingsSection
                  client={client}
                  api={api}
                  totp={false}
                  owner={true}
                  androidOrigin={HUB}
                  loadAndroid={async () => ({
                    available: true,
                    downloadPath: "/install/android/bokybot.apk",
                  })}
                />
              ),
            }}
          />
        </HubSettingsProvider>
      </HubProvider>,
    );
    await settle();
    const q = rtl.within(view.container);
    const devicesRegion = q.getByRole("region", { name: "Devices" });
    expect(
      rtl.within(devicesRegion).getByRole("link", {
        name: "Download for Android",
      }),
    ).toBeTruthy();

    // And hidden when running inside the Android app WebView.
    await rtl.act(async () => rtl.cleanup());
    const nativeView = rtl.render(
      <AndroidBridgeProvider value={bridge()}>
        <HubProvider client={client} autoConnect={false}>
          <HubSettingsProvider>
            <SettingsPage
              replaceUrl={() => {}}
              sections={{
                devices: (
                  <DevicesSettingsSection
                    client={client}
                    api={api}
                    totp={false}
                    owner={true}
                    androidOrigin={HUB}
                    loadAndroid={async () => ({
                      available: true,
                      downloadPath: "/install/android/bokybot.apk",
                    })}
                  />
                ),
              }}
            />
          </HubSettingsProvider>
        </HubProvider>
      </AndroidBridgeProvider>,
    );
    await settle();
    expect(
      rtl
        .within(nativeView.container)
        .queryByRole("region", { name: "Get the Android app" }),
    ).toBeNull();
    window.location.hash = "";
  });
});

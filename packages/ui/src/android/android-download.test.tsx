/**
 * AA-07a: Settings > You & people > "Get the Android app". The section only appears when the
 * Hub has a build to hand out and the page is not already inside the app, and it links the
 * Hub's own download routes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { AndroidAppPanel } from "./AndroidAppPanel.tsx";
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

describe("the Android app section (AA-07a)", () => {
  test("with no builds on the Hub, the section is not there", async () => {
    const view = rtl.render(
      <AndroidAppPanel origin={HUB} load={async () => null} />,
    );
    await settle();
    expect(view.container.textContent).toBe("");
  });

  test("both builds are linked with their copy, and the play build has a QR code", async () => {
    const view = rtl.render(
      <AndroidAppPanel
        origin={HUB}
        load={async () => ({ play: true, foss: true })}
      />,
    );
    await settle();
    const q = rtl.within(view.container);
    expect(
      q.getByRole("heading", { name: "Get the Android app" }),
    ).toBeTruthy();
    const play = q.getByRole("link", { name: "Download for Android" });
    expect(play.getAttribute("href")).toBe("/install/android/play.apk");
    expect(play.hasAttribute("download")).toBe(true);
    const foss = q.getByRole("link", { name: "F-Droid build" });
    expect(foss.getAttribute("href")).toBe("/install/android/foss.apk");
    expect(view.container.textContent).toContain(
      "Works out of the box; notifications use Google's push service, end-to-end encrypted",
    );
    expect(view.container.textContent).toContain(
      "No Google code; needs a UnifiedPush app such as ntfy for notifications",
    );
    // The QR code is the play build's absolute address, so a phone can scan it.
    const qr = q.getByRole("img", { name: "Scan with your phone" });
    expect(qr.tagName.toLowerCase()).toBe("svg");
    expect(view.container.textContent).toContain("Scan with your phone");
    expect(view.container.textContent).toContain(
      "Android will ask you to allow installs from your browser the first time.",
    );
  });

  test("with only the F-Droid build there is that link and no QR code", async () => {
    const view = rtl.render(
      <AndroidAppPanel
        origin={HUB}
        load={async () => ({ play: false, foss: true })}
      />,
    );
    await settle();
    const q = rtl.within(view.container);
    expect(q.queryByRole("link", { name: "Download for Android" })).toBeNull();
    expect(q.getByRole("link", { name: "F-Droid build" })).toBeTruthy();
    expect(q.queryByRole("img", { name: "Scan with your phone" })).toBeNull();
  });

  test("inside the Android app the section is hidden: there is nothing to install", async () => {
    const view = rtl.render(
      <AndroidBridgeProvider value={bridge()}>
        <AndroidAppPanel
          origin={HUB}
          load={async () => ({ play: true, foss: true })}
        />
      </AndroidBridgeProvider>,
    );
    await settle();
    expect(view.container.textContent).toBe("");
  });
});

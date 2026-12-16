import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { phoneViewport } from "../../testing/phone.ts";
import { SettingsPage } from "../settings/SettingsPage.tsx";
import {
  AndroidBridgeProvider,
  type AndroidNative,
  detectAndroidBridge,
} from "./android-bridge.ts";
import { PhoneControlsEntry } from "./PhoneControlsEntry.tsx";

withDom();
afterEach(() => rtl.cleanup());
const name = "Phone Controls & Notifications";
function shell(features: string[]) {
  const sent: string[] = [];
  const native: AndroidNative = {
    postMessage: (message) => sent.push(message),
  };
  const bridge = detectAndroidBridge({ BokyAndroid: native });
  native.onmessage?.({
    data: JSON.stringify({ type: "hello", version: 1, features }),
  });
  sent.length = 0;
  return { native, bridge, sent };
}

test("browsers and older shells have no Phone Controls entry", () => {
  const q = rtl.render(<PhoneControlsEntry />);
  expect(q.container.childElementCount).toBe(0);
  q.rerender(
    <AndroidBridgeProvider value={shell(["push"]).bridge}>
      <PhoneControlsEntry />
    </AndroidBridgeProvider>,
  );
  expect(q.container.childElementCount).toBe(0);
});

test("the phone index posts one open request and the card reports a detached shell", () => {
  const restore = phoneViewport();
  try {
    const { native, bridge, sent } = shell(["phoneControls"]);
    const q = rtl.render(
      <AndroidBridgeProvider value={bridge}>
        <SettingsPage
          sections={{ devices: <PhoneControlsEntry variant="card" /> }}
        />
      </AndroidBridgeProvider>,
    );
    rtl.fireEvent.click(q.getByRole("button", { name }));
    expect(sent).toEqual([JSON.stringify({ type: "phoneControls.open" })]);
    rtl.fireEvent.click(q.getByRole("button", { name: "Devices" }));
    native.postMessage = () => {
      throw new Error("detached");
    };
    rtl.fireEvent.click(q.getByRole("button", { name }));
    expect(q.getByRole("status").textContent).toContain(
      "Couldn't open Phone Controls",
    );
  } finally {
    restore();
  }
});

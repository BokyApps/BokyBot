/**
 * What the app says when there is no Hub to talk to (U-05's token notes), and what it does
 * about a Hub whose key changed (DF-52/SEC-30): re-pinned as shipped while we test, and the
 * refusal screen pinning will enforce (RF-17 scenario module).
 */
import { checkHubKey } from "@bokybot/client";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { client } from "./clients.tsx";
import { devices } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/**
 * DF-52: what the client makes of a Hub whose key changed, with pinning as shipped
 * (`HUB_KEY_PINNING_ENFORCED`). Off while we test, so the key is re-pinned and nothing
 * stops the app; flipping the flag back (DF-53) makes this the warning screen again.
 */
const hubKeyAfterRedeploy = await (async () => {
  const pins = new Map([["pin", `sha256:${"a".repeat(64)}`]]);
  const check = await checkHubKey(
    {
      get: async () => pins.get("pin") ?? null,
      set: async (_key, value) => {
        pins.set("pin", value);
      },
      remove: async () => {
        pins.delete("pin");
      },
    },
    "wss://hub.example.com/ws/client",
    `sha256:${"b".repeat(64)}`,
  );
  return check.kind === "changed"
    ? client(devices, "closed", {
        pinned: check.pinned,
        offered: check.offered,
      })
    : client(devices, "live");
})();

export const hubKeyScreens: readonly Screen[] = [
  {
    name: "devices-no-token",
    tab: "devices",
    render: () =>
      renderToStaticMarkup(<App hubReason="no-token" initialTab="devices" />),
  },
  {
    // DF-52: a Hub whose key changed, with pinning as shipped (off while we test): the app
    // re-pins and carries on.
    name: "hub-key-repinned",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App client={hubKeyAfterRedeploy} initialTab="chats" />,
      ),
  },
  {
    // SEC-30 (T3.01): the app's refusal of a Hub whose key changed, when pinning is enforced
    // (DF-53). It stands where the app would be, so the whole screen is the warning.
    name: "hub-key-changed",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={client(devices, "closed", {
            pinned: `sha256:${"a".repeat(64)}`,
            offered: `sha256:${"b".repeat(64)}`,
          })}
          initialTab="chats"
        />,
      ),
  },
  {
    name: "devices-token-in-query",
    tab: "devices",
    render: () =>
      renderToStaticMarkup(
        <App hubReason="token-in-query" initialTab="devices" />,
      ),
  },
];

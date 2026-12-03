/**
 * SEC-30: what the app shows when the Hub's key is not the one it pinned (INV-18, T3.01).
 *
 * The client refuses that Hub and stops before it sends the session token; the app's job is
 * to say so, to show the two fingerprints to compare, and to let the user decide. The
 * properties that matter here are the ones a hostile Hub could use against the user: the
 * app must not forget the pinned key on its own, and it must not put anything the Hub said
 * on the screen as if it were a key.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { createStore, initialState } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { App } from "../App";
import type { AuthApi } from "./auth-api";
import {
  HUB_KEY_CHANGED_TITLE,
  HUB_KEY_TRUST_LABEL,
  HubKeyWarning,
} from "./HubKeyWarning";

withDom();
afterEach(() => rtl.cleanup());

const PINNED = `sha256:${"a".repeat(64)}`;
const OFFERED = `sha256:${"b".repeat(64)}`;
const URL = "wss://hub.example.com/ws/client";

/** A client that reports a mismatching Hub key and counts what the app asks of it. */
function clientWithMismatch(
  mismatch: { pinned: string; offered: string | undefined } = {
    pinned: PINNED,
    offered: OFFERED,
  },
  /** When set, forgetting the pin fails with this. */
  resetFails?: boolean,
  /** What the client says about its connection, besides the mismatch. */
  connection: {
    state?: string;
    error?: { code: string; message: string };
  } = {},
) {
  const calls = { reset: 0, connect: 0 };
  const client = {
    store: createStore(initialState),
    connection: {
      state: "closed",
      attempt: 0,
      retryAt: undefined,
      error: undefined,
      user: undefined,
      headSeq: undefined,
      hubKeyMismatch: mismatch,
      ...connection,
    },
    subscribeConnection: () => () => {},
    connect: () => {
      calls.connect++;
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
    resetHubKeyPin: () => {
      calls.reset++;
      return resetFails
        ? Promise.reject(new Error("the storage refused"))
        : Promise.resolve();
    },
    reconnectNow: () => {},
    url: URL,
  } as unknown as HubClient;
  return { client, calls };
}

describe("the warning", () => {
  test("says what happened, and shows both keys to compare", () => {
    const view = rtl.render(
      <HubKeyWarning
        pinned={PINNED}
        offered={OFFERED}
        url={URL}
        onTrust={() => {}}
      />,
    );
    const text = view.container.textContent ?? "";
    expect(text).toContain(HUB_KEY_CHANGED_TITLE);
    expect(text).toContain(URL);
    expect(text).toContain(PINNED);
    expect(text).toContain(OFFERED);
  });

  test("does not repeat a key the Hub named that is not a key", () => {
    // The Hub's own key is untrusted text (INV-21): only a value that reads as a
    // fingerprint is shown, so nothing else can be put on the screen to copy.
    const hostile = "not a fingerprint but a very convincing one";
    const view = rtl.render(
      <HubKeyWarning
        pinned={PINNED}
        offered={hostile}
        url={URL}
        onTrust={() => {}}
      />,
    );
    expect(view.container.textContent).not.toContain(hostile);
    expect(view.container.textContent).toContain(
      "It named no key the app could read.",
    );
  });

  test("the way out is a button, and it says what it does", () => {
    const trusted: number[] = [];
    const view = rtl.render(
      <HubKeyWarning
        pinned={PINNED}
        offered={OFFERED}
        url={URL}
        onTrust={() => trusted.push(1)}
      />,
    );
    const button = view.container.querySelector("button");
    expect(button?.textContent).toContain(HUB_KEY_TRUST_LABEL);
    expect(button?.textContent).toContain("reinstalled");
    rtl.fireEvent.click(button as HTMLButtonElement);
    expect(trusted).toEqual([1]);
  });
});

describe("the app", () => {
  test("shows the warning instead of the app when the Hub's key changed", () => {
    const { client } = clientWithMismatch();
    const view = rtl.render(<App client={client} />);
    const text = view.container.textContent ?? "";
    expect(text).toContain(HUB_KEY_CHANGED_TITLE);
    // The app itself is not shown: there is no connection to work with.
    expect(text).not.toContain("Chats");
  });

  test("does not forget the pinned key on its own", async () => {
    const { client, calls } = clientWithMismatch();
    rtl.render(<App client={client} />);
    // A tick, so a reset that hides behind a promise would still be caught here.
    await rtl.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The pin is what keeps a credential from crossing to a Hub that changed, so only the
    // user may drop it.
    expect(calls.reset).toBe(0);
  });

  test("forgets the pinned key and connects again when the user says so", async () => {
    const { client, calls } = clientWithMismatch();
    const view = rtl.render(<App client={client} />);
    const button = view.container.querySelector("button");
    // The way out is asynchronous (the pin is forgotten, then the client connects), so the
    // click is awaited inside `act`.
    await rtl.act(async () => {
      rtl.fireEvent.click(button as HTMLButtonElement);
    });
    expect(calls.reset).toBe(1);
    // The pin is gone, so the client connects again and pins the key the Hub names now.
    expect(calls.connect).toBeGreaterThan(0);
  });

  test("says nothing changed when the pin could not be forgotten", async () => {
    // The user's "this is still my Hub" did not take effect: the app must not go on to
    // connect as if it had (SEC-30).
    const { client, calls } = clientWithMismatch(undefined, true);
    const view = rtl.render(<App client={client} />);
    const button = view.container.querySelector("button");
    // The provider connects on its own, so the count is read before the click.
    const connectsBefore = calls.connect;
    await rtl.act(async () => {
      rtl.fireEvent.click(button as HTMLButtonElement);
    });
    expect(calls.reset).toBe(1);
    expect(calls.connect).toBe(connectsBefore);
    expect(view.container.textContent ?? "").toContain("Nothing was changed");
    // The warning is still up: the Hub's key is still not the one the app pinned.
    expect(view.container.textContent ?? "").toContain(HUB_KEY_CHANGED_TITLE);
  });
});

describe("the setup wizard (W-06)", () => {
  /** The owner just claimed the Hub: the wizard is what the app opens on. */
  const owner = { api: {} as AuthApi, totp: false };

  test("a changed key is explained during setup, not hidden behind Connecting", async () => {
    const { client, calls } = clientWithMismatch();
    const view = rtl.render(<App client={client} auth={owner} firstRun />);
    await rtl.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const text = view.container.textContent ?? "";
    expect(text).toContain(HUB_KEY_CHANGED_TITLE);
    expect(text).not.toContain("Connecting to the Hub");
    // The owner decides: setup never forgets the pinned key on its own.
    expect(calls.reset).toBe(0);
  });

  test("trusting the Hub from setup forgets the pin once and connects again", async () => {
    const { client, calls } = clientWithMismatch();
    const view = rtl.render(<App client={client} auth={owner} firstRun />);
    const connectsBefore = calls.connect;
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(view.container)
          .getByRole("button", { name: new RegExp(HUB_KEY_TRUST_LABEL) }),
      );
    });
    expect(calls.reset).toBe(1);
    expect(calls.connect).toBeGreaterThan(connectsBefore);
  });

  test("a client that stopped for another reason shows that reason in setup", () => {
    const { client } = clientWithMismatch(undefined, false, {
      error: { code: "hub_key_unavailable", message: "x" },
    });
    // No mismatch: the key was never compared, so the guard lets setup through.
    (client.connection as { hubKeyMismatch: unknown }).hubKeyMismatch =
      undefined;
    const view = rtl.render(<App client={client} auth={owner} firstRun />);
    const alert = rtl.within(view.container).getByRole("alert");
    expect(alert.textContent).toContain("couldn't check the Hub's key");
    expect(view.container.textContent).not.toContain("Connecting to the Hub");
  });
});

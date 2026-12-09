import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { createElement } from "react";
import {
  createDesktopBridge,
  DESKTOP_ACTIONS,
  DESKTOP_STATUS_EVENT,
  DESKTOP_STATUS_GLOBAL,
  type DesktopAction,
  type DesktopBridgeHandle,
  DesktopBridgeProvider,
  type DesktopNativeWindow,
  type DesktopStatus,
  detectDesktopBridge,
  parseDesktopStatus,
  triggerDesktopAction,
  useDesktopBridge,
} from "./desktop-bridge.ts";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

function validRaw(overrides: Partial<DesktopStatus> = {}): DesktopStatus {
  return {
    version: "0.1.0",
    os: "macos",
    arch: "arm64",
    mode: "remote",
    hubId: "hub_0123456789",
    hubOrigin: "https://hub.example.com",
    node: {
      state: "running",
      version: "0.1.0",
      deviceId: "dev_abc123",
      serviceMode: "service",
    },
    ...overrides,
  };
}

function makeTarget(initial?: unknown): {
  target: EventTarget & DesktopNativeWindow;
  dispatch: (detail: unknown) => void;
} {
  const target = new EventTarget() as EventTarget & DesktopNativeWindow;
  if (initial !== undefined) {
    target[DESKTOP_STATUS_GLOBAL] = initial;
  }
  return {
    target,
    dispatch(detail: unknown) {
      target[DESKTOP_STATUS_GLOBAL] = detail;
      target.dispatchEvent(new CustomEvent(DESKTOP_STATUS_EVENT, { detail }));
    },
  };
}

function Probe({
  onHandle,
}: {
  onHandle: (handle: DesktopBridgeHandle | null) => void;
}) {
  const handle = useDesktopBridge();
  onHandle(handle);
  return createElement(
    "div",
    { "data-testid": "probe" },
    handle ? `${handle.status.hubOrigin}:${handle.status.node.state}` : "none",
  );
}

describe("parseDesktopStatus", () => {
  test("parses a valid status and deep-freezes status and status.node", () => {
    const parsed = parseDesktopStatus(validRaw());
    expect(parsed).toEqual(validRaw());
    expect(parsed).not.toBeNull();
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed?.node)).toBe(true);
  });

  test("accepts https:// and loopback http:// hub origins and normalizes trailing slash", () => {
    for (const origin of [
      "https://hub.example.com",
      "https://hub.example.com:8443/",
      "http://localhost:8080",
      "http://127.0.0.1:3000",
      "http://[::1]:8080",
    ]) {
      const parsed = parseDesktopStatus(validRaw({ hubOrigin: origin }));
      expect(parsed).not.toBeNull();
      expect(parsed?.hubOrigin).toBe(new URL(origin).origin);
    }
  });

  test("rejects non-loopback http, non-http schemes, credentials, paths, queries, and fragments", () => {
    for (const badOrigin of [
      "",
      "not-a-url",
      "http://hub.example.com",
      "http://192.168.1.20:8080",
      "http://10.0.0.5:8080",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "tauri://localhost",
      "ws://localhost:8080",
      "https://user:pass@hub.example.com",
      "https://user@hub.example.com",
      "https://hub.example.com/chat",
      "https://hub.example.com?token=abc",
      "https://hub.example.com#frag",
      " https://hub.example.com",
      "https://hub.example.com\n",
    ]) {
      expect(parseDesktopStatus(validRaw({ hubOrigin: badOrigin }))).toBeNull();
    }
  });

  test("rejects unknown enums, bad shapes, and control characters in required fields", () => {
    expect(parseDesktopStatus(null)).toBeNull();
    expect(parseDesktopStatus([])).toBeNull();
    expect(parseDesktopStatus("nope")).toBeNull();
    expect(parseDesktopStatus(validRaw({ version: "" }))).toBeNull();
    expect(parseDesktopStatus(validRaw({ version: "1.0.0\x00" }))).toBeNull();
    expect(parseDesktopStatus(validRaw({ version: "1.0.0\x00" }))).toBeNull();
    expect(parseDesktopStatus(validRaw({ hubId: "hub\n1" }))).toBeNull();
    expect(parseDesktopStatus({ ...validRaw(), os: "freebsd" })).toBeNull();
    expect(parseDesktopStatus({ ...validRaw(), arch: "ia32" })).toBeNull();
    expect(parseDesktopStatus({ ...validRaw(), mode: "cloud" })).toBeNull();
    expect(
      parseDesktopStatus({
        ...validRaw(),
        node: { state: "unknown", serviceMode: "service" },
      }),
    ).toBeNull();
    expect(
      parseDesktopStatus({
        ...validRaw(),
        node: { state: "running", serviceMode: "daemon" },
      }),
    ).toBeNull();
    expect(
      parseDesktopStatus({
        ...validRaw(),
        node: { state: "running", serviceMode: "service", version: 42 },
      }),
    ).toBeNull();
  });

  test("strips control characters and enforces length caps on optional node fields", () => {
    const parsed = parseDesktopStatus({
      ...validRaw(),
      node: {
        state: "error",
        serviceMode: "sidecar",
        version: "0.2.0\x00\x1b",
        deviceId: "dev_1\x07\n",
        error: `bad\u0000\u0007\u001b error ${"x".repeat(700)}`,
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.node.version).toBe("0.2.0");
    expect(parsed?.node.deviceId).toBe("dev_1");
    expect(parsed?.node.error).toBe(`bad error ${"x".repeat(512 - 10)}`);
    for (const ch of parsed?.node.error ?? "") {
      const code = ch.codePointAt(0) ?? 0;
      expect(code > 0x1f && (code < 0x7f || code > 0x9f)).toBe(true);
    }
  });

  test("treats null/empty optional node fields as absent", () => {
    const parsed = parseDesktopStatus({
      ...validRaw(),
      node: {
        state: "not_installed",
        serviceMode: "none",
        version: null,
        deviceId: "   \x00  ",
        error: undefined,
      },
    });
    expect(parsed).not.toBeNull();
    expect("version" in (parsed?.node ?? {})).toBe(false);
    expect("deviceId" in (parsed?.node ?? {})).toBe(false);
    expect("error" in (parsed?.node ?? {})).toBe(false);
  });
});

describe("detectDesktopBridge and createDesktopBridge", () => {
  test("detectDesktopBridge returns null when __BOKY_DESKTOP__ is missing or invalid", () => {
    expect(detectDesktopBridge(makeTarget().target)).toBeNull();
    expect(detectDesktopBridge(makeTarget({ bad: true }).target)).toBeNull();
    const detected = detectDesktopBridge(makeTarget(validRaw()).target);
    expect(detected).not.toBeNull();
    expect(detected?.getSnapshot()).toEqual(validRaw());
    detected?.destroy();
  });

  test("createDesktopBridge subscribes to bokybot:desktop-status live updates and ignores invalid events", () => {
    const { target, dispatch } = makeTarget();
    const navCalls: string[] = [];
    const bridge = createDesktopBridge(target, (url) => navCalls.push(url));
    expect(bridge.getSnapshot()).toBeNull();

    let notifications = 0;
    const unsub = bridge.subscribe(() => {
      notifications += 1;
    });

    // Invalid event payload does not notify or alter snapshot.
    dispatch({ bad: true });
    expect(bridge.getSnapshot()).toBeNull();
    expect(notifications).toBe(0);

    // Late PageLoadEvent::Finished injection activates snapshot and notifies.
    const installing = validRaw({
      node: { state: "installing", serviceMode: "none" },
    });
    dispatch(installing);
    expect(bridge.getSnapshot()).toEqual(installing);
    expect(notifications).toBe(1);

    // Identical status event does not spam subscribers.
    dispatch(installing);
    expect(notifications).toBe(1);

    // Subsequent transition notifies again.
    const running = validRaw();
    dispatch(running);
    expect(bridge.getSnapshot()).toEqual(running);
    expect(notifications).toBe(2);

    // Invalid update after activation keeps last valid snapshot.
    dispatch({ ...validRaw(), hubOrigin: "http://evil.example.com" });
    expect(bridge.getSnapshot()).toEqual(running);
    expect(notifications).toBe(2);

    expect(bridge.trigger("node.restart")).toBe(true);
    expect(navCalls).toEqual(["bokydesktop://action/node.restart"]);

    unsub();
    bridge.destroy();

    // After destroy, events and triggers are ignored.
    dispatch(validRaw({ node: { state: "stopped", serviceMode: "service" } }));
    expect(bridge.getSnapshot()).toEqual(running);
    expect(bridge.trigger("node.install")).toBe(false);
    expect(navCalls).toEqual(["bokydesktop://action/node.restart"]);
  });
});

describe("triggerDesktopAction", () => {
  test("allows every allowlisted action and rejects unknown actions", () => {
    const seen: string[] = [];
    for (const action of DESKTOP_ACTIONS) {
      expect(triggerDesktopAction(action, (url) => seen.push(url))).toBe(true);
    }
    expect(seen).toEqual(
      DESKTOP_ACTIONS.map((a) => `bokydesktop://action/${a}`),
    );

    const badSeen: string[] = [];
    expect(
      triggerDesktopAction("evil.action" as DesktopAction, (u) =>
        badSeen.push(u),
      ),
    ).toBe(false);
    expect(
      triggerDesktopAction("node.install?x=1" as DesktopAction, (u) =>
        badSeen.push(u),
      ),
    ).toBe(false);
    expect(badSeen).toEqual([]);
  });

  test("catches errors thrown by navigate or missing window.location", () => {
    expect(
      triggerDesktopAction("node.install", () => {
        throw new Error("blocked");
      }),
    ).toBe(false);
    // Default navigate uses window.location.assign; safe if assign throws.
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        assign() {
          throw new Error("navigation refused");
        },
      },
    });
    try {
      expect(triggerDesktopAction("node.install")).toBe(false);
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });
});

describe("useDesktopBridge", () => {
  test("returns null in a plain browser even with DesktopBridgeProvider", async () => {
    let seen: DesktopBridgeHandle | null | undefined;
    const plain = createDesktopBridge(makeTarget().target);
    const view = rtl.render(
      createElement(
        DesktopBridgeProvider,
        { value: plain },
        createElement(Probe, {
          onHandle: (h) => {
            seen = h;
          },
        }),
      ),
    );
    expect(seen).toBeNull();
    expect(view.getByTestId("probe").textContent).toBe("none");

    // Without provider at all: also null.
    rtl.cleanup();
    seen = undefined;
    const bare = rtl.render(
      createElement(Probe, {
        onHandle: (h) => {
          seen = h;
        },
      }),
    );
    expect(seen).toBeNull();
    expect(bare.getByTestId("probe").textContent).toBe("none");
    plain.destroy();
  });

  test("activates reactively when bokybot:desktop-status arrives after mount", async () => {
    const { target, dispatch } = makeTarget();
    const navCalls: string[] = [];
    const bridge = createDesktopBridge(target, (url) => navCalls.push(url));
    const seen: { current: DesktopBridgeHandle | null } = { current: null };

    const view = rtl.render(
      createElement(
        DesktopBridgeProvider,
        { value: bridge },
        createElement(Probe, {
          onHandle: (h) => {
            seen.current = h;
          },
        }),
      ),
    );
    expect(seen.current).toBeNull();
    expect(view.getByTestId("probe").textContent).toBe("none");

    await rtl.act(async () => {
      dispatch(
        validRaw({ node: { state: "not_installed", serviceMode: "none" } }),
      );
    });
    expect(seen.current).not.toBeNull();
    expect(view.getByTestId("probe").textContent).toBe(
      "https://hub.example.com:not_installed",
    );
    expect(seen.current?.trigger("node.install")).toBe(true);
    expect(navCalls).toEqual(["bokydesktop://action/node.install"]);

    bridge.destroy();
  });
});

/**
 * H-31: the notifications section of Settings.
 *
 * The panel is the only place a browser turns its push on, so what it does with the Hub's
 * answer is what decides whether a wake-up can arrive.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  ErrorCode,
  type NotificationPreferences,
  type NotificationPreferencesPatch,
  type PushSubscriptionId,
  RpcError,
} from "@bokybot/protocol";
import {
  AndroidBridgeProvider,
  type AndroidNative,
  type BridgeTimer,
  detectAndroidBridge,
} from "../android/android-bridge.ts";
import {
  androidPushStorageKey,
  BROWSER_PUSH_COPY,
  type PushClient,
  type PushEnv,
  type PushPermission,
  readAndroidPushEndpoint,
} from "../shared/push.ts";
import { NotificationsPanel } from "./NotificationsPanel.tsx";

withDom();

const VAPID = `B${"A".repeat(86)}`;
const P256DH = `B${"C".repeat(86)}`;
const AUTH = "D".repeat(22);
const HUB_URL = "wss://hub.example/ws/client";

function browser(permission: PushPermission | null = "granted") {
  const asked: string[] = [];
  const env: PushEnv = {
    permission: () => permission ?? undefined,
    request: async () => {
      asked.push("request");
      return permission ?? undefined;
    },
    registration: async () => ({
      pushManager: {
        subscribe: async () => {
          asked.push("subscribe");
          return {
            endpoint: "https://push.example.com/abc",
            keys: { p256dh: `B${"C".repeat(86)}`, auth: "D".repeat(22) },
            unsubscribe: async () => true,
          };
        },
        getSubscription: async () => null,
      },
    }),
  };
  return { asked, env };
}

function hub(
  url: string | undefined = HUB_URL,
  initialPrefs: NotificationPreferences = {
    ...DEFAULT_NOTIFICATION_PREFERENCES,
  },
) {
  const calls: string[] = [];
  const prefCalls: { method: string; params: unknown }[] = [];
  const subscribed: unknown[] = [];
  let prefs: NotificationPreferences = { ...initialPrefs };
  const client: PushClient & { url?: string } = {
    url,
    pushConfig: async () => {
      calls.push("config");
      return { publicKey: VAPID };
    },
    pushSubscribe: async (params) => {
      calls.push("subscribe");
      subscribed.push(params);
      return { subscriptionId: "psh_0123456789ab" as PushSubscriptionId };
    },
    pushUnsubscribe: async () => {
      calls.push("unsubscribe");
      return { removed: true };
    },
    pushPreferencesGet: async () => {
      prefCalls.push({ method: "push.preferences.get", params: {} });
      return { preferences: { ...prefs } };
    },
    pushPreferencesSet: async (patch: NotificationPreferencesPatch) => {
      prefCalls.push({ method: "push.preferences.set", params: patch });
      prefs = {
        messages: patch.messages ?? prefs.messages,
        approvals: patch.approvals ?? prefs.approvals,
        errors: patch.errors ?? prefs.errors,
        routines: patch.routines ?? prefs.routines,
        tasks: patch.tasks ?? prefs.tasks,
      };
      return { preferences: { ...prefs } };
    },
  };
  return { calls, client, prefCalls, subscribed };
}

/** A fake `BokyAndroid` whose hello is answered; requests wait for `reply`. */
function android(features: readonly string[] = ["push"]) {
  const posted: Record<string, unknown>[] = [];
  const native: AndroidNative = {
    postMessage(message) {
      posted.push(JSON.parse(message) as Record<string, unknown>);
    },
    onmessage: null,
  };
  const timer: BridgeTimer = {
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  const bridge = detectAndroidBridge({ BokyAndroid: native }, timer);
  if (!bridge) throw new Error("bridge missing");
  native.onmessage?.({
    data: JSON.stringify({ type: "hello", version: 1, features }),
  });
  return {
    bridge,
    posted,
    reply: (message: unknown) =>
      native.onmessage?.({ data: JSON.stringify(message) }),
  };
}

const settle = () => rtl.act(async () => {});

describe("the notifications panel (H-31)", () => {
  afterEach(() => {
    rtl.cleanup();
    window.localStorage.clear();
  });

  test("turning notifications on registers this browser with the Hub", async () => {
    const b = browser();
    const h = hub();
    const view = rtl.render(
      <NotificationsPanel client={h.client} env={b.env} />,
    );
    const q = rtl.within(view.container);
    await settle();

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Turn on notifications" }),
      );
    });

    expect(h.calls).toEqual(["config", "subscribe"]);
    expect(
      q.getByRole("button", { name: "Turn off notifications" }),
    ).toBeDefined();
  });

  test("a browser that can't take push says so, and offers no button", async () => {
    const b = browser(null);
    const h = hub();
    const view = rtl.render(
      <NotificationsPanel client={h.client} env={b.env} />,
    );
    const q = rtl.within(view.container);
    await settle();

    const button = q.getByRole("button", {
      name: "Turn on notifications",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(view.container.textContent).toContain("can't take notifications");
    expect(h.calls).toEqual([]);
  });

  test("a Hub that refuses the subscription says to sign in, without the Hub's wording", async () => {
    const b = browser();
    const h = hub();
    h.client.pushSubscribe = async () => {
      throw new RpcError(
        ErrorCode.Forbidden,
        "a push subscription needs a signed-in session",
      );
    };
    const view = rtl.render(
      <NotificationsPanel client={h.client} env={b.env} />,
    );
    const q = rtl.within(view.container);
    await settle();

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Turn on notifications" }),
      );
    });

    expect(view.container.textContent).toContain("Sign in to the Hub");
    expect(view.container.textContent).not.toContain("signed-in session");
  });

  test("live-testing fix 4: a real browser's W3C subscription turns the switch on, where the old .keys-only read failed", async () => {
    // A real `PushSubscription`: `getKey()` bytes, `toJSON()` strings, no `.keys`.
    const point = new Uint8Array(65);
    point[0] = 4;
    const secret = new Uint8Array(16).fill(5);
    const w3c = {
      endpoint: "https://push.example.com/abc",
      getKey: (name: "p256dh" | "auth") =>
        name === "p256dh"
          ? point.buffer
          : name === "auth"
            ? secret.buffer
            : null,
      toJSON: () => ({
        keys: { p256dh: P256DH, auth: AUTH },
      }),
      unsubscribe: async () => true,
    };
    const env: PushEnv = {
      permission: () => "granted",
      request: async () => "granted",
      registration: async () => ({
        pushManager: {
          subscribe: async () => w3c,
          getSubscription: async () => null,
        },
      }),
    };
    const h = hub();
    const view = rtl.render(<NotificationsPanel client={h.client} env={env} />);
    const q = rtl.within(view.container);
    await settle();

    expect(view.container.textContent).not.toContain("isn't usable");
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Turn on notifications" }),
      );
    });

    expect(h.calls).toEqual(["config", "subscribe"]);
    expect(h.subscribed).toEqual([
      {
        endpoint: "https://push.example.com/abc",
        keys: {
          p256dh: Buffer.from(point).toString("base64url"),
          auth: Buffer.from(secret).toString("base64url"),
        },
        content: "summary",
      },
    ]);
    expect(
      q.getByRole("button", { name: "Turn off notifications" }),
    ).toBeDefined();
    expect(view.container.textContent).toContain(BROWSER_PUSH_COPY);
  });
});

describe("notifications in the Android shell (AA-02)", () => {
  afterEach(() => {
    rtl.cleanup();
    window.localStorage.clear();
  });

  const render = (
    a: ReturnType<typeof android>,
    h: ReturnType<typeof hub>,
    env = browser().env,
  ) =>
    rtl.render(
      <AndroidBridgeProvider value={a.bridge}>
        <NotificationsPanel client={h.client} env={env} />
      </AndroidBridgeProvider>,
    );

  test("turning notifications on registers through native with the Hub's VAPID key and a preview", async () => {
    const a = android();
    const h = hub();
    const view = render(a, h);
    const q = rtl.within(view.container);
    await settle();

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Turn on notifications" }),
      );
    });
    expect(a.posted).toContainEqual({
      type: "push.register",
      vapidKey: VAPID,
    });

    a.reply({
      type: "push.endpoint",
      endpoint: "https://ntfy.example/up/abc",
      keys: { p256dh: P256DH, auth: AUTH },
    });
    await settle();

    expect(h.calls).toEqual(["config", "subscribe"]);
    expect(h.subscribed).toEqual([
      {
        endpoint: "https://ntfy.example/up/abc",
        keys: { p256dh: P256DH, auth: AUTH },
        content: "preview",
      },
    ]);
    expect(readAndroidPushEndpoint(HUB_URL)).toBe(
      "https://ntfy.example/up/abc",
    );
    expect(
      q.getByRole("button", { name: "Turn off notifications" }),
    ).toBeDefined();
    expect(view.container.textContent).toContain(
      "Notifications show the bot's name and a preview of the message",
    );
  });

  test("turning notifications off unsubscribes the stored endpoint, then native", async () => {
    const a = android();
    const h = hub();
    const view = render(a, h);
    const q = rtl.within(view.container);
    await settle();
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Turn on notifications" }),
      );
    });
    a.reply({
      type: "push.endpoint",
      endpoint: "https://ntfy.example/up/abc",
      keys: { p256dh: P256DH, auth: AUTH },
    });
    await settle();

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Turn off notifications" }),
      );
    });
    expect(h.calls).toEqual(["config", "subscribe", "unsubscribe"]);
    expect(a.posted.at(-1)).toEqual({ type: "push.unregister" });

    a.reply({ type: "push.unregistered" });
    await settle();
    expect(
      q.getByRole("button", { name: "Turn on notifications" }),
    ).toBeDefined();
    expect(readAndroidPushEndpoint(HUB_URL)).toBeUndefined();
  });

  test("each refused registration says what to do", async () => {
    const cases = [
      [
        "no_distributor",
        "Install a UnifiedPush distributor such as ntfy, then try again",
      ],
      [
        "permission_denied",
        "Allow notifications for BokyBot in Android settings",
      ],
      ["failed", "Couldn't turn notifications on. Try again."],
    ] as const;
    for (const [reason, text] of cases) {
      const a = android();
      const h = hub();
      const view = render(a, h);
      const q = rtl.within(view.container);
      await settle();
      await rtl.act(async () => {
        rtl.fireEvent.click(
          q.getByRole("button", { name: "Turn on notifications" }),
        );
      });
      a.reply({ type: "push.error", reason });
      await settle();
      expect(view.container.textContent).toContain(text);
      expect(h.subscribed).toEqual([]);
      expect(readAndroidPushEndpoint(HUB_URL)).toBeUndefined();
      view.unmount();
    }
  });

  test("a stored endpoint shows the switch as on, and only for that Hub", async () => {
    window.localStorage.setItem(
      androidPushStorageKey(HUB_URL),
      "https://ntfy.example/up/abc",
    );
    const a = android();
    const h = hub(HUB_URL);
    const view = render(a, h);
    const q = rtl.within(view.container);
    await settle();
    expect(
      q.getByRole("button", { name: "Turn off notifications" }),
    ).toBeDefined();

    const other = hub("wss://other.example/ws/client");
    const second = render(a, other);
    const q2 = rtl.within(second.container);
    await settle();
    expect(
      q2.getByRole("button", { name: "Turn on notifications" }),
    ).toBeDefined();
  });

  test("a hello that never answers keeps the switch waiting: no browser fallback, no registration", async () => {
    const posted: Record<string, unknown>[] = [];
    const native: AndroidNative = {
      postMessage(message) {
        posted.push(JSON.parse(message) as Record<string, unknown>);
      },
      onmessage: null,
    };
    // The timer never fires, so the handshake is in flight for the life of the page.
    const timer: BridgeTimer = {
      setTimeout: () => 0,
      clearTimeout: () => {},
    };
    const bridge = detectAndroidBridge({ BokyAndroid: native }, timer);
    if (!bridge) throw new Error("bridge missing");
    const h = hub();
    const view = rtl.render(
      <AndroidBridgeProvider value={bridge}>
        <NotificationsPanel client={h.client} env={browser().env} />
      </AndroidBridgeProvider>,
    );
    const q = rtl.within(view.container);
    await settle();

    // Live-testing fix 4: while hello is in flight the button is disabled and neither
    // the browser's push nor its wording appears.
    const button = q.getByRole("button", {
      name: "Turn on notifications",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(view.container.textContent).toContain(
      "Finding out how this app shows notifications",
    );
    expect(view.container.textContent).not.toContain(
      "Off. The Hub notifies this browser",
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(button);
    });
    await settle();
    expect(posted.some((m) => m.type === "push.register")).toBe(false);
    expect(h.calls).toEqual([]);
  });

  test("a hello that times out settles to the browser path, with no Android registration", async () => {
    const posted: Record<string, unknown>[] = [];
    const native: AndroidNative = {
      postMessage(message) {
        posted.push(JSON.parse(message) as Record<string, unknown>);
      },
      onmessage: null,
    };
    // A timer that fires: the handshake settles (with no hello) instead of hanging.
    const timer: BridgeTimer = {
      setTimeout: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
      clearTimeout: () => {},
    };
    const bridge = detectAndroidBridge({ BokyAndroid: native }, timer);
    if (!bridge) throw new Error("bridge missing");
    const h = hub();
    const view = rtl.render(
      <AndroidBridgeProvider value={bridge}>
        <NotificationsPanel client={h.client} env={browser().env} />
      </AndroidBridgeProvider>,
    );
    const q = rtl.within(view.container);
    await settle();

    // Settled without a hello: this is the browser path, and the browser's wording.
    const button = q.getByRole("button", {
      name: "Turn on notifications",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(view.container.textContent).not.toContain(
      "Notifications show the bot's name",
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(button);
    });
    await settle();
    expect(posted.some((m) => m.type === "push.register")).toBe(false);
    expect(h.calls).toEqual(["config", "subscribe"]);
    expect(
      q.getByRole("button", { name: "Turn off notifications" }),
    ).toBeDefined();
  });
});

describe("what sends notifications preferences", () => {
  afterEach(() => {
    rtl.cleanup();
    window.localStorage.clear();
  });

  test("renders default switch states and reflects Hub-loaded preferences", async () => {
    const b = browser();
    const h = hub();
    const view = rtl.render(
      <NotificationsPanel client={h.client} env={b.env} />,
    );
    const q = rtl.within(view.container);
    await settle();

    expect(view.container.textContent).toContain("What sends notifications");
    expect(
      q
        .getByRole("switch", { name: "Bot messages" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      q
        .getByRole("switch", { name: "Approval requests" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      q.getByRole("switch", { name: "Errors" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      q.getByRole("switch", { name: "Routines" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      q
        .getByRole("switch", { name: "Completed tasks" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(h.prefCalls).toEqual([
      { method: "push.preferences.get", params: {} },
    ]);

    view.unmount();

    const customHub = hub(HUB_URL, {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      messages: false,
      tasks: true,
    });
    const customView = rtl.render(
      <NotificationsPanel client={customHub.client} env={b.env} />,
    );
    const cq = rtl.within(customView.container);
    await settle();
    expect(
      cq
        .getByRole("switch", { name: "Bot messages" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      cq
        .getByRole("switch", { name: "Completed tasks" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  test("toggling switches updates optimistically, disables while saving, and persists via pushPreferencesSet", async () => {
    const b = browser();
    const h = hub();
    let resolveSet!: (val: { preferences: NotificationPreferences }) => void;
    h.client.pushPreferencesSet = (patch) => {
      h.prefCalls.push({ method: "push.preferences.set", params: patch });
      return new Promise((resolve) => {
        resolveSet = resolve;
      });
    };

    const view = rtl.render(
      <NotificationsPanel client={h.client} env={b.env} />,
    );
    const q = rtl.within(view.container);
    await settle();

    const tasksSwitch = q.getByRole("switch", {
      name: "Completed tasks",
    }) as HTMLButtonElement;
    const routinesSwitch = q.getByRole("switch", {
      name: "Routines",
    }) as HTMLButtonElement;

    rtl.fireEvent.click(tasksSwitch);

    // Optimistically checked and disabled while in flight.
    expect(tasksSwitch.getAttribute("aria-checked")).toBe("true");
    expect(tasksSwitch.disabled).toBe(true);
    expect(routinesSwitch.disabled).toBe(true);

    await rtl.act(async () => {
      resolveSet({
        preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES, tasks: true },
      });
    });

    expect(tasksSwitch.disabled).toBe(false);
    expect(tasksSwitch.getAttribute("aria-checked")).toBe("true");
    expect(h.prefCalls).toEqual([
      { method: "push.preferences.get", params: {} },
      { method: "push.preferences.set", params: { tasks: true } },
    ]);
  });

  test("a live push.preferences.changed from another device updates the switches without a reload", async () => {
    const b = browser();
    const h = hub();
    let live: NotificationPreferences | undefined;
    const listeners = new Set<() => void>();
    const client = Object.assign(h.client, {
      store: {
        getState: () => ({ notificationPreferences: live }),
        subscribe: (cb: () => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
      },
    });
    const view = rtl.render(<NotificationsPanel client={client} env={b.env} />);
    const q = rtl.within(view.container);
    await settle();
    const tasks = () =>
      q
        .getByRole("switch", { name: "Completed tasks" })
        .getAttribute("aria-checked");
    expect(tasks()).toBe("false");

    await rtl.act(async () => {
      live = { ...DEFAULT_NOTIFICATION_PREFERENCES, tasks: true };
      for (const cb of listeners) cb();
    });
    expect(tasks()).toBe("true");

    await rtl.act(async () => {
      live = { ...DEFAULT_NOTIFICATION_PREFERENCES, tasks: false };
      for (const cb of listeners) cb();
    });
    expect(tasks()).toBe("false");
    // Following a change never writes one back.
    expect(h.prefCalls).toEqual([
      { method: "push.preferences.get", params: {} },
    ]);
  });

  test("failed save rolls back optimistically and shows friendly error without raw Hub text", async () => {
    const b = browser();
    const h = hub();
    h.client.pushPreferencesSet = async () => {
      throw new RpcError(
        ErrorCode.Internal,
        "sqlite constraint leaked internal raw details",
      );
    };
    const view = rtl.render(
      <NotificationsPanel client={h.client} env={b.env} />,
    );
    const q = rtl.within(view.container);
    await settle();

    const tasksSwitch = q.getByRole("switch", {
      name: "Completed tasks",
    }) as HTMLButtonElement;
    await rtl.act(async () => {
      rtl.fireEvent.click(tasksSwitch);
    });

    expect(tasksSwitch.getAttribute("aria-checked")).toBe("false");
    expect(q.getByRole("alert").textContent).toBe(
      "Couldn't save notification preferences. Try again.",
    );
    expect(view.container.textContent).not.toContain("sqlite constraint");
  });

  test("category switches remain editable when browser push is unsupported and alongside Android push", async () => {
    const unsupported = browser(null);
    const h = hub();
    const view = rtl.render(
      <NotificationsPanel client={h.client} env={unsupported.env} />,
    );
    const q = rtl.within(view.container);
    await settle();

    const tasksSwitch = q.getByRole("switch", {
      name: "Completed tasks",
    }) as HTMLButtonElement;
    expect(tasksSwitch.disabled).toBe(false);
    await rtl.act(async () => {
      rtl.fireEvent.click(tasksSwitch);
    });
    expect(tasksSwitch.getAttribute("aria-checked")).toBe("true");
    expect(h.prefCalls.at(-1)).toEqual({
      method: "push.preferences.set",
      params: { tasks: true },
    });
    view.unmount();

    const a = android();
    const ah = hub();
    const androidView = rtl.render(
      <AndroidBridgeProvider value={a.bridge}>
        <NotificationsPanel client={ah.client} env={browser().env} />
      </AndroidBridgeProvider>,
    );
    const aq = rtl.within(androidView.container);
    await settle();
    const androidTasks = aq.getByRole("switch", {
      name: "Completed tasks",
    }) as HTMLButtonElement;
    expect(androidTasks.disabled).toBe(false);
    await rtl.act(async () => {
      rtl.fireEvent.click(androidTasks);
    });
    expect(androidTasks.getAttribute("aria-checked")).toBe("true");
  });
});

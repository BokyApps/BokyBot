/**
 * H-31: the web UI's half of the push path.
 *
 * These cases decide whether a wake-up can arrive at all: the browser's subscription has to
 * be registered with the Hub, and a browser that refuses permission, or hands over keys the
 * Hub would refuse, must never be registered.
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
  type PushSubscriptionId,
} from "@bokybot/protocol";
import {
  base64UrlToBytes,
  disablePush,
  enablePush,
  type PushClient,
  type PushEnv,
  type PushKeyValue,
  type PushPermission,
  type PushStorage,
  type PushSubscriptionLike,
  pushStatus,
  syncBrowserPushSubscription,
} from "./push.ts";

/** The Hub's VAPID public key: 87 base64url characters, as the protocol says. */
const VAPID = `B${"A".repeat(86)}`;
/** A browser subscription's keys, in the shapes the protocol accepts. */
const P256DH = `B${"C".repeat(86)}`;
const AUTH = "D".repeat(22);
const ENDPOINT = "https://push.example.com/subscriptions/abc";

interface Browser {
  env: PushEnv;
  /** What the browser was asked to do, in order. */
  asked: string[];
  /** The options the subscription was made with. */
  options?: { userVisibleOnly: boolean; applicationServerKey: BufferSource };
  subscription: PushSubscriptionLike | null;
  unsubscribed: boolean;
}

function browser(
  permission: PushPermission | null = "granted",
  keys: { p256dh?: PushKeyValue; auth?: PushKeyValue } = {
    p256dh: P256DH,
    auth: AUTH,
  },
): Browser {
  const asked: string[] = [];
  const state: Browser = {
    asked,
    subscription: null,
    unsubscribed: false,
    env: {
      permission: () => permission ?? undefined,
      request: async () => {
        asked.push("request");
        return permission ?? undefined;
      },
      registration: async () => ({
        pushManager: {
          subscribe: async (options) => {
            asked.push("subscribe");
            state.options = options;
            const subscription: PushSubscriptionLike = {
              endpoint: ENDPOINT,
              keys,
              unsubscribe: async () => {
                state.unsubscribed = true;
                return true;
              },
            };
            state.subscription = subscription;
            return subscription;
          },
          getSubscription: async () => {
            asked.push("getSubscription");
            return state.subscription;
          },
        },
      }),
    },
  };
  return state;
}

function hub() {
  const calls: { method: string; params?: unknown }[] = [];
  let prefs: NotificationPreferences = { ...DEFAULT_NOTIFICATION_PREFERENCES };
  const client: PushClient = {
    pushConfig: async () => {
      calls.push({ method: "config" });
      return { publicKey: VAPID };
    },
    pushSubscribe: async (params) => {
      calls.push({ method: "subscribe", params });
      return { subscriptionId: "psh_0123456789ab" as PushSubscriptionId };
    },
    pushUnsubscribe: async (endpoint) => {
      calls.push({ method: "unsubscribe", params: endpoint });
      return { removed: true };
    },
    pushPreferencesGet: async () => ({ preferences: { ...prefs } }),
    pushPreferencesSet: async (patch) => {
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
  return { calls, client };
}

/**
 * A browser whose subscribe answers a fixed subscription, or a scripted sequence of
 * answers — for the W3C-shape and stale-subscription cases.
 */
function browserWithSubscription(
  subscription: PushSubscriptionLike | null,
  script: {
    onSubscribe?: () => PushSubscriptionLike;
    onGetSubscription?: () => PushSubscriptionLike | null;
  } = {},
): { env: PushEnv } {
  const env: PushEnv = {
    permission: () => "granted",
    request: async () => "granted",
    registration: async () => ({
      pushManager: {
        subscribe: async (): Promise<PushSubscriptionLike> => {
          if (script.onSubscribe) return script.onSubscribe();
          if (!subscription)
            throw new Error("no scripted subscription for this test");
          return subscription;
        },
        getSubscription: async () =>
          script.onGetSubscription ? script.onGetSubscription() : subscription,
      },
    }),
  };
  return { env };
}

describe("the browser's push half (H-31)", () => {
  test("turning push on registers the subscription with the Hub", async () => {
    const b = browser();
    const h = hub();

    const outcome = await enablePush(h.client, b.env);

    expect(outcome).toEqual({
      ok: true,
      status: "on",
      message: "Notifications are on.",
    });
    expect(h.calls).toEqual([
      { method: "config" },
      {
        method: "subscribe",
        params: {
          endpoint: ENDPOINT,
          keys: { p256dh: P256DH, auth: AUTH },
          content: "summary",
        },
      },
    ]);
    // The subscription is visible to the person, or the browser drops it.
    expect(b.options?.userVisibleOnly).toBe(true);
  });

  test("the Hub's VAPID key is the subscription's application server key", async () => {
    const b = browser();
    const h = hub();

    await enablePush(h.client, b.env);

    const key = b.options?.applicationServerKey;
    expect(key).toBeInstanceOf(Uint8Array);
    expect(Array.from(key as Uint8Array)).toEqual(
      Array.from(base64UrlToBytes(VAPID)),
    );
    expect(key).toHaveLength(65);
  });

  test("a browser that refuses permission is never registered with the Hub", async () => {
    const b = browser("denied");
    const h = hub();

    const outcome = await enablePush(h.client, b.env);

    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe("denied");
    expect(h.calls).toEqual([]);
  });

  test("a browser with no Push API is never registered with the Hub", async () => {
    const b = browser(null);
    const h = hub();

    const outcome = await enablePush(h.client, b.env);

    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe("unsupported");
    expect(h.calls).toEqual([]);
  });

  test("keys the Hub would refuse are not sent to it", async () => {
    const b = browser("granted", { p256dh: "too-short", auth: AUTH });
    const h = hub();

    const outcome = await enablePush(h.client, b.env);

    expect(outcome.ok).toBe(false);
    expect(h.calls).toEqual([{ method: "config" }]);
  });

  test("the bytes a browser hands over reach the Hub as base64url", async () => {
    // A browser's `subscription.keys` holds `ArrayBuffer`s, not strings (Web Push API).
    const point = new Uint8Array(65);
    point[0] = 4; // the uncompressed P-256 point the protocol expects
    const secret = new Uint8Array(16).fill(7);
    const b = browser("granted", {
      p256dh: point.buffer,
      auth: secret.buffer,
    });
    const h = hub();

    const outcome = await enablePush(h.client, b.env);

    expect(outcome.ok).toBe(true);
    expect(h.calls.at(-1)).toEqual({
      method: "subscribe",
      params: {
        endpoint: ENDPOINT,
        keys: {
          p256dh: Buffer.from(point).toString("base64url"),
          auth: Buffer.from(secret).toString("base64url"),
        },
        content: "summary",
      },
    });
  });

  test("a real W3C subscription — getKey() bytes and toJSON(), no .keys property — registers with the Hub", async () => {
    // Live-testing fix 4: a real browser's `PushSubscription` has no `.keys` at all. It
    // answers `getKey("p256dh")` and `getKey("auth")` with `ArrayBuffer`s, and its
    // `toJSON()` names the same keys as base64url strings. Reading only `.keys` made the
    // panel say "This browser's subscription isn't usable." on every real browser.
    const point = new Uint8Array(65);
    point[0] = 4;
    const secret = new Uint8Array(16).fill(9);
    const w3c: PushSubscriptionLike = {
      endpoint: ENDPOINT,
      getKey: (name) =>
        name === "p256dh"
          ? point.buffer
          : name === "auth"
            ? secret.buffer
            : null,
      toJSON: () => ({
        keys: { p256dh: "ignored-when-getKey-answers", auth: "also-ignored" },
      }),
      unsubscribe: async () => true,
    };
    expect("keys" in w3c).toBe(false);
    const b = browserWithSubscription(w3c);
    const h = hub();

    const outcome = await enablePush(h.client, b.env);

    expect(outcome).toEqual({
      ok: true,
      status: "on",
      message: "Notifications are on.",
    });
    expect(h.calls.at(-1)).toEqual({
      method: "subscribe",
      params: {
        endpoint: ENDPOINT,
        keys: {
          p256dh: Buffer.from(point).toString("base64url"),
          auth: Buffer.from(secret).toString("base64url"),
        },
        content: "summary",
      },
    });
  });

  test("getKey() answering null falls back to toJSON()'s base64url keys", async () => {
    const w3c: PushSubscriptionLike = {
      endpoint: ENDPOINT,
      getKey: () => null,
      toJSON: () => ({ keys: { p256dh: P256DH, auth: AUTH } }),
      unsubscribe: async () => true,
    };
    const b = browserWithSubscription(w3c);
    const h = hub();

    const outcome = await enablePush(h.client, b.env);

    expect(outcome.ok).toBe(true);
    expect(h.calls.at(-1)).toEqual({
      method: "subscribe",
      params: {
        endpoint: ENDPOINT,
        keys: { p256dh: P256DH, auth: AUTH },
        content: "summary",
      },
    });
  });

  test("a stale subscription the browser refuses (InvalidStateError) is dropped and the subscribe retried once", async () => {
    const fresh: PushSubscriptionLike = {
      endpoint: "https://push.example.com/subscriptions/fresh",
      keys: { p256dh: P256DH, auth: AUTH },
      unsubscribe: async () => true,
    };
    const stale: PushSubscriptionLike & { unsubscribed: boolean } = {
      endpoint: "https://push.example.com/subscriptions/stale",
      keys: { p256dh: `B${"E".repeat(86)}`, auth: "F".repeat(22) },
      unsubscribed: false,
      unsubscribe: async () => {
        stale.unsubscribed = true;
        return true;
      },
    };
    const subscribes: number[] = [];
    const b = browserWithSubscription(null, {
      onSubscribe: () => {
        subscribes.push(subscribes.length + 1);
        if (subscribes.length === 1) {
          const error = new Error("registration failed");
          (error as { name?: string }).name = "InvalidStateError";
          throw error;
        }
        return fresh;
      },
      onGetSubscription: () => (subscribes.length === 1 ? stale : fresh),
    });
    const h = hub();

    const outcome = await enablePush(h.client, b.env);

    expect(outcome.ok).toBe(true);
    expect(subscribes).toEqual([1, 2]);
    expect(stale.unsubscribed).toBe(true);
    expect(h.calls).toEqual([
      { method: "config" },
      {
        method: "subscribe",
        params: {
          endpoint: "https://push.example.com/subscriptions/fresh",
          keys: { p256dh: P256DH, auth: AUTH },
          content: "summary",
        },
      },
    ]);
  });

  test("a subscribe refusal that is not a stale subscription is not retried", async () => {
    const asked: string[] = [];
    const b = browserWithSubscription(null, {
      onSubscribe: () => {
        asked.push("subscribe");
        const error = new Error("permission");
        (error as { name?: string }).name = "NotAllowedError";
        throw error;
      },
      onGetSubscription: () => {
        asked.push("getSubscription");
        return null;
      },
    });
    const h = hub();

    await expect(enablePush(h.client, b.env)).rejects.toThrow("permission");
    expect(asked).toEqual(["subscribe"]);
    expect(h.calls).toEqual([{ method: "config" }]);
  });

  test("a stale subscription whose retry also fails gives up rather than looping", async () => {
    const subscribes: number[] = [];
    const stale: PushSubscriptionLike = {
      endpoint: "https://push.example.com/subscriptions/stale",
      keys: { p256dh: P256DH, auth: AUTH },
      unsubscribe: async () => true,
    };
    const b = browserWithSubscription(null, {
      onSubscribe: () => {
        subscribes.push(subscribes.length + 1);
        const error = new Error("still invalid");
        (error as { name?: string }).name = "InvalidStateError";
        throw error;
      },
      onGetSubscription: () => stale,
    });
    const h = hub();

    await expect(enablePush(h.client, b.env)).rejects.toThrow("still invalid");
    expect(subscribes).toEqual([1, 2]);
    expect(h.calls).toEqual([{ method: "config" }]);
  });

  test("turning push off makes the Hub forget the endpoint", async () => {
    const b = browser();
    const h = hub();
    await enablePush(h.client, b.env);

    const outcome = await disablePush(h.client, b.env);

    expect(outcome.status).toBe("off");
    expect(h.calls.at(-1)).toEqual({
      method: "unsubscribe",
      params: ENDPOINT,
    });
    expect(b.unsubscribed).toBe(true);
  });

  test("where the browser stands", async () => {
    const b = browser();
    const h = hub();

    expect(await pushStatus(b.env)).toBe("off");
    await enablePush(h.client, b.env);
    expect(await pushStatus(b.env)).toBe("on");
    expect(await pushStatus(browser("denied").env)).toBe("denied");
    expect(await pushStatus(browser(null).env)).toBe("unsupported");
  });

  test("base64UrlToBytes rejects whitespace, standard base64, and malformed lengths", () => {
    for (const bad of [
      "",
      "a",
      "BAAA+AAA",
      "BAAA/AAA",
      "BAAA AAA",
      "BAAA\nAAA",
      "BAAA=",
    ]) {
      expect(() => base64UrlToBytes(bad)).toThrow();
    }
  });

  test("empty or throwing getKey()/toJSON() falls back cleanly instead of crashing", async () => {
    const degraded: PushSubscriptionLike = {
      endpoint: ENDPOINT,
      getKey: (name) => {
        if (name === "p256dh") return new ArrayBuffer(0);
        throw new Error("unsupported key");
      },
      toJSON: () => {
        throw new Error("serialization failed");
      },
      keys: { p256dh: P256DH, auth: AUTH },
      unsubscribe: async () => true,
    };
    const b = browserWithSubscription(degraded);
    const h = hub();

    const outcome = await enablePush(h.client, b.env);

    expect(outcome.ok).toBe(true);
    expect(h.calls.at(-1)).toEqual({
      method: "subscribe",
      params: {
        endpoint: ENDPOINT,
        keys: { p256dh: P256DH, auth: AUTH },
        content: "summary",
      },
    });
  });

  test("a Hub pushSubscribe failure unsubscribes the browser so no orphaned subscription remains", async () => {
    const b = browser();
    const h = hub();
    h.client.pushSubscribe = async () => {
      throw new Error("hub rejected");
    };

    await expect(enablePush(h.client, b.env)).rejects.toThrow("hub rejected");
    expect(b.unsubscribed).toBe(true);
  });

  test("syncBrowserPushSubscription upgrades an existing granted subscription to summary once per session without prompting", async () => {
    const map = new Map<string, string>();
    const storage: PushStorage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, v);
      },
      removeItem: (k) => {
        map.delete(k);
      },
    };
    let requests = 0;
    let subscribes = 0;
    const sub: PushSubscriptionLike = {
      endpoint: ENDPOINT,
      keys: { p256dh: P256DH, auth: AUTH },
      unsubscribe: async () => true,
    };
    const env: PushEnv = {
      permission: () => "granted",
      request: async () => {
        requests++;
        return "granted";
      },
      registration: async () => ({
        pushManager: {
          subscribe: async () => {
            subscribes++;
            return sub;
          },
          getSubscription: async () => sub,
        },
      }),
    };
    const h = hub();

    expect(
      await syncBrowserPushSubscription(h.client, env, {
        hubKey: "https://hub.example",
        storage,
      }),
    ).toBe(true);
    expect(requests).toBe(0);
    expect(subscribes).toBe(0);
    expect(h.calls).toEqual([
      {
        method: "subscribe",
        params: {
          endpoint: ENDPOINT,
          keys: { p256dh: P256DH, auth: AUTH },
          content: "summary",
        },
      },
    ]);

    // Subsequent boot in same session does not re-send for the same endpoint.
    expect(
      await syncBrowserPushSubscription(h.client, env, {
        hubKey: "https://hub.example",
        storage,
      }),
    ).toBe(false);
    expect(h.calls).toHaveLength(1);
  });

  test("syncBrowserPushSubscription skips when permission is not granted, no subscription exists, or Hub errors (allowing retry)", async () => {
    const map = new Map<string, string>();
    const storage: PushStorage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, v);
      },
      removeItem: (k) => {
        map.delete(k);
      },
    };
    const sub: PushSubscriptionLike = {
      endpoint: ENDPOINT,
      keys: { p256dh: P256DH, auth: AUTH },
      unsubscribe: async () => true,
    };
    const h = hub();

    const defaultEnv: PushEnv = {
      permission: () => "default",
      request: async () => {
        throw new Error("must not prompt");
      },
      registration: async () => {
        throw new Error("must not register");
      },
    };
    expect(
      await syncBrowserPushSubscription(h.client, defaultEnv, {
        hubKey: "https://hub.example",
        storage,
      }),
    ).toBe(false);

    const noSubEnv = browserWithSubscription(null).env;
    expect(
      await syncBrowserPushSubscription(h.client, noSubEnv, {
        hubKey: "https://hub.example",
        storage,
      }),
    ).toBe(false);

    const failEnv = browserWithSubscription(sub).env;
    h.client.pushSubscribe = async () => {
      throw new Error("temporary offline");
    };
    expect(
      await syncBrowserPushSubscription(h.client, failEnv, {
        hubKey: "https://hub.example",
        storage,
      }),
    ).toBe(false);
    expect(map.size).toBe(0);
  });
});

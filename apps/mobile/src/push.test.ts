import { describe, expect, test } from "bun:test";
import type { NativeBridge } from "./bridge.ts";
import { handlePushWakeup, registerPush, unregisterPush } from "./push.ts";
import type { Rpc } from "./rpc.ts";

const VAPID = `B${"A".repeat(86)}`;
const SUBSCRIPTION = {
  endpoint: "https://push.example/sub/abc",
  keys: {
    p256dh:
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
  },
};

function fakeBridge(
  subscribe: (key: string) => Promise<unknown>,
  overrides: Partial<NativeBridge> = {},
): NativeBridge {
  return {
    platform: "android",
    secureStore: {
      get: async () => null,
      set: async () => {},
      remove: async () => {},
    },
    openAuthSession: async () => "",
    subscribePush: subscribe,
    unsubscribePush: async () => {},
    onShared: () => () => {},
    recordAudio: async () => ({
      mimeType: "audio/ogg",
      bytes: new Uint8Array([1]),
    }),
    ...overrides,
  };
}

describe("registerPush", () => {
  test("asks the Hub for a key, subscribes and registers the endpoint", async () => {
    const calls: Array<[string, unknown]> = [];
    const rpc: Rpc = async (method, params) => {
      calls.push([method, params]);
      if (method === "push.config") return { publicKey: VAPID };
      if (method === "push.subscribe") return { subscriptionId: "psh_1" };
      throw new Error(`unexpected ${method}`);
    };
    const bridge = fakeBridge(async (key) => {
      expect(key).toBe(VAPID);
      return SUBSCRIPTION;
    });
    expect(await registerPush(rpc, bridge)).toBe("psh_1");
    expect(calls.map(([m]) => m)).toEqual(["push.config", "push.subscribe"]);
    expect(calls[1]?.[1]).toEqual(SUBSCRIPTION);
  });

  test("refuses a subscription whose endpoint is not https", async () => {
    const rpc: Rpc = async (method) =>
      method === "push.config" ? { publicKey: VAPID } : { subscriptionId: "x" };
    const bridge = fakeBridge(async () => ({
      ...SUBSCRIPTION,
      endpoint: "http://push.example/sub/abc",
    }));
    await expect(registerPush(rpc, bridge)).rejects.toThrow("not valid");
  });

  test("refuses a Hub that sends no key", async () => {
    const rpc: Rpc = async () => ({});
    const bridge = fakeBridge(async () => SUBSCRIPTION);
    await expect(registerPush(rpc, bridge)).rejects.toThrow("push key");
  });
});

describe("handlePushWakeup", () => {
  test("returns a refresh and never surfaces any payload content", () => {
    const result = handlePushWakeup({
      title: "SECRET",
      body: "a message nobody should read here",
      conversationId: "conv_1",
    });
    expect(result).toEqual({ refresh: true });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });
});

describe("unregisterPush", () => {
  test("tells the Hub and the device connector", async () => {
    const calls: string[] = [];
    const rpc: Rpc = async (method) => {
      calls.push(method);
      return { removed: true };
    };
    const bridge = fakeBridge(async () => SUBSCRIPTION, {
      unsubscribePush: async (endpoint) => {
        calls.push(`device:${endpoint}`);
      },
    });
    await unregisterPush(rpc, bridge, SUBSCRIPTION.endpoint);
    expect(calls).toEqual([
      "push.unsubscribe",
      `device:${SUBSCRIPTION.endpoint}`,
    ]);
  });
});

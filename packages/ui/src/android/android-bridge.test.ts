/**
 * AA-02: the page's `BokyAndroid` channel. A fake native object records what the
 * page sent and lets a test answer, so every gate, timeout and malformed reply is
 * covered without a WebView.
 */
import { describe, expect, test } from "bun:test";
import {
  type AndroidNative,
  type AndroidNativeWindow,
  type AndroidOpenTarget,
  type AndroidShare,
  type BridgeTimer,
  detectAndroidBridge,
} from "./android-bridge.ts";

const VAPID = `B${"A".repeat(86)}`;
const P256DH = `B${"C".repeat(86)}`;
const AUTH = "D".repeat(22);

function nativeWindow() {
  const posted: Record<string, unknown>[] = [];
  const native: AndroidNative = {
    postMessage(message) {
      posted.push(JSON.parse(message) as Record<string, unknown>);
    },
    onmessage: null,
  };
  const win: AndroidNativeWindow = { BokyAndroid: native };
  return {
    win,
    posted,
    native,
    /** A well-formed native reply. */
    reply(message: unknown) {
      native.onmessage?.({ data: JSON.stringify(message) });
    },
    /** Raw `event.data`, whatever type a broken page or shell would send. */
    raw(data: unknown) {
      native.onmessage?.({ data });
    },
  };
}

function fakeTimer() {
  let id = 0;
  let now = 0;
  const scheduled = new Map<number, { at: number; callback: () => void }>();
  const timer: BridgeTimer = {
    setTimeout(callback, ms) {
      const key = ++id;
      scheduled.set(key, { at: now + ms, callback });
      return key;
    },
    clearTimeout(key) {
      scheduled.delete(key as number);
    },
  };
  return {
    timer,
    advance(ms: number) {
      now += ms;
      for (const [key, job] of [...scheduled]) {
        if (job.at > now) continue;
        scheduled.delete(key);
        job.callback();
      }
    },
    get waiting() {
      return scheduled.size;
    },
  };
}

const hello = { type: "hello", version: 1, features: ["push", "open"] };

describe("detecting the Android bridge (AA-02)", () => {
  test("a plain browser has no bridge and nothing is posted", () => {
    expect(detectAndroidBridge({})).toBeNull();
    expect(
      detectAndroidBridge({
        BokyAndroid: {} as unknown as AndroidNative,
      }),
    ).toBeNull();
  });

  test("hello answers with the advertised features", async () => {
    const n = nativeWindow();
    const bridge = detectAndroidBridge(n.win);
    expect(bridge).not.toBeNull();
    expect(n.posted).toEqual([{ type: "hello" }]);

    n.reply({ ...hello, features: ["push", "widget", "made-up"] });
    expect(await bridge?.hello()).toEqual({
      version: 1,
      features: ["push", "widget"],
    });
    expect(bridge?.helloed).toBe(true);
    expect([...(bridge?.features ?? [])]).toEqual(["push", "widget"]);
  });

  test("a hello that never answers leaves no Android features after two seconds", async () => {
    const n = nativeWindow();
    const t = fakeTimer();
    const bridge = detectAndroidBridge(n.win, t.timer);
    t.advance(2000);
    expect(await bridge?.hello()).toBeNull();
    expect(bridge?.helloed).toBe(false);
    expect(bridge?.features.size).toBe(0);
  });

  test("every request helper resolves on its own reply", async () => {
    const n = nativeWindow();
    const bridge = detectAndroidBridge(n.win);
    if (!bridge) throw new Error("bridge missing");
    n.reply(hello);

    const register = bridge.pushRegister(VAPID);
    expect(n.posted.at(-1)).toEqual({
      type: "push.register",
      vapidKey: VAPID,
    });
    n.reply({
      type: "push.endpoint",
      endpoint: "https://ntfy.example/up/abc",
      keys: { p256dh: P256DH, auth: AUTH },
    });
    expect(await register).toEqual({
      ok: true,
      endpoint: "https://ntfy.example/up/abc",
      keys: { p256dh: P256DH, auth: AUTH },
    });

    const unregister = bridge.pushUnregister();
    expect(n.posted.at(-1)).toEqual({ type: "push.unregister" });
    n.reply({ type: "push.unregistered" });
    expect(await unregister).toBe(true);

    const pin = bridge.widgetPin("bot_boss0001");
    expect(n.posted.at(-1)).toEqual({
      type: "widget.pin",
      botId: "bot_boss0001",
    });
    n.reply({ type: "widget.result", ok: false });
    expect(await pin).toBe(false);
  });

  test("a push refusal names one of the design's reasons, and an unknown one is ignored", async () => {
    const n = nativeWindow();
    const bridge = detectAndroidBridge(n.win);
    if (!bridge) throw new Error("bridge missing");
    n.reply(hello);

    n.reply({ type: "push.error", reason: "made-up" });
    // The unknown reason did not settle anything, so a real one still does.
    const register = bridge.pushRegister(VAPID);
    n.reply({ type: "push.error", reason: "no_distributor" });
    expect(await register).toEqual({
      ok: false,
      reason: "no_distributor",
    });
  });

  test("each request times out instead of waiting forever", async () => {
    const n = nativeWindow();
    const t = fakeTimer();
    const bridge = detectAndroidBridge(n.win, t.timer);
    if (!bridge) throw new Error("bridge missing");
    n.reply(hello);

    const register = bridge.pushRegister(VAPID);
    t.advance(120_000);
    expect(await register).toBeNull();

    const unregister = bridge.pushUnregister();
    t.advance(10_000);
    expect(await unregister).toBe(false);

    const pin = bridge.widgetPin("bot_boss0001");
    t.advance(30_000);
    expect(await pin).toBeNull();
  });

  test("garbage, a non-string payload and an id outside the pattern are all ignored", () => {
    const n = nativeWindow();
    const bridge = detectAndroidBridge(n.win);
    if (!bridge) throw new Error("bridge missing");
    n.reply(hello);
    const targets: AndroidOpenTarget[] = [];
    bridge.onOpen((target) => targets.push(target));

    n.raw("not json");
    n.raw(42);
    n.raw({ type: "open", conversationId: "cnv_ok" });
    n.native.onmessage?.({ data: JSON.stringify([]) });
    n.native.onmessage?.({ data: JSON.stringify({ type: 7 }) });
    n.native.onmessage?.({ data: JSON.stringify({ type: "unknown" }) });
    n.native.onmessage?.({ data: JSON.stringify({ type: "open" }) });
    n.native.onmessage?.(null);
    n.native.onmessage?.({ data: null });
    expect(targets).toEqual([]);

    n.reply({
      type: "open",
      conversationId: "cnv_conv0001",
      botId: "bot_boss0001",
    });
    n.reply({ type: "open", conversationId: "javascript:alert(1)" });
    n.reply({ type: "open", conversationId: "CNV_conv0001" });
    expect(targets).toEqual([]);

    n.reply({ type: "open", botId: "bot_boss0001" });
    expect(targets).toEqual([{ botId: "bot_boss0001" }]);
  });

  test("a valid share reaches its listener, and an oversized or badly shaped one does not", () => {
    const n = nativeWindow();
    const bridge = detectAndroidBridge(n.win);
    if (!bridge) throw new Error("bridge missing");
    n.reply(hello);
    const shares: AndroidShare[] = [];
    bridge.onShare((share) => shares.push(share));

    n.reply({
      type: "share",
      text: "look at this",
      files: [{ name: "a.png", mime: "image/png", dataBase64: "aGVsbG8=" }],
    });
    expect(shares).toEqual([
      {
        text: "look at this",
        files: [{ name: "a.png", mime: "image/png", dataBase64: "aGVsbG8=" }],
      },
    ]);

    const before = shares.length;
    n.reply({ type: "share", text: "x".repeat(8001), files: [] });
    n.reply({
      type: "share",
      text: "ok",
      files: [{ name: "a", mime: "text/plain" }],
    });
    n.reply({
      type: "share",
      text: "ok",
      files: [{ name: "a", mime: "text/plain", dataBase64: "not base64!" }],
    });
    n.reply({
      type: "share",
      files: Array.from({ length: 11 }, (_, i) => ({
        name: `f${i}`,
        mime: "text/plain",
        dataBase64: "aGVsbG8=",
      })),
    });
    expect(shares).toHaveLength(before);
  });

  test("a feature snapshot only changes on a valid hello", async () => {
    const n = nativeWindow();
    const bridge = detectAndroidBridge(n.win);
    if (!bridge) throw new Error("bridge missing");
    const seen: boolean[] = [];
    bridge.subscribe(() => seen.push(bridge.helloed));

    n.reply({ type: "hello", version: 1, features: [] });
    await bridge.hello();
    expect(seen).toEqual([true]);
    expect(bridge.features.size).toBe(0);
  });
});

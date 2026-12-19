/**
 * AA-02: the page's `BokyAndroid` channel. A fake native object records what the
 * page sent and lets a test answer, so every gate, timeout and malformed reply is
 * covered without a WebView.
 */
import { describe, expect, test } from "bun:test";
import {
  type AndroidBridgeHandle,
  type AndroidNative,
  type AndroidNativeWindow,
  type AndroidOpenTarget,
  type AndroidShare,
  type BridgeTimer,
  canOpenPhoneControls,
  detectAndroidBridge,
  openPhoneControls,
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

describe("Phone Controls & Notifications (mobile overhaul, phase G)", () => {
  const handleOf = (
    bridge: NonNullable<ReturnType<typeof detectAndroidBridge>>,
  ): AndroidBridgeHandle => ({
    bridge,
    features: bridge.features,
    helloed: bridge.helloed,
  });

  test("hello keeps the phoneControls feature", () => {
    const n = nativeWindow();
    const t = fakeTimer();
    const bridge = detectAndroidBridge(n.win, t.timer);
    n.reply({ type: "hello", version: 1, features: ["phoneControls"] });
    expect(bridge?.features.has("phoneControls")).toBe(true);
  });

  test("openPhoneControls posts exactly one phoneControls.open without a shim", () => {
    const n = nativeWindow();
    const t = fakeTimer();
    const bridge = detectAndroidBridge(n.win, t.timer);
    n.posted.length = 0;
    expect(bridge?.openPhoneControls()).toBe(true);
    expect(n.posted).toEqual([{ type: "phoneControls.open" }]);
    // Fire and forget: nothing waits for a reply.
    expect(t.waiting).toBe(1); // only the hello timeout from detection
  });

  test("the shell's shim is preferred when it is a function", () => {
    const n = nativeWindow();
    let calls = 0;
    n.native.openPhoneControls = () => {
      calls++;
    };
    const bridge = detectAndroidBridge(n.win, fakeTimer().timer);
    n.posted.length = 0;
    expect(bridge?.openPhoneControls()).toBe(true);
    expect(calls).toBe(1);
    expect(n.posted).toEqual([]);
  });

  test("a throwing shim falls back to the message", () => {
    const n = nativeWindow();
    n.native.openPhoneControls = () => {
      throw new Error("gone");
    };
    const bridge = detectAndroidBridge(n.win, fakeTimer().timer);
    n.posted.length = 0;
    expect(bridge?.openPhoneControls()).toBe(true);
    expect(n.posted).toEqual([{ type: "phoneControls.open" }]);
  });

  test("returns false when postMessage throws", () => {
    const n = nativeWindow();
    const bridge = detectAndroidBridge(n.win, fakeTimer().timer);
    n.native.postMessage = () => {
      throw new Error("detached");
    };
    expect(bridge?.openPhoneControls()).toBe(false);
  });

  test("the helper is false in a browser, before hello, and without the feature", () => {
    expect(canOpenPhoneControls(null, {})).toBe(false);
    expect(openPhoneControls(null, {})).toBe(false);

    const n = nativeWindow();
    const bridge = detectAndroidBridge(n.win, fakeTimer().timer);
    if (!bridge) throw new Error("no bridge");
    // Before hello: no feature, no shim.
    expect(canOpenPhoneControls(handleOf(bridge), n.win)).toBe(false);
    n.reply({ type: "hello", version: 1, features: ["push"] });
    expect(canOpenPhoneControls(handleOf(bridge), n.win)).toBe(false);
    n.posted.length = 0;
    expect(openPhoneControls(handleOf(bridge), n.win)).toBe(false);
    expect(n.posted).toEqual([]);
  });

  test("the helper opens when hello advertised it, or the shim exists", () => {
    const n = nativeWindow();
    const bridge = detectAndroidBridge(n.win, fakeTimer().timer);
    if (!bridge) throw new Error("no bridge");
    n.reply({ type: "hello", version: 1, features: ["phoneControls"] });
    n.posted.length = 0;
    expect(openPhoneControls(handleOf(bridge), n.win)).toBe(true);
    expect(n.posted).toEqual([{ type: "phoneControls.open" }]);

    const m = nativeWindow();
    m.native.openPhoneControls = () => {};
    const shimmed = detectAndroidBridge(m.win, fakeTimer().timer);
    if (!shimmed) throw new Error("no bridge");
    expect(canOpenPhoneControls(handleOf(shimmed), m.win)).toBe(true);
  });

  test("reauth posts {type:'reauth'}, resolves ok/error reasons, and times out cleanly", async () => {
    const n = nativeWindow();
    const t = fakeTimer();
    const bridge = detectAndroidBridge(n.win, t.timer);
    if (!bridge) throw new Error("bridge missing");
    n.reply({ type: "hello", version: 1, features: ["signin", "reauth"] });
    expect((await bridge.hello())?.features).toContain("reauth");
    n.posted.length = 0;

    const okPromise = bridge.reauth();
    expect(n.posted).toEqual([{ type: "reauth" }]);
    n.reply({ type: "reauth.result", ok: true });
    expect(await okPromise).toEqual({ ok: true });

    const errPromise = bridge.reauth();
    n.reply({ type: "reauth.result", ok: false, reason: "cancelled" });
    expect(await errPromise).toEqual({ ok: false, reason: "cancelled" });

    const unknownPromise = bridge.reauth();
    n.reply({ type: "reauth.result", ok: false, reason: "weird_code" });
    expect(await unknownPromise).toEqual({ ok: false, reason: "failed" });

    const timeoutPromise = bridge.reauth();
    t.advance(120_000);
    expect(await timeoutPromise).toBeNull();
  });
});

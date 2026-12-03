/**
 * The web UI's half of the push path (H-31, S-07).
 *
 * The Hub sends content-free, encrypted wake-ups. This module is what turns a browser into
 * one of the wake-up targets: it registers the service worker, subscribes with the Push API
 * and hands the endpoint and its keys to the Hub.
 *
 * Everything the browser provides is injected (`PushEnv`), so the logic can be driven
 * without a browser and the same code runs in the page and in a test.
 *
 * A wake-up says only "something happened". The text of a run, an approval or a routine
 * result is fetched over the signed-in connection, never carried in the push (INV-15).
 */
import type { HubClient } from "@bokybot/client";
import { PushSubscribeParams, toBase64Url } from "@bokybot/protocol";
import type {
  AndroidBridge,
  AndroidPushErrorReason,
} from "../android/android-bridge.ts";

/** Where the service worker lives, so it can take the whole origin's scope. */
export const PUSH_SERVICE_WORKER = "/sw.js";

/**
 * One of a subscription's keys. A browser hands the bytes over (`ArrayBuffer`, per the
 * Web Push API); the protocol wants base64url, so the bytes are encoded on the way out.
 */
export type PushKeyValue = ArrayBuffer | Uint8Array | string;

/** The browser's push subscription, as much of this needs. */
export interface PushSubscriptionLike {
  readonly endpoint: string;
  /**
   * Keys as plain values. Real browsers do not expose this — they follow the W3C
   * `PushSubscription`, whose keys arrive as `getKey()` bytes or `toJSON().keys`
   * base64url strings (live-testing fix 4: reading only `.keys` made every real
   * browser's subscription fail as "not usable").
   */
  readonly keys?: {
    readonly p256dh?: PushKeyValue;
    readonly auth?: PushKeyValue;
  };
  /** W3C shape: the key's bytes, or null when this subscription has no such key. */
  getKey?(name: "p256dh" | "auth"): ArrayBuffer | null;
  /** W3C shape: the JSON a subscription serializes to, its keys as base64url. */
  toJSON?(): { keys?: { p256dh?: string; auth?: string } };
  unsubscribe(): Promise<boolean>;
}

/** The browser's push manager, as much of it as this needs. */
export interface PushManagerLike {
  subscribe(options: {
    userVisibleOnly: boolean;
    applicationServerKey: BufferSource;
  }): Promise<PushSubscriptionLike>;
  getSubscription(): Promise<PushSubscriptionLike | null>;
}

/** The service worker registration that owns the subscription. */
export interface PushRegistrationLike {
  readonly pushManager: PushManagerLike;
}

export type PushPermission = "granted" | "denied" | "default";

/** What the browser can do for this origin. */
export interface PushEnv {
  /** The permission this origin has, or undefined when the browser has no Push API. */
  permission(): PushPermission | undefined;
  /** Asks the person for permission and answers with the permission that results. */
  request(): Promise<PushPermission | undefined>;
  /** The service worker registration, once its worker is active. */
  registration(): Promise<PushRegistrationLike>;
}

/** The Hub calls this module makes. */
export type PushClient = Pick<
  HubClient,
  "pushConfig" | "pushSubscribe" | "pushUnsubscribe"
>;

/**
 * - `unsupported`: the browser can't take push here (no Push API, or the page is not in a
 *   secure context), so there is nothing to turn on;
 * - `denied`: the person blocked notifications for this origin;
 * - `off`: allowed, but no subscription yet;
 * - `on`: subscribed, so the Hub can wake this browser.
 */
export type PushStatus = "unsupported" | "denied" | "off" | "on";

export interface PushOutcome {
  ok: boolean;
  status: PushStatus;
  /** A sentence for the person. Never a raw error and never a value off the wire. */
  message: string;
}

/** Strict base64url alphabet (unpadded, as VAPID keys arrive from the Hub). */
const BASE64_URL = /^[A-Za-z0-9_-]+$/;

/** base64url (the Hub's VAPID key) to the bytes `applicationServerKey` wants. */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  if (!BASE64_URL.test(value) || value.length % 4 === 1) {
    throw new Error("invalid base64url key");
  }
  const standard = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = standard.padEnd(
    standard.length + ((4 - (standard.length % 4)) % 4),
    "=",
  );
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * One subscription key as the protocol wants it: base64url. A browser hands the bytes
 * over, so they are encoded here; a string is already base64url.
 */
export function pushKeyToBase64Url(
  value: PushKeyValue | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  return toBase64Url(
    value instanceof Uint8Array ? value : new Uint8Array(value),
  );
}

/** The browser's own push API, as this module needs it. */
export function browserPushEnv(): PushEnv {
  return {
    permission() {
      if (typeof Notification === "undefined") return undefined;
      if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
        return undefined;
      return Notification.permission;
    },
    async request() {
      if (typeof Notification === "undefined") return undefined;
      return Notification.requestPermission();
    },
    async registration() {
      await navigator.serviceWorker.register(PUSH_SERVICE_WORKER);
      // `ready` waits for an active worker: a subscription needs one.
      return navigator.serviceWorker.ready;
    },
  };
}

/** Where this browser stands right now. */
export async function pushStatus(env: PushEnv): Promise<PushStatus> {
  const permission = env.permission();
  if (permission === undefined) return "unsupported";
  if (permission === "denied") return "denied";
  try {
    const registration = await env.registration();
    const subscription = await registration.pushManager.getSubscription();
    return subscription ? "on" : "off";
  } catch {
    return "off";
  }
}

/**
 * One subscription key, however the browser exposes it (live-testing fix 4). Real browsers
 * follow the W3C `PushSubscription`: `getKey()` hands over `ArrayBuffer` bytes, `toJSON()`
 * names the keys as base64url strings, and there is no `.keys` property at all — so the
 * old `.keys`-only read made every real browser's subscription fail validation. A `null`,
 * empty buffer or thrown error from `getKey()`/`toJSON()` falls through to the next shape.
 */
export function pushKey(
  subscription: PushSubscriptionLike,
  name: "p256dh" | "auth",
): PushKeyValue | undefined {
  try {
    const fromGetKey = subscription.getKey?.(name);
    if (fromGetKey != null && fromGetKey.byteLength > 0) return fromGetKey;
  } catch {
    // Fall through to `toJSON()` / `.keys`.
  }
  try {
    const fromJson = subscription.toJSON?.()?.keys?.[name];
    if (typeof fromJson === "string" && fromJson !== "") return fromJson;
  } catch {
    // Fall through to `.keys`.
  }
  return subscription.keys?.[name];
}

/**
 * Subscribes with the Hub's VAPID key. A browser that refuses because a stale
 * subscription from a *different* VAPID key is still registered throws
 * `InvalidStateError`; that one is dropped and the subscribe retried once — what Chrome
 * does after a Hub's VAPID key changed. Anything else is not retried.
 */
async function subscribeFresh(
  manager: PushManagerLike,
  applicationServerKey: Uint8Array<ArrayBuffer>,
): Promise<PushSubscriptionLike> {
  const options = { userVisibleOnly: true, applicationServerKey };
  try {
    return await manager.subscribe(options);
  } catch (error) {
    if ((error as { name?: string })?.name !== "InvalidStateError") throw error;
    const stale = await manager.getSubscription();
    if (!stale) throw error;
    await stale.unsubscribe().catch(() => false);
    return manager.subscribe(options);
  }
}

/**
 * Subscribes this browser and registers the endpoint with the Hub, so a finished run, an
 * approval or a routine result can wake it.
 */
export async function enablePush(
  client: PushClient,
  env: PushEnv,
): Promise<PushOutcome> {
  const permission = await env.request();
  if (permission === undefined) {
    return {
      ok: false,
      status: "unsupported",
      message: "This browser can't take notifications here.",
    };
  }
  if (permission !== "granted") {
    return {
      ok: false,
      status: permission === "denied" ? "denied" : "off",
      message:
        permission === "denied"
          ? "Notifications are blocked for this site."
          : "Notifications weren't allowed.",
    };
  }

  const { publicKey } = await client.pushConfig();
  const registration = await env.registration();
  const subscription = await subscribeFresh(
    registration.pushManager,
    base64UrlToBytes(publicKey),
  );
  const p256dh = pushKeyToBase64Url(pushKey(subscription, "p256dh"));
  const auth = pushKeyToBase64Url(pushKey(subscription, "auth"));
  const parsed = PushSubscribeParams.safeParse({
    endpoint: subscription.endpoint,
    keys: { p256dh, auth },
  });
  if (!parsed.success) {
    // The browser gave something the Hub would refuse anyway; drop the subscription so no
    // half-registered endpoint is left behind, and say so.
    await subscription.unsubscribe().catch(() => false);
    return {
      ok: false,
      status: "off",
      message: "This browser's subscription isn't usable.",
    };
  }
  try {
    await client.pushSubscribe(parsed.data);
  } catch (error) {
    // The browser holds a subscription the Hub never registered: drop it rather than
    // leaving `pushStatus` reporting "on" for an orphaned endpoint.
    await subscription.unsubscribe().catch(() => false);
    throw error;
  }
  return { ok: true, status: "on", message: "Notifications are on." };
}

/** Stops waking this browser: the Hub forgets the endpoint and the browser drops it. */
export async function disablePush(
  client: PushClient,
  env: PushEnv,
): Promise<PushOutcome> {
  const registration = await env.registration();
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    return { ok: true, status: "off", message: "Notifications are off." };
  }
  await client.pushUnsubscribe(subscription.endpoint);
  await subscription.unsubscribe();
  return { ok: true, status: "off", message: "Notifications are off." };
}

// ── the Android shell's push (AA-02) ─────────────────────────────────────────

/** What a refused native registration says, per the reason native gives. */
export const ANDROID_PUSH_ERROR: Record<AndroidPushErrorReason, string> = {
  no_distributor:
    "Install a UnifiedPush distributor such as ntfy, then try again",
  permission_denied: "Allow notifications for BokyBot in Android settings",
  failed: "Couldn't turn notifications on. Try again.",
};

/** The sentence the settings panel shows on Android while notifications are on. */
export const ANDROID_PUSH_COPY =
  "Notifications show the bot's name and a preview of the message";

export interface PushStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const ANDROID_PUSH_STORAGE_PREFIX = "boky.push.android.";

/** Each Hub has its own key: a WebView per Hub may share this localStorage on a desktop. */
export function androidPushStorageKey(hubKey: string): string {
  return `${ANDROID_PUSH_STORAGE_PREFIX}${encodeURIComponent(hubKey)}`;
}

function defaultPushStorage(): PushStorage | undefined {
  try {
    return (
      globalThis.localStorage ??
      (typeof window === "undefined" ? undefined : window.localStorage)
    );
  } catch {
    return undefined;
  }
}

/** The endpoint this Hub was last registered with, if the switch should show "on". */
export function readAndroidPushEndpoint(
  hubKey: string,
  storage: PushStorage | undefined = defaultPushStorage(),
): string | undefined {
  if (!storage) return undefined;
  try {
    const value = storage.getItem(androidPushStorageKey(hubKey));
    return value !== null && value !== "" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function rememberAndroidPushEndpoint(
  hubKey: string,
  endpoint: string,
  storage: PushStorage | undefined = defaultPushStorage(),
): void {
  try {
    storage?.setItem(androidPushStorageKey(hubKey), endpoint);
  } catch {
    // A WebView that refuses localStorage still has a working registration this session.
  }
}

export function forgetAndroidPushEndpoint(
  hubKey: string,
  storage: PushStorage | undefined = defaultPushStorage(),
): void {
  try {
    storage?.removeItem(androidPushStorageKey(hubKey));
  } catch {
    // Nothing to do: the switch reads "off" once the in-memory status says so.
  }
}

/**
 * Asks the shell to register this Hub's UnifiedPush instance with the Hub's VAPID
 * key, then registers the endpoint it answers with. The subscription asks for the
 * preview payload (AA-03): Android shows the bot and a preview, as Sarel chose.
 */
export async function enableAndroidPush(
  client: PushClient,
  bridge: AndroidBridge,
  hubKey: string,
): Promise<PushOutcome> {
  const { publicKey } = await client.pushConfig();
  const registered = await bridge.pushRegister(publicKey);
  if (registered === null) {
    return {
      ok: false,
      status: "off",
      message: ANDROID_PUSH_ERROR.failed,
    };
  }
  if (!registered.ok) {
    return {
      ok: false,
      status: "off",
      message: ANDROID_PUSH_ERROR[registered.reason],
    };
  }
  const parsed = PushSubscribeParams.safeParse({
    endpoint: registered.endpoint,
    keys: registered.keys,
    content: "preview",
  });
  if (!parsed.success) {
    await bridge.pushUnregister().catch(() => false);
    return {
      ok: false,
      status: "off",
      message: "The app's notification registration isn't usable.",
    };
  }
  try {
    await client.pushSubscribe(parsed.data);
  } catch (error) {
    // Native now holds an endpoint the Hub doesn't know: drop it rather than leave
    // a subscription that can never be turned off from here.
    await bridge.pushUnregister().catch(() => false);
    throw error;
  }
  rememberAndroidPushEndpoint(hubKey, registered.endpoint);
  return {
    ok: true,
    status: "on",
    message: `Notifications are on. ${ANDROID_PUSH_COPY}.`,
  };
}

/** Stops this Hub's native instance: the Hub forgets the endpoint, then native does. */
export async function disableAndroidPush(
  client: PushClient,
  bridge: AndroidBridge,
  hubKey: string,
): Promise<PushOutcome> {
  const endpoint = readAndroidPushEndpoint(hubKey);
  if (endpoint !== undefined) await client.pushUnsubscribe(endpoint);
  const unregistered = await bridge.pushUnregister();
  if (!unregistered) {
    return {
      ok: false,
      status: "on",
      message: "Couldn't turn notifications off. Try again.",
    };
  }
  forgetAndroidPushEndpoint(hubKey);
  return { ok: true, status: "off", message: "Notifications are off." };
}

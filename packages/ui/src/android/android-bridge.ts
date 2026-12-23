/**
 * The page's half of the Android shell's `BokyAndroid` bridge (AA-02).
 *
 * The native side is `apps/android`'s `Bridge.kt`; the contract is
 * `docs/design/android-app.md`, "Page ↔ native bridge". The page talks JSON over
 * `postMessage(string)` and hears replies on `BokyAndroid.onmessage`, whose `data`
 * is the only shape this module accepts.
 *
 * Everything arriving from native is untrusted input: a reply may be a different
 * type, a bad id, an oversized share or not JSON at all, and a bad message is
 * dropped without a reply (there is no one to tell). Values that do survive are
 * narrow, typed and length-capped before a component can see them.
 *
 * The bridge is only detected when `BokyAndroid` is really there. A browser gets
 * `null`, and every caller keeps its existing web path.
 */
import {
  createContext,
  useContext,
  useMemo,
  useSyncExternalStore,
} from "react";

/** The features a v1 native build can advertise in `hello`. */
export const ANDROID_FEATURES = [
  "push",
  "widget",
  "share",
  "signin",
  "reauth",
  "open",
  "phoneControls",
  "notifications",
] as const;
export type AndroidFeature = (typeof ANDROID_FEATURES)[number];

export type AndroidHello = {
  version: number;
  features: AndroidFeature[];
};

export type AndroidPushErrorReason =
  | "no_distributor"
  | "permission_denied"
  | "failed";

export type AndroidPushRegisterResult =
  | {
      ok: true;
      endpoint: string;
      keys: { p256dh: string; auth: string };
    }
  | { ok: false; reason: AndroidPushErrorReason };

export type AndroidReauthErrorReason =
  | "cancelled"
  | "invalid"
  | "unavailable"
  | "network"
  | "failed";

export type AndroidReauthResult =
  | { ok: true }
  | { ok: false; reason: AndroidReauthErrorReason };

/** One target of a native `open` (a notification or widget tap). */
export type AndroidOpenTarget = { conversationId: string } | { botId: string };

/** One file a native share carried; `dataBase64` is decoded only by `android-share.ts`. */
export interface AndroidShareFile {
  name: string;
  mime: string;
  dataBase64: string;
}

export interface AndroidShare {
  text?: string;
  files: readonly AndroidShareFile[];
}

/** A bot as native caches it for the widget picker and launcher shortcuts. */
export interface AndroidNativeBot {
  id: string;
  name: string;
  avatarPng?: string;
}

/** Every message this page sends. Kept narrow so a typo is a type error. */
export type AndroidOutbound =
  | { type: "hello" }
  | { type: "signin" }
  | { type: "reauth" }
  | { type: "share.ready" }
  | { type: "push.register"; vapidKey: string }
  | { type: "push.unregister" }
  | { type: "widget.pin"; botId: string }
  | { type: "bots"; bots: AndroidNativeBot[] }
  | { type: "phoneControls.open" }
  | { type: "conversation.active"; conversationId: string | null }
  | {
      type: "notifications.clear";
      conversationId?: string;
      approvalId?: string;
      secretRequestId?: string;
      browserHelpId?: string;
      desktopHelpId?: string;
      scope?: "conversation" | "approval" | "all";
    };

export interface AndroidBridgeSnapshot {
  /** What `hello` advertised. Empty until a valid hello arrives. */
  features: ReadonlySet<AndroidFeature>;
  /** True once native answered `hello`; `features` may still be empty on an old build. */
  helloed: boolean;
}

/** Timers are injected so a test never waits two minutes for a registration. */
export interface BridgeTimer {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export const REAL_BRIDGE_TIMER: BridgeTimer = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** The native WebMessageListener object, as much of it as this module uses. */
export interface AndroidNative {
  postMessage(message: string): void;
  onmessage?: ((event: unknown) => void) | null;
  /**
   * The WebView shell's document-start shim (`Bridge.kt`): opens the native Phone Controls &
   * Notifications screen. It posts `{"type":"phoneControls.open"}` itself; an older APK has no
   * shim, and the page posts the same message directly.
   */
  openPhoneControls?: (() => void) | undefined;
}

export interface AndroidNativeWindow {
  BokyAndroid?: AndroidNative | undefined;
}

export interface AndroidBridge {
  /** The features advertised now; empty until `hello` answers. */
  readonly features: ReadonlySet<AndroidFeature>;
  /** True once `hello` answered. Native caches bots only after that. */
  readonly helloed: boolean;
  /** Sends one message. False when native refused it (the socket is gone, say). */
  post(message: AndroidOutbound): boolean;
  hello(): Promise<AndroidHello | null>;
  pushRegister(vapidKey: string): Promise<AndroidPushRegisterResult | null>;
  /** True on `push.unregistered`; false on timeout or a missing bridge. */
  pushUnregister(): Promise<boolean>;
  /** `true`/`false` from `widget.result`; null on timeout. */
  widgetPin(botId: string): Promise<boolean | null>;
  /**
   * Step-up passkey confirmation via the Android shell's Custom Tab (`/app/login?reauth=1`).
   * Resolves on `reauth.result`, or null on timeout / disconnected bridge.
   */
  reauth(): Promise<AndroidReauthResult | null>;
  /**
   * Opens the native Phone Controls & Notifications screen: the shell's
   * `BokyAndroid.openPhoneControls()` shim when it has one, else a `phoneControls.open`
   * message. Fire and forget (native sends no reply). False when neither reached native.
   */
  openPhoneControls(): boolean;
  /** A notification or widget tap, as native sends it while the page is loaded. */
  onOpen(listener: (target: AndroidOpenTarget) => void): () => void;
  /** A share handed over after `share.ready`. */
  onShare(listener: (share: AndroidShare) => void): () => void;
  /** `useSyncExternalStore` glue for the feature snapshot. */
  subscribe(listener: () => void): () => void;
  getSnapshot(): AndroidBridgeSnapshot;
}

const HELLO_TIMEOUT_MS = 2000;
const PUSH_REGISTER_TIMEOUT_MS = 120_000;
const PUSH_UNREGISTER_TIMEOUT_MS = 10_000;
const WIDGET_PIN_TIMEOUT_MS = 30_000;
const REAUTH_TIMEOUT_MS = 120_000;

/** The Hub's id shape, as the design doc gives it to native. */
const HUB_ID = /^[a-z]{3}_[A-Za-z0-9_-]{1,64}$/;
/** `PushSubscriptionKeys` on the Hub (AA-03) is the same shape. */
const P256DH = /^B[A-Za-z0-9_-]{86}$/;
const AUTH = /^[A-Za-z0-9_-]{22}$/;
const VAPID = /^[A-Za-z0-9_-]{40,200}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const PUSH_REASONS: readonly string[] = [
  "no_distributor",
  "permission_denied",
  "failed",
];
const REAUTH_REASONS: readonly string[] = [
  "cancelled",
  "invalid",
  "unavailable",
  "network",
  "failed",
];

export const MAX_SHARE_TEXT = 8000;
export const MAX_SHARE_FILES = 10;
export const MAX_SHARE_NAME = 255;
export const MAX_SHARE_MIME = 127;
/**
 * Native caps one share at 32 MiB; base64 is a third larger. A page-side cap keeps
 * a hostile string from becoming an unbounded `atob` in the app.
 */
export const MAX_SHARE_FILE_BYTES = 24 * 1024 * 1024;
const MAX_SHARE_FILE_BASE64 = Math.ceil(MAX_SHARE_FILE_BYTES / 3) * 4;
const MAX_SHARE_BASE64_TOTAL = Math.ceil((32 * 1024 * 1024) / 3) * 4;
/** Anything bigger than native would ever send is rejected before JSON.parse. */
const MAX_INCOMING_CHARS = 48 * 1024 * 1024;

const NO_FEATURES: ReadonlySet<AndroidFeature> = new Set();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFeature(value: unknown): value is AndroidFeature {
  return (
    typeof value === "string" &&
    (ANDROID_FEATURES as readonly string[]).includes(value)
  );
}

function validEndpoint(value: string): boolean {
  if (value.length === 0 || value.length > 1024) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

interface PendingReply {
  settle(value: unknown): void;
  settled: boolean;
  timer: unknown;
}

/** One queue per reply type, so a late reply cannot resolve the next request. */
function createBridge(
  native: AndroidNative,
  timer: BridgeTimer,
): AndroidBridge {
  let snapshot: AndroidBridgeSnapshot = {
    features: NO_FEATURES,
    helloed: false,
  };
  const listeners = new Set<() => void>();
  const openListeners = new Set<(target: AndroidOpenTarget) => void>();
  const shareListeners = new Set<(share: AndroidShare) => void>();

  /** This bridge's own queues: two pages (or two tests) never consume each other's replies. */
  const pending = new Map<string, PendingReply[]>();

  const removeEntry = (entry: PendingReply): void => {
    for (const [reply, queue] of pending) {
      const index = queue.indexOf(entry);
      if (index < 0) continue;
      queue.splice(index, 1);
      if (queue.length === 0) pending.delete(reply);
    }
  };

  const settleReply = (reply: string, value: unknown): void => {
    const queue = pending.get(reply);
    const entry = queue?.shift();
    if (!entry) return;
    if (queue && queue.length === 0) pending.delete(reply);
    entry.settle(value);
  };

  const notify = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // A render callback must not break the message pump.
      }
    }
  };

  const post = (message: AndroidOutbound): boolean => {
    try {
      native.postMessage(JSON.stringify(message));
      return true;
    } catch {
      // The page may outlive its WebView's reply proxy. There is nowhere to say so.
      return false;
    }
  };

  /**
   * Waits for one of `replies` and settles with the first. An entry lives in each
   * reply's queue until one arrives; `removeEntry` clears the rest, so a reply for
   * an abandoned request is never taken by the next one.
   */
  function awaitReplies<T>(
    replies: readonly string[],
    timeoutMs: number,
    outbound: AndroidOutbound,
    fallback: T,
  ): Promise<T> {
    return new Promise<T>((resolve) => {
      const entry: PendingReply = {
        settled: false,
        timer: undefined,
        settle(value) {
          if (entry.settled) return;
          entry.settled = true;
          timer.clearTimeout(entry.timer);
          removeEntry(entry);
          resolve(value as T);
        },
      };
      for (const reply of replies) {
        const queue = pending.get(reply);
        if (queue) queue.push(entry);
        else pending.set(reply, [entry]);
      }
      entry.timer = timer.setTimeout(() => entry.settle(fallback), timeoutMs);
      if (!post(outbound)) entry.settle(fallback);
    });
  }

  const parseHello = (data: Record<string, unknown>): AndroidHello | null => {
    const version = data.version;
    const raw = data.features;
    if (
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 1 ||
      !Array.isArray(raw)
    )
      return null;
    const features = [
      ...new Set(raw.filter((f): f is AndroidFeature => isFeature(f))),
    ];
    return { version, features };
  };

  const parsePushEndpoint = (
    data: Record<string, unknown>,
  ): AndroidPushRegisterResult | null => {
    const endpoint = data.endpoint;
    const keys = data.keys;
    if (typeof endpoint !== "string" || !validEndpoint(endpoint)) return null;
    if (!isRecord(keys)) return null;
    const p256dh = keys.p256dh;
    const auth = keys.auth;
    if (typeof p256dh !== "string" || !P256DH.test(p256dh)) return null;
    if (typeof auth !== "string" || !AUTH.test(auth)) return null;
    return { ok: true, endpoint, keys: { p256dh, auth } };
  };

  const parseOpen = (
    data: Record<string, unknown>,
  ): AndroidOpenTarget | null => {
    const conversationId =
      typeof data.conversationId === "string" ? data.conversationId : undefined;
    const botId = typeof data.botId === "string" ? data.botId : undefined;
    if ((conversationId === undefined) === (botId === undefined)) return null;
    const target = conversationId ?? botId;
    if (target === undefined || !HUB_ID.test(target)) return null;
    if (conversationId !== undefined) return { conversationId };
    if (botId === undefined) return null;
    return { botId };
  };

  const parseShare = (data: Record<string, unknown>): AndroidShare | null => {
    const text = data.text;
    if (text !== undefined) {
      if (typeof text !== "string" || text.length > MAX_SHARE_TEXT) return null;
    }
    const raw = data.files;
    if (!Array.isArray(raw) || raw.length > MAX_SHARE_FILES) return null;
    let total = 0;
    const files: AndroidShareFile[] = [];
    for (const value of raw) {
      if (!isRecord(value)) return null;
      const { name, mime, dataBase64 } = value;
      if (
        typeof name !== "string" ||
        name.length === 0 ||
        name.length > MAX_SHARE_NAME
      )
        return null;
      if (
        typeof mime !== "string" ||
        mime.length === 0 ||
        mime.length > MAX_SHARE_MIME
      )
        return null;
      if (
        typeof dataBase64 !== "string" ||
        dataBase64.length === 0 ||
        dataBase64.length > MAX_SHARE_FILE_BASE64 ||
        !BASE64.test(dataBase64)
      )
        return null;
      total += dataBase64.length;
      if (total > MAX_SHARE_BASE64_TOTAL) return null;
      files.push({ name, mime, dataBase64 });
    }
    const kept =
      typeof text === "string" && text.trim() !== "" ? text : undefined;
    if (kept === undefined && files.length === 0) return null;
    return kept === undefined ? { files } : { text: kept, files };
  };

  const receive = (data: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") return;

    switch (parsed.type) {
      case "hello": {
        const hello = parseHello(parsed);
        if (!hello) return;
        snapshot = {
          features: new Set(hello.features),
          helloed: true,
        };
        notify();
        settleReply("hello", hello);
        return;
      }
      case "push.endpoint": {
        const endpoint = parsePushEndpoint(parsed);
        if (!endpoint) return;
        settleReply("push.endpoint", endpoint);
        return;
      }
      case "push.error": {
        const reason = parsed.reason;
        if (typeof reason !== "string" || !PUSH_REASONS.includes(reason))
          return;
        settleReply("push.error", {
          ok: false,
          reason: reason as AndroidPushErrorReason,
        });
        return;
      }
      case "push.unregistered":
        settleReply("push.unregistered", true);
        return;
      case "widget.result":
        if (typeof parsed.ok !== "boolean") return;
        settleReply("widget.result", parsed.ok);
        return;
      case "reauth.result": {
        if (typeof parsed.ok !== "boolean") return;
        if (parsed.ok) {
          settleReply("reauth.result", { ok: true });
          return;
        }
        const reason =
          typeof parsed.reason === "string" &&
          REAUTH_REASONS.includes(parsed.reason)
            ? (parsed.reason as AndroidReauthErrorReason)
            : "failed";
        settleReply("reauth.result", { ok: false, reason });
        return;
      }
      case "open": {
        const target = parseOpen(parsed);
        if (!target) return;
        for (const listener of openListeners) {
          try {
            listener(target);
          } catch {
            // One failed handler must not stop the others.
          }
        }
        return;
      }
      case "share": {
        const share = parseShare(parsed);
        if (!share) return;
        for (const listener of shareListeners) {
          try {
            listener(share);
          } catch {
            // One failed handler must not stop the others.
          }
        }
        return;
      }
      default:
        // A newer native build may speak first; unknown types are ignored.
        return;
    }
  };

  const onEvent = (event: unknown) => {
    if (!isRecord(event)) return;
    const data = event.data;
    if (typeof data !== "string" || data.length > MAX_INCOMING_CHARS) return;
    receive(data);
  };

  // The assignment belongs to detection: without it no reply can ever arrive.
  native.onmessage = onEvent;

  let helloPromise: Promise<AndroidHello | null> | undefined;
  const hello = (): Promise<AndroidHello | null> => {
    helloPromise ??= awaitReplies(
      ["hello"],
      HELLO_TIMEOUT_MS,
      { type: "hello" },
      null,
    );
    return helloPromise;
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return {
    get features() {
      return snapshot.features;
    },
    get helloed() {
      return snapshot.helloed;
    },
    post,
    hello,
    openPhoneControls() {
      let shim: unknown;
      try {
        shim = native.openPhoneControls;
      } catch {
        shim = undefined;
      }
      if (typeof shim === "function") {
        try {
          shim.call(native);
          return true;
        } catch {
          // A broken shim is no shim: the plain message below does the same job.
        }
      }
      return post({ type: "phoneControls.open" });
    },
    pushRegister(vapidKey) {
      if (!VAPID.test(vapidKey)) return Promise.resolve(null);
      return awaitReplies<AndroidPushRegisterResult | null>(
        ["push.endpoint", "push.error"],
        PUSH_REGISTER_TIMEOUT_MS,
        { type: "push.register", vapidKey },
        null,
      );
    },
    pushUnregister() {
      return awaitReplies<boolean>(
        ["push.unregistered"],
        PUSH_UNREGISTER_TIMEOUT_MS,
        { type: "push.unregister" },
        false,
      );
    },
    widgetPin(botId) {
      if (!HUB_ID.test(botId)) return Promise.resolve(null);
      return awaitReplies<boolean | null>(
        ["widget.result"],
        WIDGET_PIN_TIMEOUT_MS,
        { type: "widget.pin", botId },
        null,
      );
    },
    reauth() {
      return awaitReplies<AndroidReauthResult | null>(
        ["reauth.result"],
        REAUTH_TIMEOUT_MS,
        { type: "reauth" },
        null,
      );
    },
    onOpen(listener) {
      openListeners.add(listener);
      return () => {
        openListeners.delete(listener);
      };
    },
    onShare(listener) {
      shareListeners.add(listener);
      return () => {
        shareListeners.delete(listener);
      };
    },
    subscribe,
    getSnapshot: () => snapshot,
  };
}

/**
 * The bridge for this page, or null where there is none. Detection assigns
 * `onmessage` and starts `hello` once; a browser page keeps `null` and unchanged
 * behaviour.
 */
export function detectAndroidBridge(
  win: AndroidNativeWindow | undefined = typeof window === "undefined"
    ? undefined
    : (window as unknown as AndroidNativeWindow),
  timer: BridgeTimer = REAL_BRIDGE_TIMER,
): AndroidBridge | null {
  let native: AndroidNative | undefined;
  try {
    native = win?.BokyAndroid;
  } catch {
    return null;
  }
  if (!native || typeof native.postMessage !== "function") return null;
  try {
    const bridge = createBridge(native, timer);
    void bridge.hello();
    return bridge;
  } catch {
    // A frozen or hostile bridge object is no bridge.
    return null;
  }
}

// ── React glue ───────────────────────────────────────────────────────────────

export interface AndroidBridgeHandle {
  bridge: AndroidBridge;
  features: ReadonlySet<AndroidFeature>;
  helloed: boolean;
}

const AndroidBridgeContext = createContext<AndroidBridge | null>(null);
export const AndroidBridgeProvider = AndroidBridgeContext.Provider;

const EMPTY_SNAPSHOT: AndroidBridgeSnapshot = {
  features: NO_FEATURES,
  helloed: false,
};
const noSubscribe = (): (() => void) => () => {};
const emptySnapshot = (): AndroidBridgeSnapshot => EMPTY_SNAPSHOT;

/**
 * The bridge, its current features and whether `hello` answered. Null in a plain
 * browser. The snapshot is stable between messages, so an effect keyed on the
 * handle does not re-run on every render.
 */
export function useAndroidBridge(): AndroidBridgeHandle | null {
  const bridge = useContext(AndroidBridgeContext);
  const snapshot = useSyncExternalStore(
    bridge?.subscribe ?? noSubscribe,
    bridge?.getSnapshot ?? emptySnapshot,
    bridge?.getSnapshot ?? emptySnapshot,
  );
  return useMemo(
    () =>
      bridge === null
        ? null
        : {
            bridge,
            features: snapshot.features,
            helloed: snapshot.helloed,
          },
    [bridge, snapshot],
  );
}

/** True only when native answered and advertised `feature`. */
export function hasAndroidFeature(
  handle: AndroidBridgeHandle | null,
  feature: AndroidFeature,
): boolean {
  return handle?.helloed === true && handle.features.has(feature);
}

/**
 * True when this page runs in the Android shell and the shell can open its native Phone
 * Controls screen: `hello` advertised `phoneControls`, or the shell injected the
 * `openPhoneControls()` shim (a build whose `hello` has not answered yet still has it).
 */
export function canOpenPhoneControls(
  handle: AndroidBridgeHandle | null,
  win: AndroidNativeWindow | undefined = typeof window === "undefined"
    ? undefined
    : (window as unknown as AndroidNativeWindow),
): boolean {
  if (handle === null) return false;
  if (hasAndroidFeature(handle, "phoneControls")) return true;
  try {
    return typeof win?.BokyAndroid?.openPhoneControls === "function";
  } catch {
    return false;
  }
}

/** Opens Phone Controls when the shell can; false in a browser or on an old APK. */
export function openPhoneControls(
  handle: AndroidBridgeHandle | null,
  win?: AndroidNativeWindow | undefined,
): boolean {
  if (handle === null || !canOpenPhoneControls(handle, win)) return false;
  return handle.bridge.openPhoneControls();
}

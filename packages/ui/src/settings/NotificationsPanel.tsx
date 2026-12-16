/**
 * The notifications section of Settings (H-31): turns this browser's push on or off, so a
 * finished run, an approval or a routine result can wake it.
 *
 * A wake-up says only that something happened; the text stays in the Hub, behind the
 * signed-in connection (INV-15). The panel never shows a push's payload, and never shows the
 * Hub's own error wording: it says what happened in its own words.
 *
 * Live-testing fix 4: inside the Android shell the panel waits for the native `hello`
 * handshake to settle before it picks a path, so the browser's push is never tried — and
 * the browser's wording never shown — while the shell is still introducing itself.
 */

import type { HubClient } from "@bokybot/client";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  ErrorCode,
  type NotificationCategory,
  type NotificationPreferences,
} from "@bokybot/protocol";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  hasAndroidFeature,
  useAndroidBridge,
} from "../android/android-bridge.ts";
import { codeOf } from "../onboarding/onboarding.ts";
import {
  ANDROID_PUSH_COPY,
  BROWSER_PUSH_COPY,
  browserPushEnv,
  disableAndroidPush,
  disablePush,
  enableAndroidPush,
  enablePush,
  type PushClient,
  type PushEnv,
  type PushStatus,
  pushStatus,
  readAndroidPushEndpoint,
} from "../shared/push.ts";

export interface NotificationsPanelProps {
  client: PushClient;
  /** The browser's push API. Injected in tests; the real one in the app. */
  env?: PushEnv;
}

const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";

const STATUS_TEXT: Record<PushStatus, string> = {
  unsupported:
    "This browser can't take notifications here. A secure (https) address and a browser with the Push API are needed.",
  denied:
    "Notifications are blocked for this site. Allow them in the browser's site settings to turn them on.",
  off: "Off. The Hub notifies this browser for the categories you choose below.",
  on: "On. The Hub notifies this browser for the categories you choose below.",
};

const NOTIFICATION_CATEGORIES: readonly {
  key: NotificationCategory;
  label: string;
  description: string;
}[] = [
  {
    key: "messages",
    label: "Bot messages",
    description: "Replies from bots in chats",
  },
  {
    key: "approvals",
    label: "Approval requests",
    description: "Tool approvals, secret requests, and help prompts",
  },
  {
    key: "errors",
    label: "Errors",
    description: "Failed runs, broken recipes, and delivery errors",
  },
  {
    key: "routines",
    label: "Routines",
    description: "Scheduled routine results",
  },
  {
    key: "tasks",
    label: "Completed tasks",
    description: "Completed background tasks in the Tasks section",
  },
];

/** The Android shell does not have a browser Notification permission to explain. */
const ANDROID_STATUS_TEXT: Record<PushStatus, string> = {
  unsupported: "Notifications aren't available in this app.",
  denied: "Allow notifications for BokyBot in Android settings.",
  off: `Off. ${ANDROID_PUSH_COPY}.`,
  on: `On. ${ANDROID_PUSH_COPY}.`,
};

/**
 * Live-testing fix 4: what the panel says while the shell's `hello` handshake is still in
 * flight. Neither path is known yet, so neither path's wording is shown.
 */
const WAITING_FOR_SHELL = "Finding out how this app shows notifications…";

/**
 * What to say when the Hub refuses the subscription. A refusal without a session is the
 * bootstrap token (the owner during setup, INV-17): a wake-up must belong to a session that
 * can be revoked, so the Hub says no. The Hub's own wording is never shown.
 */
function refusalText(error: unknown): string {
  return codeOf(error) === ErrorCode.Forbidden
    ? "Sign in to the Hub to turn on notifications."
    : "Couldn't turn notifications on. Try again.";
}

const NOOP_UNSUB = () => {};

/** The live store, when the client has one (tests may inject a bare `PushClient`). */
function storeOf(client: PushClient): HubClient["store"] | undefined {
  const store = (client as { store?: HubClient["store"] }).store;
  return store &&
    typeof store.subscribe === "function" &&
    typeof store.getState === "function"
    ? store
    : undefined;
}

/**
 * The categories a live `push.preferences.changed` last announced (a toggle on another
 * device or tab), so this panel follows them without a reload.
 */
function useLivePreferences(
  client: PushClient,
): NotificationPreferences | undefined {
  const subscribe = useCallback(
    (cb: () => void) => storeOf(client)?.subscribe(cb) ?? NOOP_UNSUB,
    [client],
  );
  const read = useCallback(
    () => storeOf(client)?.getState().notificationPreferences,
    [client],
  );
  return useSyncExternalStore(subscribe, read, read);
}

function savePreferencesErrorText(error: unknown): string {
  return codeOf(error) === ErrorCode.Forbidden
    ? "Sign in to the Hub to change notification preferences."
    : "Couldn't save notification preferences. Try again.";
}

export function NotificationsPanel({ client, env }: NotificationsPanelProps) {
  const baseId = useId();
  const browser = useMemo(() => env ?? browserPushEnv(), [env]);
  const android = useAndroidBridge();
  // Live-testing fix 4: while the shell's `hello` handshake is in flight, neither the
  // native path nor the browser path is known. Falling straight through to the browser
  // path raced the handshake: a click could try to register browser push inside the
  // WebView, or show the browser's wording. `hello` settles once — it answers, or its
  // own timeout returns — and only then is the path picked.
  const [helloSettled, setHelloSettled] = useState(android === null);
  useEffect(() => {
    if (!android) return;
    let live = true;
    void android.bridge.hello().then(() => {
      if (live) setHelloSettled(true);
    });
    return () => {
      live = false;
    };
  }, [android]);
  const helloInFlight = android !== null && !helloSettled;
  // The shell registers its own UnifiedPush instance; the browser path is untouched.
  const androidPush = hasAndroidFeature(android, "push");
  // Each Hub has its own registration; a desktop-wide localStorage needs the Hub in
  // the key, not only the origin.
  const hubKey =
    (client as PushClient & { url?: string }).url ??
    globalThis.location?.origin ??
    "";
  const [status, setStatus] = useState<PushStatus>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);

  const [prefs, setPrefs] = useState<NotificationPreferences>(() => ({
    ...DEFAULT_NOTIFICATION_PREFERENCES,
  }));
  const [prefsLoading, setPrefsLoading] = useState(true);
  const [savingKey, setSavingKey] = useState<NotificationCategory | null>(null);
  const [prefsError, setPrefsError] = useState<string>();
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const livePrefs = useLivePreferences(client);
  const liveVersionRef = useRef(0);
  const livePrefsRef = useRef<NotificationPreferences | undefined>(livePrefs);

  // Another device (or tab) changed the categories: show what the Hub now enforces. A
  // toggle being saved here defers live application until the save completes so in-flight
  // switches don't jump backward, while liveVersionRef prevents stale GET responses from
  // overwriting a newer live push.preferences.changed event.
  useEffect(() => {
    if (!livePrefs) return;
    liveVersionRef.current += 1;
    livePrefsRef.current = livePrefs;
    if (savingRef.current) return;
    setPrefs({ ...livePrefs });
  }, [livePrefs]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    const versionBefore = liveVersionRef.current;
    setPrefsLoading(true);
    setPrefsError(undefined);
    void client
      .pushPreferencesGet()
      .then((res) => {
        if (!live) return;
        if (liveVersionRef.current === versionBefore) {
          setPrefs(res.preferences);
        }
        setPrefsError(undefined);
      })
      .catch(() => {
        if (!live) return;
        setPrefsError("Couldn't load notification preferences. Try again.");
      })
      .finally(() => {
        if (live) setPrefsLoading(false);
      });
    return () => {
      live = false;
    };
  }, [client]);

  const toggleCategory = async (key: NotificationCategory) => {
    if (prefsLoading || savingRef.current) return;
    const prev = prefs;
    const next = !prev[key];
    const versionBeforeSave = liveVersionRef.current;
    savingRef.current = true;
    setSavingKey(key);
    setPrefsError(undefined);
    setPrefs({ ...prev, [key]: next });
    try {
      const res = await client.pushPreferencesSet({ [key]: next });
      if (mountedRef.current) {
        if (
          liveVersionRef.current !== versionBeforeSave &&
          livePrefsRef.current
        ) {
          setPrefs({ ...livePrefsRef.current });
        } else {
          setPrefs(res.preferences);
        }
      }
    } catch (error) {
      if (mountedRef.current) {
        setPrefs(
          liveVersionRef.current !== versionBeforeSave && livePrefsRef.current
            ? { ...livePrefsRef.current }
            : prev,
        );
        setPrefsError(savePreferencesErrorText(error));
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const refresh = useCallback(async () => {
    // AA-02 + live-testing fix 4: hello decides which path this panel takes; until it
    // settles, no status is read and none is shown.
    if (helloInFlight) return;
    if (androidPush) {
      setStatus(readAndroidPushEndpoint(hubKey) ? "on" : "off");
      return;
    }
    try {
      setStatus(await pushStatus(browser));
    } catch {
      setStatus("unsupported");
    }
  }, [androidPush, browser, helloInFlight, hubKey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const turnOn = async () => {
    if (helloInFlight) return;
    setBusy(true);
    setMessage(undefined);
    try {
      const outcome =
        androidPush && android
          ? await enableAndroidPush(client, android.bridge, hubKey)
          : await enablePush(client, browser);
      setStatus(outcome.status);
      setMessage(outcome.message);
    } catch (error) {
      setStatus("off");
      setMessage(refusalText(error));
    } finally {
      setBusy(false);
    }
  };

  const turnOff = async () => {
    setBusy(true);
    setMessage(undefined);
    try {
      const outcome =
        androidPush && android
          ? await disableAndroidPush(client, android.bridge, hubKey)
          : await disablePush(client, browser);
      setStatus(outcome.status);
      setMessage(outcome.message);
    } catch {
      setMessage("Couldn't turn notifications off. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const on = status === "on";
  return (
    <section className="flex max-w-xl flex-col gap-3">
      <div>
        <h2 className="text-lg font-semibold">Notifications</h2>
        <p className="mt-1 text-sm text-muted">
          {helloInFlight
            ? WAITING_FOR_SHELL
            : (androidPush ? ANDROID_STATUS_TEXT : STATUS_TEXT)[
                status ?? "off"
              ]}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {on ? (
          <button
            type="button"
            className={button}
            onClick={turnOff}
            disabled={busy}
          >
            Turn off notifications
          </button>
        ) : (
          <button
            type="button"
            className={button}
            onClick={turnOn}
            disabled={
              busy ||
              helloInFlight ||
              status === "unsupported" ||
              status === "denied"
            }
          >
            Turn on notifications
          </button>
        )}
      </div>
      {message ? <p className="text-sm text-muted">{message}</p> : null}
      {helloInFlight ? null : (
        <p className="text-xs text-muted">
          {androidPush ? `${ANDROID_PUSH_COPY}.` : `${BROWSER_PUSH_COPY}.`}
        </p>
      )}
      <div className="mt-2 flex flex-col gap-2">
        <div>
          <h3 className="text-sm font-semibold text-fg">
            What sends notifications
          </h3>
          <p className="mt-0.5 text-xs text-muted">
            Applies across all your signed-in browsers and devices.
          </p>
        </div>
        <div className="flex flex-col divide-y divide-border rounded-card border border-border bg-surface">
          {NOTIFICATION_CATEGORIES.map((item) => {
            const switchId = `${baseId}-${item.key}`;
            const descId = `${baseId}-${item.key}-desc`;
            const checked = prefs[item.key];
            return (
              <div
                key={item.key}
                className="flex items-center justify-between gap-4 px-3.5 py-3"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <label
                    htmlFor={switchId}
                    className="cursor-pointer text-sm font-medium text-fg"
                  >
                    {item.label}
                  </label>
                  <span id={descId} className="text-xs text-muted">
                    {item.description}
                  </span>
                </div>
                <button
                  id={switchId}
                  type="button"
                  role="switch"
                  aria-checked={checked}
                  aria-describedby={descId}
                  disabled={prefsLoading || savingKey !== null}
                  onClick={() => void toggleCategory(item.key)}
                  className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
                >
                  <span
                    aria-hidden="true"
                    className={`inline-flex h-6 w-11 items-center rounded-full border transition-colors ${
                      checked
                        ? "border-accent bg-accent"
                        : "border-border bg-surface-2"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`inline-block size-4 rounded-full transition-transform ${
                        checked
                          ? "translate-x-[22px] bg-accent-fg"
                          : "translate-x-1 bg-muted"
                      }`}
                    />
                  </span>
                </button>
              </div>
            );
          })}
        </div>
        {prefsError ? (
          <p role="alert" className="text-sm text-danger">
            {prefsError}
          </p>
        ) : null}
      </div>
    </section>
  );
}

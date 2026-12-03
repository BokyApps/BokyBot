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

import { ErrorCode } from "@bokybot/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  hasAndroidFeature,
  useAndroidBridge,
} from "../android/android-bridge.ts";
import { codeOf } from "../onboarding/onboarding.ts";
import {
  ANDROID_PUSH_COPY,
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
  off: "Off. The Hub wakes this browser when a run finishes, an approval is needed or a routine result is in.",
  on: "On. The Hub wakes this browser when a run finishes, an approval is needed or a routine result is in.",
};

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

export function NotificationsPanel({ client, env }: NotificationsPanelProps) {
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
          {androidPush
            ? `${ANDROID_PUSH_COPY}.`
            : "A wake-up says only that something happened; the details stay in the app."}
        </p>
      )}
    </section>
  );
}

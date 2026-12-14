/**
 * AA-07a: Settings > You & people > "Get the Android app", and the prominent Android app card in
 * Settings > Devices. The Hub serves its own two APKs (`packages/hub/src/install/android.ts`),
 * so the phone app is one tap away from the Hub that provides it, with a QR code for scanning
 * from a desktop.
 *
 * By default (in You & people), the section asks the Hub which builds it has
 * (`/install/android.json`) and shows nothing when there are none; when `showWhenUnavailable` is
 * set (in Settings > Devices), it explains how to enable APK hosting or use the web app. Inside
 * the installed Android app (`useAndroidBridge() !== null`) it is always hidden.
 */
import { useEffect, useState } from "react";
import { QrCode } from "../shared/QrCode.tsx";
import { useAndroidBridge } from "./android-bridge.ts";

/** AA-07a: which builds the Hub can hand out. */
export interface AndroidAppAvailability {
  play: boolean;
  foss: boolean;
}

/** The Hub's answer, or null when it has none: a failed or odd reply hides the section. */
export async function loadAndroidApp(
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<AndroidAppAvailability | null> {
  try {
    const response = await fetchImpl("/install/android.json", {
      cache: "no-store",
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { play?: unknown; foss?: unknown };
    // The reply is Hub data, but only an explicit `true` shows a link that would 404.
    const play = body?.play === true;
    const foss = body?.foss === true;
    return play || foss ? { play, foss } : null;
  } catch {
    return null;
  }
}

export function AndroidAppPanel({
  origin = globalThis.location?.origin ?? "",
  load = loadAndroidApp,
  variant = "plain",
  showWhenUnavailable = false,
}: {
  /** The page's own address, for the QR code and pairing hint. Injectable for tests. */
  origin?: string;
  /** Injectable for tests; the Hub check otherwise. */
  load?: () => Promise<AndroidAppAvailability | null>;
  /** Visual style: plain section (You & people) or card (Devices). */
  variant?: "plain" | "card";
  /** Show a helpful fallback card when the Hub has no APKs hosted yet. */
  showWhenUnavailable?: boolean;
}) {
  const android = useAndroidBridge();
  const [available, setAvailable] = useState<AndroidAppAvailability | null>();
  useEffect(() => {
    let live = true;
    void load().then(
      (next) => {
        if (live) setAvailable(next);
      },
      () => {
        if (live) setAvailable(null);
      },
    );
    return () => {
      live = false;
    };
  }, [load]);

  // Inside the app there is nothing to download; in the browser, wait for the answer.
  if (android !== null || available === undefined) return null;

  const hasAny = available !== null && (available.play || available.foss);
  if (!hasAny) {
    if (!showWhenUnavailable) return null;
    return (
      <section
        aria-label="Get the Android app"
        className={
          variant === "card"
            ? "flex min-w-0 max-w-2xl flex-col gap-3 rounded-card border border-border bg-surface p-4"
            : "flex min-w-0 max-w-xl flex-col gap-3"
        }
      >
        <h2 className="text-lg font-semibold">Get the Android app</h2>
        <p className="text-sm text-muted">
          No Android APK is hosted on this Hub yet. You can still open this page
          on your phone and use Add to Home Screen, or place{" "}
          <code className="break-all rounded bg-surface-2 px-1 py-0.5 font-mono text-xs text-fg">
            bokybot-play.apk
          </code>{" "}
          or{" "}
          <code className="break-all rounded bg-surface-2 px-1 py-0.5 font-mono text-xs text-fg">
            bokybot-foss.apk
          </code>{" "}
          in{" "}
          <code className="break-all rounded bg-surface-2 px-1 py-0.5 font-mono text-xs text-fg">
            BOKY_ANDROID_DIR
          </code>{" "}
          on the Hub to serve direct downloads.
        </p>
        {origin ? (
          <p className="text-xs text-muted">
            Hub address:{" "}
            <code className="break-all rounded bg-surface-2 px-1.5 py-0.5 font-mono text-fg">
              {origin}
            </code>
          </p>
        ) : null}
      </section>
    );
  }

  if (variant === "card") {
    return (
      <section
        aria-label="Get the Android app"
        className="flex min-w-0 max-w-2xl flex-col gap-4 rounded-card border border-border bg-surface p-4"
      >
        <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <h2 className="text-lg font-semibold">Get the Android app</h2>
            <ul className="flex flex-col gap-3">
              {available.play ? (
                <li className="flex flex-col items-start gap-1.5">
                  <a
                    href="/install/android/play.apk"
                    download
                    className="inline-flex min-h-11 w-full items-center justify-center rounded-card bg-accent px-4 py-2 text-center text-sm font-semibold text-accent-fg sm:w-auto"
                  >
                    Download for Android
                  </a>
                  <span className="text-xs text-muted">
                    Works out of the box; notifications use Google's push
                    service, end-to-end encrypted
                  </span>
                </li>
              ) : null}
              {available.foss ? (
                <li className="flex flex-col items-start gap-1.5">
                  <a
                    href="/install/android/foss.apk"
                    download
                    className={
                      available.play
                        ? "inline-flex min-h-11 w-full items-center justify-center rounded-card border border-border px-4 py-2 text-center text-sm font-medium text-fg sm:w-auto"
                        : "inline-flex min-h-11 w-full items-center justify-center rounded-card bg-accent px-4 py-2 text-center text-sm font-semibold text-accent-fg sm:w-auto"
                    }
                  >
                    F-Droid build
                  </a>
                  <span className="text-xs text-muted">
                    No Google code; needs a UnifiedPush app such as ntfy for
                    notifications
                  </span>
                </li>
              ) : null}
            </ul>
            {origin ? (
              <p className="text-xs text-muted">
                After installing, enter this Hub&apos;s address:{" "}
                <code className="break-all rounded bg-surface-2 px-1.5 py-0.5 font-mono text-fg">
                  {origin}
                </code>
              </p>
            ) : null}
            <p className="text-xs text-muted">
              Android will ask you to allow installs from your browser the first
              time.
            </p>
          </div>
          {available.play && origin ? (
            <div className="flex shrink-0 flex-col items-start gap-2 sm:items-center">
              <QrCode
                value={`${origin}/install/android/play.apk`}
                label="Scan with your phone"
              />
              <span className="text-xs text-muted">Scan with your phone</span>
            </div>
          ) : null}
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label="Get the Android app"
      className="flex min-w-0 max-w-xl flex-col gap-3"
    >
      <h2 className="text-lg font-semibold">Get the Android app</h2>
      <ul className="flex flex-col gap-2">
        {available.play ? (
          <li className="flex flex-col gap-1">
            <a
              href="/install/android/play.apk"
              download
              className="font-medium text-[var(--link)] underline underline-offset-2"
            >
              Download for Android
            </a>
            <span className="text-xs text-muted">
              Works out of the box; notifications use Google's push service,
              end-to-end encrypted
            </span>
          </li>
        ) : null}
        {available.foss ? (
          <li className="flex flex-col gap-1">
            <a
              href="/install/android/foss.apk"
              download
              className="font-medium text-[var(--link)] underline underline-offset-2"
            >
              F-Droid build
            </a>
            <span className="text-xs text-muted">
              No Google code; needs a UnifiedPush app such as ntfy for
              notifications
            </span>
          </li>
        ) : null}
      </ul>
      {available.play && origin ? (
        <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:gap-3">
          <QrCode
            value={`${origin}/install/android/play.apk`}
            label="Scan with your phone"
          />
          <span className="text-sm text-muted">Scan with your phone</span>
        </div>
      ) : null}
      <p className="text-xs text-muted">
        Android will ask you to allow installs from your browser the first time.
      </p>
    </section>
  );
}

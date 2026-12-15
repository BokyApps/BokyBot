/**
 * AA-07a: Settings > You & people > "Get the Android app", and the prominent Android app card in
 * Settings > Devices. The Hub serves the unified APK (`packages/hub/src/install/android.ts`)
 * at `/install/android/bokybot.apk`, with automatic self-updates inside the app.
 *
 * By default (in You & people), the section asks the Hub which build it has
 * (`/install/android.json`) and shows nothing when unavailable; when `showWhenUnavailable` is
 * set (in Settings > Devices), it explains how to enable APK hosting or use the web app. Inside
 * the installed Android app (`useAndroidBridge() !== null`) it is always hidden.
 */
import { useEffect, useState } from "react";
import { QrCode } from "../shared/QrCode.tsx";
import { useAndroidBridge } from "./android-bridge.ts";

/** AA-07a: Android build availability and release metadata advertised by the Hub. */
export interface AndroidAppAvailability {
  available: boolean;
  versionName?: string | null;
  versionCode?: number | null;
  downloadPath?: string | null;
  play?: boolean;
  foss?: boolean;
}

const DEFAULT_DOWNLOAD_PATH = "/install/android/bokybot.apk";

function validDownloadPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (
    !raw.startsWith("/install/android/") ||
    !raw.endsWith(".apk") ||
    raw.includes("..") ||
    raw.includes("?") ||
    raw.includes("#") ||
    /\s/.test(raw)
  ) {
    return null;
  }
  return raw;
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
    const body = (await response.json()) as {
      available?: unknown;
      versionName?: unknown;
      versionCode?: unknown;
      downloadPath?: unknown;
      play?: unknown;
      foss?: unknown;
    };
    const play = body?.play === true;
    const foss = body?.foss === true;
    const available = body?.available === true || play || foss;
    if (!available) return null;

    const legacyFallbackPath =
      body?.available !== true && !foss && play
        ? "/install/android/play.apk"
        : body?.available !== true && foss && !play
          ? "/install/android/foss.apk"
          : DEFAULT_DOWNLOAD_PATH;
    const downloadPath =
      validDownloadPath(body?.downloadPath) ?? legacyFallbackPath;
    const versionName =
      typeof body?.versionName === "string" && body.versionName.trim() !== ""
        ? body.versionName.trim()
        : null;
    const versionCode =
      typeof body?.versionCode === "number" &&
      Number.isInteger(body.versionCode) &&
      body.versionCode > 0
        ? body.versionCode
        : null;

    return {
      available: true,
      versionName,
      versionCode,
      downloadPath,
      play,
      foss,
    };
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

  const hasApk =
    available !== null &&
    (available.available || available.play === true || available.foss === true);
  if (!hasApk || available === null) {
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
            bokybot.apk
          </code>{" "}
          in{" "}
          <code className="break-all rounded bg-surface-2 px-1 py-0.5 font-mono text-xs text-fg">
            BOKY_ANDROID_DIR
          </code>{" "}
          on the Hub to serve direct downloads and automatic in-app updates.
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

  const downloadPath =
    validDownloadPath(available.downloadPath) ?? DEFAULT_DOWNLOAD_PATH;
  const versionSuffix = available.versionName
    ? ` (v${available.versionName})`
    : "";

  if (variant === "card") {
    return (
      <section
        aria-label="Get the Android app"
        className="flex min-w-0 max-w-2xl flex-col gap-4 rounded-card border border-border bg-surface p-4"
      >
        <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <h2 className="text-lg font-semibold">Get the Android app</h2>
            <div className="flex flex-col items-start gap-1.5">
              <a
                href={downloadPath}
                download
                className="inline-flex min-h-11 w-full items-center justify-center rounded-card bg-accent px-4 py-2 text-center text-sm font-semibold text-accent-fg sm:w-auto"
              >
                {`Download for Android${versionSuffix}`}
              </a>
              <span className="text-xs text-muted">
                Direct APK with built-in notifications, Device Access (Levels
                1–4), and automatic updates from this Hub.
              </span>
            </div>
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
          {origin ? (
            <div className="flex shrink-0 flex-col items-start gap-2 sm:items-center">
              <QrCode
                value={`${origin}${downloadPath}`}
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
      <div className="flex flex-col gap-1">
        <a
          href={downloadPath}
          download
          className="font-medium text-[var(--link)] underline underline-offset-2"
        >
          {`Download for Android${versionSuffix}`}
        </a>
        <span className="text-xs text-muted">
          Direct APK with built-in notifications, Device Access (Levels 1–4),
          and automatic updates from this Hub.
        </span>
      </div>
      {origin ? (
        <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:gap-3">
          <QrCode
            value={`${origin}${downloadPath}`}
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

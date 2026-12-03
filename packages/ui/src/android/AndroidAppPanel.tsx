/**
 * AA-07a: Settings > You & people > "Get the Android app". The Hub serves its own two APKs
 * (`packages/hub/src/install/android.ts`), so the phone app is one tap away from the Hub that
 * provides it, with a QR code for scanning from a desktop.
 *
 * The section asks the Hub which builds it has (`/install/android.json`) and shows nothing
 * when there are none, or when the page is already inside the Android app: there is nothing
 * to install from inside the installed app.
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
}: {
  /** The page's own address, for the QR code. Injectable for tests. */
  origin?: string;
  /** Injectable for tests; the Hub check otherwise. */
  load?: () => Promise<AndroidAppAvailability | null>;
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
  if (android !== null || !available) return null;
  return (
    <section
      aria-label="Get the Android app"
      className="flex max-w-xl flex-col gap-3"
    >
      <h2 className="text-lg font-semibold">Get the Android app</h2>
      <ul className="flex flex-col gap-2">
        {available.play ? (
          <li className="flex flex-col gap-1">
            <a
              href="/install/android/play.apk"
              download
              className="font-medium underline"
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
              className="font-medium underline"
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
        <div className="flex items-center gap-3">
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

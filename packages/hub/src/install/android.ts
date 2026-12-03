/**
 * AA-07a: the Android app, served by the Hub itself.
 *
 * The phone is a client of this Hub, not a node: the two APKs live beside the node builds
 * (`BOKY_ANDROID_DIR`) and are handed out at `/install/android/play.apk` and
 * `/install/android/foss.apk`, so a device installs the app without a store or a release
 * page. Like the web UI, nothing here is secret: the APK holds no key and no Hub-specific
 * data, and it is the same client anyone can build from source (`decisions.md` 2026-11-11).
 *
 * - The flavour is a fixed map to a file name, never a path from the request, so a
 *   traversal cannot name another file. Anything else under `/install/android/` is a 404
 *   with no detail.
 * - The routes are not behind the Devices switch (DF-65): that switch turns off node
 *   pairing, and the phone app is a client.
 * - Only a regular file is served, checked with `lstat` (Sol, AA-07a review): `Bun.file`
 *   follows a symlink, so a link in the folder would have served whatever it points at.
 *   Swapping the file between the check and the open needs write access to
 *   `BOKY_ANDROID_DIR`, which is the operator's own folder, so that race is accepted.
 * - The file is streamed through `Bun.file`, not read into memory (an APK is tens of MiB),
 *   which also keeps the `content-length` an Android download shows its progress with.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "hono";
import type { HubApp, HubEnv } from "../http.ts";

/** The two builds, by the name they are served under. */
export const ANDROID_APPS = {
  play: "bokybot-play.apk",
  foss: "bokybot-foss.apk",
} as const;
export type AndroidFlavour = keyof typeof ANDROID_APPS;

const APK_TYPE = "application/vnd.android.package-archive";

export interface AndroidRoutesOptions {
  /** Where the APKs are (`BOKY_ANDROID_DIR`). Unset: the downloads answer 404. */
  androidDir?: string | undefined;
}

/**
 * True for the paths the Android app's own routes answer. The Devices gate in `assemble.ts`
 * skips them, so the switch's middleware never sees them.
 */
export function isAndroidInstallPath(path: string): boolean {
  return (
    path === "/install/android.json" || path.startsWith("/install/android/")
  );
}

export function androidRoutes(options: AndroidRoutesOptions) {
  const notFound = (c: Context<HubEnv>) => c.json({ error: "not_found" }, 404);

  /** The build, or null when it is missing, a symlink or anything but a regular file. */
  const apk = (flavour: AndroidFlavour): Bun.BunFile | null => {
    if (!options.androidDir) return null;
    const path = join(options.androidDir, ANDROID_APPS[flavour]);
    try {
      if (!lstatSync(path).isFile()) return null;
    } catch {
      return null;
    }
    return Bun.file(path);
  };

  const headers = (file: Bun.BunFile, flavour: AndroidFlavour) => ({
    "content-type": APK_TYPE,
    "content-disposition": `attachment; filename="${ANDROID_APPS[flavour]}"`,
    "x-content-type-options": "nosniff",
    "cache-control": "no-cache",
    "content-length": String(file.size),
  });

  const serve = (flavour: AndroidFlavour) => (c: Context<HubEnv>) => {
    const file = apk(flavour);
    if (!file) return notFound(c);
    return new Response(file, { headers: headers(file, flavour) });
  };

  return (app: HubApp) => {
    // Hono answers a HEAD from the GET route and drops the body (`hono-base`), so the
    // headers, the content-length included, still describe the file.
    for (const flavour of Object.keys(ANDROID_APPS) as AndroidFlavour[]) {
      app.get(`/install/android/${flavour}.apk`, serve(flavour));
    }
    // Which builds this Hub has, so Settings shows only the links that work.
    app.get("/install/android.json", (c: Context<HubEnv>) => {
      return c.json(
        { play: apk("play") !== null, foss: apk("foss") !== null },
        200,
        {
          "cache-control": "no-store",
        },
      );
    });
    // Every other name under here is a 404, never a file and never the web app.
    app.all("/install/android/*", notFound);
  };
}

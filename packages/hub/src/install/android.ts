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
import { readApkVersionName } from "./apk-version.ts";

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

  const versionCache = new Map<
    AndroidFlavour,
    { mtimeMs: number; size: number; version: string | null }
  >();

  /** The build and its download filename, or null when missing, a symlink, or not a regular file. */
  const apk = (
    flavour: AndroidFlavour,
  ): { file: Bun.BunFile; downloadName: string } | null => {
    if (!options.androidDir) return null;
    const path = join(options.androidDir, ANDROID_APPS[flavour]);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(path);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }
    const cached = versionCache.get(flavour);
    let version: string | null;
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      version = cached.version;
    } else {
      version = readApkVersionName(path, stat.size);
      versionCache.set(flavour, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        version,
      });
    }
    const downloadName = version
      ? `bokybot-${flavour}-${version}.apk`
      : ANDROID_APPS[flavour];
    return { file: Bun.file(path), downloadName };
  };

  const headers = (file: Bun.BunFile, downloadName: string) => ({
    "content-type": APK_TYPE,
    "content-disposition": `attachment; filename="${downloadName}"`,
    "x-content-type-options": "nosniff",
    "cache-control": "no-cache",
    "content-length": String(file.size),
  });

  const serve = (flavour: AndroidFlavour) => (c: Context<HubEnv>) => {
    const found = apk(flavour);
    if (!found) return notFound(c);
    return new Response(found.file, {
      headers: headers(found.file, found.downloadName),
    });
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

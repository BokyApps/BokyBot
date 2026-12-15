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
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { Context } from "hono";
import type { HubApp, HubEnv } from "../http.ts";
import { readApkManifestMeta } from "./apk-version.ts";

/** Canonical unified Android APK filename on disk (`BOKY_ANDROID_DIR/bokybot.apk`). */
export const UNIFIED_ANDROID_APK = "bokybot.apk";

/** Legacy flavour APK filenames supported as fallbacks alongside `bokybot.apk`. */
export const ANDROID_APPS = {
  play: "bokybot-play.apk",
  foss: "bokybot-foss.apk",
} as const;
export type AndroidFlavour = keyof typeof ANDROID_APPS;

const APK_TYPE = "application/vnd.android.package-archive";
const SHA256_CHUNK_BYTES = 256 * 1024;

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

interface CachedApkMeta {
  mtimeMs: number;
  sizeBytes: number;
  versionName: string | null;
  versionCode: number | null;
  sha256: string;
}

function sha256FileChunked(filePath: string): string {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(SHA256_CHUNK_BYTES);
  const fd = openSync(filePath, "r");
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function statRegularApk(
  path: string,
):
  | { status: "ok"; stat: Stats }
  | { status: "missing" }
  | { status: "invalid" } {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? { status: "ok", stat } : { status: "invalid" };
  } catch {
    return { status: "missing" };
  }
}

export function androidRoutes(options: AndroidRoutesOptions) {
  const notFound = (c: Context<HubEnv>) => c.json({ error: "not_found" }, 404);

  const metaCache = new Map<string, CachedApkMeta>();

  const readMeta = (path: string, stat: Stats): CachedApkMeta => {
    const cached = metaCache.get(path);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.sizeBytes === stat.size
    ) {
      return cached;
    }
    const manifest = readApkManifestMeta(path, stat.size);
    const sha256 = sha256FileChunked(path);
    const entry: CachedApkMeta = {
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
      versionName: manifest.versionName,
      versionCode: manifest.versionCode,
      sha256,
    };
    metaCache.set(path, entry);
    return entry;
  };

  interface ResolvedApk {
    file: Bun.BunFile;
    downloadName: string;
    meta: CachedApkMeta;
    isUnified: boolean;
  }

  const buildResolved = (
    path: string,
    stat: Stats,
    flavourLabel: string | null,
    isUnified: boolean,
  ): ResolvedApk => {
    const meta = readMeta(path, stat);
    const downloadName =
      flavourLabel === null
        ? meta.versionName
          ? `bokybot-${meta.versionName}.apk`
          : UNIFIED_ANDROID_APK
        : meta.versionName
          ? `bokybot-${flavourLabel}-${meta.versionName}.apk`
          : `bokybot-${flavourLabel}.apk`;
    return {
      file: Bun.file(path),
      downloadName,
      meta,
      isUnified,
    };
  };

  const resolveUnifiedApk = (): ResolvedApk | null => {
    if (!options.androidDir) return null;
    const unifiedPath = join(options.androidDir, UNIFIED_ANDROID_APK);
    const unified = statRegularApk(unifiedPath);
    if (unified.status === "invalid") return null;
    if (unified.status === "ok") {
      return buildResolved(unifiedPath, unified.stat, null, true);
    }
    for (const flavour of ["foss", "play"] as const) {
      const legacyPath = join(options.androidDir, ANDROID_APPS[flavour]);
      const res = statRegularApk(legacyPath);
      if (res.status === "ok") {
        return buildResolved(legacyPath, res.stat, flavour, false);
      }
    }
    return null;
  };

  const resolveRouteApk = (
    route: "bokybot" | AndroidFlavour,
  ): ResolvedApk | null => {
    if (!options.androidDir) return null;
    if (route === "bokybot") {
      return resolveUnifiedApk();
    }
    const unifiedPath = join(options.androidDir, UNIFIED_ANDROID_APK);
    const unified = statRegularApk(unifiedPath);
    if (unified.status === "invalid") return null;
    if (unified.status === "ok") {
      return buildResolved(unifiedPath, unified.stat, null, true);
    }
    const legacyPath = join(options.androidDir, ANDROID_APPS[route]);
    const legacy = statRegularApk(legacyPath);
    if (legacy.status !== "ok") return null;
    return buildResolved(legacyPath, legacy.stat, route, false);
  };

  const headers = (resolved: ResolvedApk) => ({
    "content-type": APK_TYPE,
    "content-disposition": `attachment; filename="${resolved.downloadName}"`,
    "x-content-type-options": "nosniff",
    "cache-control": "no-cache",
    "content-length": String(resolved.meta.sizeBytes),
    etag: `"${resolved.meta.sha256}"`,
  });

  const serve = (route: "bokybot" | AndroidFlavour) => (c: Context<HubEnv>) => {
    const found = resolveRouteApk(route);
    if (!found) return notFound(c);
    return new Response(found.file, {
      headers: headers(found),
    });
  };

  return (app: HubApp) => {
    // Hono answers a HEAD from the GET route and drops the body (`hono-base`), so the
    // headers, the content-length and etag included, still describe the file.
    app.get("/install/android/bokybot.apk", serve("bokybot"));
    for (const flavour of Object.keys(ANDROID_APPS) as AndroidFlavour[]) {
      app.get(`/install/android/${flavour}.apk`, serve(flavour));
    }
    // Metadata for the Web UI download card and the Android app's built-in self-updater.
    app.get("/install/android.json", (c: Context<HubEnv>) => {
      const resolved = resolveUnifiedApk();
      if (!resolved) {
        return c.json(
          {
            available: false,
            versionName: null,
            versionCode: null,
            sha256: null,
            sizeBytes: null,
            downloadPath: null,
            play: false,
            foss: false,
          },
          200,
          { "cache-control": "no-store" },
        );
      }
      const playAvailable =
        resolved.isUnified ||
        (options.androidDir !== undefined &&
          statRegularApk(join(options.androidDir, ANDROID_APPS.play)).status ===
            "ok");
      const fossAvailable =
        resolved.isUnified ||
        (options.androidDir !== undefined &&
          statRegularApk(join(options.androidDir, ANDROID_APPS.foss)).status ===
            "ok");
      return c.json(
        {
          available: true,
          versionName: resolved.meta.versionName,
          versionCode: resolved.meta.versionCode,
          sha256: resolved.meta.sha256,
          sizeBytes: resolved.meta.sizeBytes,
          downloadPath: "/install/android/bokybot.apk",
          play: playAvailable,
          foss: fossAvailable,
        },
        200,
        { "cache-control": "no-store" },
      );
    });
    // Every other name under here is a 404, never a file and never the web app.
    app.all("/install/android/*", notFound);
  };
}

import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { Context } from "hono";
import type { HubApp, HubEnv } from "../http.ts";
import { readApkManifestMeta } from "./apk-version.ts";

export const UNIFIED_ANDROID_APK = "bokybot.apk";
export const ANDROID_APPS = {
  play: "bokybot-play.apk",
  foss: "bokybot-foss.apk",
} as const;
export type AndroidFlavour = keyof typeof ANDROID_APPS;

const APK_TYPE = "application/vnd.android.package-archive";
const SHA256_CHUNK_BYTES = 256 * 1024;

export interface AndroidRoutesOptions {
  androidDir?: string | undefined;
}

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
    for (;;) {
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
    const entry: CachedApkMeta = {
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
      versionName: manifest.versionName,
      versionCode: manifest.versionCode,
      sha256: sha256FileChunked(path),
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
    const prefix = flavourLabel ? `bokybot-${flavourLabel}` : "bokybot";
    return {
      file: Bun.file(path),
      downloadName: meta.versionName
        ? `${prefix}-${meta.versionName}.apk`
        : `${prefix}.apk`,
      meta,
      isUnified,
    };
  };

  const resolveApk = (
    flavours: readonly AndroidFlavour[],
  ): ResolvedApk | null => {
    if (!options.androidDir) return null;
    const unifiedPath = join(options.androidDir, UNIFIED_ANDROID_APK);
    const unified = statRegularApk(unifiedPath);
    if (unified.status === "invalid") return null;
    if (unified.status === "ok") {
      return buildResolved(unifiedPath, unified.stat, null, true);
    }
    for (const flavour of flavours) {
      const legacyPath = join(options.androidDir, ANDROID_APPS[flavour]);
      const res = statRegularApk(legacyPath);
      if (res.status === "ok") {
        return buildResolved(legacyPath, res.stat, flavour, false);
      }
    }
    return null;
  };

  const serve =
    (flavours: readonly AndroidFlavour[]) => (c: Context<HubEnv>) => {
      const found = resolveApk(flavours);
      if (!found) return notFound(c);
      return new Response(found.file, {
        headers: {
          "content-type": APK_TYPE,
          "content-disposition": `attachment; filename="${found.downloadName}"`,
          "x-content-type-options": "nosniff",
          "cache-control": "no-cache",
          "content-length": String(found.meta.sizeBytes),
          etag: `"${found.meta.sha256}"`,
        },
      });
    };

  return (app: HubApp) => {
    app.get("/install/android/bokybot.apk", serve(["foss", "play"]));
    for (const flavour of Object.keys(ANDROID_APPS) as AndroidFlavour[]) {
      app.get(`/install/android/${flavour}.apk`, serve([flavour]));
    }
    app.get("/install/android.json", (c: Context<HubEnv>) => {
      const resolved = resolveApk(["foss", "play"]);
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
      const hasFlavour = (f: AndroidFlavour) =>
        resolved.isUnified ||
        (options.androidDir !== undefined &&
          statRegularApk(join(options.androidDir, ANDROID_APPS[f])).status ===
            "ok");
      return c.json(
        {
          available: true,
          versionName: resolved.meta.versionName,
          versionCode: resolved.meta.versionCode,
          sha256: resolved.meta.sha256,
          sizeBytes: resolved.meta.sizeBytes,
          downloadPath: "/install/android/bokybot.apk",
          play: hasFlavour("play"),
          foss: hasFlavour("foss"),
        },
        200,
        { "cache-control": "no-store" },
      );
    });
    app.all("/install/android/*", notFound);
  };
}

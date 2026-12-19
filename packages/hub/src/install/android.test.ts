/**
 * AA-07a: the Hub hands out the Android app's two APKs, so a phone installs it from the Hub
 * itself. What matters here: only the two fixed names are ever files, the headers make a
 * browser download rather than render them, and the Devices switch (DF-65) does not hide the
 * phone app while it still hides the node installer.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { rawGet, startTestHub, testConfig } from "../../testing/testing.ts";
import { assembleHub } from "../assemble.ts";
import { resolveConfig } from "../config/resolve.ts";
import { createLogger } from "../log.ts";
import { startHub } from "../server.ts";
import { ANDROID_APPS, androidRoutes, UNIFIED_ANDROID_APK } from "./android.ts";
import { installRoutes } from "./routes.ts";

const UNIFIED = "PK fake unified apk";
const PLAY = "PK fake play apk";
const FOSS = "PK fake foss apk";
const APK_TYPE = "application/vnd.android.package-archive";

function sha256Of(textOrBuf: string | Buffer): string {
  return createHash("sha256").update(textOrBuf).digest("hex");
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** A directory holding the requested APK files, cleaned up after the test. */
function apkDir(
  files: Partial<
    Record<keyof typeof ANDROID_APPS | "unified", string | Buffer>
  >,
) {
  const dir = mkdtempSync(join(tmpdir(), "boky-android-"));
  if (files.unified !== undefined) {
    writeFileSync(join(dir, UNIFIED_ANDROID_APK), files.unified);
  }
  for (const [flavour, name] of Object.entries(ANDROID_APPS)) {
    const body = files[flavour as keyof typeof ANDROID_APPS];
    if (body !== undefined) writeFileSync(join(dir, name), body);
  }
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function routesHub(androidDir: string | undefined) {
  // The real order (`assemble.ts`): the Android routes, then the node installer's
  // `/install/*` catch-all, which also answers a normalized `..` path.
  const hub = await startTestHub(
    {},
    {
      routes: (app) => {
        androidRoutes({ androidDir })(app);
        installRoutes({ nodeDir: undefined, origins: () => [] })(app);
      },
    },
  );
  cleanups.push(() => hub.stop());
  return hub;
}

const bytes = async (r: Response) =>
  new TextDecoder().decode(new Uint8Array(await r.arrayBuffer()));

describe("the Android app's downloads (AA-07a)", () => {
  test("without BOKY_ANDROID_DIR the download routes answer 404 and say nothing", async () => {
    const hub = await routesHub(undefined);
    for (const path of [
      "/install/android/bokybot.apk",
      "/install/android/play.apk",
      "/install/android/foss.apk",
    ]) {
      const r = await fetch(`${hub.url}${path}`);
      expect(r.status).toBe(404);
      expect(await r.text()).toBe('{"error":"not_found"}');
    }
    const list = await fetch(`${hub.url}/install/android.json`);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      available: false,
      versionName: null,
      versionCode: null,
      sha256: null,
      sizeBytes: null,
      downloadPath: null,
      play: false,
      foss: false,
    });
  });

  test("a build that is a symlink is a 404 and never serves the file it points at", async () => {
    // Legacy symlink check
    const dir = apkDir({ foss: FOSS });
    const outside = mkdtempSync(join(tmpdir(), "boky-android-outside-"));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    const canary = join(outside, "canary.txt");
    writeFileSync(canary, "CANARY-not-an-apk");
    symlinkSync(canary, join(dir, ANDROID_APPS.play));
    const hub = await routesHub(dir);
    const r = await fetch(`${hub.url}/install/android/play.apk`);
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain("CANARY");
    const list = await fetch(`${hub.url}/install/android.json`);
    expect(await list.json()).toMatchObject({
      available: true,
      play: false,
      foss: true,
      downloadPath: "/install/android/bokybot.apk",
    });

    // Unified bokybot.apk symlink check
    const unifiedSymlinkDir = apkDir({});
    symlinkSync(canary, join(unifiedSymlinkDir, UNIFIED_ANDROID_APK));
    const unifiedHub = await routesHub(unifiedSymlinkDir);
    for (const path of [
      "/install/android/bokybot.apk",
      "/install/android/play.apk",
      "/install/android/foss.apk",
    ]) {
      const res = await fetch(`${unifiedHub.url}${path}`);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("CANARY");
    }
    const unifiedList = await fetch(`${unifiedHub.url}/install/android.json`);
    expect(await unifiedList.json()).toEqual({
      available: false,
      versionName: null,
      versionCode: null,
      sha256: null,
      sizeBytes: null,
      downloadPath: null,
      play: false,
      foss: false,
    });
  });

  test("unified bokybot.apk is served canonically and aliased on play.apk and foss.apk with sha256 etag", async () => {
    const hub = await routesHub(
      apkDir({ unified: UNIFIED, play: PLAY, foss: FOSS }),
    );
    const expectedSha = sha256Of(UNIFIED);
    for (const path of [
      "/install/android/bokybot.apk",
      "/install/android/play.apk",
      "/install/android/foss.apk",
    ]) {
      const r = await fetch(`${hub.url}${path}`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe(APK_TYPE);
      expect(r.headers.get("content-disposition")).toBe(
        'attachment; filename="bokybot.apk"',
      );
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("cache-control")).toBe("no-cache");
      expect(r.headers.get("content-length")).toBe(String(UNIFIED.length));
      expect(r.headers.get("etag")).toBe(`"${expectedSha}"`);
      expect(await bytes(r)).toBe(UNIFIED);
    }

    const meta = await (await fetch(`${hub.url}/install/android.json`)).json();
    expect(meta).toEqual({
      available: true,
      versionName: null,
      versionCode: null,
      sha256: expectedSha,
      sizeBytes: UNIFIED.length,
      downloadPath: "/install/android/bokybot.apk",
      play: true,
      foss: true,
    });
  });

  test("legacy flavours still work with the download headers when unified bokybot.apk is absent", async () => {
    const hub = await routesHub(apkDir({ play: PLAY, foss: FOSS }));
    for (const [flavour, body] of [
      ["play", PLAY],
      ["foss", FOSS],
    ] as const) {
      const r = await fetch(`${hub.url}/install/android/${flavour}.apk`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe(APK_TYPE);
      expect(r.headers.get("content-disposition")).toBe(
        `attachment; filename="bokybot-${flavour}.apk"`,
      );
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("cache-control")).toBe("no-cache");
      expect(r.headers.get("content-length")).toBe(String(body.length));
      expect(r.headers.get("etag")).toBe(`"${sha256Of(body)}"`);
      expect(await bytes(r)).toBe(body);
    }
  });

  test("a build the Hub does not have is a 404, not an empty download", async () => {
    const hub = await routesHub(apkDir({ play: PLAY }));
    expect((await fetch(`${hub.url}/install/android/play.apk`)).status).toBe(
      200,
    );
    const r = await fetch(`${hub.url}/install/android/foss.apk`);
    expect(r.status).toBe(404);
    expect(r.headers.get("content-type")).not.toContain("android");
  });

  test("no request path reaches a file: other names and traversals are 404", async () => {
    const outer = mkdtempSync(join(tmpdir(), "boky-android-outer-"));
    const dir = join(outer, "apk");
    mkdirSync(dir);
    writeFileSync(join(dir, UNIFIED_ANDROID_APK), UNIFIED);
    writeFileSync(join(outer, "hub.env"), "TOP-SECRET");
    cleanups.push(() => rmSync(outer, { recursive: true, force: true }));
    const hub = await routesHub(dir);
    for (const target of [
      "/install/android/x.apk",
      "/install/android/bokybot.apk/extra",
      "/install/android/play.apk/extra",
      "/install/android/../hub.env",
      "/install/android/%2e%2e%2Fhub.env",
      "/install/android/..%2F..%2Fhub.env",
    ]) {
      const r = await rawGet(hub.port, target);
      expect([400, 404]).toContain(r.status);
      expect(r.raw).not.toContain("TOP-SECRET");
      expect(r.headers["content-type"] ?? "").not.toContain("android");
    }
  });

  test("HEAD answers with the file's headers and no body", async () => {
    const hub = await routesHub(apkDir({ unified: UNIFIED }));
    const r = await fetch(`${hub.url}/install/android/bokybot.apk`, {
      method: "HEAD",
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe(APK_TYPE);
    expect(r.headers.get("content-length")).toBe(String(UNIFIED.length));
    expect(r.headers.get("etag")).toBe(`"${sha256Of(UNIFIED)}"`);
    expect(await r.text()).toBe("");
  });

  test("the json reports legacy builds accurately and is never cached", async () => {
    const both = await routesHub(apkDir({ play: PLAY, foss: FOSS }));
    const all = await fetch(`${both.url}/install/android.json`);
    expect(await all.json()).toEqual({
      available: true,
      versionName: null,
      versionCode: null,
      sha256: sha256Of(FOSS),
      sizeBytes: FOSS.length,
      downloadPath: "/install/android/bokybot.apk",
      play: true,
      foss: true,
    });
    expect(all.headers.get("cache-control")).toBe("no-store");

    const only = await routesHub(apkDir({ foss: FOSS }));
    expect(
      await (await fetch(`${only.url}/install/android.json`)).json(),
    ).toEqual({
      available: true,
      versionName: null,
      versionCode: null,
      sha256: sha256Of(FOSS),
      sizeBytes: FOSS.length,
      downloadPath: "/install/android/bokybot.apk",
      play: false,
      foss: true,
    });

    const none = await routesHub(apkDir({}));
    expect(
      await (await fetch(`${none.url}/install/android.json`)).json(),
    ).toEqual({
      available: false,
      versionName: null,
      versionCode: null,
      sha256: null,
      sizeBytes: null,
      downloadPath: null,
      play: false,
      foss: false,
    });
  });
});

describe("the Android app and the Devices switch (AA-07a)", () => {
  test("Devices off does not block the phone app, while it still blocks the node installer", async () => {
    const dir = apkDir({ unified: UNIFIED });
    const nodeDir = mkdtempSync(join(tmpdir(), "boky-android-node-"));
    writeFileSync(join(nodeDir, "bokybot-node-linux-x64"), "fake node");
    const dataDir = mkdtempSync(join(tmpdir(), "boky-android-data-"));
    const logger = createLogger({ level: "error", sink: () => {} });
    const config = testConfig({
      dataDir,
      androidDir: dir,
      nodeDir,
      hubNode: false,
    });
    const assembled = await assembleHub(config, { logger });
    const server = await startHub(config, {
      logger,
      handler: assembled.handler,
      authenticator: assembled.authenticator,
      routes: assembled.routes,
    });
    cleanups.push(async () => {
      await server.stop();
      await assembled.close();
      rmSync(nodeDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    });

    // With Devices turned off, the phone app stays available while the node installer is refused.
    assembled.storage.hubSettings.set("devices", false);
    expect(
      (await fetch(`${server.url}/install/android/bokybot.apk`)).status,
    ).toBe(200);
    expect((await fetch(`${server.url}/install/android/play.apk`)).status).toBe(
      200,
    );
    expect((await fetch(`${server.url}/install/android.json`)).status).toBe(
      200,
    );
    expect(
      (await fetch(`${server.url}/install/bokybot-node-linux-x64`)).status,
    ).toBe(403);

    // Switched on, the node installer comes back; the phone app never left.
    assembled.storage.hubSettings.set("devices", true);
    expect(
      (await fetch(`${server.url}/install/bokybot-node-linux-x64`)).status,
    ).toBe(200);
    expect(
      (await fetch(`${server.url}/install/android/bokybot.apk`)).status,
    ).toBe(200);
  });

  test("empty bundled directory reports unavailable, and explicit BOKY_ANDROID_DIR overrides bundled APKs", async () => {
    const emptyBundled = apkDir({});
    const emptyHub = await routesHub(emptyBundled);
    expect(
      await (await fetch(`${emptyHub.url}/install/android.json`)).json(),
    ).toEqual({
      available: false,
      versionName: null,
      versionCode: null,
      sha256: null,
      sizeBytes: null,
      downloadPath: null,
      play: false,
      foss: false,
    });
    expect(
      (await fetch(`${emptyHub.url}/install/android/bokybot.apk`)).status,
    ).toBe(404);

    const bundled = apkDir({ play: "BUNDLED-PLAY" });
    const explicit = apkDir({ unified: "EXPLICIT-UNIFIED" });
    const resolved = resolveConfig({
      env: { BOKY_ANDROID_DIR: explicit },
      bundledAndroidDir: bundled,
    });
    const hub = await routesHub(resolved.config.androidDir);
    expect(
      await (await fetch(`${hub.url}/install/android.json`)).json(),
    ).toMatchObject({
      available: true,
      play: true,
      foss: true,
      downloadPath: "/install/android/bokybot.apk",
    });
    expect(
      await bytes(await fetch(`${hub.url}/install/android/bokybot.apk`)),
    ).toBe("EXPLICIT-UNIFIED");
  });

  test("extracts android:versionName and android:versionCode from APK manifest and rejects unsafe versions", async () => {
    const buildAxml = (
      versionName: string,
      versionCode: number | null = null,
      utf8 = true,
    ): Buffer => {
      const strs = ["versionName", "versionCode", "manifest", versionName];
      const strData: Buffer[] = [];
      const offsets: number[] = [];
      let cur = 0;
      for (const s of strs) {
        offsets.push(cur);
        if (utf8) {
          const encoded = Buffer.from(s, "utf8");
          const entry = Buffer.concat([
            Buffer.from([s.length, encoded.length]),
            encoded,
            Buffer.from([0]),
          ]);
          strData.push(entry);
          cur += entry.length;
        } else {
          const encoded = Buffer.from(s, "utf16le");
          const hdr = Buffer.alloc(2);
          hdr.writeUInt16LE(s.length, 0);
          const entry = Buffer.concat([hdr, encoded, Buffer.from([0, 0])]);
          strData.push(entry);
          cur += entry.length;
        }
      }
      const strBody = Buffer.concat(strData);
      const pad = (4 - (strBody.length % 4)) % 4;
      const strChunkSize = 28 + strs.length * 4 + strBody.length + pad;
      const strChunk = Buffer.alloc(strChunkSize);
      strChunk.writeUInt16LE(0x0001, 0);
      strChunk.writeUInt16LE(28, 2);
      strChunk.writeUInt32LE(strChunkSize, 4);
      strChunk.writeUInt32LE(strs.length, 8);
      strChunk.writeUInt32LE(utf8 ? 1 << 8 : 0, 16);
      strChunk.writeUInt32LE(28 + strs.length * 4, 20);
      for (let i = 0; i < offsets.length; i++) {
        strChunk.writeUInt32LE(offsets[i] ?? 0, 28 + i * 4);
      }
      strBody.copy(strChunk, 28 + strs.length * 4);

      const resChunk = Buffer.alloc(16);
      resChunk.writeUInt16LE(0x0180, 0);
      resChunk.writeUInt16LE(8, 2);
      resChunk.writeUInt32LE(16, 4);
      resChunk.writeUInt32LE(0x0101021c, 8); // versionName
      resChunk.writeUInt32LE(0x0101021b, 12); // versionCode

      const attrCount = versionCode !== null ? 2 : 1;
      const startSize = 36 + attrCount * 20;
      const startChunk = Buffer.alloc(startSize);
      startChunk.writeUInt16LE(0x0102, 0);
      startChunk.writeUInt16LE(16, 2);
      startChunk.writeUInt32LE(startSize, 4);
      startChunk.writeInt32LE(-1, 16); // ns
      startChunk.writeInt32LE(2, 20); // "manifest"
      startChunk.writeUInt16LE(20, 24); // attrStart
      startChunk.writeUInt16LE(20, 26); // attrSize
      startChunk.writeUInt16LE(attrCount, 28); // attrCount

      // Attribute 0: android:versionName
      startChunk.writeInt32LE(-1, 36); // ns
      startChunk.writeInt32LE(0, 40); // "versionName"
      startChunk.writeInt32LE(3, 44); // rawValue -> versionName
      startChunk.writeUInt16LE(8, 48); // typedValue size
      startChunk[51] = 0x03; // TYPE_STRING
      startChunk.writeInt32LE(3, 52);

      if (versionCode !== null) {
        const off = 56;
        startChunk.writeInt32LE(-1, off); // ns
        startChunk.writeInt32LE(1, off + 4); // "versionCode"
        startChunk.writeInt32LE(-1, off + 8); // rawValue
        startChunk.writeUInt16LE(8, off + 12); // typedValue size
        startChunk[off + 15] = 0x10; // TYPE_INT_DEC
        startChunk.writeInt32LE(versionCode, off + 16);
      }

      const body = Buffer.concat([strChunk, resChunk, startChunk]);
      const root = Buffer.alloc(8);
      root.writeUInt16LE(0x0003, 0);
      root.writeUInt16LE(8, 2);
      root.writeUInt32LE(8 + body.length, 4);
      return Buffer.concat([root, body]);
    };

    const buildZipApk = (manifest: Buffer): Buffer => {
      const name = Buffer.from("AndroidManifest.xml", "utf8");
      const comp = deflateRawSync(manifest);
      const local = Buffer.alloc(30 + name.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(8, 8);
      local.writeUInt32LE(comp.length, 18);
      local.writeUInt32LE(manifest.length, 22);
      local.writeUInt16LE(name.length, 26);
      name.copy(local, 30);

      const cdOffset = local.length + comp.length;
      const cd = Buffer.alloc(46 + name.length);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(8, 10);
      cd.writeUInt32LE(comp.length, 20);
      cd.writeUInt32LE(manifest.length, 24);
      cd.writeUInt16LE(name.length, 28);
      cd.writeUInt32LE(0, 42);
      name.copy(cd, 46);

      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(cdOffset, 16);

      return Buffer.concat([local, comp, cd, eocd]);
    };

    const dir = mkdtempSync(join(tmpdir(), "boky-android-ver-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const unifiedApk = buildZipApk(buildAxml("0.6.0", 7, true));
    writeFileSync(join(dir, UNIFIED_ANDROID_APK), unifiedApk);

    const hub = await routesHub(dir);
    const rUnified = await fetch(`${hub.url}/install/android/bokybot.apk`);
    expect(rUnified.status).toBe(200);
    expect(rUnified.headers.get("content-disposition")).toBe(
      'attachment; filename="bokybot-0.6.0.apk"',
    );
    const meta = await (await fetch(`${hub.url}/install/android.json`)).json();
    expect(meta).toEqual({
      available: true,
      versionName: "0.6.0",
      versionCode: 7,
      sha256: sha256Of(unifiedApk),
      sizeBytes: unifiedApk.length,
      downloadPath: "/install/android/bokybot.apk",
      play: true,
      foss: true,
    });

    // Legacy play APK UTF-16LE fallback when bokybot.apk is removed
    rmSync(join(dir, UNIFIED_ANDROID_APK));
    writeFileSync(
      join(dir, ANDROID_APPS.play),
      buildZipApk(buildAxml("0.3.0-rc1", 3, false)),
    );
    const rPlay = await fetch(`${hub.url}/install/android/play.apk`);
    expect(rPlay.status).toBe(200);
    expect(rPlay.headers.get("content-disposition")).toBe(
      'attachment; filename="bokybot-play-0.3.0-rc1.apk"',
    );
    const legacyMeta = await (
      await fetch(`${hub.url}/install/android.json`)
    ).json();
    expect(legacyMeta.versionName).toBe("0.3.0-rc1");
    expect(legacyMeta.versionCode).toBe(3);

    // Unsafe versionName + non-positive versionCode are rejected safely.
    writeFileSync(
      join(dir, ANDROID_APPS.foss),
      buildZipApk(buildAxml('0.4.0"; evil', 0, true)),
    );
    const rUnsafe = await fetch(`${hub.url}/install/android/foss.apk`);
    expect(rUnsafe.status).toBe(200);
    expect(rUnsafe.headers.get("content-disposition")).toBe(
      'attachment; filename="bokybot-foss.apk"',
    );
    const unsafeMeta = await (
      await fetch(`${hub.url}/install/android.json`)
    ).json();
    expect(unsafeMeta.versionName).toBeNull();
    expect(unsafeMeta.versionCode).toBeNull();
  });
});

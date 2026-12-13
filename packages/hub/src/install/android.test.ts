/**
 * AA-07a: the Hub hands out the Android app's two APKs, so a phone installs it from the Hub
 * itself. What matters here: only the two fixed names are ever files, the headers make a
 * browser download rather than render them, and the Devices switch (DF-65) does not hide the
 * phone app while it still hides the node installer.
 */
import { afterEach, describe, expect, test } from "bun:test";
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
import { assembleHub } from "../assemble.ts";
import { resolveConfig } from "../config/resolve.ts";
import { createLogger } from "../log.ts";
import { startHub } from "../server.ts";
import { rawGet, startTestHub, testConfig } from "../testing.ts";
import { ANDROID_APPS, androidRoutes } from "./android.ts";
import { installRoutes } from "./routes.ts";

const PLAY = "PK fake play apk";
const FOSS = "PK fake foss apk";
const APK_TYPE = "application/vnd.android.package-archive";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** A directory holding the builds the given flavours say, cleaned up after the test. */
function apkDir(files: Partial<Record<keyof typeof ANDROID_APPS, string>>) {
  const dir = mkdtempSync(join(tmpdir(), "boky-android-"));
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
      "/install/android/play.apk",
      "/install/android/foss.apk",
    ]) {
      const r = await fetch(`${hub.url}${path}`);
      expect(r.status).toBe(404);
      expect(await r.text()).toBe('{"error":"not_found"}');
    }
    // The json still answers: nothing exists, so Settings shows nothing.
    const list = await fetch(`${hub.url}/install/android.json`);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ play: false, foss: false });
  });

  test("a build that is a symlink is a 404 and never serves the file it points at", async () => {
    // Sol's AA-07a review: Bun.file followed the link and served an outside file.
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
    expect(await list.json()).toEqual({ play: false, foss: true });
  });

  test("each flavour comes with the download headers and exactly the file's bytes", async () => {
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
    // `outer/apk` holds the builds; `outer/hub.env` is what a traversal would be after.
    const outer = mkdtempSync(join(tmpdir(), "boky-android-outer-"));
    const dir = join(outer, "apk");
    mkdirSync(dir);
    writeFileSync(join(dir, ANDROID_APPS.play), PLAY);
    writeFileSync(join(dir, ANDROID_APPS.foss), FOSS);
    writeFileSync(join(outer, "hub.env"), "TOP-SECRET");
    cleanups.push(() => rmSync(outer, { recursive: true, force: true }));
    const hub = await routesHub(dir);
    for (const target of [
      "/install/android/x.apk",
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
    const hub = await routesHub(apkDir({ play: PLAY }));
    const r = await fetch(`${hub.url}/install/android/play.apk`, {
      method: "HEAD",
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe(APK_TYPE);
    expect(r.headers.get("content-length")).toBe(String(PLAY.length));
    expect(await r.text()).toBe("");
    const missing = await fetch(`${hub.url}/install/android/foss.apk`, {
      method: "HEAD",
    });
    expect(missing.status).toBe(404);
  });

  test("the json says which builds exist, and is never cached", async () => {
    const both = await routesHub(apkDir({ play: PLAY, foss: FOSS }));
    const all = await fetch(`${both.url}/install/android.json`);
    expect(await all.json()).toEqual({ play: true, foss: true });
    expect(all.headers.get("cache-control")).toBe("no-store");

    const only = await routesHub(apkDir({ foss: FOSS }));
    expect(
      await (await fetch(`${only.url}/install/android.json`)).json(),
    ).toEqual({ play: false, foss: true });

    const none = await routesHub(apkDir({}));
    expect(
      await (await fetch(`${none.url}/install/android.json`)).json(),
    ).toEqual({ play: false, foss: false });
  });
});

describe("the Android app and the Devices switch (AA-07a)", () => {
  test("Devices off does not block the phone app, while it still blocks the node installer", async () => {
    const dir = apkDir({ play: PLAY, foss: FOSS });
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
    expect((await fetch(`${server.url}/install/android/foss.apk`)).status).toBe(
      200,
    );
  });

  test("empty bundled directory reports unavailable, and explicit BOKY_ANDROID_DIR overrides bundled APKs", async () => {
    const emptyBundled = apkDir({});
    const emptyHub = await routesHub(emptyBundled);
    expect(
      await (await fetch(`${emptyHub.url}/install/android.json`)).json(),
    ).toEqual({ play: false, foss: false });
    expect(
      (await fetch(`${emptyHub.url}/install/android/play.apk`)).status,
    ).toBe(404);

    const bundled = apkDir({ play: "BUNDLED-PLAY" });
    const explicit = apkDir({ foss: "EXPLICIT-FOSS" });
    const resolved = resolveConfig({
      env: { BOKY_ANDROID_DIR: explicit },
      bundledAndroidDir: bundled,
    });
    const hub = await routesHub(resolved.config.androidDir);
    expect(
      await (await fetch(`${hub.url}/install/android.json`)).json(),
    ).toEqual({ play: false, foss: true });
    expect((await fetch(`${hub.url}/install/android/play.apk`)).status).toBe(
      404,
    );
    expect(
      await bytes(await fetch(`${hub.url}/install/android/foss.apk`)),
    ).toBe("EXPLICIT-FOSS");
  });

  test("extracts android:versionName from a real APK manifest for Content-Disposition and rejects unsafe version strings", async () => {
    const buildAxml = (versionName: string, utf8 = true): Buffer => {
      const strs = ["versionName", "manifest", versionName];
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

      const resChunk = Buffer.alloc(12);
      resChunk.writeUInt16LE(0x0180, 0);
      resChunk.writeUInt16LE(8, 2);
      resChunk.writeUInt32LE(12, 4);
      resChunk.writeUInt32LE(0x0101021c, 8);

      // Start element: <manifest android:versionName="...">
      const startChunk = Buffer.alloc(56);
      startChunk.writeUInt16LE(0x0102, 0);
      startChunk.writeUInt16LE(16, 2);
      startChunk.writeUInt32LE(56, 4);
      startChunk.writeInt32LE(-1, 16); // ns
      startChunk.writeInt32LE(1, 20); // "manifest"
      startChunk.writeUInt16LE(20, 24); // attrStart
      startChunk.writeUInt16LE(20, 26); // attrSize
      startChunk.writeUInt16LE(1, 28); // attrCount
      // Attribute 0 at offset 36
      startChunk.writeInt32LE(-1, 36); // ns
      startChunk.writeInt32LE(0, 40); // "versionName"
      startChunk.writeInt32LE(2, 44); // rawValue -> versionName
      startChunk.writeUInt16LE(8, 48); // typedValue size
      startChunk[51] = 0x03; // TYPE_STRING
      startChunk.writeInt32LE(2, 52);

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
    writeFileSync(
      join(dir, ANDROID_APPS.foss),
      buildZipApk(buildAxml("0.3.0", true)),
    );
    writeFileSync(
      join(dir, ANDROID_APPS.play),
      buildZipApk(buildAxml("0.3.0-rc1", false)),
    );

    const hub = await routesHub(dir);
    const rFoss = await fetch(`${hub.url}/install/android/foss.apk`);
    expect(rFoss.status).toBe(200);
    expect(rFoss.headers.get("content-disposition")).toBe(
      'attachment; filename="bokybot-foss-0.3.0.apk"',
    );
    const rPlay = await fetch(`${hub.url}/install/android/play.apk`);
    expect(rPlay.status).toBe(200);
    expect(rPlay.headers.get("content-disposition")).toBe(
      'attachment; filename="bokybot-play-0.3.0-rc1.apk"',
    );

    // Replacing the APK with an unsafe versionName falls back cleanly to unversioned filename.
    writeFileSync(
      join(dir, ANDROID_APPS.foss),
      buildZipApk(buildAxml('0.4.0"; evil', true)),
    );
    const rUnsafe = await fetch(`${hub.url}/install/android/foss.apk`);
    expect(rUnsafe.status).toBe(200);
    expect(rUnsafe.headers.get("content-disposition")).toBe(
      'attachment; filename="bokybot-foss.apk"',
    );
  });
});

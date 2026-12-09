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
});

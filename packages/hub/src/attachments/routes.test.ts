import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttachmentId,
  type DeviceId,
  LIMITS,
  newId,
  type UserId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { Hono } from "hono";
import type { NodeConnection } from "../connection.ts";
import type { HubEnv } from "../http.ts";
import { silentLogger } from "../log.ts";
import { openStorage, type Storage } from "../storage/index.ts";
import { type JpegNormalizer, structuralJpegNormalizer } from "./jpeg.ts";
import { createNativeJpegNormalizer } from "./jpeg-native.ts";
import { attachmentRoutes } from "./routes.ts";
import {
  type AttachmentStore,
  createAttachmentStore,
  type PendingCallCheck,
  UPLOAD_TTL_MS,
} from "./store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const TOKEN_A = "a".repeat(32);
const TOKEN_B = "b".repeat(32);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (size: number): Buffer =>
  Buffer.concat([PNG_MAGIC, Buffer.alloc(Math.max(0, size - 8), 7)]);
const live: PendingCallCheck = () => true;

function fakeConn(deviceId: DeviceId): NodeConnection {
  return { identity: { deviceId }, closed: false } as unknown as NodeConnection;
}

function open(options: { now?: () => number; jpeg?: JpegNormalizer } = {}): {
  dir: string;
  storage: Storage;
  store: AttachmentStore;
  owner: UserId;
  other: UserId;
} {
  const dir = mkdtempSync(join(tmpdir(), "boky-att-route-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const now = options.now ?? (() => 1_000);
  const storage = openStorage({ dir, now });
  cleanups.push(() => storage.close());
  const owner = newId("user");
  const other = newId("user");
  storage.users.create({
    id: owner,
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
  });
  storage.users.create({
    id: other,
    displayName: "Other",
    role: "member",
    createdAt: 1,
  });
  return {
    dir,
    storage,
    owner,
    other,
    store: createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now,
      jpeg: options.jpeg ?? structuralJpegNormalizer,
    }),
  };
}

function appFor(
  store: AttachmentStore,
  owner: UserId,
  other: UserId,
  options: { origins?: string[]; maxBytes?: number } = {},
) {
  const app = new Hono<HubEnv>();
  attachmentRoutes({
    attachments: store,
    sessionUser: (token) =>
      token === TOKEN_A ? owner : token === TOKEN_B ? other : null,
    logger: silentLogger,
    ...options,
  })(app);
  return app;
}

describe("GET /api/attachments/<id> (U-23)", () => {
  test("the owner's session gets the bytes, with the media type the Hub validated", async () => {
    const { store, owner, other } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    const bytes = png(13);
    const put = await store.put(
      conn,
      {
        callId,
        chunk: 0,
        data: bytes.toString("base64"),
        last: true,
        mediaType: "image/png",
        size: bytes.length,
      },
      live,
    );
    await store.claim(owner, conn.identity.deviceId, callId, [
      { id: put.id, mediaType: "image/png", size: bytes.length },
    ]);
    const app = appFor(store, owner, other);

    const res = await app.request(`/api/attachments/${put.id}`, {
      headers: { cookie: `boky_session=${TOKEN_A}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-length")).toBe(String(bytes.length));
    // Stated by the route itself, not only by the app-wide middleware (U-23 review 12).
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
  });

  test("no session is refused; another user's id and an unknown id answer alike", async () => {
    const { store, owner, other } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    const bytes = png(14);
    const put = await store.put(
      conn,
      {
        callId,
        chunk: 0,
        data: bytes.toString("base64"),
        last: true,
        mediaType: "image/png",
        size: bytes.length,
      },
      live,
    );
    await store.claim(owner, conn.identity.deviceId, callId, [
      { id: put.id, mediaType: "image/png", size: bytes.length },
    ]);
    const app = appFor(store, owner, other);

    const anon = await app.request(`/api/attachments/${put.id}`);
    expect(anon.status).toBe(401);
    // A refusal is never cached: signing back in must fix the image at once (review 11).
    expect(anon.headers.get("cache-control")).toBe("no-store");
    const crossUser = await app.request(`/api/attachments/${put.id}`, {
      headers: { cookie: `boky_session=${TOKEN_B}` },
    });
    expect(crossUser.status).toBe(404);
    expect(crossUser.headers.get("cache-control")).toBe("no-store");
    expect(
      (
        await app.request(`/api/attachments/${newId("attachment")}`, {
          headers: { cookie: `boky_session=${TOKEN_A}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request("/api/attachments/not-an-id", {
          headers: { cookie: `boky_session=${TOKEN_A}` },
        })
      ).status,
    ).toBe(404);
  });

  test("supports valid Bearer auth without cookies and never falls back to cookies on bad Bearer", async () => {
    const { store, owner, other } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    const bytes = png(15);
    const put = await store.put(
      conn,
      {
        callId,
        chunk: 0,
        data: bytes.toString("base64"),
        last: true,
        mediaType: "image/png",
        size: bytes.length,
      },
      live,
    );
    await store.claim(owner, conn.identity.deviceId, callId, [
      { id: put.id, mediaType: "image/png", size: bytes.length },
    ]);
    const app = appFor(store, owner, other);

    const ok = await app.request(`/api/attachments/${put.id}`, {
      headers: { authorization: `Bearer ${TOKEN_A}` },
    });
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer()).equals(bytes)).toBe(true);

    // Cross-user Bearer returns 404.
    const crossUser = await app.request(`/api/attachments/${put.id}`, {
      headers: { authorization: `Bearer ${TOKEN_B}` },
    });
    expect(crossUser.status).toBe(404);

    // Invalid or empty Bearer alongside a valid cookie must return 401 (no cookie fallback).
    for (const auth of ["Bearer bad-token", "Bearer", "Bearer   "]) {
      const bad = await app.request(`/api/attachments/${put.id}`, {
        headers: {
          authorization: auth,
          cookie: `boky_session=${TOKEN_A}`,
        },
      });
      expect(bad.status).toBe(401);
    }
  });

  test("metadata whose file is gone answers 404, not a broken body", async () => {
    const { store, owner, other } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    const bytes = png(12);
    const put = await store.put(
      conn,
      {
        callId,
        chunk: 0,
        data: bytes.toString("base64"),
        last: true,
        mediaType: "image/png",
        size: bytes.length,
      },
      live,
    );
    await store.claim(owner, conn.identity.deviceId, callId, [
      { id: put.id, mediaType: "image/png", size: bytes.length },
    ]);
    rmSync(store.fileFor(put.id));
    const app = appFor(store, owner, other);
    const res = await app.request(`/api/attachments/${put.id}`, {
      headers: { cookie: `boky_session=${TOKEN_A}` },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("POST /api/uploads (OB-47)", () => {
  const HOST = "http://localhost";
  const authed = (extra: Record<string, string> = {}) => ({
    cookie: `boky_session=${TOKEN_A}`,
    origin: HOST,
    ...extra,
  });
  const post = (
    app: ReturnType<typeof appFor>,
    bytes: BodyInit,
    options: {
      name?: string;
      headers?: Record<string, string>;
    } = {},
  ) =>
    app.request(
      `${HOST}/api/uploads?name=${encodeURIComponent(options.name ?? "file.txt")}`,
      {
        method: "POST",
        body: bytes,
        headers: authed(options.headers),
      },
    );

  test("no session is refused; a missing or another origin is refused alike", async () => {
    const { store, owner, other } = open();
    const app = appFor(store, owner, other);
    const anonymous = await app.request(`${HOST}/api/uploads?name=a.txt`, {
      method: "POST",
      body: "hello",
      headers: { origin: HOST },
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("cache-control")).toBe("no-store");

    const missing = await app.request(`${HOST}/api/uploads?name=a.txt`, {
      method: "POST",
      body: "hello",
      headers: { cookie: `boky_session=${TOKEN_A}` },
    });
    expect(missing.status).toBe(403);
    expect(await missing.json()).toEqual({ error: "origin" });

    const foreign = await app.request(`${HOST}/api/uploads?name=a.txt`, {
      method: "POST",
      body: "hello",
      headers: {
        cookie: `boky_session=${TOKEN_A}`,
        origin: "https://evil.example",
      },
    });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ error: "origin" });
  });

  test("an explicitly allowed origin is accepted for the session cookie", async () => {
    const { store, owner, other } = open();
    const app = appFor(store, owner, other, {
      origins: ["https://app.example"],
    });
    const res = await app.request(`${HOST}/api/uploads?name=a.txt`, {
      method: "POST",
      body: "hello",
      headers: {
        cookie: `boky_session=${TOKEN_A}`,
        origin: "https://app.example",
      },
    });
    expect(res.status).toBe(200);
  });

  test("the bytes decide the type, not the browser's content-type claim", async () => {
    const { store, owner, other } = open();
    const app = appFor(store, owner, other);
    const res = await post(app, new TextEncoder().encode("hello\nworld\n"), {
      name: "notes.txt",
      headers: { "content-type": "image/png" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      // OB-47: a text upload is a download, and its wire type is the plain one.
      mediaType: "application/octet-stream",
      name: "notes.txt",
    });
  });

  test("an uploaded SVG is text and is served as a download, never inline", async () => {
    const { store, owner, other } = open();
    const app = appFor(store, owner, other);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>';
    const res = await post(app, new TextEncoder().encode(svg), {
      name: "picture.svg",
      headers: { "content-type": "image/svg+xml" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; mediaType: string };
    expect(body.mediaType).toBe("application/octet-stream");

    const fetched = await app.request(`${HOST}/api/attachments/${body.id}`, {
      headers: { cookie: `boky_session=${TOKEN_A}` },
    });
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(fetched.headers.get("content-disposition")).toStartWith(
      "attachment;",
    );
    expect(fetched.headers.get("x-content-type-options")).toBe("nosniff");
    expect(fetched.headers.get("content-security-policy")).toContain("sandbox");
  });

  test("the name is sanitized and bounded, and never used as a path", async () => {
    const { store, owner, other, dir } = open();
    const app = appFor(store, owner, other);
    const res = await post(app, new TextEncoder().encode("hello"), {
      name: "../../escape\u0000\n.txt",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; name: string };
    expect(body.name).toBe("....escape.txt");
    expect(body.name).not.toContain("/");
    expect(body.name).not.toContain("\u0000");
    // The bytes are in the store's own attachments directory, not anywhere the name said.
    expect(existsSync(join(dir, "attachments", body.id))).toBe(true);
    expect(existsSync(join(dir, "escape.txt"))).toBe(false);
  });

  test("over the cap is 413 without reading past it", async () => {
    const { store, owner, other } = open();
    const app = appFor(store, owner, other, { maxBytes: 1_000 });
    // A declared length is refused before the body is read.
    const declared = await post(app, "x".repeat(1_001));
    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({ error: "too_large" });

    // A chunked body is cancelled at the cap: the producer is pulled ten times, not a
    // hundred, however long it claims to be.
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(100).fill(7));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await app.request(`${HOST}/api/uploads?name=big.txt`, {
      method: "POST",
      body: stream,
      headers: authed(),
    });
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(20);
    expect(cancelled).toBe(true);
  });

  test("an image is held to the 5 MiB image cap", async () => {
    const { store, owner, other } = open();
    const app = appFor(store, owner, other);
    const bytes = png(LIMITS.attachmentBytes + 1);
    const res = await post(app, new Uint8Array(bytes), { name: "huge.png" });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "too_large" });
  });

  test("an unclaimed upload lives 24 hours; a claimed one is kept", async () => {
    const clock = { now: 1_000 };
    const { store, owner, other } = open({ now: () => clock.now });
    const app = appFor(store, owner, other);
    const stale = await post(app, new TextEncoder().encode("stale"), {
      name: "stale.txt",
    });
    const kept = await post(app, new TextEncoder().encode("kept"), {
      name: "kept.txt",
    });
    const staleId = ((await stale.json()) as { id: string }).id;
    const keptId = ((await kept.json()) as { id: string }).id;
    expect(
      store.claimUploads(owner, [AttachmentId.parse(keptId)]),
    ).toHaveLength(1);

    clock.now += UPLOAD_TTL_MS + 1;
    expect(await store.evictUnclaimed()).toBe(1);
    expect(
      (
        await app.request(`${HOST}/api/attachments/${staleId}`, {
          headers: { cookie: `boky_session=${TOKEN_A}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`${HOST}/api/attachments/${keptId}`, {
          headers: { cookie: `boky_session=${TOKEN_A}` },
        })
      ).status,
    ).toBe(200);
  });

  test("the answer is an Attachment the chat can name, and another user's session never sees it", async () => {
    const { store, owner, other } = open();
    const app = appFor(store, owner, other);
    const res = await post(app, new TextEncoder().encode("hello"), {
      name: "notes.txt",
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      id: expect.stringMatching(/^att_/),
      mediaType: "application/octet-stream",
      size: 5,
      name: "notes.txt",
    });
    const otherGet = await app.request(
      `${HOST}/api/attachments/${String(body.id)}`,
      { headers: { cookie: `boky_session=${TOKEN_B}` } },
    );
    expect(otherGet.status).toBe(404);
  });

  test("valid Bearer upload succeeds without Origin or cookie, enforces isolation, and refuses bad Bearer even with valid cookie", async () => {
    const { store, owner, other } = open();
    const app = appFor(store, owner, other);

    const uploaded = await app.request(`${HOST}/api/uploads?name=native.txt`, {
      method: "POST",
      body: "native upload",
      headers: { authorization: `Bearer ${TOKEN_A}` },
    });
    expect(uploaded.status).toBe(200);
    const attachment = (await uploaded.json()) as { id: string };

    // Owner Bearer reads it; another user's Bearer gets 404.
    expect(
      (
        await app.request(`${HOST}/api/attachments/${attachment.id}`, {
          headers: { authorization: `Bearer ${TOKEN_A}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`${HOST}/api/attachments/${attachment.id}`, {
          headers: { authorization: `Bearer ${TOKEN_B}` },
        })
      ).status,
    ).toBe(404);

    // Invalid or empty Bearer alongside a valid cookie and Origin must fail closed with 401.
    for (const auth of ["Bearer bad-token", "Bearer", "Bearer   "]) {
      const bad = await app.request(`${HOST}/api/uploads?name=bad.txt`, {
        method: "POST",
        body: "nope",
        headers: {
          authorization: auth,
          cookie: `boky_session=${TOKEN_A}`,
          origin: HOST,
        },
      });
      expect(bad.status).toBe(401);
    }

    // Cookie-authenticated uploads still require same-origin Origin (403).
    const cookieMissingOrigin = await app.request(
      `${HOST}/api/uploads?name=cookie.txt`,
      {
        method: "POST",
        body: "nope",
        headers: { cookie: `boky_session=${TOKEN_A}` },
      },
    );
    expect(cookieMissingOrigin.status).toBe(403);
  });

  test("valid and NUL-padded JPEGs upload as image/jpeg, truncated JPEGs return 400 invalid, and >5 MiB truncated JPEGs still return 413 too_large", async () => {
    const { store, owner, other } = open();
    const app = appFor(store, owner, other);

    const validJpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0xff, 0xd9,
    ]);
    const okRes = await post(app, validJpeg, { name: "photo.jpg" });
    expect(okRes.status).toBe(200);
    expect((await okRes.json()) as { mediaType: string }).toMatchObject({
      mediaType: "image/jpeg",
    });

    const paddedJpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9, 0x00, 0x00,
    ]);
    const paddedRes = await post(app, paddedJpeg, { name: "padded.jpg" });
    expect(paddedRes.status).toBe(200);
    expect((await paddedRes.json()) as { mediaType: string }).toMatchObject({
      mediaType: "image/jpeg",
    });

    const truncatedJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x00]);
    const badRes = await post(app, truncatedJpeg, { name: "corrupt.jpg" });
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toEqual({ error: "invalid" });

    const hugeTruncatedJpeg = new Uint8Array(LIMITS.attachmentBytes + 1);
    hugeTruncatedJpeg.set([0xff, 0xd8, 0xff, 0xda], 0);
    const hugeRes = await post(app, hugeTruncatedJpeg, { name: "huge.jpg" });
    expect(hugeRes.status).toBe(413);
    expect(await hugeRes.json()).toEqual({ error: "too_large" });
  });

  test("POST /api/uploads returns 503 with Retry-After on jpeg busy, 400 on rejected, and 200 with repaired size on repaired", async () => {
    const sampleJpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0xff, 0xd9,
    ]);
    const repairedJpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0x33, 0x44, 0xff, 0xd9,
    ]);

    // 503 busy + Retry-After: 2
    const busyEnv = open({
      jpeg: {
        async normalize() {
          return { status: "busy", reason: "jpeg normalizer busy" };
        },
      },
    });
    const busyApp = appFor(busyEnv.store, busyEnv.owner, busyEnv.other);
    const busyRes = await post(busyApp, sampleJpeg, { name: "busy.jpg" });
    expect(busyRes.status).toBe(503);
    expect(busyRes.headers.get("retry-after")).toBe("2");
    expect(await busyRes.json()).toEqual({ error: "busy" });

    // 400 invalid on rejected
    const rejectEnv = open({
      jpeg: {
        async normalize() {
          return { status: "rejected", reason: "corrupt scan" };
        },
      },
    });
    const rejectApp = appFor(rejectEnv.store, rejectEnv.owner, rejectEnv.other);
    const rejectRes = await post(rejectApp, sampleJpeg, { name: "bad.jpg" });
    expect(rejectRes.status).toBe(400);
    expect(await rejectRes.json()).toEqual({ error: "invalid" });

    // 200 with repaired size on repaired
    const repairEnv = open({
      jpeg: {
        async normalize() {
          return {
            status: "repaired",
            bytes: repairedJpeg,
            method: "jpegtran",
          };
        },
      },
    });
    const repairApp = appFor(repairEnv.store, repairEnv.owner, repairEnv.other);
    const repairRes = await post(repairApp, sampleJpeg, { name: "edit.jpg" });
    expect(repairRes.status).toBe(200);
    expect(await repairRes.json()).toMatchObject({
      mediaType: "image/jpeg",
      size: repairedJpeg.byteLength,
    });

    // Subprocess timeout in native normalizer maps to 503 busy (NOT 400 invalid)
    const realJpeg = new Uint8Array(
      readFileSync(
        join(import.meta.dir, "__fixtures__", "sample-64x48-exif6.jpg"),
      ),
    );
    const timeoutEnv = open({
      jpeg: createNativeJpegNormalizer({
        binaries: {
          djpeg: "/usr/bin/djpeg",
          jpegtran: "/usr/bin/jpegtran",
          cjpeg: "/usr/bin/cjpeg",
        },
        runner: async () => ({
          exitCode: null,
          stdout: new Uint8Array(0),
          stderr: "",
          timedOut: true,
          stdoutOverflow: false,
        }),
      }),
    });
    const timeoutApp = appFor(
      timeoutEnv.store,
      timeoutEnv.owner,
      timeoutEnv.other,
    );
    const timeoutRes = await post(timeoutApp, realJpeg, {
      name: "timed-out.jpg",
    });
    expect(timeoutRes.status).toBe(503);
    expect(timeoutRes.headers.get("retry-after")).toBe("2");
    expect(await timeoutRes.json()).toEqual({ error: "busy" });
  });
});

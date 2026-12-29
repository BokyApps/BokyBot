import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Attachment,
  type AttachmentPutParams,
  type DeviceId,
  ErrorCode,
  LIMITS,
  MAX_ATTACHMENTS,
  newId,
  RpcError,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import type { NodeConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { openStorage, type Storage } from "../storage/index.ts";
import { type JpegNormalizer, structuralJpegNormalizer } from "./jpeg.ts";
import { createNativeJpegNormalizer } from "./jpeg-native.ts";
import {
  type AttachmentStore,
  attachmentMediaType,
  createAttachmentStore,
  hasValidJpegEoi,
  type PendingCallCheck,
  sanitizeUploadName,
  trimJpegTrailingMetadata,
  UPLOAD_TEXT_MAX_BYTES,
  UPLOAD_TTL_MS,
  uploadKind,
  uploadMediaType,
} from "./store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Bytes that pass the PNG magic check: the store reads the signature, never the pixels. */
const png = (size = 16): Buffer =>
  Buffer.concat([PNG_MAGIC, Buffer.alloc(Math.max(0, size - 8), 7)]);

/** Every call is live unless a test says otherwise. */
const live: PendingCallCheck = () => true;

/** A connection is only asked who it is and whether it is still up. */
function fakeConn(deviceId: DeviceId): NodeConnection {
  return { identity: { deviceId }, closed: false } as unknown as NodeConnection;
}

function open(
  options: {
    maxPerUser?: number;
    maxBytesPerUser?: number;
    jpeg?: JpegNormalizer;
  } = {},
): {
  dir: string;
  storage: Storage;
  store: AttachmentStore;
  user: UserId;
} {
  const dir = mkdtempSync(join(tmpdir(), "boky-att-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = openStorage({ dir, now: () => 1_000 });
  cleanups.push(() => storage.close());
  const user = newId("user");
  storage.users.create({
    id: user,
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
  });
  return {
    dir,
    storage,
    user,
    store: createAttachmentStore({
      dir,
      attachments: storage.attachments,
      now: () => 1_000,
      jpeg: options.jpeg ?? structuralJpegNormalizer,
      ...(options.maxPerUser !== undefined
        ? { maxPerUser: options.maxPerUser }
        : {}),
      ...(options.maxBytesPerUser !== undefined
        ? { maxBytesPerUser: options.maxBytesPerUser }
        : {}),
    }),
  };
}

/** A complete single-chunk upload, the shape most tests want. */
function first(
  callId: ToolCallId,
  bytes: Buffer,
  over: Partial<AttachmentPutParams> = {},
): AttachmentPutParams {
  return {
    callId,
    chunk: 0,
    data: bytes.toString("base64"),
    last: true,
    mediaType: "image/png",
    size: bytes.length,
    ...over,
  };
}

const ref = (id: string, size: number): Attachment => ({
  id: id as Attachment["id"],
  mediaType: "image/png",
  size,
});

describe("attachment store (U-23)", () => {
  test("a finished upload is stored and claimed by the run's user", async () => {
    const { store, user } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    const bytes = png();
    const put = await store.put(
      conn,
      first(callId, bytes, { name: "shot.png" }),
      live,
    );
    expect(put.id).toMatch(/^att_/);
    expect(put.received).toBe(bytes.length);

    // The name is the upload's; the reference only has to name the media type and the size.
    const claimed = await store.claim(user, conn.identity.deviceId, callId, [
      { id: put.id, mediaType: "image/png", size: bytes.length },
    ]);
    expect(claimed).toEqual([
      {
        id: put.id,
        mediaType: "image/png",
        size: bytes.length,
        name: "shot.png",
      },
    ]);
    expect(store.get(user, put.id)?.size).toBe(bytes.length);
    expect(readFileSync(store.fileFor(put.id)).equals(bytes)).toBe(true);
  });

  test("a claim for another device, another call, or a mismatched size is dropped", async () => {
    const { store, user } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    const bytes = png();
    const put = await store.put(conn, first(callId, bytes), live);
    const good = ref(put.id, bytes.length);

    expect(
      await store.claim(user, fixtures.ids.pc as DeviceId, callId, [good]),
    ).toEqual([]);
    expect(
      await store.claim(user, conn.identity.deviceId, newId("toolCall"), [
        good,
      ]),
    ).toEqual([]);
    expect(
      await store.claim(user, conn.identity.deviceId, callId, [
        { ...good, size: bytes.length + 1 },
      ]),
    ).toEqual([]);
    // A dropped reference must not consume the upload: the honest claim still works.
    expect(
      await store.claim(user, conn.identity.deviceId, callId, [good]),
    ).toHaveLength(1);
  });

  test("an upload whose declared media type doesn't match its bytes is dropped (U-23 review 7)", async () => {
    const { store, user } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    // A script or an SVG labelled `image/png`: the wire label is only a claim.
    const bytes = Buffer.from("<svg onload=alert(1)>");
    const put = await store.put(conn, first(callId, bytes), live);
    const claimed = await store.claim(user, conn.identity.deviceId, callId, [
      ref(put.id, bytes.length),
    ]);
    expect(claimed).toEqual([]);
    expect(store.get(user, put.id)).toBeNull();
    expect(existsSync(store.fileFor(put.id))).toBe(false);
  });

  test("an id is claimed once: a second claim gets nothing", async () => {
    const { store, user } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    const bytes = png(10);
    const put = await store.put(conn, first(callId, bytes), live);
    const good = ref(put.id, bytes.length);
    expect(
      await store.claim(user, conn.identity.deviceId, callId, [good]),
    ).toHaveLength(1);
    expect(
      await store.claim(user, conn.identity.deviceId, callId, [good]),
    ).toEqual([]);
  });

  test("an upload whose bytes do not add up to the declared size leaves nothing", async () => {
    const { store, user } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    const head = await store.put(
      conn,
      {
        ...first(callId, png(16), { size: 16, last: false }),
      },
      live,
    );
    await expect(
      store.put(
        conn,
        {
          callId,
          chunk: 1,
          id: head.id,
          data: Buffer.from("de").toString("base64"),
          last: true,
        },
        live,
      ),
    ).rejects.toThrow();
    expect(store.get(user, head.id)).toBeNull();
  });

  test("chunks must arrive in order and name an id the Hub issued", async () => {
    const { store } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    await store.put(
      conn,
      { ...first(callId, png(16), { size: 16, last: false }) },
      live,
    );
    await expect(
      store.put(
        conn,
        {
          callId,
          chunk: 2,
          id: newId("attachment"),
          data: Buffer.from("f").toString("base64"),
          last: true,
        },
        live,
      ),
    ).rejects.toThrow();
  });

  test("a media type off the allowlist, or over the size cap, is refused", async () => {
    const { store } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    await expect(
      store.put(
        conn,
        first(newId("toolCall"), png(), {
          mediaType: "image/svg+xml" as never,
        }),
        live,
      ),
    ).rejects.toThrow();
    await expect(
      store.put(
        conn,
        first(newId("toolCall"), png(), {
          size: LIMITS.attachmentBytes + 1,
          last: false,
        }),
        live,
      ),
    ).rejects.toThrow();
  });

  test("a chunk for a call the Hub is not running is refused (U-23 review 4)", async () => {
    const { store, user } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    // The router's pending map is the gate: a call that never ran can't be parked on.
    const nowhere: PendingCallCheck = (deviceId, id) =>
      !(deviceId === conn.identity.deviceId && id === callId);
    await expect(
      store.put(conn, first(callId, png()), nowhere),
    ).rejects.toBeInstanceOf(RpcError);
    expect(
      store.claim(user, conn.identity.deviceId, callId, []),
    ).resolves.toEqual([]);
  });

  test("at most MAX_ATTACHMENTS uploads are staged for one call (U-23 review 4)", async () => {
    const { store } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    for (let i = 0; i < MAX_ATTACHMENTS; i++) {
      await store.put(conn, first(callId, png(9 + i)), live);
    }
    await expect(
      store.put(conn, first(callId, png(32)), live),
    ).rejects.toBeInstanceOf(RpcError);
  });

  test("a finished call's staged uploads are dropped, so they can never be claimed (U-23 review 4)", async () => {
    const { store, user } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    const bytes = png();
    const put = await store.put(conn, first(callId, bytes), live);
    store.dropCall(callId);
    expect(
      await store.claim(user, conn.identity.deviceId, callId, [
        ref(put.id, bytes.length),
      ]),
    ).toEqual([]);
  });

  test("a gone node's unfinished uploads are dropped", async () => {
    const { store, user } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    const bytes = png();
    const put = await store.put(conn, first(callId, bytes), live);
    store.dropConnection(conn);
    expect(
      await store.claim(user, conn.identity.deviceId, callId, [
        ref(put.id, bytes.length),
      ]),
    ).toEqual([]);
  });

  test("at the per-user cap the oldest image and its file are evicted, so the newest stores (U-23 review 2)", async () => {
    const { store, user } = open({ maxPerUser: 1 });
    const conn = fakeConn(fixtures.ids.vm as DeviceId);

    const firstCall = newId("toolCall");
    const oldest = await store.put(conn, first(firstCall, png(10)), live);
    await store.claim(user, conn.identity.deviceId, firstCall, [
      ref(oldest.id, png(10).length),
    ]);
    expect(existsSync(store.fileFor(oldest.id))).toBe(true);

    const secondCall = newId("toolCall");
    const newest = await store.put(conn, first(secondCall, png(20)), live);
    const claimed = await store.claim(
      user,
      conn.identity.deviceId,
      secondCall,
      [ref(newest.id, png(20).length)],
    );
    // The newest is kept; the oldest row and file are gone, so the cap never wedges.
    expect(claimed).toHaveLength(1);
    expect(store.get(user, newest.id)).not.toBeNull();
    expect(store.get(user, oldest.id)).toBeNull();
    expect(existsSync(store.fileFor(oldest.id))).toBe(false);
    expect(existsSync(store.fileFor(newest.id))).toBe(true);
  });

  test("two claims finishing at once still keep the per-user cap (U-23 review 2)", async () => {
    const { store, storage, user } = open({ maxPerUser: 1 });
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const firstCall = newId("toolCall");
    const secondCall = newId("toolCall");
    const oldest = await store.put(conn, first(firstCall, png(10)), live);
    const newest = await store.put(conn, first(secondCall, png(20)), live);
    const one = png(10).length;
    const two = png(20).length;
    // Both claims run concurrently: the eviction and the insert must not interleave across an
    // await, or the user ends up one over the cap.
    await Promise.all([
      store.claim(user, conn.identity.deviceId, firstCall, [
        ref(oldest.id, one),
      ]),
      store.claim(user, conn.identity.deviceId, secondCall, [
        ref(newest.id, two),
      ]),
    ]);
    expect(storage.attachments.count(user)).toBe(1);
  });

  test("remove deletes one stored image's row and file", async () => {
    const { store, user } = open();
    const conn = fakeConn(fixtures.ids.vm as DeviceId);
    const callId = newId("toolCall");
    const bytes = png();
    const put = await store.put(conn, first(callId, bytes), live);
    await store.claim(user, conn.identity.deviceId, callId, [
      ref(put.id, bytes.length),
    ]);
    expect(await store.remove(user, put.id)).toBe(true);
    expect(store.get(user, put.id)).toBeNull();
    expect(existsSync(store.fileFor(put.id))).toBe(false);
  });
});

describe("OB-31: files a bot sends", () => {
  const stream = (text: string) =>
    new Response(text).body as ReadableStream<Uint8Array>;
  const send = (store: AttachmentStore, userId: UserId, text: string) =>
    store.saveFile(userId, newId("toolCall"), {
      source: stream(text),
      size: text.length,
      name: "f.txt",
      maxBytes: 1000,
    });

  test("past the byte budget the oldest go first, until the new file fits", async () => {
    const { store, storage, user: owner } = open({ maxBytesPerUser: 25 });
    const a = await send(store, owner, "a".repeat(10));
    const b = await send(store, owner, "b".repeat(10));
    const c = await send(store, owner, "c".repeat(10));
    expect(store.get(owner, a.id)).toBeNull();
    expect(store.get(owner, b.id)).not.toBeNull();
    expect(store.get(owner, c.id)).not.toBeNull();
    expect(storage.attachments.bytes(owner)).toBe(20);
    expect(existsSync(store.fileFor(a.id))).toBe(false);
  });

  test("a file that isn't the size it said, or is over the limit, stores nothing", async () => {
    const { store, storage, user: owner } = open();
    await expect(
      store.saveFile(owner, newId("toolCall"), {
        source: stream("longer than said"),
        size: 4,
        name: "f",
        maxBytes: 1000,
      }),
    ).rejects.toThrow("changed while it was being sent");
    await expect(
      store.saveFile(owner, newId("toolCall"), {
        source: stream("ab"),
        size: 4,
        name: "f",
        maxBytes: 1000,
      }),
    ).rejects.toThrow("changed while it was being sent");
    await expect(
      store.saveFile(owner, newId("toolCall"), {
        source: stream("x".repeat(20)),
        size: 20,
        name: "f",
        maxBytes: 10,
      }),
    ).rejects.toThrow("too large");
    expect(storage.attachments.count(owner)).toBe(0);
  });

  test("its type comes from its bytes: a PDF, a zip, and HTML as a plain file", async () => {
    const { store, user: owner } = open();
    expect((await send(store, owner, "%PDF-1.7 ...")).mediaType).toBe(
      "application/pdf",
    );
    expect((await send(store, owner, "PK\x03\x04rest")).mediaType).toBe(
      "application/zip",
    );
    expect((await send(store, owner, "<html><script>")).mediaType).toBe(
      "application/octet-stream",
    );
  });
});

describe("OB-47: a person's uploads", () => {
  function uploadStore(clock: { now: number }, jpeg?: JpegNormalizer) {
    const dir = mkdtempSync(join(tmpdir(), "boky-upload-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const storage = openStorage({ dir, now: () => clock.now });
    cleanups.push(() => storage.close());
    const user = newId("user");
    const other = newId("user");
    for (const [id, role] of [
      [user, "owner"],
      [other, "member"],
    ] as const)
      storage.users.create({
        id,
        displayName: id,
        role,
        createdAt: 1,
      });
    return {
      dir,
      storage,
      user,
      other,
      store: createAttachmentStore({
        dir,
        attachments: storage.attachments,
        logger: silentLogger,
        now: () => clock.now,
        jpeg: jpeg ?? structuralJpegNormalizer,
      }),
    };
  }

  test("the bytes decide the type, and text is a plain download on the wire", () => {
    // OB-47 fix round: text and JSON keep an internal kind but are `application/octet-stream`
    // on the wire, so a deployed client never meets a media type it cannot parse.
    expect(uploadKind(Buffer.from("hello\nworld\n"))).toBe("text/plain");
    expect(uploadKind(Buffer.from('{"a":1}'))).toBe("application/json");
    expect(uploadKind(Buffer.from("[1,2]"))).toBe("application/json");
    expect(uploadMediaType(Buffer.from("hello\nworld\n"))).toBe(
      "application/octet-stream",
    );
    expect(uploadMediaType(Buffer.from('{"a":1}'))).toBe(
      "application/octet-stream",
    );
    expect(uploadMediaType(png())).toBe("image/png");
    expect(uploadMediaType(Buffer.from("%PDF-1.7"))).toBe("application/pdf");
    // OB-47: an SVG is text, never an image, whatever its bytes look like.
    expect(
      uploadKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
    ).toBe("text/plain");
    // A NUL means it is not text: it is a plain file.
    expect(uploadKind(Buffer.from([0x68, 0x00, 0x69]))).toBe(
      "application/octet-stream",
    );
  });

  test("a name loses controls and separators, is bounded, and never becomes a path", () => {
    expect(sanitizeUploadName("image-1.png")).toBe("image-1.png");
    expect(sanitizeUploadName("../../etc/passwd")).toBe("....etcpasswd");
    expect(sanitizeUploadName("a\u0000b\u001bc")).toBe("abc");
    expect(sanitizeUploadName("")).toBe("file");
    expect(sanitizeUploadName(".")).toBe("file");
    expect(sanitizeUploadName("..")).toBe("file");
    expect(sanitizeUploadName("x".repeat(200)).length).toBe(128);
    // A name of astral characters is cut by UTF-16 units, never through a surrogate pair.
    const emoji = sanitizeUploadName("😀".repeat(100));
    expect(emoji.length).toBeLessThanOrEqual(128);
    expect(/[\uD800-\uDBFF]$/.test(emoji)).toBe(false);
  });

  test("an upload waits unclaimed, and one message claims it exactly once", async () => {
    const clock = { now: 1_000 };
    const { store, user, other } = uploadStore(clock);
    const bytes = Buffer.from("notes for the bot");
    const saved = await store.saveUpload(user, {
      bytes,
      name: "notes.txt",
    });
    expect(saved).toMatchObject({
      mediaType: "application/octet-stream",
      size: bytes.length,
      name: "notes.txt",
    });
    expect(store.get(user, saved.id)?.claimedAt).toBeNull();
    expect((await store.read(user, saved.id))?.bytes).toEqual(
      new Uint8Array(bytes),
    );

    // Another user can neither see nor claim it.
    expect(store.get(other, saved.id)).toBeNull();
    expect(store.claimUploads(other, [saved.id])).toBeNull();
    expect(store.get(user, saved.id)?.claimedAt).toBeNull();

    expect(store.claimUploads(user, [saved.id])).toEqual([saved]);
    expect(store.get(user, saved.id)?.claimedAt).toBe(clock.now);
    // A second claim of the same id fails, and it is not taken away again.
    expect(store.claimUploads(user, [saved.id])).toBeNull();
    expect(store.get(user, saved.id)?.claimedAt).toBe(clock.now);
  });

  test("a claim of several ids takes all or nothing", async () => {
    const clock = { now: 1_000 };
    const { store, user } = uploadStore(clock);
    const first = await store.saveUpload(user, {
      bytes: Buffer.from("one"),
      name: "one.txt",
    });
    const second = await store.saveUpload(user, {
      bytes: Buffer.from("two"),
      name: "two.txt",
    });
    expect(
      store.claimUploads(user, [first.id, newId("attachment")]),
    ).toBeNull();
    expect(store.get(user, first.id)?.claimedAt).toBeNull();
    expect(store.get(user, second.id)?.claimedAt).toBeNull();
    expect(store.claimUploads(user, [first.id, second.id])).toHaveLength(2);
  });

  test("unclaimed uploads older than a day are evicted; claimed ones stay", async () => {
    const clock = { now: 1_000 };
    const { store, user } = uploadStore(clock);
    const stale = await store.saveUpload(user, {
      bytes: Buffer.from("stale"),
      name: "stale.txt",
    });
    const claimed = await store.saveUpload(user, {
      bytes: Buffer.from("claimed"),
      name: "claimed.txt",
    });
    expect(store.claimUploads(user, [claimed.id])).toHaveLength(1);

    clock.now += UPLOAD_TTL_MS;
    // Exactly 24 h old is not "older than 24 h"; one more millisecond is.
    expect(await store.evictUnclaimed()).toBe(0);
    clock.now += 1;
    expect(await store.evictUnclaimed()).toBe(1);
    expect(store.get(user, stale.id)).toBeNull();
    expect(existsSync(store.fileFor(stale.id))).toBe(false);
    expect(store.get(user, claimed.id)).not.toBeNull();
  });

  test("an image over the 5 MiB image cap, or text over the upload cap, stores nothing", async () => {
    const clock = { now: 1_000 };
    const { store, user, storage } = uploadStore(clock);
    await expect(
      store.saveUpload(user, {
        bytes: png(LIMITS.attachmentBytes + 1),
        name: "big.png",
      }),
    ).rejects.toThrow("image is too large");
    await expect(
      store.saveUpload(user, {
        bytes: Buffer.from("x".repeat(100)),
        name: "big.txt",
        maxBytes: 50,
      }),
    ).rejects.toThrow("too large");
    expect(storage.attachments.count(user)).toBe(0);
  });

  test("a text file has a 100 KB inline limit and an empty upload is refused", async () => {
    const clock = { now: 1_000 };
    const { store, user } = uploadStore(clock);
    expect(UPLOAD_TEXT_MAX_BYTES).toBe(100 * 1024);
    await expect(
      store.saveUpload(user, { bytes: new Uint8Array(0), name: "empty.txt" }),
    ).rejects.toThrow("too large");
  });

  test("ISO-BMFF HEIC/HEIF/AVIF image brands are not misclassified as video/mp4", () => {
    const ftyp = (brand: string) =>
      Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`)]);

    for (const brand of ["isom", "mp42", "qt  ", "vide"]) {
      expect(attachmentMediaType(ftyp(brand))).toBe("video/mp4");
      expect(uploadMediaType(ftyp(brand))).toBe("video/mp4");
    }

    for (const brand of ["heic", "heix", "mif1", "msf1", "avif", "avis"]) {
      expect(attachmentMediaType(ftyp(brand))).toBeUndefined();
      expect(uploadMediaType(ftyp(brand))).toBe("application/octet-stream");
    }

    // Truncated ftyp box (< 12 bytes) fails closed instead of sniffing as video/mp4.
    expect(attachmentMediaType(Buffer.from("0000ftyp"))).toBeUndefined();
  });

  test("validates JPEG EOI on full buffers in saveUpload and claim while preserving 64-byte head sniffing in saveFile", async () => {
    const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0xff, 0xd9]);
    const paddedJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9, 0x00, 0x00,
    ]);
    const truncatedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x00]);
    const tooShortJpeg = Buffer.from([0xff, 0xd8, 0xff]);

    expect(hasValidJpegEoi(validJpeg)).toBe(true);
    expect(hasValidJpegEoi(paddedJpeg)).toBe(true);
    expect(hasValidJpegEoi(truncatedJpeg)).toBe(false);
    expect(hasValidJpegEoi(tooShortJpeg)).toBe(false);

    const clock = { now: 1_000 };
    const { store, user } = uploadStore(clock);

    // Valid JPEG and NUL-padded JPEG succeed in saveUpload.
    const savedValid = await store.saveUpload(user, {
      bytes: validJpeg,
      name: "valid.jpg",
    });
    expect(savedValid.mediaType).toBe("image/jpeg");

    const savedPadded = await store.saveUpload(user, {
      bytes: paddedJpeg,
      name: "padded.jpg",
    });
    expect(savedPadded.mediaType).toBe("image/jpeg");

    // Truncated JPEG is rejected by saveUpload with InvalidParams.
    await expect(
      store.saveUpload(user, { bytes: truncatedJpeg, name: "truncated.jpg" }),
    ).rejects.toThrow("incomplete or corrupted");

    // Oversized truncated JPEG (> 5 MiB) still fails with "too large" first.
    const hugeTruncated = Buffer.alloc(LIMITS.attachmentBytes + 1);
    hugeTruncated.set([0xff, 0xd8, 0xff, 0xda], 0);
    await expect(
      store.saveUpload(user, { bytes: hugeTruncated, name: "huge.jpg" }),
    ).rejects.toThrow("image is too large");

    // Node put + claim drops truncated JPEGs while keeping valid JPEGs.
    const conn = fakeConn(newId("device"));
    const callOk = newId("toolCall");
    const putOk = await store.put(
      conn,
      first(callOk, validJpeg, { mediaType: "image/jpeg" }),
      live,
    );
    expect(
      await store.claim(user, conn.identity.deviceId, callOk, [
        { id: putOk.id, mediaType: "image/jpeg", size: validJpeg.length },
      ]),
    ).toHaveLength(1);

    const callBad = newId("toolCall");
    const putBad = await store.put(
      conn,
      first(callBad, truncatedJpeg, { mediaType: "image/jpeg" }),
      live,
    );
    expect(
      await store.claim(user, conn.identity.deviceId, callBad, [
        { id: putBad.id, mediaType: "image/jpeg", size: truncatedJpeg.length },
      ]),
    ).toEqual([]);

    // saveFile sniffs only the 64-byte head prefix on a >64-byte valid JPEG -> still image/jpeg.
    const largeValidJpeg = Buffer.alloc(256, 0x11);
    largeValidJpeg.set([0xff, 0xd8, 0xff, 0xe0], 0);
    largeValidJpeg.set([0xff, 0xd9], largeValidJpeg.length - 2);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(largeValidJpeg);
        controller.close();
      },
    });
    const sent = await store.saveFile(user, newId("toolCall"), {
      name: "large.jpg",
      size: largeValidJpeg.length,
      maxBytes: LIMITS.fileBytes,
      source: stream,
    });
    expect(sent.mediaType).toBe("image/jpeg");
  });

  test("trimJpegTrailingMetadata trims post-EOI vendor trailers across baseline/progressive scans and rejects incomplete JPEGs", async () => {
    // Baseline JPEG: SOI + SOF0 + SOS(FF 00 stuffed literal + FF D0 RST0 + pixel bytes) + EOI + vendor trailer
    const baselineClean = Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01,
      0x01, 0x11, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f,
      0x00, 0xff, 0x00, 0xff, 0xd0, 0x12, 0x34, 0xff, 0xd9,
    ]);
    const trailer = Buffer.from("MotionPhotoXmpDataAndVendorTail1234", "ascii");
    const baselineWithTrailer = Buffer.concat([baselineClean, trailer]);

    expect(hasValidJpegEoi(baselineWithTrailer)).toBe(false);
    const trimmed = trimJpegTrailingMetadata(baselineWithTrailer);
    expect(trimmed).not.toBeNull();
    if (!trimmed) throw new Error("expected trimmed baseline JPEG");
    expect(Buffer.from(trimmed)).toEqual(baselineClean);

    // Progressive JPEG: SOI + SOF2 + SOS #1 + DHT + SOS #2 + EOI + trailer
    const progressiveClean = Buffer.from([
      0xff, 0xd8, 0xff, 0xc2, 0x00, 0x08, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01,
      0xff, 0xda, 0x00, 0x06, 0x01, 0x01, 0x00, 0x00, 0x11, 0x22, 0xff, 0xc4,
      0x00, 0x04, 0x00, 0x01, 0xff, 0xda, 0x00, 0x06, 0x01, 0x01, 0x00, 0x00,
      0x33, 0x44, 0xff, 0xd9,
    ]);
    const progressiveWithTrailer = Buffer.concat([progressiveClean, trailer]);
    const progressiveTrimmed = trimJpegTrailingMetadata(progressiveWithTrailer);
    expect(progressiveTrimmed).not.toBeNull();
    if (!progressiveTrimmed) {
      throw new Error("expected trimmed progressive JPEG");
    }
    expect(Buffer.from(progressiveTrimmed)).toEqual(progressiveClean);

    // Incomplete/fake JPEGs fail closed and return null.
    expect(
      trimJpegTrailingMetadata(
        Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x01, 0x02]),
      ),
    ).toBeNull();
    expect(
      trimJpegTrailingMetadata(
        Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x00]),
      ),
    ).toBeNull();
    expect(
      trimJpegTrailingMetadata(
        baselineClean.subarray(0, baselineClean.length - 2),
      ),
    ).toBeNull();

    // saveUpload trims vendor trailer and stores only the clean EOI-terminated image.
    const clock = { now: 2_000 };
    const { store, user } = uploadStore(clock);
    const saved = await store.saveUpload(user, {
      bytes: baselineWithTrailer,
      name: "Screenshot-edit.jpg",
    });
    expect(saved.mediaType).toBe("image/jpeg");
    expect(saved.size).toBe(baselineClean.length);
  });

  test("stores a client-repaired screenshot byte-for-byte, and still refuses one the client could not repair", async () => {
    // A Xiaomi-style cropped screenshot: complete scan, no FF D9, zero padding.
    const header = [
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01,
      0x01, 0x11, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f,
      0x00,
    ];
    const scan = [0xa1, 0xb2, 0xff, 0x00, 0xc3, 0xff, 0xd0, 0xd4];
    const missingEoi = Buffer.from([...header, ...scan, 0, 0, 0, 0]);
    // What the client uploads after `repairJpegLossless`: the same bytes plus FF D9.
    const repaired = Buffer.from([...header, ...scan, 0xff, 0xd9]);
    const clock = { now: 3_000 };
    const { store, user } = uploadStore(clock);

    const saved = await store.saveUpload(user, {
      bytes: repaired,
      name: "Screenshot_2026-12-16-15-37-14-992_dev.bokybot.app-edit.jpg",
    });
    expect(saved.mediaType).toBe("image/jpeg");
    expect(saved.size).toBe(repaired.length);
    expect(readFileSync(store.fileFor(saved.id)).equals(repaired)).toBe(true);

    // The Hub stays the fail-closed backstop: unrepaired bytes are refused, not stored.
    await expect(
      store.saveUpload(user, { bytes: missingEoi, name: "raw-edit.jpg" }),
    ).rejects.toThrow("incomplete or corrupted");
  });

  test("saveUpload and claim repair malformed JPEGs via normalizer, update stored row size, and propagate busy", async () => {
    const rawMalformed = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0xff, 0xd9,
    ]);
    const repairedBytes = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x01, 0x02, 0xff,
      0xd9,
    ]);
    let calls = 0;
    const repairingNormalizer: JpegNormalizer = {
      async normalize() {
        calls++;
        return { status: "repaired", bytes: repairedBytes, method: "jpegtran" };
      },
    };

    const clock = { now: 4_000 };
    const { store, user } = uploadStore(clock, repairingNormalizer);

    // saveUpload writes repaired bytes and stores the repaired size in the DB row.
    const uploaded = await store.saveUpload(user, {
      bytes: rawMalformed,
      name: "Screenshot-edit.jpg",
    });
    expect(uploaded.mediaType).toBe("image/jpeg");
    expect(uploaded.size).toBe(repairedBytes.byteLength);
    expect(
      readFileSync(store.fileFor(uploaded.id)).equals(
        Buffer.from(repairedBytes),
      ),
    ).toBe(true);
    expect(calls).toBe(1);

    // Fresh repaired upload seeded the readForModel cache as valid -> zero extra normalize calls!
    const loadedForModel = await store.readForModel(user, uploaded.id);
    expect(loadedForModel?.bytes).toEqual(repairedBytes);
    expect(calls).toBe(1);

    // Node put + claim also runs the normalizer and updates stored row size.
    const conn = fakeConn(newId("device"));
    const callId = newId("toolCall");
    const put = await store.put(
      conn,
      first(callId, rawMalformed, { mediaType: "image/jpeg" }),
      live,
    );
    const claimed = await store.claim(user, conn.identity.deviceId, callId, [
      { id: put.id, mediaType: "image/jpeg", size: rawMalformed.byteLength },
    ]);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.size).toBe(repairedBytes.byteLength);
    expect(
      readFileSync(store.fileFor(put.id)).equals(Buffer.from(repairedBytes)),
    ).toBe(true);

    // `busy` throws RpcError(ErrorCode.RateLimited).
    const busyStore = uploadStore(clock, {
      async normalize() {
        return { status: "busy", reason: "jpeg normalizer busy" };
      },
    });
    const busyErr = await busyStore.store
      .saveUpload(busyStore.user, { bytes: rawMalformed, name: "busy.jpg" })
      .catch((e: unknown) => e);
    expect(busyErr).toBeInstanceOf(RpcError);
    expect((busyErr as RpcError).code).toBe(ErrorCode.RateLimited);
  });

  test("readForModel repairs an already-stored malformed JPEG in history without mutating disk and caches the result", async () => {
    const storedMalformed = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x10, 0x20, 0xff, 0xd9,
    ]);
    const repairedBytes = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x10, 0x20, 0x30, 0x40, 0xff, 0xd9,
    ]);
    const clock = { now: 5_000 };
    // Simulate a legacy upload stored before native repair existed.
    const { dir, storage, user } = uploadStore(clock, structuralJpegNormalizer);
    const legacyStore = createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => clock.now,
      jpeg: structuralJpegNormalizer,
    });
    const saved = await legacyStore.saveUpload(user, {
      bytes: storedMalformed,
      name: "legacy-xiaomi-edit.jpg",
    });

    // Now open a fresh store with a repairing normalizer (simulating Hub restart/upgrade).
    let normalizeCalls = 0;
    const upgradedStore = createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => clock.now,
      jpeg: {
        async normalize(bytes) {
          normalizeCalls++;
          expect(Buffer.from(bytes).equals(storedMalformed)).toBe(true);
          return {
            status: "repaired",
            bytes: repairedBytes,
            method: "jpegtran",
          };
        },
      },
    });

    // First readForModel repairs in memory and caches the repaired bytes.
    const firstRead = await upgradedStore.readForModel(user, saved.id);
    expect(firstRead?.bytes).toEqual(repairedBytes);
    expect(normalizeCalls).toBe(1);

    // Disk bytes remain untouched (row.size still matches file on disk).
    expect(
      readFileSync(upgradedStore.fileFor(saved.id)).equals(storedMalformed),
    ).toBe(true);

    // Second readForModel hits the LRU cache -> zero additional normalizer calls!
    const secondRead = await upgradedStore.readForModel(user, saved.id);
    expect(secondRead?.bytes).toEqual(repairedBytes);
    expect(normalizeCalls).toBe(1);
  });

  test("subprocess timeout returns busy (503/RateLimited), preserves valid device claim, and readForModel omits raw bytes without caching", async () => {
    const validJpeg = new Uint8Array(
      readFileSync(
        join(import.meta.dir, "__fixtures__", "sample-64x48-exif6.jpg"),
      ),
    );
    const repairedBytes = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0xff, 0xd9,
    ]);
    const clock = { now: 6_000 };

    // Native normalizer whose subprocess times out on first calls, then succeeds.
    let shouldTimeout = true;
    let runnerCalls = 0;
    const nativeWithTimeout = createNativeJpegNormalizer({
      binaries: {
        djpeg: "/usr/bin/djpeg",
        jpegtran: "/usr/bin/jpegtran",
        cjpeg: "/usr/bin/cjpeg",
      },
      runner: async () => {
        runnerCalls++;
        if (shouldTimeout) {
          return {
            exitCode: null,
            stdout: new Uint8Array(0),
            stderr: "",
            timedOut: true,
            stdoutOverflow: false,
          };
        }
        return {
          exitCode: 0,
          stdout: new Uint8Array(0),
          stderr: "",
          timedOut: false,
          stdoutOverflow: false,
        };
      },
    });

    const { dir, storage, store, user } = uploadStore(clock, nativeWithTimeout);

    // 1. saveUpload under subprocess timeout throws RateLimited (HTTP 503), NOT InvalidParams (HTTP 400).
    const uploadErr = await store
      .saveUpload(user, { bytes: validJpeg, name: "under-load.jpg" })
      .catch((e: unknown) => e);
    expect(uploadErr).toBeInstanceOf(RpcError);
    expect((uploadErr as RpcError).code).toBe(ErrorCode.RateLimited);

    // 2. Device claim under subprocess timeout does NOT drop a structurally valid JPEG,
    //    and does NOT seed the readForModel cache.
    const conn = fakeConn(newId("device"));
    const callId = newId("toolCall");
    const put = await store.put(
      conn,
      first(callId, Buffer.from(validJpeg), { mediaType: "image/jpeg" }),
      live,
    );
    const claimed = await store.claim(user, conn.identity.deviceId, callId, [
      { id: put.id, mediaType: "image/jpeg", size: validJpeg.byteLength },
    ]);
    expect(claimed).toHaveLength(1);
    const callsAfterClaim = runnerCalls;

    // 3. First readForModel hits timeout -> returns { rejected: false, busy: true, bytes: undefined }
    //    WITHOUT forwarding raw unverified bytes and WITHOUT caching.
    const firstModelRead = await store.readForModel(user, put.id);
    expect(firstModelRead?.rejected).toBe(false);
    expect(firstModelRead?.busy).toBe(true);
    expect(firstModelRead?.bytes).toBeUndefined();
    expect(runnerCalls).toBeGreaterThan(callsAfterClaim);
    const callsAfterFirstRead = runnerCalls;

    // 4. Once load clears, second readForModel runs the normalizer again (was NOT cached!),
    //    succeeds, and THEN caches as valid.
    shouldTimeout = false;
    const secondModelRead = await store.readForModel(user, put.id);
    expect(secondModelRead?.rejected).toBeFalsy();
    expect(secondModelRead?.busy).toBeFalsy();
    expect(secondModelRead?.bytes).toEqual(validJpeg);
    expect(runnerCalls).toBe(callsAfterFirstRead + 1);

    // Third readForModel now hits the valid cache -> zero extra runner calls.
    const thirdModelRead = await store.readForModel(user, put.id);
    expect(thirdModelRead?.bytes).toEqual(validJpeg);
    expect(runnerCalls).toBe(callsAfterFirstRead + 1);

    // Also verify a malformed stored JPEG that hits busy on turn 1 omits raw bytes (never
    // sending corrupt bytes to the model) and is repaired cleanly on turn 2.
    let repairAttempt = 0;
    const retryStore = createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => clock.now,
      jpeg: {
        async normalize() {
          repairAttempt++;
          if (repairAttempt === 1) {
            return { status: "busy", reason: "jpeg decode timed out" };
          }
          return {
            status: "repaired",
            bytes: repairedBytes,
            method: "jpegtran",
          };
        },
      },
    });
    const busyRead = await retryStore.readForModel(user, put.id);
    expect(busyRead?.busy).toBe(true);
    expect(busyRead?.rejected).toBe(false);
    expect(busyRead?.bytes).toBeUndefined();
    expect(repairAttempt).toBe(1);
    const recoveredRead = await retryStore.readForModel(user, put.id);
    expect(recoveredRead?.busy).toBeFalsy();
    expect(recoveredRead?.bytes).toEqual(repairedBytes);
    expect(repairAttempt).toBe(2);
  });

  test("readForModel rejects unrepairable stored JPEG without returning raw corrupt bytes and caches the rejection", async () => {
    const corruptStored = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9,
    ]);
    const clock = { now: 7_000 };
    const { dir, storage, user } = uploadStore(clock, structuralJpegNormalizer);
    const legacyStore = createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => clock.now,
      jpeg: structuralJpegNormalizer,
    });
    const saved = await legacyStore.saveUpload(user, {
      bytes: corruptStored,
      name: "corrupt-history.jpg",
    });

    let normalizeCalls = 0;
    const strictStore = createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => clock.now,
      jpeg: {
        async normalize() {
          normalizeCalls++;
          return {
            status: "rejected",
            reason: "repaired image decoded blank or all-filler",
          };
        },
      },
    });

    const first = await strictStore.readForModel(user, saved.id);
    expect(first).not.toBeNull();
    expect(first?.rejected).toBe(true);
    expect(first?.bytes).toBeUndefined();
    if (first?.rejected) {
      expect(first.reason).toBe("repaired image decoded blank or all-filler");
    }
    expect(normalizeCalls).toBe(1);

    // Second readForModel hits the cached rejection -> zero extra normalizer calls, still no bytes!
    const second = await strictStore.readForModel(user, saved.id);
    expect(second?.rejected).toBe(true);
    expect(second?.bytes).toBeUndefined();
    expect(normalizeCalls).toBe(1);

    // Disk bytes remain untouched.
    expect(
      readFileSync(strictStore.fileFor(saved.id)).equals(corruptStored),
    ).toBe(true);
  });

  test("sniffs raw ADTS .aac uploads as audio/aac without breaking MP3 sync detection", () => {
    const adtsAac = new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc]);
    expect(attachmentMediaType(adtsAac)).toBe("audio/aac");
    expect(uploadMediaType(adtsAac, "voice.aac")).toBe("audio/aac");
  });
});

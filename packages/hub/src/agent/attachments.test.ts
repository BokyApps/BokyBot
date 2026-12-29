import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Attachment, newId } from "@bokybot/protocol";
import { structuralJpegNormalizer } from "../attachments/jpeg.ts";
import { createAttachmentStore } from "../attachments/store.ts";
import { MAX_TRANSCRIBE_BYTES } from "../capabilities/transcribe-limits.ts";
import { silentLogger } from "../log.ts";
import { NO_AUDIO_INPUT } from "../providers/audio.ts";
import { openStorage } from "../storage/index.ts";
import {
  AUDIO_ATTACHMENT_TYPES,
  attachmentSection,
  loadAttachments,
  resolveAudioAttachments,
} from "./attachments.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe("loadAttachments model-read JPEG defense-in-depth", () => {
  test("uses readForModel to repair an already-stored malformed JPEG in history and caches it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-agent-att-"));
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

    const malformedJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9,
    ]);
    const repairedJpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0x04, 0x05, 0xff, 0xd9,
    ]);

    // Store legacy malformed JPEG + a text file before upgrade.
    const legacyStore = createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => 1_000,
      jpeg: structuralJpegNormalizer,
    });
    const jpgMeta = await legacyStore.saveUpload(user, {
      bytes: malformedJpeg,
      name: "Screenshot-edit.jpg",
    });
    const txtMeta = await legacyStore.saveUpload(user, {
      bytes: new TextEncoder().encode("hello notes"),
      name: "notes.txt",
    });

    // Simulate upgraded Hub whose normalizer repairs malformed JPEGs.
    let normalizeCalls = 0;
    const upgradedStore = createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => 1_000,
      jpeg: {
        async normalize() {
          normalizeCalls++;
          return {
            status: "repaired",
            bytes: repairedJpeg,
            method: "jpegtran",
          };
        },
      },
    });

    const first = await loadAttachments(upgradedStore, user, [
      jpgMeta,
      txtMeta,
    ]);
    expect(first).toHaveLength(2);
    expect(first[0]?.kind).toBe("image");
    expect(first[0]?.bytes).toEqual(repairedJpeg);
    expect(first[1]?.kind).toBe("text");
    expect(first[1]?.text).toBe("hello notes");
    expect(normalizeCalls).toBe(1);

    // Second turn loading the same history attachment hits the in-memory LRU cache.
    const second = await loadAttachments(upgradedStore, user, [jpgMeta]);
    expect(second[0]?.bytes).toEqual(repairedJpeg);
    expect(normalizeCalls).toBe(1);

    // Disk file stays untouched (non-mutating in-memory repair).
    expect(
      readFileSync(upgradedStore.fileFor(jpgMeta.id)).equals(malformedJpeg),
    ).toBe(true);
  });

  test("falls back cleanly to store.read when readForModel is not implemented", async () => {
    const user = newId("user");
    const attId = newId("attachment");
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    let readCalls = 0;
    const minimalStore = {
      async read() {
        readCalls++;
        return {
          row: {
            id: attId,
            userId: user,
            callId: "upload",
            mediaType: "image/png" as const,
            size: pngBytes.byteLength,
            name: "shot.png",
            createdAt: 1,
            claimedAt: 1,
          },
          bytes: pngBytes,
        };
      },
    };
    const loaded = await loadAttachments(minimalStore, user, [
      {
        id: attId,
        mediaType: "image/png",
        size: pngBytes.byteLength,
        name: "shot.png",
      },
    ]);
    expect(readCalls).toBe(1);
    expect(loaded[0]?.kind).toBe("image");
    expect(loaded[0]?.bytes).toEqual(pngBytes);
  });

  test("blocks unrepairable/rejected JPEGs from reaching any runtime while keeping valid and Xiaomi-repaired JPEGs intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-agent-att-reject-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const storage = openStorage({ dir, now: () => 2_000 });
    cleanups.push(() => storage.close());
    const user = newId("user");
    storage.users.create({
      id: user,
      displayName: "Owner",
      role: "owner",
      createdAt: 1,
    });

    const validJpeg = new Uint8Array(
      readFileSync(
        join(
          import.meta.dir,
          "../attachments/__fixtures__/sample-64x48-exif6.jpg",
        ),
      ),
    );
    const xiaomiTruncatedWithEoi = Buffer.concat([
      Buffer.from(validJpeg.subarray(0, validJpeg.byteLength - 120)),
      Buffer.from([0xff, 0xd9]),
    ]);
    const corruptUnrepairable = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9,
    ]);

    const legacyStore = createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => 2_000,
      jpeg: structuralJpegNormalizer,
    });
    const validMeta = await legacyStore.saveUpload(user, {
      bytes: validJpeg,
      name: "clean.jpg",
    });
    const xiaomiMeta = await legacyStore.saveUpload(user, {
      bytes: xiaomiTruncatedWithEoi,
      name: "Screenshot-edit.jpg",
    });
    const corruptMeta = await legacyStore.saveUpload(user, {
      bytes: corruptUnrepairable,
      name: "broken.jpg",
    });

    let corruptChecks = 0;
    const upgradedStore = createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => 2_000,
      jpeg: {
        async normalize(bytes) {
          if (Buffer.from(bytes).equals(Buffer.from(validJpeg))) {
            return { status: "valid", bytes };
          }
          if (Buffer.from(bytes).equals(xiaomiTruncatedWithEoi)) {
            return {
              status: "repaired",
              bytes: validJpeg,
              method: "jpegtran",
            };
          }
          corruptChecks++;
          return {
            status: "rejected",
            reason: "jpeg could not be decoded",
          };
        },
      },
    });

    const loaded = await loadAttachments(upgradedStore, user, [
      validMeta,
      xiaomiMeta,
      corruptMeta,
    ]);
    expect(loaded).toHaveLength(3);

    // Valid JPEG passes through cleanly.
    expect(loaded[0]?.kind).toBe("image");
    expect(loaded[0]?.bytes).toEqual(validJpeg);
    expect(loaded[0]?.unreadableReason).toBeUndefined();

    // Xiaomi truncated-EOI JPEG is repaired and passes through cleanly.
    expect(loaded[1]?.kind).toBe("image");
    expect(loaded[1]?.bytes).toEqual(validJpeg);
    expect(loaded[1]?.unreadableReason).toBeUndefined();

    // Unrepairable JPEG has NO bytes (so Claude/Codex/ACP/Antigravity/API brains never send it)
    // and records a structured unreadableReason.
    expect(loaded[2]?.kind).toBe("image");
    expect(loaded[2]?.bytes).toBeUndefined();
    expect(loaded[2]?.unreadableReason).toBe("jpeg could not be decoded");

    // Verify full and history prompt sections emit a clear note for the blocked image
    // while keeping standard labels for valid and repaired images.
    const fullSection = attachmentSection(loaded, { full: true });
    expect(fullSection).toContain('Attached image "clean.jpg":');
    expect(fullSection).toContain('Attached image "Screenshot-edit.jpg":');
    expect(fullSection).toContain(
      '[An attached image "broken.jpg" could not be decoded because the file appears malformed or corrupted. Let the user know so they can re-save or re-send it as PNG.]',
    );
    expect(fullSection).not.toContain('Attached image "broken.jpg":');

    const historySection = attachmentSection(loaded, { full: false });
    expect(historySection).toContain('Attached image "clean.jpg".');
    expect(historySection).toContain('Attached image "Screenshot-edit.jpg".');
    expect(historySection).toContain(
      'Attached image "broken.jpg" (could not be decoded; file appears malformed or corrupted).',
    );

    // Subsequent replay hits cached rejection -> zero extra normalizer calls, still blocked.
    const replay = await loadAttachments(upgradedStore, user, [corruptMeta]);
    expect(replay[0]?.bytes).toBeUndefined();
    expect(replay[0]?.unreadableReason).toBe("jpeg could not be decoded");
    expect(corruptChecks).toBe(1);
  });

  test("omits raw JPEG bytes and emits a clean temporarily unavailable note when readForModel returns busy, then retries on the next turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-agent-att-busy-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const storage = openStorage({ dir, now: () => 3_000 });
    cleanups.push(() => storage.close());
    const user = newId("user");
    storage.users.create({
      id: user,
      displayName: "Owner",
      role: "owner",
      createdAt: 1,
    });

    const malformedJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9,
    ]);
    const repairedJpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x09, 0x08, 0x07, 0xff, 0xd9,
    ]);
    const legacyStore = createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => 3_000,
      jpeg: structuralJpegNormalizer,
    });
    const jpgMeta = await legacyStore.saveUpload(user, {
      bytes: malformedJpeg,
      name: "busy-photo.jpg",
    });

    let attempt = 0;
    const busyThenRepairedStore = createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => 3_000,
      jpeg: {
        async normalize() {
          attempt++;
          if (attempt === 1) {
            return {
              status: "busy",
              reason: "djpeg internal timeout detail",
            };
          }
          return {
            status: "repaired",
            bytes: repairedJpeg,
            method: "jpegtran",
          };
        },
      },
    });

    // Turn 1: busy -> omits raw bytes, emits clean Hub-authored note without codec internals.
    const firstTurn = await loadAttachments(busyThenRepairedStore, user, [
      jpgMeta,
    ]);
    expect(firstTurn).toHaveLength(1);
    expect(firstTurn[0]?.kind).toBe("image");
    expect(firstTurn[0]?.bytes).toBeUndefined();
    expect(firstTurn[0]?.unreadableReason).toBeUndefined();
    expect(firstTurn[0]?.temporarilyUnavailable).toBe(true);

    const fullSection = attachmentSection(firstTurn, { full: true });
    expect(fullSection).toContain("temporarily unavailable");
    expect(fullSection).toContain("busy-photo.jpg");
    expect(fullSection).not.toContain("djpeg");
    expect(fullSection).not.toContain("internal timeout detail");

    const historySection = attachmentSection(firstTurn, { full: false });
    expect(historySection).toBe(
      'Attached image "busy-photo.jpg" (temporarily unavailable).',
    );

    // Turn 2: busy was NOT cached -> retries normalization and delivers repaired bytes cleanly.
    const secondTurn = await loadAttachments(busyThenRepairedStore, user, [
      jpgMeta,
    ]);
    expect(secondTurn[0]?.bytes).toEqual(repairedJpeg);
    expect(secondTurn[0]?.temporarilyUnavailable).toBeUndefined();
    expect(attempt).toBe(2);
  });

  test("loads audio/aac as audio and distinguishes missing/0-byte audio from too_large_for_stt", async () => {
    expect(AUDIO_ATTACHMENT_TYPES.has("audio/aac")).toBe(true);
    const user = newId("user");
    const aacId = newId("attachment");
    const missingId = newId("attachment");
    const emptyId = newId("attachment");
    const hugeId = newId("attachment");
    const adtsBytes = new Uint8Array([
      0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc,
    ]);
    const store = {
      async read(_u: typeof user, id: typeof aacId) {
        if (id === aacId) {
          return {
            row: {
              id,
              userId: user,
              callId: "upload",
              mediaType: "audio/aac" as unknown as Attachment["mediaType"],
              size: adtsBytes.byteLength,
              name: "clip.aac",
              createdAt: 1,
              claimedAt: 1,
            },
            bytes: adtsBytes,
          };
        }
        if (id === emptyId) {
          return {
            row: {
              id,
              userId: user,
              callId: "upload",
              mediaType: "audio/mpeg" as const,
              size: 0,
              name: "empty.mp3",
              createdAt: 1,
              claimedAt: 1,
            },
            bytes: new Uint8Array(0),
          };
        }
        return null;
      },
    };

    const loaded = await loadAttachments(store, user, [
      {
        id: aacId,
        mediaType: "audio/aac" as unknown as Attachment["mediaType"],
        size: adtsBytes.byteLength,
        name: "clip.aac",
      },
      {
        id: missingId,
        mediaType: "audio/mpeg",
        size: 1024,
        name: "missing.mp3",
      },
      {
        id: emptyId,
        mediaType: "audio/mpeg",
        size: 0,
        name: "empty.mp3",
      },
      {
        id: hugeId,
        mediaType: "audio/mpeg",
        size: MAX_TRANSCRIBE_BYTES + 1,
        name: "huge.mp3",
      },
    ]);

    expect(loaded[0]?.kind).toBe("audio");
    expect(loaded[0]?.bytes).toEqual(adtsBytes);

    let sttCalls = 0;
    await resolveAudioAttachments(
      loaded,
      user,
      {
        capability: NO_AUDIO_INPUT,
        transcribe: async () => {
          sttCalls++;
          return { ok: true, text: "hello aac" };
        },
      },
      { full: true },
    );

    expect(sttCalls).toBe(1);
    expect(loaded[0]?.transcript).toBe("hello aac");
    expect(loaded[1]?.audioFallback).toBe("unavailable");
    expect(loaded[2]?.audioFallback).toBe("unavailable");
    expect(loaded[3]?.audioFallback).toBe("too_large_for_stt");

    const rendered = attachmentSection(loaded, { full: true });
    expect(rendered).toContain('Attached audio "missing.mp3"');
    expect(rendered).toContain("unavailable (missing or empty audio file)");
    expect(rendered).toContain('Attached audio "empty.mp3"');
    expect(rendered).toContain("too large for Speech-to-text fallback");
  });
});

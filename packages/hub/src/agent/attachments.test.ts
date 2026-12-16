import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bokybot/protocol";
import { structuralJpegNormalizer } from "../attachments/jpeg.ts";
import { createAttachmentStore } from "../attachments/store.ts";
import { silentLogger } from "../log.ts";
import { openStorage } from "../storage/index.ts";
import { loadAttachments } from "./attachments.ts";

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
});

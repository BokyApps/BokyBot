/**
 * Abuse cases for U-23, the image attachments a node uploads and a client fetches (TASKS.md
 * rule 6; the review asked for these to sit beside the other security suites).
 *
 * What must hold, whatever a compromised node or another user tries:
 * - **INV-03: ownership comes from the call, not the connection.** An upload is staged under
 *   the device and `callId` that sent it, and only a `tool.result` for that call on that device
 *   claims it; the run's user owns it. A reference never uploaded, or another call's or
 *   another device's, is dropped. Another user's stored image is invisible, not merely hidden.
 * - **The declared media type is only a claim.** Bytes that are not the image they say they
 *   are (an SVG or a script labelled `image/png`) are dropped before a row or a file exists.
 *
 * The `GET /api/attachments/<id>` handler that reads through this store — 401 without a
 * session, 404 for another user's or an unknown id alike, no-store on every refusal — is
 * pinned in `packages/hub/src/attachments/routes.test.ts`, which can mount the Hub's Hono app;
 * `hono` is a Hub dependency only, so it is not imported here.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AttachmentStore,
  createAttachmentStore,
  type NodeConnection,
  type PendingCallCheck,
  silentLogger,
} from "@bokybot/hub";
import { memoryStorage } from "@bokybot/hub/testing";
import {
  type DeviceId,
  newId,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (size: number): Buffer =>
  Buffer.concat([PNG_MAGIC, Buffer.alloc(Math.max(0, size - 8), 7)]);
const live: PendingCallCheck = () => true;
const conn = (deviceId: DeviceId): NodeConnection =>
  ({ identity: { deviceId }, closed: false }) as unknown as NodeConnection;

function open(): {
  store: AttachmentStore;
  owner: UserId;
  other: UserId;
  deviceId: DeviceId;
} {
  const dir = mkdtempSync(join(tmpdir(), "boky-att-sec-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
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
    owner,
    other,
    deviceId: newId("device"),
    store: createAttachmentStore({
      dir,
      attachments: storage.attachments,
      logger: silentLogger,
    }),
  };
}

async function upload(
  store: AttachmentStore,
  deviceId: DeviceId,
  callId: ToolCallId,
  bytes: Buffer,
) {
  return store.put(
    conn(deviceId),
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
}

describe("U-23 attachments: ownership and refusals", () => {
  test("another user's stored image is invisible, not merely hidden", async () => {
    const { store, owner, other, deviceId } = open();
    const callId = newId("toolCall");
    const bytes = png(13);
    const put = await upload(store, deviceId, callId, bytes);
    await store.claim(owner, deviceId, callId, [
      { id: put.id, mediaType: "image/png", size: bytes.length },
    ]);
    expect(store.get(owner, put.id)).not.toBeNull();
    // The read route scopes every lookup by the session's user, so this is what it sees.
    expect(store.get(other, put.id)).toBeNull();
  });

  test("a reference to another call, another device or a never-uploaded id is dropped", async () => {
    const { store, owner, deviceId } = open();
    const callId = newId("toolCall");
    const bytes = png(13);
    const put = await upload(store, deviceId, callId, bytes);
    const ref = {
      id: put.id,
      mediaType: "image/png" as const,
      size: bytes.length,
    };

    // Another call.
    expect(
      await store.claim(owner, deviceId, newId("toolCall"), [ref]),
    ).toEqual([]);
    // Another device.
    expect(await store.claim(owner, newId("device"), callId, [ref])).toEqual(
      [],
    );
    // A never-uploaded id.
    expect(
      await store.claim(owner, deviceId, callId, [
        { ...ref, id: newId("attachment") },
      ]),
    ).toEqual([]);
    // The honest claim still works.
    expect(await store.claim(owner, deviceId, callId, [ref])).toHaveLength(1);
  });

  test("an SVG is refused by the allowlist and an SVG labelled image/png is refused by its bytes", async () => {
    const { store, owner, deviceId } = open();
    const svg = Buffer.from("<svg onload=alert(1)>");
    await expect(
      store.put(
        conn(deviceId),
        {
          callId: newId("toolCall"),
          chunk: 0,
          data: svg.toString("base64"),
          last: true,
          mediaType: "image/svg+xml" as never,
          size: svg.length,
        },
        live,
      ),
    ).rejects.toThrow();

    const callId = newId("toolCall");
    const put = await upload(store, deviceId, callId, svg);
    const claimed = await store.claim(owner, deviceId, callId, [
      { id: put.id, mediaType: "image/png", size: svg.length },
    ]);
    expect(claimed).toEqual([]);
    expect(store.get(owner, put.id)).toBeNull();
    expect(existsSync(store.fileFor(put.id))).toBe(false);
  });
});

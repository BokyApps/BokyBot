import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeviceInfo,
  type DeviceUpdateView,
  ErrorCode,
  exportPublicKey,
  generateSigningKeyPair,
  NODE_FEATURE_SELF_UPDATE,
  NodeUpdateParams,
  type NodeUpdateProgressParams,
  newId,
  nodeUpdateSigningInput,
  sign,
  verify,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { eventually } from "../../testing/nodes/testbed.ts";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { NodeConnection } from "../connection.ts";
import { createNodeCatalog } from "../install/catalog.ts";
import { createNodeRegistry } from "../nodes/registry.ts";
import { createNodeUpdates } from "./nodes.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
const keys = await generateSigningKeyPair();
const publicKey = await exportPublicKey(keys.publicKey);
const sha256 = createHash("sha256").update("new binary").digest("hex");
const info: DeviceInfo = {
  ...f.vmInfo,
  nodeVersion: "dev",
  nodeBinarySha256: "0".repeat(64),
  nodeCommit: "abc1234",
  selfUpdate: { supported: true, writable: true },
};
const updated = { ...info, nodeBinarySha256: sha256 };

function setup(
  timeouts: { restartTimeoutMs?: number; pushTimeoutMs?: number } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), "node-updates-"));
  writeFileSync(join(dataDir, "bokybot-node-linux-x64"), "new binary");
  const storage = memoryStorage();
  const owner = seedTenant(storage, "Alice", "owner");
  const userId = owner.user.id;
  const other = seedTenant(storage, "Bob");
  const devices = storage.devices;
  const registry = createNodeRegistry({ devices });
  const events: DeviceUpdateView[] = [];
  const recipients: string[] = [];
  const catalog = createNodeCatalog({
    nodeDir: dataDir,
    version: "dev",
    commit: "abc1234",
  });
  const calls: NodeUpdateParams[] = [];
  cleanup.push(() => {
    storage.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const start = () => {
    const service = createNodeUpdates({
      dataDir,
      devices,
      registry,
      catalog,
      hubDeviceId: () => owner.device.id,
      sign: (bytes) => sign(keys.privateKey, bytes),
      audit: storage.audit,
      events: {
        publish(id, event) {
          if (event.type === "device.update") {
            recipients.push(id);
            events.push(event.data.device);
          }
        },
      },
      ...timeouts,
    });
    cleanup.push(() => service.close());
    return service;
  };
  const add = (device = info) =>
    devices.create(userId, {
      id: newId("device"),
      name: "Laptop",
      kind: "desktop",
      createdAt: 1,
      status: "offline",
      info: device,
      publicKey: Buffer.from(
        crypto.getRandomValues(new Uint8Array(32)),
      ).toString("base64url"),
    }).id;
  const id = add();
  const connect = async (
    deviceId = id,
    device = info,
    features: string[] = [NODE_FEATURE_SELF_UPDATE],
  ) => {
    const conn = {
      identity: { deviceId, userId, deviceName: "Laptop" },
      hello: { device, features, tools: [] },
      sessionId: crypto.randomUUID(),
      closed: false,
      close() {},
      whenReady: async () => true,
      request: async (method: string, params: unknown) => {
        expect(method).toBe("node.update");
        calls.push(NodeUpdateParams.parse(params));
        return { accepted: true };
      },
    } as unknown as NodeConnection;
    registry.open(conn);
    await Promise.resolve();
    return conn;
  };
  const service = start();
  const report = (
    conn: NodeConnection,
    stage: NodeUpdateProgressParams["stage"],
    overrides: Partial<NodeUpdateProgressParams> = {},
  ) => {
    const updateId = calls[0]?.updateId;
    if (!updateId) throw new Error("no update");
    return service.handler.node.methods["node.update.progress"](conn, {
      updateId,
      stage,
      ...overrides,
    });
  };
  const status = async (deviceId = id, svc = service) =>
    (await svc.status(userId)).devices.find((d) => d.deviceId === deviceId);
  return {
    dataDir,
    devices,
    registry,
    start,
    service,
    owner,
    userId,
    other,
    id,
    add,
    connect,
    calls,
    report,
    status,
    events,
    recipients,
    queue: join(dataDir, "updates/node-queue.json"),
  };
}

test("only owners can push or cancel, and revoked, built-in and mobile devices cannot update", async () => {
  const b = setup();
  const { service, userId, other, id, devices } = b;
  for (const sharedWith of [[], [other.user.id]]) {
    devices.update(userId, id, { sharedWith });
    await expect(service.push(other.user.id, id, true)).rejects.toMatchObject({
      code: ErrorCode.NotFound,
    });
    await expect(service.cancel(other.user.id, id)).rejects.toMatchObject({
      code: ErrorCode.NotFound,
    });
    expect(
      (await service.status(other.user.id)).devices.some(
        (d) => d.deviceId === id,
      ),
    ).toBe(false);
  }
  const mobile = b.add({ ...info, os: "android" });
  for (const deviceId of [mobile, b.owner.device.id]) {
    await expect(service.push(userId, deviceId, true)).rejects.toMatchObject({
      code: ErrorCode.Conflict,
    });
  }
  expect((await b.status(mobile))?.unsupportedReason).toBe("mobile_app");
  expect((await b.status(b.owner.device.id))?.unsupportedReason).toBe(
    "hub_managed",
  );
  devices.update(userId, id, { revokedAt: 7 });
  await expect(service.push(userId, id, true)).rejects.toMatchObject({
    code: ErrorCode.NotFound,
  });
  expect(await b.status()).toBeUndefined();
  expect(b.calls).toHaveLength(0);
});

test("an active session signs the exact build, accepts only matching live progress and verifies the restarted binary", async () => {
  const b = setup();
  const { userId, id, service } = b;
  const conn = await b.connect();
  const attempts = await Promise.allSettled([
    service.push(userId, id, false),
    service.push(userId, id, false),
  ]);
  expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  expect(b.calls).toHaveLength(1);
  const params = b.calls[0];
  if (!params || !conn.sessionId) throw new Error("no dispatch");
  expect(params.sha256).toBe(sha256);
  expect(
    await verify(
      publicKey,
      nodeUpdateSigningInput(params, conn.sessionId),
      params.sig,
    ),
  ).toBe(true);
  expect(await b.status()).toMatchObject({
    stage: "pushing",
    updateAvailable: true,
  });
  expect(() =>
    b.report(conn, "downloading", { updateId: "nup_0123456789abcdef" }),
  ).toThrow();
  expect(() => b.report({ ...conn }, "downloading")).toThrow();
  for (const stage of [
    "downloading",
    "verifying",
    "installing",
    "restarting",
  ] as const) {
    expect(
      await b.report(
        conn,
        stage,
        stage === "downloading"
          ? { progressPct: 32, message: "raw diagnostic" }
          : {},
      ),
    ).toEqual({ ok: true });
    expect((await b.status())?.stage).toBe(stage);
  }
  expect(() => b.report(conn, "installing")).toThrow();
  await b.connect(id, updated);
  await eventually(() => b.events.at(-1)?.stage === "updated");
  expect(await b.status()).toMatchObject({
    stage: "updated",
    updateAvailable: false,
  });
  expect(b.events.map((d) => d.stage)).toEqual([
    "pushing",
    "downloading",
    "verifying",
    "installing",
    "restarting",
    "updated",
  ]);
  expect(b.events[1]?.progressPct).toBe(32);
  expect(JSON.stringify(b.events)).not.toContain("raw diagnostic");
  expect(new Set(b.recipients)).toEqual(new Set([userId]));
});

for (const code of ["still_old", "restart_timeout", "timeout"] as const) {
  test(`failure is observable for ${code}`, async () => {
    const b = setup(
      code === "timeout" ? { pushTimeoutMs: 60 } : { restartTimeoutMs: 60 },
    );
    const conn = await b.connect();
    await b.service.push(b.userId, b.id, false);
    if (code !== "timeout") await b.report(conn, "restarting");
    if (code === "still_old") await b.connect();
    await eventually(() => b.events.at(-1)?.errorCode === code);
    expect(await b.status()).toMatchObject({
      stage: "failed",
      errorCode: code,
    });
  });
}

test("queue survives restart privately, dispatches once on reconnect and drops an already-current entry", async () => {
  const b = setup();
  const second = b.add();
  await expect(b.service.push(b.userId, b.id, false)).rejects.toMatchObject({
    code: ErrorCode.Conflict,
  });
  for (const deviceId of [b.id, second])
    expect((await b.service.push(b.userId, deviceId, true)).stage).toBe(
      "queued",
    );
  if (process.platform !== "win32")
    expect(statSync(b.queue).mode & 0o777).toBe(0o600);
  b.service.close();
  const next = b.start();
  expect((await b.status(b.id, next))?.stage).toBe("queued");
  await b.connect();
  await b.connect(second, updated);
  await eventually(
    () =>
      b.calls.length === 1 &&
      b.events.some((d) => d.deviceId === second && d.stage === "updated"),
  );
  expect(b.calls[0]?.deviceId).toBe(b.id);
  expect(JSON.parse(readFileSync(b.queue, "utf8")).entries).toEqual([]);
});

test("cancellation persists and a broken queue path never acknowledges a write", async () => {
  const b = setup();
  await b.service.push(b.userId, b.id, true);
  expect((await b.service.cancel(b.userId, b.id)).cancelled).toBe(true);
  b.service.close();
  const next = b.start();
  expect((await b.status(b.id, next))?.stage).toBe("idle");
  rmSync(join(b.dataDir, "updates"), { recursive: true });
  writeFileSync(join(b.dataDir, "updates"), "blocked");
  await expect(next.push(b.userId, b.id, true)).rejects.toMatchObject({
    code: ErrorCode.Internal,
  });
  expect((await b.status(b.id, next))?.stage).toBe("idle");
  await b.connect();
  expect(b.calls).toHaveLength(0);
});

test("pushAll partitions live, offline, old, read-only, missing and current builds", async () => {
  const b = setup();
  const offline = b.add();
  const old = b.add();
  const readonly = b.add({
    ...info,
    selfUpdate: { supported: false, writable: false, reason: "not_writable" },
  });
  const missing = b.add({ ...info, arch: "mips" });
  const current = b.add(updated);
  await b.connect();
  await b.connect(old, info, []);
  const result = await b.service.pushAll(b.userId, true);
  expect(result.pushed).toEqual([b.id]);
  expect(result.queued).toEqual([offline]);
  for (const [deviceId, reason] of [
    [old, "node_too_old"],
    [readonly, "not_writable"],
    [missing, "no_binary"],
    [current, "up_to_date"],
    [b.owner.device.id, "hub_managed"],
  ] as const) {
    expect(result.skipped).toContainEqual({ deviceId, reason });
  }
  expect(b.calls).toHaveLength(1);
});

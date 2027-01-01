import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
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
import { compareSemver, createNodeUpdates } from "./nodes.ts";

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
  opts: {
    restartTimeoutMs?: number;
    pushTimeoutMs?: number;
    maxAutoAttempts?: number;
    retryCooldownMs?: number;
    catalogVersion?: string;
    catalogCommit?: string;
    now?: () => number;
  } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), "node-updates-"));
  writeFileSync(join(dataDir, "bokybot-node-linux-x64"), "new binary");
  const storage = memoryStorage();
  const owner = seedTenant(storage, "Alice", "owner");
  const userId = owner.user.id;
  const other = seedTenant(storage, "Bob");
  const devices = storage.devices;
  const pendingUpdates = storage.devicePendingUpdates;
  const registry = createNodeRegistry({ devices });
  const events: DeviceUpdateView[] = [];
  const recipients: string[] = [];
  const catalog = createNodeCatalog({
    nodeDir: dataDir,
    version: opts.catalogVersion ?? "dev",
    commit: opts.catalogCommit ?? "abc1234",
  });
  const calls: NodeUpdateParams[] = [];
  let clock = 1_791_000_000_000;
  const now = opts.now ?? (() => clock);
  cleanup.push(() => {
    storage.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const start = () => {
    const service = createNodeUpdates({
      dataDir,
      devices,
      pendingUpdates,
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
      now,
      ...(opts.restartTimeoutMs !== undefined
        ? { restartTimeoutMs: opts.restartTimeoutMs }
        : {}),
      ...(opts.pushTimeoutMs !== undefined
        ? { pushTimeoutMs: opts.pushTimeoutMs }
        : {}),
      ...(opts.maxAutoAttempts !== undefined
        ? { maxAutoAttempts: opts.maxAutoAttempts }
        : {}),
      ...(opts.retryCooldownMs !== undefined
        ? { retryCooldownMs: opts.retryCooldownMs }
        : {}),
    });
    cleanup.push(() => service.close());
    return service;
  };
  const add = (device = info, ownerId = userId) =>
    devices.create(ownerId, {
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
    ownerId = userId,
    requestImpl?: (method: string, params: unknown) => Promise<unknown>,
  ) => {
    const conn = {
      identity: { deviceId, userId: ownerId, deviceName: "Laptop" },
      hello: { device, features, tools: [] },
      sessionId: crypto.randomUUID(),
      closed: false,
      close() {
        (conn as { closed: boolean }).closed = true;
      },
      whenReady: async () => true,
      request: async (method: string, params: unknown) => {
        expect(method).toBe("node.update");
        if (requestImpl) return requestImpl(method, params);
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
    svc = service,
  ) => {
    const updateId = calls.at(-1)?.updateId;
    if (!updateId) throw new Error("no update");
    return svc.handler.node.methods["node.update.progress"](conn, {
      updateId,
      stage,
      ...overrides,
    });
  };
  const status = async (deviceId = id, svc = service, forUser = userId) =>
    (await svc.status(forUser)).devices.find((d) => d.deviceId === deviceId);
  return {
    dataDir,
    storage,
    devices,
    pendingUpdates,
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
    advanceClock(ms: number) {
      clock += ms;
    },
    legacyQueue: join(dataDir, "updates", "node-queue.json"),
  };
}

test("compareSemver orders 3-part and 4-part releases and ignores non-release labels", () => {
  expect(compareSemver("1.2.0", "1.2.0")).toBe(0);
  expect(compareSemver("v1.3.0", "1.2.9")).toBeGreaterThan(0);
  expect(compareSemver("1.1.9", "v1.2.0")).toBeLessThan(0);
  expect(compareSemver("v0.8.2", "v0.8.2.0")).toBe(0);
  expect(compareSemver("v0.8.2.1", "v0.8.2")).toBeGreaterThan(0);
  expect(compareSemver("v0.9.0.1", "v0.9.0.2")).toBeLessThan(0);
  expect(compareSemver("v0.9.0.10", "v0.9.0.2")).toBeGreaterThan(0);
  expect(compareSemver("v0.9.0.9", "v0.9.1.0")).toBeLessThan(0);
  expect(compareSemver("v0.9.0.1.2", "v0.9.0.1")).toBeNull();
  expect(compareSemver("dev", "1.2.0")).toBeNull();
  expect(compareSemver("edge-abc1234", "1.2.0")).toBeNull();
});

test("enforces ownership, rejects unsupported and revoked devices", async () => {
  const b = setup();
  const { devices, service, userId, other, id } = b;
  devices.update(userId, id, { sharedWith: [other.user.id] });
  for (const call of [
    () => service.push(other.user.id, id, true),
    () => service.cancel(other.user.id, id),
  ]) {
    await expect(call()).rejects.toMatchObject({ code: ErrorCode.NotFound });
  }
  expect(
    (await service.status(other.user.id)).devices.some(
      (d) => d.deviceId === id,
    ),
  ).toBe(false);
  // Bob's pushAll must never touch or queue Alice's devices (even shared ones).
  const bobPushAll = await service.pushAll(other.user.id, true);
  expect(bobPushAll.pushed).toEqual([]);
  expect(bobPushAll.queued).toEqual([]);
  expect(b.pendingUpdates.get(userId, id)).toBeNull();

  const mobile = b.add({ ...info, os: "android" });
  const nonCompiled = b.add({
    ...info,
    selfUpdate: { supported: false, writable: true, reason: "not_compiled" },
  });
  for (const deviceId of [mobile, nonCompiled, b.owner.device.id]) {
    await expect(service.push(userId, deviceId, true)).rejects.toMatchObject({
      code: ErrorCode.Conflict,
    });
    expect(b.pendingUpdates.get(userId, deviceId)).toBeNull();
  }
  expect((await b.status(mobile))?.unsupportedReason).toBe("mobile_app");
  expect((await b.status(nonCompiled))?.unsupportedReason).toBe("not_compiled");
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

test("SQLite pending queue survives Hub restart, auto-applies on reconnect, clears once updated, and drops already-current or newer nodes", async () => {
  const b = setup({ catalogVersion: "1.5.0", catalogCommit: "abc1234" });
  const oldInfo: DeviceInfo = {
    ...info,
    nodeVersion: "1.2.0",
    nodeBinarySha256: "1".repeat(64),
  };
  const alreadyCurrent: DeviceInfo = {
    ...info,
    nodeVersion: "1.5.0",
    nodeBinarySha256: sha256,
  };
  const strictlyNewer: DeviceInfo = {
    ...info,
    nodeVersion: "2.0.0",
    nodeBinarySha256: "9".repeat(64),
  };
  const outdatedId = b.add(oldInfo);
  const currentId = b.add(oldInfo);
  const newerId = b.add(oldInfo);

  await expect(
    b.service.push(b.userId, outdatedId, false),
  ).rejects.toMatchObject({
    code: ErrorCode.Conflict,
  });
  for (const deviceId of [outdatedId, currentId, newerId]) {
    const pushed = await b.service.push(b.userId, deviceId, true);
    expect(pushed.stage).toBe("queued");
    const row = b.pendingUpdates.get(b.userId, deviceId);
    expect(row).toMatchObject({
      deviceId,
      targetVersion: "1.5.0",
      targetCommit: "abc1234",
      targetSha256: sha256,
      attemptCount: 0,
      lastErrorCode: null,
    });
  }

  // Simulate Hub restart: close old service, spin up a fresh instance on the same SQLite DB.
  b.service.close();
  const next = b.start();
  expect((await b.status(outdatedId, next))?.stage).toBe("queued");
  expect((await b.status(outdatedId, next))?.targetVersion).toBe("1.5.0");

  // Reconnect all three devices: outdated pulls update, current & strictly-newer clear cleanly without dispatch!
  const connOutdated = await b.connect(outdatedId, oldInfo);
  await b.connect(currentId, alreadyCurrent);
  await b.connect(newerId, strictlyNewer);

  await eventually(
    () =>
      b.calls.length === 1 &&
      b.pendingUpdates.get(b.userId, currentId) === null &&
      b.pendingUpdates.get(b.userId, newerId) === null,
  );
  expect(b.calls[0]?.deviceId).toBe(outdatedId);
  expect(b.pendingUpdates.get(b.userId, outdatedId)?.attemptCount).toBe(1);

  // Node completes update and reconnects with the new binary -> pending row clears!
  await b.report(connOutdated, "restarting", {}, next);
  await b.connect(outdatedId, alreadyCurrent);
  await eventually(() => b.pendingUpdates.get(b.userId, outdatedId) === null);
  expect(await b.status(outdatedId, next)).toMatchObject({
    stage: "updated",
    updateAvailable: false,
  });
  expect(b.pendingUpdates.listByUser(b.userId)).toEqual([]);
});

test("anti-loop protection enforces cooldown and retry cap across reconnects and Hub restarts, and resets on manual push", async () => {
  const b = setup({ maxAutoAttempts: 2, retryCooldownMs: 60_000 });
  expect((await b.service.push(b.userId, b.id, true)).stage).toBe("queued");

  // Attempt 1: device connects, enters restarting, then comes back STILL OLD.
  const conn1 = await b.connect(b.id, info);
  await eventually(() => b.calls.length === 1);
  await b.report(conn1, "restarting");
  const connAfter1 = await b.connect(b.id, info);
  await eventually(() => b.events.at(-1)?.errorCode === "still_old");
  expect(await b.status()).toMatchObject({
    stage: "failed",
    errorCode: "still_old",
    attemptCount: 1,
  });
  expect((await b.status())?.autoRetryExhausted).toBeUndefined();
  expect(b.pendingUpdates.get(b.userId, b.id)).toMatchObject({
    attemptCount: 1,
    lastErrorCode: "still_old",
  });

  // Rapid reconnect WITHIN cooldown (10s later) must NOT trigger attempt 2!
  b.registry.close(connAfter1);
  b.advanceClock(10_000);
  const connTooSoon = await b.connect(b.id, info);
  await Bun.sleep(20);
  expect(b.calls).toHaveLength(1);

  // Reconnect AFTER cooldown (60s total) triggers attempt 2 automatically!
  b.registry.close(connTooSoon);
  b.advanceClock(55_000);
  const conn2 = await b.connect(b.id, info);
  await eventually(() => b.calls.length === 2);
  await b.report(conn2, "failed", { errorCode: "download_failed" });
  await eventually(() => b.events.at(-1)?.errorCode === "download_failed");

  expect(await b.status()).toMatchObject({
    stage: "failed",
    errorCode: "download_failed",
    attemptCount: 2,
    autoRetryExhausted: true,
  });

  // Simulate Hub restart + long cooldown + repeated reconnects -> MUST NEVER auto-loop!
  b.registry.close(conn2);
  b.service.close();
  const restarted = b.start();
  expect(await b.status(b.id, restarted)).toMatchObject({
    stage: "failed",
    errorCode: "download_failed",
    attemptCount: 2,
    autoRetryExhausted: true,
  });

  b.advanceClock(600_000);
  const conn3 = await b.connect(b.id, info);
  await Bun.sleep(25);
  expect(b.calls).toHaveLength(2);
  b.registry.close(conn3);

  // User manually clicks "Push update to nodes" while offline -> resets attempts & error!
  const repushed = await restarted.pushAll(b.userId, true);
  expect(repushed.queued).toContain(b.id);
  expect(b.pendingUpdates.get(b.userId, b.id)).toMatchObject({
    attemptCount: 0,
    lastAttemptAt: null,
    lastErrorCode: null,
  });
  expect(await b.status(b.id, restarted)).toMatchObject({
    stage: "queued",
  });

  // Next reconnect dispatches cleanly again!
  await b.connect(b.id, info);
  await eventually(() => b.calls.length === 3);
});

test("permanent errors like not_writable stop auto-retrying immediately without a second attempt", async () => {
  const b = setup({ maxAutoAttempts: 2, retryCooldownMs: 0 });
  await b.service.push(b.userId, b.id, true);
  const conn1 = await b.connect(b.id, info);
  await eventually(() => b.calls.length === 1);
  await b.report(conn1, "failed", { errorCode: "not_writable" });
  await eventually(() => b.events.at(-1)?.errorCode === "not_writable");
  expect(await b.status()).toMatchObject({
    stage: "failed",
    errorCode: "not_writable",
    autoRetryExhausted: true,
  });

  // Subsequent reconnect must NOT retry a non-writable node automatically.
  b.registry.close(conn1);
  b.advanceClock(120_000);
  await b.connect(b.id, info);
  await Bun.sleep(25);
  expect(b.calls).toHaveLength(1);
});

test("cancellation persists across Hub restarts and migrates legacy node-queue.json cleanly", async () => {
  const b = setup();
  await b.service.push(b.userId, b.id, true);
  expect((await b.service.cancel(b.userId, b.id)).cancelled).toBe(true);
  expect(b.pendingUpdates.get(b.userId, b.id)).toBeNull();
  b.service.close();

  // Seed a legacy node-queue.json file and verify startup imports it into SQLite and removes it.
  const legacyDevice = b.add();
  mkdirSync(join(b.dataDir, "updates"), { recursive: true });
  writeFileSync(
    b.legacyQueue,
    JSON.stringify({
      v: 1,
      entries: [{ deviceId: legacyDevice, userId: b.userId, queuedAt: 12345 }],
    }),
  );

  const next = b.start();
  expect((await b.status(b.id, next))?.stage).toBe("idle");
  expect((await b.status(legacyDevice, next))?.stage).toBe("queued");
  expect(b.pendingUpdates.get(b.userId, legacyDevice)?.requestedAt).toBe(12345);
  expect(existsSync(b.legacyQueue)).toBe(false);
});

test("pushAll partitions live, offline, unknown-old-version, old, read-only, missing and current builds", async () => {
  const b = setup();
  const offline = b.add();
  const unknownOldOffline = b.add({
    ...info,
    nodeVersion: "0.0.0",
    nodeBinarySha256: undefined,
    nodeCommit: undefined,
  });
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
  expect(result.queued.sort()).toEqual([offline, unknownOldOffline].sort());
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

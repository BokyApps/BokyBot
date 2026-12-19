import { afterEach, describe, expect, test } from "bun:test";
import type { DeviceId, DeviceInfo, UserId } from "@bokybot/protocol";
import { FakeNode } from "@bokybot/protocol/testing";
import {
  ALICE,
  BOB,
  CAROL,
  eventually,
  LAPTOP,
  OLD,
  PC,
  PC_INFO,
  startTestbed,
  type Testbed,
  TOKENS,
} from "../../testing/nodes/testbed.ts";
import {
  memoryStorage,
  startTestHub,
  TEST_DEVICE,
  TEST_TOKEN,
} from "../../testing/testing.ts";
import { BOOTSTRAP_USER_ID, createTokenAuthenticator } from "../auth.ts";
import { createLogger } from "../log.ts";
import { deviceFactsRepo } from "../memory/device-facts.ts";
import { createNodeService } from "./index.ts";

const beds: Testbed[] = [];
afterEach(async () => {
  await Promise.all(beds.splice(0).map((b) => b.stop()));
});
async function bed(options: Parameters<typeof startTestbed>[0] = {}) {
  const b = await startTestbed(options);
  beds.push(b);
  return b;
}

describe("node registry", () => {
  test("a node that connects is recorded online, with its hello info and lastSeenAt, under the device it authenticated as", async () => {
    const b = await bed();
    const before = Date.now();
    const node = await b.connect(TOKENS.pc);

    expect(node.deviceId).toBe(PC);
    expect(b.service.registry.isOnline(PC)).toBe(true);
    expect(b.service.registry.get(PC)?.tools.has("shell")).toBe(true);
    const stored = b.storage.devices.get(ALICE, PC);
    expect(stored?.status).toBe("online");
    expect(stored?.info).toEqual(PC_INFO);
    expect(stored?.lastSeenAt).toBeGreaterThanOrEqual(before);
  });

  test("the node's own sandbox ceiling from its hello is kept, and a node that names none has none (SB-03b)", async () => {
    const b = await bed();
    await b.connect(TOKENS.pc, { maxSandboxMode: "scoped" });
    expect(b.service.registry.get(PC)?.maxSandboxMode).toBe("scoped");
    await b.connect(TOKENS.laptop);
    expect(b.service.registry.get(LAPTOP)?.maxSandboxMode).toBeUndefined();
  });

  test("device.status and device.updated go to the owner and each sharee, and to nobody else (PR-27)", async () => {
    const b = await bed();
    await b.connect(TOKENS.pc);

    for (const user of [ALICE, BOB]) {
      expect(b.eventsFor(user, "device.status")).toEqual([
        expect.objectContaining({
          type: "device.status",
          data: expect.objectContaining({ deviceId: PC, status: "online" }),
        }),
      ]);
      expect(b.eventsFor(user, "device.updated")).toHaveLength(1);
    }
    expect(b.eventsFor(CAROL)).toEqual([]);
  });

  test("a sharee's device.updated does not reveal who else the device is shared with", async () => {
    const b = await bed();
    await b.connect(TOKENS.pc);
    const [forAlice] = b.eventsFor(ALICE, "device.updated");
    const [forBob] = b.eventsFor(BOB, "device.updated");
    if (forAlice?.type !== "device.updated") throw new Error("missing");
    if (forBob?.type !== "device.updated") throw new Error("missing");
    expect(forAlice.data.device.sharedWith).toEqual([BOB]);
    expect(forBob.data.device.sharedWith).toEqual([]);
  });

  test("reconnecting with the same hello sends device.status but no second device.updated", async () => {
    const b = await bed();
    const first = await b.connect(TOKENS.pc);
    await first.disconnect();
    await eventually(() => !b.service.registry.isOnline(PC));
    await b.connect(TOKENS.pc);

    const statuses = b
      .eventsFor(ALICE, "device.status")
      .map((e) => (e.type === "device.status" ? e.data.status : null));
    expect(statuses).toEqual(["online", "offline", "online"]);
    expect(b.eventsFor(ALICE, "device.updated")).toHaveLength(1);
  });

  test("a changed hello updates the stored info and emits device.updated", async () => {
    const b = await bed();
    const first = await b.connect(TOKENS.pc);
    await first.disconnect();
    await eventually(() => !b.service.registry.isOnline(PC));
    await b.connect(TOKENS.pc, {
      device: { ...PC_INFO, osVersion: "Ubuntu 26.04" },
    });

    expect(b.storage.devices.get(ALICE, PC)?.info?.osVersion).toBe(
      "Ubuntu 26.04",
    );
    expect(b.eventsFor(ALICE, "device.updated")).toHaveLength(2);
  });

  test("closing the connection marks the device offline, stamps lastSeenAt, and tells owner and sharee", async () => {
    const b = await bed();
    const node = await b.connect(TOKENS.pc);
    await node.disconnect();
    await eventually(() => !b.service.registry.isOnline(PC));

    const stored = b.storage.devices.get(ALICE, PC);
    expect(stored?.status).toBe("offline");
    for (const user of [ALICE, BOB]) {
      const last = b.eventsFor(user, "device.status").at(-1);
      expect(last?.type === "device.status" && last.data.status).toBe(
        "offline",
      );
      expect(
        last?.type === "device.status" ? last.data.lastSeenAt : undefined,
      ).toBe(stored?.lastSeenAt);
    }
  });

  test("a second connection for the same device closes the first with 1008 and the device stays online (PR-11)", async () => {
    const b = await bed();
    const first = await b.connect(TOKENS.pc, { reconnect: true });
    const second = await b.connect(TOKENS.pc);

    await first.waitForState("closed");
    expect(first.lastClose?.code).toBe(1008);
    expect(b.service.registry.get(PC)?.conn.closed).toBe(false);
    expect(b.storage.devices.get(ALICE, PC)?.status).toBe("online");
    // The replaced connection's close is not an offline transition.
    expect(
      b
        .eventsFor(ALICE, "device.status")
        .map((e) => e.type === "device.status" && e.data.status),
    ).toEqual(["online"]);
    expect(
      b.logs.some(
        (l) =>
          l.includes('"audit":"connection.closed"') &&
          l.includes("replaced by a newer connection"),
      ),
    ).toBe(true);
    expect(second.connected).toBe(true);
  });

  test("a revoked device is refused at auth and stays offline", async () => {
    const b = await bed();
    await expect(b.connect(TOKENS.old)).rejects.toThrow();
    expect(b.service.registry.isOnline(OLD)).toBe(false);
    expect(b.storage.devices.get(ALICE, OLD)?.status).toBe("offline");
    expect(b.eventsFor(ALICE)).toEqual([]);
  });

  test("disconnect() closes a device's live connection for good (the hook revocation uses)", async () => {
    const b = await bed();
    const node = await b.connect(TOKENS.laptop, { reconnect: true });
    expect(b.service.registry.disconnect(LAPTOP, "revoked")).toBe(true);
    await node.waitForState("closed");
    expect(node.lastClose?.code).toBe(1008);
    await eventually(() => !b.service.registry.isOnline(LAPTOP));
    expect(b.service.registry.disconnect(LAPTOP)).toBe(false);
  });
});

describe("enrollment", () => {
  async function bootstrapHub(autoEnroll: boolean) {
    const storage = memoryStorage(() => Date.now());
    storage.users.create({
      id: BOOTSTRAP_USER_ID,
      displayName: "Owner",
      role: "owner",
      createdAt: Date.now(),
    });
    const service = createNodeService({
      devices: storage.devices,
      autoEnroll,
      logger: createLogger({ level: "silent" }),
    });
    const hub = await startTestHub(
      {},
      {
        authenticator: createTokenAuthenticator({ token: TEST_TOKEN }),
        handler: service.handler,
      },
    );
    return {
      storage,
      service,
      url: `ws://127.0.0.1:${hub.port}/ws/node`,
      stop: async () => {
        await hub.stop();
        storage.close();
      },
    };
  }

  test("by default a node whose device isn't registered is refused", async () => {
    const h = await bootstrapHub(false);
    try {
      await expect(
        FakeNode.connect({
          url: h.url,
          token: TEST_TOKEN,
          device: TEST_DEVICE,
        }),
      ).rejects.toThrow();
      expect(h.storage.devices.list(BOOTSTRAP_USER_ID)).toEqual([]);
    } finally {
      await h.stop();
    }
  });

  test("with autoEnroll (M1's bootstrap wiring) the first connection creates the device for its owner", async () => {
    const h = await bootstrapHub(true);
    try {
      const node = await FakeNode.connect({
        url: h.url,
        token: TEST_TOKEN,
        device: TEST_DEVICE,
      });
      const [device] = h.storage.devices.list(BOOTSTRAP_USER_ID);
      expect(device?.id).toBe(node.deviceId);
      expect(device?.name).toBe(TEST_DEVICE.hostname);
      expect(device?.kind).toBe("desktop");
      expect(device?.status).toBe("online");
      expect(device?.info).toEqual(TEST_DEVICE);
      await node.disconnect();
    } finally {
      await h.stop();
    }
  });
});

describe("M-03 device facts from the hello", () => {
  test("a node going live hands its reported info to onDeviceInfo, which fills the owner's device facts", async () => {
    let sink: ((u: UserId, d: DeviceId, i: DeviceInfo) => void) | undefined;
    const b = await bed({
      onDeviceInfo: (userId, deviceId, info) => sink?.(userId, deviceId, info),
    });
    const facts = deviceFactsRepo(b.storage.db, () => Date.now());
    const seen: [UserId, DeviceId][] = [];
    sink = (userId, deviceId, info) => {
      seen.push([userId, deviceId]);
      facts.recordDeviceReport(userId, deviceId, info);
    };
    await b.connect(TOKENS.pc);
    expect(seen).toEqual([[ALICE, PC]]);
    const listed = facts.list(ALICE, PC) ?? [];
    expect(listed.some((f) => f.kind === "auto")).toBe(true);
    // Bob only shares the PC: the facts are its owner's, not his.
    expect(facts.list(BOB, PC)).toBeNull();
  });

  test("a hook that throws is logged and the node stays connected", async () => {
    const b = await bed({
      onDeviceInfo: () => {
        throw new Error("boom");
      },
    });
    await b.connect(TOKENS.pc);
    expect(b.service.registry.isOnline(PC)).toBe(true);
  });

  test("reconnecting a renamed node never overwrites its custom display name or defaultName", async () => {
    const b = await bed();
    const renamed = b.storage.devices.update(ALICE, PC, {
      name: "Devbox",
      defaultName: "s39212.dartnode.com",
    });
    expect(renamed?.name).toBe("Devbox");
    expect(renamed?.defaultName).toBe("s39212.dartnode.com");

    const conn = await b.connect(TOKENS.pc, {
      device: {
        os: "linux",
        arch: "x64",
        hostname: "s39212.dartnode.com",
        username: "sarel",
        homeDir: "/home/sarel",
        shells: ["bash"],
        tools: [],
        nodeVersion: "0.1.0",
      },
    });
    expect(b.service.registry.isOnline(PC)).toBe(true);
    const afterConnect = b.storage.devices.get(ALICE, PC);
    expect(afterConnect?.name).toBe("Devbox");
    expect(afterConnect?.defaultName).toBe("s39212.dartnode.com");
    expect(afterConnect?.info?.hostname).toBe("s39212.dartnode.com");

    await conn.disconnect();
    const conn2 = await b.connect(TOKENS.pc, {
      device: {
        os: "linux",
        arch: "x64",
        hostname: "new-os-hostname.example",
        username: "sarel",
        homeDir: "/home/sarel",
        shells: ["bash"],
        tools: [],
        nodeVersion: "0.2.0",
      },
    });
    const afterReconnect = b.storage.devices.get(ALICE, PC);
    expect(afterReconnect?.name).toBe("Devbox");
    expect(afterReconnect?.defaultName).toBe("s39212.dartnode.com");
    expect(afterReconnect?.info?.hostname).toBe("new-os-hostname.example");
    await conn2.disconnect();
  });
});

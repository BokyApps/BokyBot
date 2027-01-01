import { describe, expect, test } from "bun:test";
import {
  type Device,
  type DeviceId,
  ErrorCode,
  newId,
  type RpcError,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { ClientConnection } from "../connection.ts";
import type { LiveNode } from "../nodes/registry.ts";
import {
  resolveSandboxHost,
  type SandboxHostDeps,
  sandboxHostHandler,
} from "./host.ts";

function fakeNode(userId: UserId, deviceId: DeviceId): LiveNode {
  return {
    userId,
    deviceId,
    tools: new Set(["sandbox", "browser", "desktop", "files_read"]),
    mcp: new Set(),
    features: new Set(),
    conn: {
      id: `conn_${deviceId}`,
      userId,
      deviceId,
      sessionId: "sess_test",
      request: async () => {
        throw new Error("unexpected request");
      },
      send: () => {},
      close: () => {},
    },
  } as unknown as LiveNode;
}

function deviceInfo(
  os: "linux" | "android" | "darwin" | "windows",
  containerRuntime: "podman" | "docker" | null,
) {
  return {
    os,
    arch: "x64",
    hostname: `${os}-host`,
    username: "sarel",
    homeDir: "/home/sarel",
    nodeVersion: "1.0.0",
    containerRuntime,
  };
}

describe("resolveSandboxHost & sandbox.host.status", () => {
  test("auto-selects Podman/Docker Hub-local or Linux server owner host and skips mobile, revoked, and member devices", () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner");
    const member = seedTenant(storage, "Member", "member");

    const phone = storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Phone",
      kind: "mobile",
      status: "online",
      info: deviceInfo("android", null),
      createdAt: 10,
    });
    const laptop = storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Laptop",
      kind: "desktop",
      status: "online",
      info: deviceInfo("linux", "docker"),
      createdAt: 11,
    });
    const server = storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Hilda",
      kind: "server",
      status: "online",
      info: deviceInfo("linux", "podman"),
      createdAt: 12,
    });
    const revoked = storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Revoked Server",
      kind: "server",
      status: "online",
      info: deviceInfo("linux", "podman"),
      createdAt: 13,
    });
    storage.devices.update(owner.user.id, revoked.id, { revokedAt: 14 });

    const live = new Map<DeviceId, LiveNode>([
      [phone.id, fakeNode(owner.user.id, phone.id)],
      [laptop.id, fakeNode(owner.user.id, laptop.id)],
      [server.id, fakeNode(owner.user.id, server.id)],
      [revoked.id, fakeNode(owner.user.id, revoked.id)],
      [member.device.id, fakeNode(member.user.id, member.device.id)],
    ]);

    const deps: SandboxHostDeps = {
      ownerId: owner.user.id,
      devices: storage.devices,
      registry: { get: (id) => live.get(id) },
      settings: storage.hubConfigSettings,
    };

    const resolved = resolveSandboxHost(deps);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.mode).toBe("auto");
    expect(resolved.deviceId).toBe(server.id);
    expect(resolved.runtime).toBe("podman");

    // Hub-local node with a container runtime wins when online.
    const resolvedLocal = resolveSandboxHost({
      ...deps,
      hubDeviceId: () => laptop.id,
    });
    expect(resolvedLocal.ok).toBe(true);
    if (resolvedLocal.ok) {
      expect(resolvedLocal.deviceId).toBe(laptop.id);
      expect(resolvedLocal.isHubLocal).toBe(true);
    }

    // Member device is never eligible even when owner has no online devices.
    live.delete(phone.id);
    live.delete(laptop.id);
    live.delete(server.id);
    const none = resolveSandboxHost(deps);
    expect(none.ok).toBe(false);
    if (!none.ok) {
      expect(none.code).toBe("no_sandbox_host");
    }
  });

  test("honors pinned DB setting and env override, failing closed when pinned host is offline", () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner");
    const hilda = storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Hilda",
      kind: "server",
      status: "online",
      info: deviceInfo("linux", "podman"),
      createdAt: 10,
    });
    const yankee = storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Yankee",
      kind: "desktop",
      status: "online",
      info: deviceInfo("linux", "docker"),
      createdAt: 11,
    });
    const live = new Map<DeviceId, LiveNode>([
      [hilda.id, fakeNode(owner.user.id, hilda.id)],
      [yankee.id, fakeNode(owner.user.id, yankee.id)],
    ]);

    storage.hubConfigSettings.set(
      "sandboxHostDevice",
      yankee.id,
      owner.user.id,
      20,
    );

    const deps: SandboxHostDeps = {
      ownerId: owner.user.id,
      devices: storage.devices,
      registry: { get: (id) => live.get(id) },
      settings: storage.hubConfigSettings,
    };

    const pinnedDb = resolveSandboxHost(deps);
    expect(pinnedDb.ok).toBe(true);
    if (pinnedDb.ok) {
      expect(pinnedDb.mode).toBe("pinned");
      expect(pinnedDb.deviceId).toBe(yankee.id);
    }

    // Env override takes precedence over DB setting.
    const pinnedEnv = resolveSandboxHost({ ...deps, envDeviceId: hilda.id });
    expect(pinnedEnv.ok).toBe(true);
    if (pinnedEnv.ok) {
      expect(pinnedEnv.mode).toBe("pinned");
      expect(pinnedEnv.deviceId).toBe(hilda.id);
    }

    // Pinned host offline returns sandbox_host_offline (does not silently fall over).
    live.delete(yankee.id);
    const offline = resolveSandboxHost(deps);
    expect(offline.ok).toBe(false);
    if (!offline.ok) {
      expect(offline.code).toBe("sandbox_host_offline");
    }
  });

  test("sandbox.host.status RPC is strictly owner-only", async () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner");
    const member = seedTenant(storage, "Member", "member");
    const hilda: Device = storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Hilda",
      kind: "server",
      status: "online",
      info: deviceInfo("linux", "podman"),
      createdAt: 10,
    });
    const live = new Map<DeviceId, LiveNode>([
      [hilda.id, fakeNode(owner.user.id, hilda.id)],
    ]);

    const handler = sandboxHostHandler({
      ownerId: owner.user.id,
      devices: storage.devices,
      registry: { get: (id) => live.get(id) },
      settings: storage.hubConfigSettings,
      storage,
    });
    const fn = handler.client?.methods?.["sandbox.host.status"];
    if (!fn) throw new Error("missing sandbox.host.status handler");

    // Offline owner devices report online: false cleanly (no ZodError).
    storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Offline Laptop",
      kind: "desktop",
      status: "offline",
      info: deviceInfo("windows", null),
      createdAt: 15,
    });

    const ownerRes = await fn(
      { identity: { userId: owner.user.id } } as unknown as ClientConnection,
      {},
    );
    expect(ownerRes.online).toBe(true);
    expect(ownerRes.activeDeviceId).toBe(hilda.id);
    expect(ownerRes.activeDeviceName).toBe("Hilda");
    expect(ownerRes.runtime).toBe("podman");
    expect(
      ownerRes.candidates.find((c) => c.name === "Offline Laptop")?.online,
    ).toBe(false);

    try {
      await fn(
        { identity: { userId: member.user.id } } as unknown as ClientConnection,
        {},
      );
      throw new Error("expected Forbidden");
    } catch (err) {
      expect(err).toMatchObject({
        code: ErrorCode.Forbidden,
      } satisfies Partial<RpcError>);
    }
  });
});

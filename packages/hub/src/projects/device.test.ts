import { describe, expect, test } from "bun:test";
import {
  type Device,
  type DeviceId,
  defaultDevicePolicy,
  type UserId,
} from "@bokybot/protocol";
import {
  type ProjectDeviceSource,
  projectDeviceSource,
  resolveProjectDevice,
  type SandboxDevice,
} from "./device.ts";

const owner = "usr_owner1" as UserId;
const pickedOwned = "dev_owned001" as DeviceId;
const pickedShared = "dev_shared01" as DeviceId;
const hostId = "dev_host0001" as DeviceId;

const host = (over: Partial<SandboxDevice> = {}): SandboxDevice => ({
  id: hostId,
  ownerId: null,
  sandbox: true,
  rootless: true,
  ...over,
});

function source(over: {
  host?: SandboxDevice | null;
  devices?: SandboxDevice[];
}): ProjectDeviceSource {
  return {
    host: () => (over.host === undefined ? host() : over.host),
    get: (id) => over.devices?.find((d) => d.id === id) ?? null,
  };
}

describe("resolving a project's device", () => {
  test("no pick lands on the Hub host when D-14's rootless sandbox is set up", () => {
    const result = resolveProjectDevice(source({}), owner);
    expect(result).toEqual({ ok: true, deviceId: hostId });
  });

  test("no pick is refused with the reason when the Hub host has no D-14 sandbox", () => {
    const result = resolveProjectDevice(
      source({ host: host({ rootless: false }) }),
      owner,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("host_no_sandbox");
  });

  test("no pick and no host node is refused with the reason", () => {
    const result = resolveProjectDevice(source({ host: null }), owner);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("no_device");
  });

  test("a device the owner owns and that has a sandbox is accepted", () => {
    const result = resolveProjectDevice(
      source({
        devices: [
          {
            id: pickedOwned,
            ownerId: owner,
            sandbox: true,
            rootless: false,
          },
        ],
      }),
      owner,
      pickedOwned,
    );
    expect(result).toEqual({ ok: true, deviceId: pickedOwned });
  });

  test("a device only shared with the owner is refused (INV-12)", () => {
    const result = resolveProjectDevice(
      source({
        devices: [
          {
            id: pickedShared,
            ownerId: "usr_someone1" as UserId,
            sandbox: true,
            rootless: true,
          },
        ],
      }),
      owner,
      pickedShared,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("device_not_owned");
  });

  test("an unknown device is refused like one the owner cannot use", () => {
    const result = resolveProjectDevice(
      source({ devices: [] }),
      owner,
      pickedShared,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("device_not_owned");
  });

  test("an owned device with no sandbox is refused", () => {
    const result = resolveProjectDevice(
      source({
        devices: [
          {
            id: pickedOwned,
            ownerId: owner,
            sandbox: false,
            rootless: false,
          },
        ],
      }),
      owner,
      pickedOwned,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("no_sandbox");
  });
});

describe("the device store as the resolver sees it (H-72)", () => {
  const device = (id: DeviceId, over: Partial<Device> = {}): Device => ({
    id,
    userId: owner,
    name: "PC",
    kind: "desktop",
    status: "online",
    sharedWith: [],
    policy: defaultDevicePolicy(),
    createdAt: 0,
    ...over,
  });

  test("only the device the operator named as the Hub host counts as D-14's rootless one, and none is named by default", () => {
    const devices = [device(hostId), device(pickedOwned)];
    const named = projectDeviceSource({
      devices: () => devices,
      hasSandbox: () => true,
      hostDeviceId: hostId,
    });
    expect(named.host()).toMatchObject({ id: hostId, rootless: true });
    expect(named.get(pickedOwned)).toMatchObject({ rootless: false });
    const unnamed = projectDeviceSource({
      devices: () => devices,
      hasSandbox: () => true,
    });
    expect(unnamed.host()).toBeNull();
    expect(resolveProjectDevice(unnamed, owner)).toMatchObject({
      ok: false,
      code: "no_device",
    });
  });

  test("a revoked device is no candidate, and a device whose node offers no sandbox has none", () => {
    const source = projectDeviceSource({
      devices: () => [device(hostId, { revokedAt: 1 }), device(pickedOwned)],
      hasSandbox: (id) => id === hostId,
      hostDeviceId: hostId,
    });
    expect(source.host()).toBeNull();
    expect(resolveProjectDevice(source, owner, pickedOwned)).toMatchObject({
      ok: false,
      code: "no_sandbox",
    });
  });
});

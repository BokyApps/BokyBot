/**
 * H-72: which device a project's sandbox runs on.
 *
 * The Hub host's own node is the default, and only where D-14's rootless Docker is set up
 * (INV-25: that node is never in the `docker` group). The owner may pick another device
 * per project at `project.create`, but it must be a device **the owner owns** and that has
 * N-11's sandbox. A device merely shared with the owner is refused: its real owner's
 * policy is not the project's to override (INV-12). A project with no device to run on is
 * refused with the reason, never silently run somewhere else.
 *
 * The decision is one tested function, so every refusal is too. `projectDeviceSource` feeds
 * it from the device store and the live nodes; which node is the Hub host's is the
 * operator's `BOKY_PROJECT_HOST_DEVICE`, set only once D-14's rootless Docker is.
 */
import type { Device, DeviceId, UserId } from "@bokybot/protocol";

/** What the resolver needs to know about one candidate device. */
export interface SandboxDevice {
  id: DeviceId;
  /** The user who owns it. `null` for the Hub's own host node. */
  ownerId: UserId | null;
  /** N-11's `sandbox` tool is present on the device. */
  sandbox: boolean;
  /** D-14's rootless Docker is set up (only the Hub's own host needs this). */
  rootless: boolean;
}

export interface ProjectDeviceSource {
  /** The Hub's own host node, if the Hub runs one. */
  host(): SandboxDevice | null;
  /** Looks up a device by id, whoever owns it. Never a share check. */
  get(id: DeviceId): SandboxDevice | null;
}

export type ProjectDeviceResult =
  | { ok: true; deviceId: DeviceId }
  | { ok: false; code: string; message: string };

/**
 * Settles the device a project runs on. `picked` is the owner's `project.create` choice;
 * absent means the Hub host. Refusals name the field and the rule, never a value.
 */
export function resolveProjectDevice(
  source: ProjectDeviceSource,
  ownerId: UserId,
  picked?: DeviceId,
): ProjectDeviceResult {
  if (picked === undefined) {
    const host = source.host();
    if (!host) {
      return {
        ok: false,
        code: "no_device",
        message:
          "workspace: the Hub host runs no node, so pick a device with a sandbox",
      };
    }
    if (!host.sandbox || !host.rootless) {
      return {
        ok: false,
        code: "host_no_sandbox",
        message:
          "workspace: the Hub host needs a rootless Docker or Podman sandbox, so pick a device",
      };
    }
    return { ok: true, deviceId: host.id };
  }
  const device = source.get(picked);
  // One refusal for "unknown", "revoked", "someone else's" and "not shared with you":
  // the caller is the owner, but the answer still should not be an existence oracle.
  if (!device || device.ownerId !== ownerId) {
    return {
      ok: false,
      code: "device_not_owned",
      message:
        "workspace: that device is not one you own, so it cannot host the project",
    };
  }
  if (!device.sandbox) {
    return {
      ok: false,
      code: "no_sandbox",
      message: "workspace: the device has no sandbox",
    };
  }
  return { ok: true, deviceId: device.id };
}

export interface DeviceSourceOptions {
  /** The owner's devices, and those shared with them. */
  devices: () => readonly Device[];
  /** Whether the device's live node offers N-11's `sandbox` tool right now. */
  hasSandbox: (id: DeviceId) => boolean;
  /**
   * The Hub host's node (`BOKY_PROJECT_HOST_DEVICE`, else DF-16's built-in device once it
   * has started): read on each lookup, since the built-in one registers after startup.
   */
  hostDeviceId?: DeviceId | (() => DeviceId | undefined) | undefined;
}

/** The resolver's view of the device store. A revoked device is no candidate at all. */
export function projectDeviceSource(
  options: DeviceSourceOptions,
): ProjectDeviceSource {
  const get = (id: DeviceId): SandboxDevice | null => {
    const device = options.devices().find((d) => d.id === id);
    if (!device || device.revokedAt !== undefined) return null;
    return {
      id: device.id,
      ownerId: device.userId,
      sandbox: options.hasSandbox(device.id),
      rootless: device.id === hostId(),
    };
  };
  const hostId = () =>
    typeof options.hostDeviceId === "function"
      ? options.hostDeviceId()
      : options.hostDeviceId;
  return {
    host: () => {
      const id = hostId();
      return id === undefined ? null : get(id);
    },
    get,
  };
}

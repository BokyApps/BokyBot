/**
 * Hub Sandbox Runtime Host resolver and owner diagnostics RPC (`sandbox.host.status`).
 *
 * Powers isolated containers (`sandbox`, `desktop`, `browser`, and scratch `files_*`) for
 * Sandboxed bots even when `allowedDevices: []` and even when the Hub itself runs inside a
 * container without a Docker/Podman socket (e.g. containerized Hub on Hilda backed by a
 * paired owner node running rootless Podman).
 *
 * Security invariants:
 * - Only Hub-owner devices (`device.userId === ownerId`, non-revoked, non-mobile) are ever
 *   eligible to serve as the Sandbox Runtime Host.
 * - Non-owners never see the Sandbox Runtime Host's device name or device ID.
 * - Every tool call routed to the Sandbox Runtime Host MUST carry a Hub-signed
 *   `ToolCallSandbox` with `isolated: true`, `roots: []`, and `user: callerUserId`.
 */
import {
  type Device,
  DeviceId,
  ErrorCode,
  RpcError,
  type SandboxContainerRuntime,
  type SandboxHostCandidate,
  type SandboxHostStatus,
  type UserId,
} from "@bokybot/protocol";
import type { ConnectionHandler } from "../handler.ts";
import type { LiveNode, NodeRegistry } from "../nodes/registry.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { HubConfigSettingsRepo } from "../storage/hub-config-settings.ts";
import type { Storage } from "../storage/index.ts";

export interface SandboxHostDeps {
  ownerId: UserId;
  devices: Pick<DevicesRepo, "list" | "get">;
  registry: Pick<NodeRegistry, "get">;
  hubDeviceId?: () => DeviceId | undefined;
  /** Env-configured Sandbox Host device (takes precedence over DB setting). */
  envDeviceId?: DeviceId | undefined;
  /** Live DB runtime settings so Settings changes apply without a Hub restart. */
  settings?: Pick<HubConfigSettingsRepo, "get"> | undefined;
}

export type ResolvedSandboxHost =
  | {
      ok: true;
      mode: "pinned" | "auto";
      deviceId: DeviceId;
      device: Device;
      node: LiveNode;
      runtime: SandboxContainerRuntime | null;
      isHubLocal: boolean;
    }
  | {
      ok: false;
      code: "sandbox_host_offline" | "no_sandbox_host";
      message: string;
    };

function detectedRuntime(device: Device): SandboxContainerRuntime | null {
  const reported = device.info?.containerRuntime;
  if (reported === "podman" || reported === "docker") return reported;
  if (reported === null) return null;
  const tools = device.info?.tools ?? [];
  if (tools.some((t) => t.name === "podman")) return "podman";
  if (tools.some((t) => t.name === "docker")) return "docker";
  return null;
}

function isEligibleDevice(device: Device): boolean {
  if (device.revokedAt !== undefined) return false;
  if (device.kind === "mobile") return false;
  if (device.info?.os === "android") return false;
  return true;
}

function readConfiguredDeviceId(deps: SandboxHostDeps): {
  deviceId: DeviceId | null;
  fromEnv: boolean;
} {
  if (deps.envDeviceId !== undefined) {
    return { deviceId: deps.envDeviceId, fromEnv: true };
  }
  const stored = deps.settings?.get("sandboxHostDevice");
  if (stored && typeof stored.value === "string") {
    const parsed = DeviceId.safeParse(stored.value);
    if (parsed.success) {
      return { deviceId: parsed.data, fromEnv: false };
    }
  }
  return { deviceId: null, fromEnv: false };
}

function candidateRank(
  device: Device,
  isHubLocal: boolean,
  runtime: SandboxContainerRuntime | null,
): number {
  let score = 0;
  // Confirmed container runtime strongly outranks unconfirmed nodes.
  if (runtime === "podman") score += 1000;
  else if (runtime === "docker") score += 900;
  // Direct Hub-local node with container runtime is preferred when available.
  if (isHubLocal && runtime !== null) score += 500;
  // Server and Linux hosts are much better suited than laptops.
  if (device.kind === "server") score += 200;
  if (device.info?.os === "linux") score += 100;
  // Explicitly reported `null` runtime (no docker/podman installed) goes last.
  if (device.info?.containerRuntime === null) score -= 500;
  return score;
}

export function resolveSandboxHost(
  deps: SandboxHostDeps,
  callerUserId?: UserId,
): ResolvedSandboxHost {
  const { deviceId: configuredId } = readConfiguredDeviceId(deps);
  const hubLocalId = deps.hubDeviceId?.();
  const isOwnerCaller =
    callerUserId === undefined || callerUserId === deps.ownerId;

  if (configuredId !== null) {
    const device = deps.devices.get(deps.ownerId, configuredId);
    if (!device || !isEligibleDevice(device)) {
      return {
        ok: false,
        code: "sandbox_host_offline",
        message:
          "The configured sandbox host is not available right now. Check Settings → Security and Approvals to choose an online container-capable host.",
      };
    }
    const node = deps.registry.get(configuredId);
    if (!node?.tools.has("sandbox")) {
      return {
        ok: false,
        code: "sandbox_host_offline",
        message:
          "The configured sandbox host is offline right now. Bring it online or switch Sandbox Runtime Host back to Auto in Settings.",
      };
    }
    return {
      ok: true,
      mode: "pinned",
      deviceId: configuredId,
      device,
      node,
      runtime: detectedRuntime(device),
      isHubLocal: hubLocalId === configuredId,
    };
  }

  const eligible = deps.devices
    .list(deps.ownerId)
    .filter((d) => isEligibleDevice(d))
    .flatMap((device) => {
      const node = deps.registry.get(device.id);
      if (!node?.tools.has("sandbox")) return [];
      const runtime = detectedRuntime(device);
      const isHubLocal = hubLocalId === device.id;
      // Non-owner callers never auto-land on an owner's personal desktop/laptop without
      // the owner explicitly pinning a Sandbox Runtime Host (Hub-local and server hosts are OK).
      if (!isOwnerCaller && !isHubLocal && device.kind !== "server") {
        return [];
      }
      return [{ device, node, runtime, isHubLocal }];
    });

  // Skip nodes that explicitly confirmed having no container runtime unless none else exist.
  const viable = eligible.filter(
    (entry) => entry.device.info?.containerRuntime !== null,
  );
  const pool = viable.length > 0 ? viable : eligible;
  if (pool.length === 0) {
    return {
      ok: false,
      code: "no_sandbox_host",
      message:
        "No container-capable sandbox host is online right now. Connect a Linux/desktop BokyBot node with Podman or Docker so sandboxed bots can run their isolated sandbox, browser, and desktop.",
    };
  }

  pool.sort((a, b) => {
    const diff =
      candidateRank(b.device, b.isHubLocal, b.runtime) -
      candidateRank(a.device, a.isHubLocal, a.runtime);
    if (diff !== 0) return diff;
    return a.device.createdAt - b.device.createdAt;
  });

  const best = pool[0];
  if (!best) {
    return {
      ok: false,
      code: "no_sandbox_host",
      message:
        "No container-capable sandbox host is online right now. Connect a Linux/desktop BokyBot node with Podman or Docker so sandboxed bots can run their isolated sandbox, browser, and desktop.",
    };
  }
  return {
    ok: true,
    mode: "auto",
    deviceId: best.device.id,
    device: best.device,
    node: best.node,
    runtime: best.runtime,
    isHubLocal: best.isHubLocal,
  };
}

export function getSandboxHostStatus(deps: SandboxHostDeps): SandboxHostStatus {
  const { deviceId: configuredDeviceId, fromEnv: configuredFromEnv } =
    readConfiguredDeviceId(deps);
  const hubLocalId = deps.hubDeviceId?.();
  const resolved = resolveSandboxHost(deps);

  const candidates: SandboxHostCandidate[] = deps.devices
    .list(deps.ownerId)
    .filter((d) => isEligibleDevice(d))
    .map((d) => {
      const node = deps.registry.get(d.id);
      return {
        deviceId: d.id,
        name: d.name,
        online: node?.tools.has("sandbox") === true,
        ...(d.info?.os ? { os: d.info.os } : {}),
        kind: d.kind,
        runtime: detectedRuntime(d),
        isHubLocal: hubLocalId === d.id,
      };
    });

  if (resolved.ok) {
    return {
      mode: resolved.mode,
      configuredDeviceId,
      configuredFromEnv,
      activeDeviceId: resolved.deviceId,
      activeDeviceName: resolved.device.name,
      online: true,
      runtime: resolved.runtime,
      isHubLocal: resolved.isHubLocal,
      candidates,
    };
  }

  return {
    mode: configuredDeviceId !== null ? "pinned" : "none",
    configuredDeviceId,
    configuredFromEnv,
    activeDeviceId: null,
    activeDeviceName: null,
    online: false,
    runtime: null,
    isHubLocal: false,
    reason: resolved.message,
    candidates,
  };
}

export function sandboxHostHandler(
  deps: SandboxHostDeps & { storage: Pick<Storage, "users"> },
): ConnectionHandler {
  return {
    client: {
      methods: {
        "sandbox.host.status": (conn) => {
          const user = deps.storage.users.get(conn.identity.userId);
          if (user?.role !== "owner" || user.disabled) {
            throw new RpcError(ErrorCode.Forbidden, "not allowed");
          }
          return getSandboxHostStatus(deps);
        },
      },
    },
  };
}

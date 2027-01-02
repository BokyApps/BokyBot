import {
  canonicalJson,
  type Device,
  type DeviceId,
  type DeviceInfo,
  type DeviceKind,
  type DevicePolicy,
  ErrorCode,
  RpcError,
  type SandboxMode,
  type ToolSpec,
  type UserId,
} from "@bokybot/protocol";
import { CLOSE, type NodeConnection } from "../connection.ts";
import { type Logger, silentLogger } from "../log.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { NewEvent } from "../storage/events.ts";

export interface DeviceEventSink {
  publish(userId: UserId, event: NewEvent): void;
}

export interface LiveNode {
  readonly deviceId: DeviceId;
  readonly userId: UserId;
  readonly conn: NodeConnection;
  readonly tools: ReadonlySet<string>;
  mcp: ReadonlyMap<string, ToolSpec>;
  readonly maxSandboxMode?: SandboxMode | undefined;
  readonly features: ReadonlySet<string>;
  mcpListed: readonly ToolSpec[];
  readonly connectedAt: number;
}

export type DisconnectReason = "revoked" | "disconnected";

export interface NodeRegistryOptions {
  devices: DevicesRepo;
  events?: DeviceEventSink;
  logger?: Logger;
  now?: () => number;
  autoEnroll?: boolean;
  onDisconnect?: (deviceId: DeviceId, reason: DisconnectReason) => void;
  onDeviceInfo?: (userId: UserId, deviceId: DeviceId, info: DeviceInfo) => void;
  newDevicePolicy?: (userId: UserId) => DevicePolicy;
}

const REPLACED_REASON = "replaced by a newer connection";

export function kindFor(info: DeviceInfo): DeviceKind {
  return info.os === "android" || info.os === "ios" ? "mobile" : "desktop";
}

export function audienceOf(device: Device): UserId[] {
  return [...new Set([device.userId, ...device.sharedWith])];
}

export function createNodeRegistry(options: NodeRegistryOptions) {
  const { devices } = options;
  const log = options.logger ?? silentLogger;
  const now = options.now ?? Date.now;
  const live = new Map<DeviceId, LiveNode>();
  const liveListeners = new Set<(node: LiveNode, device: Device) => void>();

  const viewFor = (device: Device, viewer: UserId): Device =>
    typeof devices.viewFor === "function"
      ? devices.viewFor(viewer, device)
      : viewer === device.userId
        ? device
        : { ...device, sharedWith: [] };

  const publish = (device: Device, make: (d: Device) => NewEvent): void => {
    const sink = options.events;
    if (!sink) return;
    for (const userId of audienceOf(device)) {
      try {
        sink.publish(userId, make(viewFor(device, userId)));
      } catch (err) {
        log.error("device event publish failed", { deviceId: device.id, err });
      }
    }
  };

  const statusEvent =
    (ts: number) =>
    (d: Device): NewEvent => ({
      ts,
      type: "device.status",
      data: {
        deviceId: d.id,
        status: d.status,
        ...(d.lastSeenAt !== undefined ? { lastSeenAt: d.lastSeenAt } : {}),
      },
    });

  const get = (deviceId: DeviceId): LiveNode | undefined => {
    const node = live.get(deviceId);
    return node && !node.conn.closed ? node : undefined;
  };

  const auditClose = (conn: NodeConnection, reason: string): void => {
    log.warn("node connection closed by the hub", {
      audit: "connection.closed",
      conn: conn.id,
      role: "node",
      userId: conn.identity.userId,
      deviceId: conn.identity.deviceId,
      reason,
      ip: conn.remoteAddress,
    });
    conn.close(CLOSE.policy, reason);
  };

  const promote = (conn: NodeConnection): void => {
    if (conn.closed) return;
    const { deviceId, userId } = conn.identity;
    const info = conn.hello.device;
    const ts = now();
    const before = devices.get(userId, deviceId);
    if (!before || before.revokedAt !== undefined) {
      auditClose(conn, "device is revoked");
      return;
    }
    const device = devices.update(userId, deviceId, {
      status: "online",
      lastSeenAt: ts,
      info,
    });
    if (!device) {
      auditClose(conn, "device is not registered");
      return;
    }

    const previous = live.get(deviceId);
    const node: LiveNode = {
      deviceId,
      userId,
      conn,
      tools: new Set(conn.hello.tools),
      mcp: new Map(),
      mcpListed: [],
      maxSandboxMode: conn.hello.maxSandboxMode,
      features: new Set(conn.hello.features ?? []),
      connectedAt: ts,
    };
    live.set(deviceId, node);
    if (previous && previous.conn !== conn && !previous.conn.closed) {
      auditClose(previous.conn, REPLACED_REASON);
    }
    if (options.onDeviceInfo) {
      try {
        options.onDeviceInfo(userId, deviceId, info);
      } catch (err) {
        log.error("device info hook failed", { deviceId, err });
      }
    }
    if (
      before.info === undefined ||
      canonicalJson(before.info) !== canonicalJson(info)
    ) {
      publish(device, (d) => ({
        ts,
        type: "device.updated",
        data: { device: d },
      }));
    }
    if (!previous) publish(device, statusEvent(ts));
    for (const listener of [...liveListeners]) {
      try {
        listener(node, device);
      } catch (err) {
        log.error("live-node listener failed", { deviceId, err });
      }
    }
  };

  return {
    open(conn: NodeConnection): void {
      const { deviceId, userId, deviceName } = conn.identity;
      const existing = devices.get(userId, deviceId);
      if (existing?.revokedAt !== undefined) {
        throw new RpcError(ErrorCode.Forbidden, "device is revoked");
      }
      if (!existing) {
        if (!options.autoEnroll) {
          throw new RpcError(ErrorCode.Forbidden, "device is not registered");
        }
        devices.create(userId, {
          id: deviceId,
          name: deviceName.trim() || "node",
          kind: kindFor(conn.hello.device),
          status: "offline",
          createdAt: now(),
          ...(options.newDevicePolicy
            ? { policy: options.newDevicePolicy(userId) }
            : {}),
        });
        log.info("device enrolled", { deviceId, userId });
      }
      void conn.whenReady().then(
        (ready) => {
          if (!ready) return;
          try {
            promote(conn);
          } catch (err) {
            log.error("node registration failed", { conn: conn.id, err });
            auditClose(conn, "registration failed");
          }
        },
        (err: unknown) =>
          log.error("node readiness failed", { conn: conn.id, err }),
      );
    },
    close(conn: NodeConnection): void {
      const { deviceId, userId } = conn.identity;
      if (live.get(deviceId)?.conn !== conn) return;
      live.delete(deviceId);
      const ts = now();
      const device = devices.update(userId, deviceId, {
        status: "offline",
        lastSeenAt: ts,
      });
      if (!device) {
        log.debug("closed node's device is gone", { deviceId });
        return;
      }
      publish(device, statusEvent(ts));
    },
    get,
    onLive(listener: (node: LiveNode, device: Device) => void): () => void {
      liveListeners.add(listener);
      return () => {
        liveListeners.delete(listener);
      };
    },
    isOnline: (deviceId: DeviceId) => get(deviceId) !== undefined,
    list: (): LiveNode[] => [...live.values()].filter((n) => !n.conn.closed),
    disconnect(deviceId: DeviceId, reason: DisconnectReason = "disconnected") {
      options.onDisconnect?.(deviceId, reason);
      const node = live.get(deviceId);
      if (!node || node.conn.closed) return false;
      auditClose(
        node.conn,
        reason === "revoked" ? "device is revoked" : "disconnected by the hub",
      );
      return true;
    },
  };
}

export type NodeRegistry = ReturnType<typeof createNodeRegistry>;

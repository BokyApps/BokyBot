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

/**
 * Where device events go. H-03's event stream (`createEventStream`) satisfies this
 * structurally. `publish` is called once per member of the audience (the owner and each
 * sharee, PR-27), so the sink never has to work out who may see a device.
 */
export interface DeviceEventSink {
  publish(userId: UserId, event: NewEvent): void;
}

/** A node that is connected and authenticated right now. */
export interface LiveNode {
  readonly deviceId: DeviceId;
  /** The device's owner: who the connection authenticated as. */
  readonly userId: UserId;
  readonly conn: NodeConnection;
  /** Tool names the node advertised in `node.hello`. Untrusted: it can only narrow what we send. */
  readonly tools: ReadonlySet<string>;
  /**
   * MCP tools this connection listed (H-45), by Hub name. Untrusted; replaced by each
   * `mcp.tools`, and gone with the connection.
   */
  mcp: ReadonlyMap<string, ToolSpec>;
  /**
   * The node's own `maxSandboxMode` (SB-04, OQ-09), as its hello reported it: the most a
   * bot may reach on this device. The Hub caps a run with it (SB-03b). Absent: the node
   * said nothing, so the Hub caps nothing.
   */
  readonly maxSandboxMode?: SandboxMode | undefined;
  /**
   * OB-92: the feature-gated Hub→node methods its hello named (`node.hello` `features`).
   * Untrusted: it only narrows what the Hub sends (a node that lies gets MethodNotFound).
   */
  readonly features: ReadonlySet<string>;
  /**
   * Everything that connection listed, cleaned, whether or not it may be offered: what
   * `mcp` is worked out from again when its owner approves a tool or changes a server
   * (SEC-41).
   */
  mcpListed: readonly ToolSpec[];
  readonly connectedAt: number;
}

/** Why the Hub itself ended a device's connection. */
export type DisconnectReason = "revoked" | "disconnected";

export interface NodeRegistryOptions {
  devices: DevicesRepo;
  events?: DeviceEventSink;
  logger?: Logger;
  now?: () => number;
  /**
   * Create the device row the first time an authenticated node connects with an id the
   * Hub has never seen. Default **false**: a node must belong to a device that already
   * exists (H-12 pairing creates it). M1's bootstrap-token wiring turns it on, for the same
   * reason `auth.ts` lets a node derive its own id: holding the token already grants
   * everything in M1. The owner's `users` row must exist (foreign key), or the node is
   * refused.
   */
  autoEnroll?: boolean;
  /**
   * Called by `disconnect()` before the connection is closed, so the router can end the
   * device's pending calls at once instead of letting them run into their timeout.
   */
  onDisconnect?: (deviceId: DeviceId, reason: DisconnectReason) => void;
  /**
   * Called when a device goes live with the `DeviceInfo` its hello reported (untrusted, the
   * node's own word), for M-03's device facts. Errors are logged; the connection stays up.
   */
  onDeviceInfo?: (userId: UserId, deviceId: DeviceId, info: DeviceInfo) => void;
  /** The policy an enrolled device starts with: its user's approval mode (H-13). */
  newDevicePolicy?: (userId: UserId) => DevicePolicy;
}

const REPLACED_REASON = "replaced by a newer connection";

/** Phones and tablets are `mobile`; anything else that runs a node defaults to `desktop`. */
export function kindFor(info: DeviceInfo): DeviceKind {
  return info.os === "android" || info.os === "ios" ? "mobile" : "desktop";
}

/** Owner first, then sharees, without repeats. */
export function audienceOf(device: Device): UserId[] {
  return [...new Set([device.userId, ...device.sharedWith])];
}

/** A non-owner never learns who else a device is shared with (storage/devices.ts). */
function viewFor(device: Device, viewer: UserId): Device {
  return viewer === device.userId ? device : { ...device, sharedWith: [] };
}

/**
 * Tracks which devices have a live node connection (H-06).
 *
 * - The connection is keyed by the deviceId it **authenticated** as (`conn.identity`),
 *   never by anything the node sends later (PR-11, INV-03).
 * - `open` (the handler's `onOpen`) only decides whether the node may connect: a revoked
 *   device, or one that doesn't exist and isn't enrolled, is refused with `Forbidden`, which
 *   a node doesn't retry. Nothing changes for the device yet, because another handler's
 *   `onOpen` may still refuse the peer.
 * - Once the auth reply has gone out (`conn.whenReady()`), the connection becomes the
 *   device's live one. A device has one live connection (PR-11): an older one is closed with
 *   1008, which a well-behaved node treats as final, and the takeover is audited (until H-14,
 *   a warn line with `audit: "connection.closed"`). A second auth that fails therefore never
 *   knocks the healthy connection offline.
 * - Becoming live persists `status: online`, `lastSeenAt` and the hello's `DeviceInfo`, and
 *   emits `device.status` (plus `device.updated` when the info changed) to the owner and
 *   every sharee (PR-27). Closing the live connection marks the device offline the same way.
 */
export function createNodeRegistry(options: NodeRegistryOptions) {
  const { devices } = options;
  const log = options.logger ?? silentLogger;
  const now = options.now ?? Date.now;
  const live = new Map<DeviceId, LiveNode>();
  /** NU-01: told each time a connection becomes a device's live one. */
  const liveListeners = new Set<(node: LiveNode, device: Device) => void>();

  const publish = (device: Device, make: (d: Device) => NewEvent): void => {
    const sink = options.events;
    if (!sink) return;
    for (const userId of audienceOf(device)) {
      try {
        sink.publish(userId, make(viewFor(device, userId)));
      } catch (err) {
        // Losing an event must not take the connection down; a client resyncs on replay.
        log.error("device event publish failed", {
          deviceId: device.id,
          err,
        });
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

  const sameInfo = (a: DeviceInfo | undefined, b: DeviceInfo): boolean =>
    a !== undefined && canonicalJson(a) === canonicalJson(b);

  const get = (deviceId: DeviceId): LiveNode | undefined => {
    const node = live.get(deviceId);
    return node && !node.conn.closed ? node : undefined;
  };

  /** Closes a connection on the Hub's own initiative, with an audit line (H-14 stand-in). */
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

  /** The auth reply has gone out: this connection is now the device's live one. */
  const promote = (conn: NodeConnection): void => {
    if (conn.closed) return;
    const { deviceId, userId } = conn.identity;
    const info = conn.hello.device;
    const ts = now();
    const before = devices.get(userId, deviceId);
    // Revoked between onOpen and now: fail closed.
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
      // Registered first, so the old connection's onClose sees it is no longer live and
      // leaves the device online.
      auditClose(previous.conn, REPLACED_REASON);
    }

    if (options.onDeviceInfo) {
      try {
        options.onDeviceInfo(userId, deviceId, info);
      } catch (err) {
        log.error("device info hook failed", { deviceId, err });
      }
    }

    if (!sameInfo(before.info, info)) {
      publish(device, (d) => ({
        ts,
        type: "device.updated",
        data: { device: d },
      }));
    }
    // A replaced connection isn't a status change: the device never went offline.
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
    /** `node.onOpen`: may this node connect? Throws `RpcError(Forbidden)` to refuse it. */
    open(conn: NodeConnection): void {
      const { deviceId, userId, deviceName } = conn.identity;
      const info = conn.hello.device;

      // Owner-scoped: a device id that belongs to someone else reads as missing (INV-04).
      const existing = devices.get(userId, deviceId);
      if (existing?.revokedAt !== undefined) {
        throw new RpcError(ErrorCode.Forbidden, "device is revoked");
      }
      if (!existing) {
        if (!options.autoEnroll) {
          throw new RpcError(ErrorCode.Forbidden, "device is not registered");
        }
        // Created offline: it only goes online once the connection is live. Throws on a
        // foreign key or id clash, which refuses the node (fail closed).
        const ts = now();
        devices.create(userId, {
          id: deviceId,
          name: deviceName.trim() || "node",
          kind: kindFor(info),
          status: "offline",
          createdAt: ts,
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

    /** `node.onClose`: forget the connection if it is the live one. */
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

    /** The live connection for a device, if any. A connection still authenticating isn't one. */
    get,

    /**
     * NU-01: calls `listener` each time a connection becomes a device's live one (after the
     * device row has the hello's info). Returns the unsubscribe.
     */
    onLive(listener: (node: LiveNode, device: Device) => void): () => void {
      liveListeners.add(listener);
      return () => {
        liveListeners.delete(listener);
      };
    },

    isOnline(deviceId: DeviceId): boolean {
      return get(deviceId) !== undefined;
    },

    list(): LiveNode[] {
      return [...live.values()].filter((n) => !n.conn.closed);
    },

    /**
     * Ends a device's live connection, e.g. when it is revoked (INV-17, H-12): its pending
     * calls fail at once (`onDisconnect`), then the socket closes with 1008 so the node
     * doesn't reconnect on its own. False if it wasn't connected.
     */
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

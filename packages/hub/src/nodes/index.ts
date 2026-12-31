import type { Device, DeviceId, NodeToHub, UserId } from "@bokybot/protocol";
import {
  type InheritedDeviceScope,
  inheritedDevice,
} from "../bots/inherited-devices.ts";
import type { NodeConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import { mcpSpecs } from "./mcp.ts";
import type { McpPins } from "./mcp-pins.ts";
import {
  assignDeviceHandles,
  type DeviceHandle,
  type DevicePromptOptions,
  renderDevicePrompt,
  resolveDeviceHandle,
} from "./prompt.ts";
import {
  createNodeRegistry,
  type NodeRegistry,
  type NodeRegistryOptions,
} from "./registry.ts";
import {
  createToolRouter,
  type ToolRouter,
  type ToolRouterOptions,
} from "./router.ts";

export { folderHandler } from "./folders.ts";
export * from "./mcp.ts";
export * from "./mcp-pins.ts";
export * from "./prompt.ts";
export * from "./registry.ts";
export * from "./router.ts";
export * from "./terminal-sessions.ts";

export type NodeServiceOptions = NodeRegistryOptions &
  ToolRouterOptions & { mcpPins?: McpPins };

export interface NodeHandler {
  node: PeerHandler<typeof NodeToHub, NodeConnection>;
}

export interface DeviceDirectory {
  readonly handles: readonly DeviceHandle[];
  readonly online: readonly DeviceHandle[];
  prompt(options?: DevicePromptOptions): string;
  resolve(handle: string): DeviceId | null;
}

export interface NodeService {
  handler: NodeHandler;
  registry: NodeRegistry;
  router: ToolRouter;
  onlineDevices(userId: UserId): Device[];
  /**
   * The devices `userId` can target. `inherited` (multi-user S3) adds the devices a shared
   * bot's run inherits from the bot's owner, for that run only.
   */
  deviceDirectory(
    userId: UserId,
    inherited?: InheritedDeviceScope | null,
  ): DeviceDirectory;
  devicePrompt(userId: UserId, options?: DevicePromptOptions): string;
  refreshMcp(deviceId: DeviceId): void;
  close(): void;
}

export function createNodeService(options: NodeServiceOptions): NodeService {
  const attachments = options.attachments;
  let router: ToolRouter | undefined;
  const registry = createNodeRegistry({
    ...options,
    onDisconnect: (deviceId, reason) => {
      router?.failDevice(deviceId, reason);
      options.onDisconnect?.(deviceId, reason);
    },
  });
  const tools = createToolRouter(registry, options);
  router = tools;
  const listed = new WeakSet<NodeConnection>();

  const deviceDirectory = (
    userId: UserId,
    inherited?: InheritedDeviceScope | null,
  ): DeviceDirectory => {
    const accessible = options.devices.listAccessible(userId);
    const seen = new Set<DeviceId>(accessible.map((d) => d.id));
    const borrowed = (inherited?.deviceIds ?? [])
      .filter((id) => !seen.has(id))
      .map((id) => inheritedDevice(options.devices, userId, inherited, id))
      .filter((d): d is Device => d !== null)
      .map((d) => ({ ...d, sharedWith: [] }));
    const handles = assignDeviceHandles([...accessible, ...borrowed], userId);
    const online = handles.filter((h) => registry.isOnline(h.device.id));
    return {
      handles,
      online,
      prompt: (opts = {}) => renderDevicePrompt(online, opts),
      resolve: (handle) => resolveDeviceHandle(handles, handle),
    };
  };

  return {
    handler: {
      node: {
        onOpen: (conn) => registry.open(conn),
        onClose: (conn) => {
          attachments?.dropConnection(conn);
          registry.close(conn);
        },
        methods: {
          "tool.result": (conn, params) => tools.handleResult(conn, params),
          "tool.progress": (conn, params) => tools.handleProgress(conn, params),
          ...(attachments
            ? {
                "attachment.put": (conn, params) =>
                  attachments.put(conn, params, tools.isPendingCall),
              }
            : {}),
          "mcp.tools": (conn, params) => {
            const node = registry.get(conn.identity.deviceId);
            if (!node || node.conn !== conn) return { accepted: 0 };
            if (listed.has(conn)) return { accepted: node.mcp.size };
            listed.add(conn);
            const specs = mcpSpecs(params);
            node.mcpListed = specs;
            const offered = options.mcpPins
              ? options.mcpPins.sync(node.userId, node.deviceId, specs)
              : specs;
            node.mcp = new Map(offered.map((s) => [s.name, s]));
            return { accepted: offered.length };
          },
        },
      },
    },
    registry,
    router: tools,
    onlineDevices: (userId) =>
      options.devices
        .listAccessible(userId)
        .filter((d) => registry.isOnline(d.id)),
    deviceDirectory,
    devicePrompt: (userId, opts = {}) => deviceDirectory(userId).prompt(opts),
    refreshMcp: (deviceId) => {
      const node = registry.get(deviceId);
      if (!node || !options.mcpPins) return;
      const offered = options.mcpPins.allowed(
        node.userId,
        deviceId,
        node.mcpListed,
      );
      node.mcp = new Map(offered.map((s) => [s.name, s]));
    },
    close: () => tools.close(),
  };
}

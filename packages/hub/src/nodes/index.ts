/**
 * Node registry and tool router (H-06).
 *
 *   const nodes = createNodeService({ devices: storage.devices, events: stream, logger });
 *   startHub(config, { handler: composeHandlers(nodes.handler, ...) });
 *   const dir = nodes.deviceDirectory(userId);       // once per run
 *   const prompt = dir.prompt({ defaultDeviceId });
 *   const deviceId = dir.resolve(modelArgs.device); // null: unknown handle
 *   const result = await nodes.router.call({ userId, deviceId, allowedDevices, tool, args, risk });
 *
 * `handler` plugs into the connection layer (`node.onOpen/onClose`, `tool.result`,
 * `tool.progress`); `router.call` is what the agent loop (H-05) dispatches through.
 */
import type { Device, DeviceId, NodeToHub, UserId } from "@bokybot/protocol";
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

export * from "./mcp.ts";
export * from "./mcp-pins.ts";
export * from "./prompt.ts";
export * from "./registry.ts";
export * from "./router.ts";
export * from "./terminal-sessions.ts";

export type NodeServiceOptions = NodeRegistryOptions &
  ToolRouterOptions & {
    /**
     * SEC-41's pins: what each node's MCP list may offer. Without it every listed tool is
     * offered (H-45 as it was), so the assembled Hub always passes one.
     */
    mcpPins?: McpPins;
  };

export interface NodeHandler {
  node: PeerHandler<typeof NodeToHub, NodeConnection>;
}

/**
 * One user's devices with their handles, taken once (per run): the prompt and the resolver
 * must use the same list, or a handle could point at a different device than the model saw.
 */
export interface DeviceDirectory {
  /** Every device the user may target (owned first), online or not. */
  readonly handles: readonly DeviceHandle[];
  /** The online subset, in the same order. */
  readonly online: readonly DeviceHandle[];
  /** `renderDevicePrompt` over `online`. */
  prompt(options?: DevicePromptOptions): string;
  /** A handle back to a device id; null if unknown or ambiguous. */
  resolve(handle: string): DeviceId | null;
}

export interface NodeService {
  /** Plug into `startHub({ handler })`, alone or through `composeHandlers`. */
  handler: NodeHandler;
  registry: NodeRegistry;
  router: ToolRouter;
  /** Devices the user may target (owned or shared, not revoked) that are online now. */
  onlineDevices(userId: UserId): Device[];
  /** A snapshot of the user's devices and handles (see `DeviceDirectory`). */
  deviceDirectory(userId: UserId): DeviceDirectory;
  /** Shorthand for `deviceDirectory(userId).prompt(options)`. */
  devicePrompt(userId: UserId, options?: DevicePromptOptions): string;
  /** Works out a live node's offered MCP tools again (an approval or a mode changed). */
  refreshMcp(deviceId: DeviceId): void;
  /** Ends pending calls and refuses new ones (Hub shutdown). Connections are the server's. */
  close(): void;
}

export function createNodeService(options: NodeServiceOptions): NodeService {
  const attachments = options.attachments;
  // The registry tells the router when the Hub cuts a device off (revocation, INV-17).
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

  const deviceDirectory = (userId: UserId): DeviceDirectory => {
    const handles = assignDeviceHandles(
      options.devices.listAccessible(userId),
      userId,
    );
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
          // A gone node's unfinished image uploads will never be claimed (U-23).
          attachments?.dropConnection(conn);
          registry.close(conn);
        },
        methods: {
          "tool.result": (conn, params) => tools.handleResult(conn, params),
          "tool.progress": (conn, params) => tools.handleProgress(conn, params),
          // U-23: one chunk of an image the node is uploading for a call it is running. The
          // router's pending map is the gate: nothing stages for a call that isn't live.
          ...(attachments
            ? {
                "attachment.put": (conn, params) =>
                  attachments.put(conn, params, tools.isPendingCall),
              }
            : {}),
          "mcp.tools": (conn, params) => {
            const node = registry.get(conn.identity.deviceId);
            // Only the live connection speaks for the device (a replaced one can't).
            if (!node || node.conn !== conn) return { accepted: 0 };
            // Once per connection: checking a list costs real time, and a node that resends
            // it in a loop must not keep the Hub busy (H-45 review M2).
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
export { folderHandler } from "./folders.ts";

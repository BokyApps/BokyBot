/** DF-65: owner feature switches gating sharing, routines, projects, and devices. */
import {
  type BotId,
  type DeviceId,
  ErrorCode,
  type HubFeature,
  type HubSettingKey,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { widensHubSetting } from "./accounts/step-up.ts";
import type { ClientConnection, NodeConnection } from "./connection.ts";
import type { ConnectionHandler } from "./handler.ts";
import type { Logger } from "./log.ts";
import type { Storage } from "./storage/index.ts";
import { type HubTool, toolError } from "./tools/types.ts";

const AREA: Record<HubFeature, string> = {
  sharing: "Bot sharing is",
  routines: "Routines are",
  projects: "Tasks are",
  devices: "Devices are",
};

export const turnedOff = (feature: HubFeature): RpcError =>
  new RpcError(ErrorCode.Forbidden, `${AREA[feature]} turned off for now`);

export function assertFeature(
  on: (feature: HubFeature) => boolean,
  feature: HubFeature,
): void {
  if (!on(feature)) throw turnedOff(feature);
}

export function featureTool(
  tool: HubTool,
  feature: HubFeature,
  on: (feature: HubFeature) => boolean,
): HubTool {
  const innerApprovalFor = tool.approvalFor;
  return {
    ...tool,
    ...(innerApprovalFor
      ? {
          approvalFor: (args, ctx) =>
            on(feature) ? innerApprovalFor(args, ctx) : null,
        }
      : {}),
    offeredTo: (userId, bot) =>
      on(feature) && (tool.offeredTo?.(userId, bot) ?? true),
    run: async (args, ctx) =>
      on(feature)
        ? tool.run(args, ctx)
        : toolError("forbidden", turnedOff(feature).message),
  };
}

export interface FeatureGateOptions {
  on(feature: HubFeature): boolean;
  hubDevice(): DeviceId | undefined;
  ownsBot(userId: UserId, botId: BotId): boolean;
  logger: Pick<Logger, "info">;
}

function needs(
  method: string,
  params: unknown,
  userId: UserId,
  options: FeatureGateOptions,
): HubFeature[] {
  const p = (params ?? {}) as {
    deviceId?: unknown;
    visibility?: unknown;
    sharedWith?: unknown[];
    botId?: BotId;
    botIds?: BotId[];
  };
  const area = method.slice(0, method.indexOf("."));
  if (area === "routine") return ["routines"];
  if (area === "project" || area === "task") return ["projects"];
  const out: HubFeature[] = [];
  if (method.startsWith("device.")) out.push("devices");
  if (
    (method === "fs.listDirs" || method === "fs.mkdir") &&
    (options.hubDevice() === undefined || p.deviceId !== options.hubDevice())
  ) {
    out.push("devices");
  }
  if (
    method === "device.share" ||
    method.startsWith("device.share.") ||
    method === "bot.shareTargets" ||
    method === "bot.memberConversations" ||
    method === "bot.readConversation" ||
    method.startsWith("brain.share.") ||
    method.startsWith("brain.spend.") ||
    method.startsWith("room.") ||
    ((method === "bot.create" || method === "bot.update") &&
      ((p.visibility !== undefined && p.visibility !== "personal") ||
        (p.sharedWith?.length ?? 0) > 0)) ||
    (method === "conversation.setBots" &&
      p.botIds?.some((id) => !options.ownsBot(userId, id))) ||
    (method === "conversation.createTopic" &&
      p.botId !== undefined &&
      !options.ownsBot(userId, p.botId))
  ) {
    out.push("sharing");
  }
  return out;
}

export function requireFeatures(
  handler: ConnectionHandler,
  options: FeatureGateOptions,
): ConnectionHandler {
  const methods = handler.client?.methods;
  const gated: Record<string, unknown> = { ...methods };
  for (const [name, inner] of Object.entries(methods ?? {})) {
    if (typeof inner !== "function") continue;
    gated[name] = (conn: ClientConnection, params: unknown) => {
      for (const feature of needs(
        name,
        params,
        conn.identity.userId,
        options,
      )) {
        assertFeature(options.on, feature);
      }
      return (inner as (c: ClientConnection, p: unknown) => unknown)(
        conn,
        params,
      );
    };
  }
  const node = handler.node;
  return {
    ...handler,
    ...(handler.client
      ? {
          client: {
            ...handler.client,
            methods: gated as NonNullable<typeof methods>,
          },
        }
      : {}),
    ...(node
      ? {
          node: {
            ...node,
            onOpen: (conn: NodeConnection) => {
              const deviceId = conn.identity.deviceId;
              if (!options.on("devices") && deviceId !== options.hubDevice()) {
                options.logger.info(
                  "a device was refused: devices are turned off for now",
                  { deviceId },
                );
                throw turnedOff("devices");
              }
              return node.onOpen?.(conn);
            },
          },
        }
      : {}),
  } as ConnectionHandler;
}

export interface HubSettingsHandlerOptions {
  storage: Pick<Storage, "db" | "users" | "audit" | "hubSettings">;
  onChange?(key: HubSettingKey, value: boolean): void;
  onTasksToggle?(value: boolean): void;
  now?: () => number;
  stepUp(conn: ClientConnection, strict?: boolean): void;
}

export function hubSettingsHandler(
  options: HubSettingsHandlerOptions,
): ConnectionHandler {
  const { storage } = options;
  const now = options.now ?? Date.now;
  return {
    client: {
      methods: {
        "hub.settings.get": () => storage.hubSettings.all(),
        "hub.settings.set": (conn, { key, value }) => {
          const user = storage.users.get(conn.identity.userId);
          if (user?.role !== "owner" || user.disabled) {
            throw new RpcError(ErrorCode.Forbidden, "not allowed");
          }
          options.stepUp(conn, widensHubSetting(key, value));
          storage.db.transaction(() => {
            storage.hubSettings.set(key, value);
            const ts = now();
            const id = storage.audit.open({
              userId: conn.identity.userId,
              ts,
              kind: "hub.settings.set",
              detail: { key, value },
            });
            storage.audit.close(conn.identity.userId, id, {
              status: "finished",
              closedAt: ts,
            });
          })();
          options.onChange?.(key, value);
          if (key === "projects") options.onTasksToggle?.(value);
          return storage.hubSettings.all();
        },
      },
    },
  };
}

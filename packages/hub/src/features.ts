/**
 * DF-65, the scope cut (Sarel 2026-10-30): "turn off the following: bot sharing, bot
 * sandboxing, routines, the project page, devices. Let's get the CHAT working flawlessly
 * first." Each area is behind an owner switch, off until the owner turns it on. Nothing is
 * deleted: a switched-off area's methods are refused here, its loops idle, and its rows stay
 * as they were, so turning it back on finds everything where it was.
 *
 * Refusals all come from `turnedOff`, so every one reads "<Area> turned off for now".
 */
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

/** The one refusal of a switched-off area. */
export function turnedOff(feature: HubFeature): RpcError {
  return new RpcError(
    ErrorCode.Forbidden,
    `${AREA[feature]} turned off for now`,
  );
}

/** Throws `turnedOff` unless the switch is on. */
export function assertFeature(
  on: (feature: HubFeature) => boolean,
  feature: HubFeature,
): void {
  if (!on(feature)) throw turnedOff(feature);
}

/** A Hub tool offered, and run, only while its area is on. */
export function featureTool(
  tool: HubTool,
  feature: HubFeature,
  on: (feature: HubFeature) => boolean,
): HubTool {
  return {
    ...tool,
    offeredTo: (userId, bot) =>
      on(feature) && (tool.offeredTo?.(userId, bot) ?? true),
    run: async (args, ctx) =>
      // Not offered while off; this holds even for a call the loop let through.
      on(feature)
        ? tool.run(args, ctx)
        : toolError("forbidden", turnedOff(feature).message),
  };
}

/** The Devices tab's methods (H-12, H-13, M-03, SB-05): devices off refuses them. */
export interface FeatureGateOptions {
  on(feature: HubFeature): boolean;
  /**
   * DF-16: the Hub's own device. It stays usable with devices off: chat with an API-brain
   * bot runs its tools there.
   */
  hubDevice(): DeviceId | undefined;
  /** The caller's own bot, not one shared with them. */
  ownsBot(userId: UserId, botId: BotId): boolean;
  logger: Pick<Logger, "info">;
}

/** The areas a client call needs, by method and, where it decides, by params. */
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
  if (["project", "task"].includes(area)) return ["projects"];
  const out: HubFeature[] = [];
  if (method.startsWith("device.")) out.push("devices");
  if (method === "fs.listDirs" || method === "fs.mkdir") {
    const own = options.hubDevice();
    if (own === undefined || p.deviceId !== own) out.push("devices");
  }
  if (
    method === "device.share" ||
    method === "bot.memberConversations" ||
    method === "bot.readConversation"
  )
    out.push("sharing");
  if (
    (method === "bot.create" || method === "bot.update") &&
    ((p.visibility !== undefined && p.visibility !== "personal") ||
      (p.sharedWith?.length ?? 0) > 0)
  )
    out.push("sharing");
  if (
    method === "conversation.setBots" &&
    p.botIds?.some((id) => !options.ownsBot(userId, id))
  )
    out.push("sharing");
  // OB-61: a topical chat with a bot shared to the user is the same sharing surface.
  if (
    method === "conversation.createTopic" &&
    p.botId !== undefined &&
    !options.ownsBot(userId, p.botId)
  )
    out.push("sharing");
  return out;
}

/**
 * Wraps the composed handler: a client call into a switched-off area is refused before its
 * handler runs, and a node other than the Hub's own is refused at open while devices are
 * off (its device row stays; it connects again once they are on).
 */
export function requireFeatures(
  handler: ConnectionHandler,
  options: FeatureGateOptions,
): ConnectionHandler {
  const methods = handler.client?.methods;
  const gated: Record<string, unknown> = { ...methods };
  for (const [name, inner] of Object.entries(methods ?? {})) {
    if (typeof inner !== "function") continue;
    gated[name] = (conn: ClientConnection, params: unknown) => {
      for (const feature of needs(name, params, conn.identity.userId, options))
        assertFeature(options.on, feature);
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
  /** After a change is stored: start or idle what the switch governs. */
  onChange?(key: HubSettingKey, value: boolean): void;
  /** Optional hook invoked when `"projects"` (Tasks) is toggled. */
  onTasksToggle?(value: boolean): void;
  now?: () => number;
  stepUp(conn: ClientConnection, strict?: boolean): void;
}

/**
 * `hub.settings.get` for anyone signed in (the UI hides what is off); `hub.settings.set`
 * for the owner, behind the shared recent-auth check, with its audit row in the same
 * transaction, as `runtime.enable` writes its own.
 */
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
          if (user?.role !== "owner" || user.disabled)
            throw new RpcError(ErrorCode.Forbidden, "not allowed");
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

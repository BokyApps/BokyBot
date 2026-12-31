/**
 * Inherited bot device access (multi-user S3). When a bot's owner shares it, the people it is
 * shared with can reach the owner's own devices the bot is configured for, but only through
 * that bot's runs and always inside its sandbox. The scope is computed by the Hub from the
 * live bot on every use; it is never stored as a device share, never shown in the
 * recipient's device list and never attachable to the recipient's own bots.
 */
import type { Bot, BotId, Device, DeviceId, UserId } from "@bokybot/protocol";

/** The Hub-verified inherited devices a recipient's run on a shared bot may target. */
export interface InheritedDeviceScope {
  readonly botId: BotId;
  readonly botOwnerId: UserId;
  readonly deviceIds: readonly DeviceId[];
}

export interface InheritedDeviceSource {
  get(userId: UserId, id: DeviceId): Device | null;
  list(userId: UserId): Device[];
}

export type InheritableBot = Pick<
  Bot,
  | "id"
  | "userId"
  | "visibility"
  | "sharedWith"
  | "allowedDevices"
  | "sharedDevices"
  | "sandbox"
  | "archivedAt"
>;

/** Whether `actorUserId` is using someone else's bot that was shared with them. */
export function isCrossUserSharedRun(
  actorUserId: UserId,
  bot: Pick<Bot, "userId" | "visibility" | "sharedWith">,
): boolean {
  return (
    bot.userId !== actorUserId &&
    bot.visibility === "shared" &&
    (bot.sharedWith ?? []).includes(actorUserId)
  );
}

const ownedLive = (device: Device | null, ownerId: UserId): boolean =>
  device !== null &&
  device.userId === ownerId &&
  device.revokedAt === undefined;

/**
 * The owner-owned devices a shared bot's configuration permits: `allowedDevices` (or every
 * device the owner owns for `"all"`), never a device someone else shared with the owner.
 */
export function configuredOwnerDevices(
  devices: InheritedDeviceSource,
  bot: Pick<Bot, "userId" | "allowedDevices">,
): DeviceId[] {
  if (bot.allowedDevices === "all") {
    return devices
      .list(bot.userId)
      .filter((d) => ownedLive(d, bot.userId))
      .map((d) => d.id);
  }
  return [...new Set(bot.allowedDevices)].filter((id) =>
    ownedLive(devices.get(bot.userId, id), bot.userId),
  );
}

/**
 * The device ids `actorUserId` inherits through `bot`:
 * `intersect(allowedDevices, sharedDevices ?? allowedDevices)`, restricted to non-revoked
 * devices the bot's owner owns. Empty unless the bot is someone else's, shared with the
 * actor, not archived and not a `host` bot.
 */
export function inheritedDeviceIds(
  devices: InheritedDeviceSource,
  actorUserId: UserId,
  bot: InheritableBot,
): DeviceId[] {
  if (
    !isCrossUserSharedRun(actorUserId, bot) ||
    bot.archivedAt !== undefined ||
    bot.sandbox.mode === "host"
  ) {
    return [];
  }
  const configured = configuredOwnerDevices(devices, bot);
  if (!bot.sharedDevices) return configured;
  const permitted = new Set<DeviceId>(configured);
  return [...new Set(bot.sharedDevices)].filter((id) => permitted.has(id));
}

/** The scope for a router or approval check, or `null` when nothing is inherited. */
export function inheritedDeviceScope(
  devices: InheritedDeviceSource,
  actorUserId: UserId,
  bot: InheritableBot,
): InheritedDeviceScope | null {
  const deviceIds = inheritedDeviceIds(devices, actorUserId, bot);
  if (deviceIds.length === 0) return null;
  return { botId: bot.id, botOwnerId: bot.userId, deviceIds };
}

/** The narrower of two scopes for the same bot (run snapshot and live bot). */
export function narrowerInheritedScope(
  a: InheritedDeviceScope | null,
  b: InheritedDeviceScope | null,
): InheritedDeviceScope | null {
  if (!a || !b || a.botId !== b.botId || a.botOwnerId !== b.botOwnerId) {
    return null;
  }
  const keep = new Set<DeviceId>(b.deviceIds);
  const deviceIds = a.deviceIds.filter((id) => keep.has(id));
  return deviceIds.length > 0 ? { ...a, deviceIds } : null;
}

/** The device `actorUserId` inherits through `scope`, or `null`. */
export function inheritedDevice(
  devices: Pick<InheritedDeviceSource, "get">,
  actorUserId: UserId,
  scope: InheritedDeviceScope | null | undefined,
  deviceId: DeviceId,
): Device | null {
  if (
    !scope ||
    scope.botOwnerId === actorUserId ||
    !scope.deviceIds.includes(deviceId)
  ) {
    return null;
  }
  const device = devices.get(scope.botOwnerId, deviceId);
  return device && ownedLive(device, scope.botOwnerId) ? device : null;
}

/**
 * How someone a bot is shared with sees it: never who else it is shared with (D-06), and
 * `sharedDevices` resolved to the owner devices it reaches for them, so the chat can say
 * so without the recipient seeing the owner's configuration.
 */
export function recipientBotView<B extends InheritableBot>(
  devices: InheritedDeviceSource,
  viewerId: UserId,
  bot: B,
): B {
  const reached = inheritedDeviceIds(devices, viewerId, bot);
  const reachedSet = new Set<DeviceId>(reached);
  const sandbox =
    bot.sandbox.mode === "scoped"
      ? {
          mode: "scoped" as const,
          paths: bot.sandbox.paths.filter((p) => reachedSet.has(p.device)),
        }
      : bot.sandbox;
  const {
    allowSubtaskModels: _m,
    allowOtherBrains: _b,
    ...rest
  } = bot as B & {
    allowSubtaskModels?: boolean;
    allowOtherBrains?: boolean;
  };
  return {
    ...(rest as B),
    allowedDevices: reached,
    sandbox,
    sharedWith: [],
    sharedDevices: reached.length > 0 ? reached : undefined,
  };
}

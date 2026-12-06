import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  Bot,
  Device,
  DeviceId,
  SandboxMode,
  UserId,
} from "@bokybot/protocol";

/**
 * DF-35: the folders a runtime brain works in, on the Hub's own host. The runtime gets
 * native filesystem access there, so the run's user must reach the Hub's device and the
 * bot must be allowed on it, as for any other device call (INV-04, INV-12, INV-16): a
 * member using a shared bot never gets its owner's Hub folders this way. `allowedDevices`
 * is the run's effective set, so a delegation or handoff never widens its parent's.
 */
export function hubRuntimeFolders(
  hub: {
    deviceId: DeviceId | undefined;
    ownerId?: UserId;
    getAccessible(userId: UserId, id: DeviceId): Device | null;
    /** The Hub node's own `maxSandboxMode` (SB-04): below `scoped`, no folders. */
    ceiling?: (id: DeviceId) => SandboxMode | undefined;
    /** PR-355: the bot's own folder in the Hub's data dir, created on first use. */
    workspace?: (botId: Bot["id"]) => string;
  },
  userId: UserId,
  bot: Pick<Bot, "id" | "allowedDevices" | "sandbox"> & { userId?: UserId },
  allowedDevices: Bot["allowedDevices"] = bot.allowedDevices,
): {
  deviceId?: DeviceId;
  cwd: string;
  roots: string[];
  workspace?: string;
} | null {
  const device = hub.deviceId ? hub.getAccessible(userId, hub.deviceId) : null;
  if (!device) {
    // Containerized Hubs without an internal hubNode still give the owner's own
    // un-narrowed, un-scoped bots a private workspace in the Hub's data dir so first
    // chat works out of the box while hostAccess & send_file remain fail-closed (INV-04).
    if (
      hub.ownerId !== undefined &&
      userId === hub.ownerId &&
      (bot.userId === undefined || bot.userId === userId) &&
      bot.allowedDevices === "all" &&
      allowedDevices === "all" &&
      bot.sandbox.mode !== "scoped" &&
      hub.workspace
    ) {
      const workspace = hub.workspace(bot.id);
      return { cwd: workspace, roots: [workspace], workspace };
    }
    return null;
  }
  if (
    (bot.allowedDevices !== "all" && !bot.allowedDevices.includes(device.id)) ||
    (allowedDevices !== "all" && !allowedDevices.includes(device.id)) ||
    hub.ceiling?.(device.id) === "sandboxed"
  )
    return null;
  const roots =
    bot.sandbox.mode === "scoped"
      ? bot.sandbox.paths
          .filter((p) => p.device === device.id && !p.ro)
          .map((p) => p.path)
      : [];
  if (roots[0]) return { deviceId: device.id, cwd: roots[0], roots };
  // PR-355: a bot with no folders of its own (a starter bot) works in its own workspace, so
  // it can answer at all; a scoped bot keeps exactly the folders it was given.
  if (bot.sandbox.mode === "scoped" || !hub.workspace) return null;
  const workspace = hub.workspace(bot.id);
  return { deviceId: device.id, cwd: workspace, roots: [workspace], workspace };
}

/**
 * OB-31: the folders `send_file` may read from on the Hub's own host. The same gate as
 * `hubRuntimeFolders` (the user reaches the device, the run's devices include it, the node
 * allows folders), but a read-only scoped path counts too: sending is reading, so a bot
 * given only read-only folders can still send from them (Sol, #422).
 */
export function hubSendFolders(
  hub: Parameters<typeof hubRuntimeFolders>[0],
  userId: UserId,
  bot: Pick<Bot, "id" | "allowedDevices" | "sandbox">,
  allowedDevices: Bot["allowedDevices"] = bot.allowedDevices,
): {
  deviceId: DeviceId;
  cwd: string;
  roots: string[];
  workspace?: string;
} | null {
  const device = hub.deviceId ? hub.getAccessible(userId, hub.deviceId) : null;
  if (
    !device ||
    (bot.allowedDevices !== "all" && !bot.allowedDevices.includes(device.id)) ||
    (allowedDevices !== "all" && !allowedDevices.includes(device.id)) ||
    hub.ceiling?.(device.id) === "sandboxed"
  )
    return null;
  if (bot.sandbox.mode === "scoped") {
    const paths = bot.sandbox.paths.filter((p) => p.device === device.id);
    // Writable folders first, so the working folder is the one the bot works in.
    const roots = [
      ...paths.filter((p) => !p.ro).map((p) => p.path),
      ...paths.filter((p) => p.ro).map((p) => p.path),
    ];
    return roots[0] ? { deviceId: device.id, cwd: roots[0], roots } : null;
  }
  if (!hub.workspace) return null;
  const workspace = hub.workspace(bot.id);
  return { deviceId: device.id, cwd: workspace, roots: [workspace], workspace };
}

/**
 * PR-355: `<dataDir>/bots/<botId>/workspace`, created 0700 on first use. One per bot, so
 * two bots never share a cwd (and so never share Claude Code's per-project sessions).
 */
export function botWorkspace(dataDir: string, botId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(botId)) throw new Error("invalid bot id");
  const dir = join(dataDir, "bots", botId, "workspace");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Shared project workspace directory (`<dataDir>/projects/<projectId>/workspace`), created
 * 0700 on first use so project harness workers and the Lead can collaborate natively with
 * real files while keeping Hub internals (`dataDir`, vault, DB, other bots) protected.
 */
export function projectWorkspace(dataDir: string, projectId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(projectId))
    throw new Error("invalid project id");
  const dir = join(dataDir, "projects", projectId, "workspace");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

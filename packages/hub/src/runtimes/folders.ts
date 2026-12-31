import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  Bot,
  Device,
  DeviceId,
  SandboxMode,
  UserId,
} from "@bokybot/protocol";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const deviceAllowed = (
  bot: Pick<Bot, "allowedDevices">,
  allowed: Bot["allowedDevices"],
  id: DeviceId,
) =>
  (bot.allowedDevices === "all" || bot.allowedDevices.includes(id)) &&
  (allowed === "all" || allowed.includes(id));

function scopedWorkspace(
  hub: {
    deviceId: DeviceId | undefined;
    workspace?: (botId: Bot["id"]) => string;
  },
  device: Device,
  bot: Pick<Bot, "id">,
) {
  if (!hub.workspace) return null;
  const workspace = hub.workspace(bot.id);
  return { deviceId: device.id, cwd: workspace, roots: [workspace], workspace };
}

/** DF-35: writable Hub-host folders allowed for a runtime run (INV-04/12/16). */
export function hubRuntimeFolders(
  hub: {
    deviceId: DeviceId | undefined;
    ownerId?: UserId;
    getAccessible(userId: UserId, id: DeviceId): Device | null;
    ceiling?: (id: DeviceId) => SandboxMode | undefined;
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
    if (
      hub.ownerId !== undefined &&
      userId === hub.ownerId &&
      (bot.userId === undefined || bot.userId === userId) &&
      hub.workspace
    ) {
      const workspace = hub.workspace(bot.id);
      return { cwd: workspace, roots: [workspace], workspace };
    }
    return null;
  }
  if (!deviceAllowed(bot, allowedDevices, device.id)) return null;
  const roots =
    bot.sandbox.mode === "scoped"
      ? bot.sandbox.paths
          .filter((p) => p.device === device.id && !p.ro)
          .map((p) => p.path)
      : [];
  return roots[0]
    ? { deviceId: device.id, cwd: roots[0], roots }
    : scopedWorkspace(hub, device, bot);
}

/** OB-31: Hub-host folders `send_file` may read from (read-only roots included, writable first). */
export function hubSendFolders(
  hub: Parameters<typeof hubRuntimeFolders>[0],
  userId: UserId,
  bot: Pick<Bot, "id" | "allowedDevices" | "sandbox"> & { userId?: UserId },
  allowedDevices: Bot["allowedDevices"] = bot.allowedDevices,
): {
  deviceId?: DeviceId;
  cwd: string;
  roots: string[];
  workspace?: string;
} | null {
  const ownerWorkspace = (): {
    cwd: string;
    roots: string[];
    workspace: string;
  } | null => {
    if (!hub.workspace || bot.userId === undefined || bot.userId !== userId) {
      return null;
    }
    const workspace = hub.workspace(bot.id);
    return { cwd: workspace, roots: [workspace], workspace };
  };
  const device = hub.deviceId ? hub.getAccessible(userId, hub.deviceId) : null;
  if (!device) {
    if (
      hub.ownerId !== undefined &&
      userId === hub.ownerId &&
      (bot.userId === undefined || bot.userId === userId) &&
      hub.workspace
    ) {
      const workspace = hub.workspace(bot.id);
      return { cwd: workspace, roots: [workspace], workspace };
    }
    // Without the Hub's own device, a person's own bot still gets its workspace and nothing else.
    return ownerWorkspace();
  }
  if (!deviceAllowed(bot, allowedDevices, device.id)) {
    // A Sandboxed bot owns its isolated Hub scratch folder even with zero device access.
    return bot.sandbox.mode === "sandboxed" ? ownerWorkspace() : null;
  }
  if (bot.sandbox.mode === "scoped") {
    const paths = bot.sandbox.paths.filter((p) => p.device === device.id);
    const roots = [
      ...paths.filter((p) => !p.ro).map((p) => p.path),
      ...paths.filter((p) => p.ro).map((p) => p.path),
    ];
    const ws = ownerWorkspace();
    if (roots[0]) {
      return {
        deviceId: device.id,
        cwd: roots[0],
        roots: ws ? [...roots, ws.workspace] : roots,
        ...(ws ? { workspace: ws.workspace } : {}),
      };
    }
    return ws ? { deviceId: device.id, ...ws } : null;
  }
  return scopedWorkspace(hub, device, bot);
}

const ensureWorkspace = (
  dataDir: string,
  kind: "bots" | "projects",
  id: string,
  label: string,
) => {
  if (!ID.test(id)) throw new Error(`invalid ${label} id`);
  const dir = join(dataDir, kind, id, "workspace");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};

export const botWorkspace = (dataDir: string, botId: string) =>
  ensureWorkspace(dataDir, "bots", botId, "bot");

export const projectWorkspace = (dataDir: string, projectId: string) =>
  ensureWorkspace(dataDir, "projects", projectId, "project");

/** SB-09: prompt description of the bot's effective per-device access (uses `resolveSandboxMode`). */
import type {
  Bot,
  DeviceId,
  DeviceShareAccess,
  UserId,
} from "@bokybot/protocol";
import { sandboxMountTarget } from "@bokybot/protocol";
import {
  resolveSandboxMode,
  type SandboxDemotion,
  type SandboxMode,
} from "./sandbox.ts";

export interface AccessDevice {
  handle: string;
  id: DeviceId;
  ownerId: UserId;
  botOnly: boolean;
  sharedAccess?: DeviceShareAccess | undefined;
}

const HEAD = [
  "## Access",
  "What you can really reach, per device. A path that is not named here is not available to you.",
].join("\n");

const DEMOTION: Record<SandboxDemotion, string> = {
  shared_bot: "this bot is shared",
  not_bot_owner: "the bot is not yours",
  not_device_owner: "the device belongs to someone else",
  device_share_folders: "the share restricts access to specific folders",
  node_ceiling: "the device's own policy caps it",
};

const HOST_TEXT =
  "you run directly as that device's own user (the node's user) with full host access.";
const SANDBOXED_TEXT =
  "your commands run in a container on that device, not on the host. Inside the container `/work` is your own scratch folder (read-write). It is the only host folder you can reach, and the file tools are confined to it.";

export function accessSection(input: {
  bot: Pick<Bot, "sandbox" | "visibility" | "userId">;
  userId: UserId;
  devices: readonly AccessDevice[];
  ceiling?: ((deviceId: DeviceId) => SandboxMode | undefined) | undefined;
}): string {
  if (!input.devices.length) return "";
  const lines = input.devices.map((device) => {
    const share = device.sharedAccess;
    const shareConstraint = share
      ? {
          level: share.level,
          scope: share.scope,
          allowedFolders: share.allowedFolders ?? null,
        }
      : null;
    const resolved = resolveSandboxMode({
      bot: input.bot,
      userId: input.userId,
      deviceOwnerId: device.ownerId,
      ceiling: input.ceiling?.(device.id),
      deviceShare: shareConstraint,
    });
    if (share) {
      if (share.scope === "folders") {
        const folderList = (share.allowedFolders ?? [])
          .map((f) => `\`${f}\``)
          .join(", ");
        const modeText =
          share.level === "read_only"
            ? `shared read-only, folders only (${folderList || "none"}): you may only read/list/stat/glob/grep inside those exact folders. Writes, edits, shell, terminals, GUI, and all other tools are denied.`
            : `shared trusted, folders only (${folderList || "none"}): you may only read and edit files inside those exact folders. Shell, terminals, GUI, apps, and all other device-wide tools are denied.`;
        return `- ${device.handle} (${share.level}, folders): ${modeText}`;
      }
      if (share.level === "read_only") {
        return `- ${device.handle} (read_only): shared read-only (whole device) — you may only read/inspect files and read-only diagnostics. All writes, edits, shell, terminals, GUI, apps, and secrets are denied.`;
      }
    }
    const why = resolved.demoted
      ? ` (not the host: ${DEMOTION[resolved.reason]})`
      : "";
    let desc = SANDBOXED_TEXT;
    if (resolved.mode === "host") {
      desc = HOST_TEXT;
    } else if (resolved.mode === "scoped") {
      const folders =
        input.bot.sandbox.mode === "scoped" ? input.bot.sandbox.paths : [];
      const mounts = folders
        .filter((p) => p.device === device.id)
        .map(
          (p, i) =>
            `\`${sandboxMountTarget(i)}\` is the host folder \`${p.path}\` (${p.ro ? "read-only" : "read-write"})`,
        );
      desc = `your commands run in a container on that device, not on the host. Inside the container: ${["`/work` is your own scratch folder (read-write)", ...mounts].join("; ")}. Those are the only host folders you can reach, and the file tools are confined to them.`;
    }
    return `- ${device.handle} (${resolved.mode}): ${desc}${why}`;
  });
  return [HEAD, ...lines].join("\n");
}

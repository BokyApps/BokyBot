/** SB-09: prompt description of the bot's effective per-device access (uses `resolveSandboxMode`). */
import type { Bot, DeviceId, UserId } from "@bokybot/protocol";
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
}

const HEAD = [
  "## Access",
  "What you can really reach, per device. A path that is not named here is not available to you.",
].join("\n");

const DEMOTION: Record<SandboxDemotion, string> = {
  shared_bot: "this bot is shared",
  not_bot_owner: "the bot is not yours",
  not_device_owner: "the device belongs to someone else",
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
    const resolved = resolveSandboxMode({
      bot: input.bot,
      userId: input.userId,
      deviceOwnerId: device.ownerId,
      ceiling: input.ceiling?.(device.id),
    });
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

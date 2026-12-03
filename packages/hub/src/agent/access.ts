/**
 * SB-09: what the run prompt says about the bot's real access.
 *
 * A model that has to guess how far it may reach guesses wrong: it reads a file it was
 * never given, or asks for root on a host it may not touch. So the prompt names the
 * access a call really gets — the container's mounts for a confined run, the node's own
 * user and the root policy for a host one.
 *
 * The mode per device is the *effective* one (SB-03, INV-26), computed with the same
 * resolver the dispatch uses, so the prompt never promises more than the call gets: a
 * shared device or the node's own ceiling narrow it here too. The
 * node, not the prompt, is the boundary; the prompt only tells the model what to expect
 * (SB-09).
 */
import type { Bot, DeviceId, UserId } from "@bokybot/protocol";
import { sandboxMountTarget } from "@bokybot/protocol";
import {
  resolveSandboxMode,
  type SandboxDemotion,
  type SandboxMode,
} from "./sandbox.ts";

/** One device the run may call, as the prompt sees it. */
export interface AccessDevice {
  /** The handle the model names this device by (H-06). */
  handle: string;
  id: DeviceId;
  /** The device's owner: a shared device runs as its owner, not as the run's user (T4.24). */
  ownerId: UserId;
  /** The owner marked it bot-only: a root command runs there without asking (SB-05). */
  botOnly: boolean;
}

/** The heading and the one line that goes with it. */
const HEAD = [
  "## Access",
  "What you can really reach, per device. A path that is not named here is not available to you.",
].join("\n");

/**
 * The access section of the run prompt, or an empty string when no device is online
 * (nothing can be reached, so there is nothing to say).
 */
export function accessSection(input: {
  bot: Pick<Bot, "sandbox" | "visibility" | "userId">;
  /** The user this run runs for. */
  userId: UserId;
  /** The online devices the run may call. */
  devices: readonly AccessDevice[];
  /** The node's own `maxSandboxMode` ceiling for a device (SB-04). */
  ceiling?: ((deviceId: DeviceId) => SandboxMode | undefined) | undefined;
}): string {
  if (input.devices.length === 0) return "";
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
    return `- ${device.handle} (${resolved.mode}): ${describe(resolved.mode, input.bot, device, input.userId)}${why}`;
  });
  return [HEAD, ...lines].join("\n");
}

/** Why a run lost the host, in the owner's words. */
const DEMOTION: Record<SandboxDemotion, string> = {
  shared_bot: "this bot is shared",
  not_bot_owner: "the bot is not yours",
  not_device_owner: "the device belongs to someone else",
  node_ceiling: "the device's own policy caps it",
};

/** What a run in this mode may reach, in one line. */
function describe(
  mode: SandboxMode,
  bot: Pick<Bot, "sandbox">,
  device: AccessDevice,
  userId: UserId,
): string {
  if (mode === "host") return hostAccess(device, userId);
  if (mode === "scoped") return scopedAccess(bot, device);
  return sandboxedAccess();
}

/**
 * A `host` run: the node's own user, and the root policy (SB-05). On a device the owner
 * marked bot-only a root command runs without asking; on every other one it asks a
 * person, every time.
 */
function hostAccess(device: AccessDevice, userId: UserId): string {
  const root =
    device.botOnly && device.ownerId === userId
      ? "A command that asks for root (`sudo`, `doas`, `pkexec`, `su`) runs there without asking."
      : 'A command that asks for root (`sudo`, `doas`, `pkexec`, `su`) asks the user for permission every time and never gets "always", so never assume it is allowed.';
  return `you run as that device's own user (the node's user), not in a container. You see everything that user can read, including its home folder (except this node's own credential files). ${root}`;
}

/**
 * A `scoped` run: the container, the bot's scratch folder and the folders it may use.
 * They land in the container in the order they were sent (SB-04's rule), so the model
 * knows where to look.
 */
function scopedAccess(bot: Pick<Bot, "sandbox">, device: AccessDevice): string {
  const folders = bot.sandbox.mode === "scoped" ? bot.sandbox.paths : [];
  const mounts = folders
    .filter((p) => p.device === device.id)
    .map(
      (p, i) =>
        `\`${sandboxMountTarget(i)}\` is the host folder \`${p.path}\` (${p.ro ? "read-only" : "read-write"})`,
    );
  const inside = [
    "`/work` is your own scratch folder (read-write)",
    ...mounts,
  ].join("; ");
  return `your commands run in a container on that device, not on the host. Inside the container: ${inside}. Those are the only host folders you can reach, and the file tools are confined to them.`;
}

/** A `sandboxed` run: the container and nothing else of the host. */
function sandboxedAccess(): string {
  return "your commands run in a container on that device, not on the host. Inside the container `/work` is your own scratch folder (read-write). It is the only host folder you can reach, and the file tools are confined to it.";
}

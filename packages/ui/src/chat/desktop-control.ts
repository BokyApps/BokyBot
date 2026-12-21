/**
 * Pure state selection and plain-English labels for the persistent Desktop controls
 * in the bot chat window header.
 *
 * Every status string here is a fixed sentence (never raw runtime or Hub error text,
 * INV-21). Only devices owned by the signed-in user, online, non-mobile, and reachable
 * by the active bot are eligible.
 */
import {
  type Bot,
  DESKTOP_FIRST_PULL_MB,
  type DesktopBoxState,
  type DesktopBoxView,
  type DesktopDeviceView,
  type Device,
  type DeviceId,
  type UserId,
} from "@bokybot/protocol";
import { botHasDevice } from "../devices/DeviceBots.tsx";

/** How each desktop box state reads, in plain English. */
export const DESKTOP_STATE_LABEL: Record<DesktopBoxState, string> = {
  pulling: "Downloading",
  starting: "Starting",
  running: "Running",
  stopped: "Stopped",
  error: "Needs attention",
};

/** "Downloading 42%" (or just "Downloading" when the runtime gave no percentage). */
export function desktopStateText(box: DesktopBoxView): string {
  if (box.state === "pulling") {
    return box.progress === undefined
      ? DESKTOP_STATE_LABEL.pulling
      : `${DESKTOP_STATE_LABEL.pulling} ${box.progress}%`;
  }
  return DESKTOP_STATE_LABEL[box.state];
}

/** Plain note about the first-time image download and persistent logins. */
export const FIRST_PULL_NOTE = `The first start downloads about ${(DESKTOP_FIRST_PULL_MB / 1000).toFixed(1)} GB. Anything you sign in to stays saved even after it turns off.`;

/** Node build too old for desktop boxes. */
export const DESKTOP_UNSUPPORTED_TEXT =
  "This device’s BokyBot is too old for a desktop box. Update BokyBot on this device, then try again.";

/** Device has neither Podman nor Docker installed. */
export const DESKTOP_NO_RUNTIME_TEXT =
  "This device can’t run a desktop box: it has no Podman or Docker. Install one on it — on Linux, sudo apt install podman — and try again.";

export type DesktopTargetStatus =
  | "running"
  | "pulling"
  | "starting"
  | "stopped"
  | "error"
  | "checking"
  | "no_runtime"
  | "unsupported";

export interface DesktopTarget {
  readonly device: Device;
  readonly desktop: DesktopDeviceView | undefined;
  /** The primary box on this device (running first, then starting/pulling, then stopped/error). */
  readonly box: DesktopBoxView | undefined;
  readonly status: DesktopTargetStatus;
}

const BOX_PRIORITY: Record<DesktopBoxState, number> = {
  running: 0,
  starting: 1,
  pulling: 2,
  stopped: 3,
  error: 4,
};

const TARGET_PRIORITY: Record<DesktopTargetStatus, number> = {
  running: 0,
  starting: 1,
  pulling: 2,
  stopped: 3,
  error: 4,
  checking: 5,
  no_runtime: 6,
  unsupported: 7,
};

function primaryBox(
  boxes: readonly DesktopBoxView[],
): DesktopBoxView | undefined {
  let best: DesktopBoxView | undefined;
  for (const box of boxes) {
    if (
      best === undefined ||
      BOX_PRIORITY[box.state] < BOX_PRIORITY[best.state]
    ) {
      best = box;
    }
  }
  return best;
}

function statusOf(
  desktop: DesktopDeviceView | undefined,
  box: DesktopBoxView | undefined,
): DesktopTargetStatus {
  if (desktop === undefined) return "checking";
  if (desktop.supported === false) return "unsupported";
  if (box?.state === "running") return "running";
  if (box?.state === "pulling") return "pulling";
  if (box?.state === "starting") return "starting";
  if (desktop.runtime === null && desktop.boxes.length === 0) {
    return "no_runtime";
  }
  if (box?.state === "error") return "error";
  return "stopped";
}

/**
 * Devices eligible for desktop controls in this bot's chat:
 * - owned by the signed-in user (only the owner can start, stop, or open a desktop box),
 * - active (not revoked), non-mobile, currently online,
 * - allowed for this bot.
 */
export function eligibleDesktopDevices({
  bot,
  me,
  devices,
}: {
  bot: Pick<Bot, "allowedDevices"> | undefined;
  me: UserId | undefined;
  devices: readonly Device[];
}): Device[] {
  if (!bot || !me) return [];
  return devices.filter(
    (d) =>
      d.userId === me &&
      d.revokedAt === undefined &&
      d.kind !== "mobile" &&
      d.status === "online" &&
      botHasDevice(bot, d.id),
  );
}

/**
 * Resolves the target devices for the chat header's Desktop control, sorted with running
 * desktops first. When at least one eligible device can run a desktop box (or is still
 * checking), devices without a container runtime or on an outdated node are hidden so
 * single-device setups stay clean and clutter-free.
 */
export function selectBotDesktopTargets({
  bot,
  me,
  devices,
  desktops,
}: {
  bot: Pick<Bot, "allowedDevices"> | undefined;
  me: UserId | undefined;
  devices: readonly Device[];
  desktops: Readonly<Record<string, DesktopDeviceView>>;
}): DesktopTarget[] {
  const eligible = eligibleDesktopDevices({ bot, me, devices });
  if (eligible.length === 0) return [];

  const all: DesktopTarget[] = eligible.map((device) => {
    const desktop = Object.hasOwn(desktops, device.id)
      ? desktops[device.id]
      : undefined;
    const box = desktop ? primaryBox(desktop.boxes) : undefined;
    return {
      device,
      desktop,
      box,
      status: statusOf(desktop, box),
    };
  });

  const capable = all.filter(
    (t) => t.status !== "no_runtime" && t.status !== "unsupported",
  );
  const chosen = capable.length > 0 ? capable : all;

  return chosen
    .map((target, index) => ({ target, index }))
    .sort((a, b) => {
      const rankDiff =
        TARGET_PRIORITY[a.target.status] - TARGET_PRIORITY[b.target.status];
      if (rankDiff !== 0) return rankDiff;
      const aHasBox = a.target.box !== undefined ? 0 : 1;
      const bHasBox = b.target.box !== undefined ? 0 : 1;
      if (aHasBox !== bHasBox) return aHasBox - bHasBox;
      return a.index - b.index;
    })
    .map(({ target }) => target);
}

export interface DesktopTargetsSummary {
  readonly hasRunning: boolean;
  readonly hasSettling: boolean;
  readonly runningCount: number;
  readonly defaultDeviceId: DeviceId | undefined;
}

export function summarizeDesktopTargets(
  targets: readonly DesktopTarget[],
): DesktopTargetsSummary {
  let runningCount = 0;
  let settlingCount = 0;
  for (const t of targets) {
    if (t.status === "running") runningCount++;
    else if (t.status === "pulling" || t.status === "starting") settlingCount++;
  }
  return {
    hasRunning: runningCount > 0,
    hasSettling: runningCount === 0 && settlingCount > 0,
    runningCount,
    defaultDeviceId: targets[0]?.device.id,
  };
}

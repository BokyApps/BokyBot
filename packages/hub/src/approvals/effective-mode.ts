/**
 * Resolves the effective approval mode for a bot call (`paranoid`, `auto`, `yolo`).
 */
import {
  type ApprovalMode,
  type Bot,
  DEFAULT_APPROVAL_MODE,
  type Device,
  type DeviceId,
  type DevicePolicy,
  effectiveApprovalMode,
  policyMode,
  type UserId,
} from "@bokybot/protocol";
import {
  CHANGE_POWER_TOOL,
  CHANGE_SETTING_TOOL,
} from "../bots/config-tools.ts";
import {
  CREATE_BOT_TOOL,
  DELETE_BOT_TOOL,
  UPDATE_BOT_TOOL,
} from "../bots/tools.ts";
import type { Storage } from "../storage/index.ts";
import { VAULT_SSH_TOOL } from "../vault-items/names.ts";

/** Hub tools that modify BokyBot config or schedules; never inherit a sandboxed bot's Yolo. */
export const HUB_CONFIG_CHANGE_TOOLS: ReadonlySet<string> = new Set([
  CREATE_BOT_TOOL,
  UPDATE_BOT_TOOL,
  DELETE_BOT_TOOL,
  CHANGE_SETTING_TOOL,
  CHANGE_POWER_TOOL,
  "routines",
]);

export type ModeStorage = Pick<Storage, "users" | "botDeviceApprovalModes">;

const STRICTNESS: Record<ApprovalMode, number> = {
  yolo: 0,
  auto: 1,
  paranoid: 2,
};

/** The stricter of two modes: `paranoid > auto > yolo`. */
export function stricterMode(a: ApprovalMode, b: ApprovalMode): ApprovalMode {
  return STRICTNESS[a] >= STRICTNESS[b] ? a : b;
}

/** The user's account-wide default mode (absent: Auto). */
export function defaultModeOf(
  storage: Pick<Storage, "users">,
  userId: UserId,
): ApprovalMode {
  return storage.users.get(userId)?.approvalMode ?? DEFAULT_APPROVAL_MODE;
}

/** Whether a call is the owner's own direct request on their own bot and device (or direct device share). */
export function isOwnerRequest(input: {
  userId: UserId;
  bot: Pick<Bot, "userId">;
  device: Pick<Device, "userId"> | null;
  /** True when `device` is directly shared with `userId` via `device_shares` (recipient's own mode applies). */
  directDeviceShare?: boolean | undefined;
  emailRun?: boolean | undefined;
  externalApp?: boolean | undefined;
  botConfigChange?: "trusted" | "review" | undefined;
}): boolean {
  return (
    input.bot.userId === input.userId &&
    (input.device === null ||
      input.device.userId === input.userId ||
      input.directDeviceShare === true) &&
    input.emailRun !== true &&
    input.externalApp !== true &&
    input.botConfigChange !== "review"
  );
}

/**
 * The ceiling on any call that is not the owner's own direct request (multi-user S3): never
 * Yolo. A cross-user shared bot run, a call on someone else's device, an email run or an
 * external-app run asks at least as an Auto run does, or Paranoid if any party is.
 */
export const NON_OWNER_MODE_CEILING: ApprovalMode = "auto";

/**
 * Effective approval mode for `bot` on `deviceId` (null = Hub tool) for `userId`. When the
 * call isn't the owner's own request it is the strictest of the caller's, the bot owner's
 * and the device owner's modes, clamped to never be Yolo.
 */
export function resolveEffectiveApprovalMode(
  storage: ModeStorage,
  input: {
    userId: UserId;
    bot: Pick<Bot, "id" | "sandbox"> & Partial<Pick<Bot, "userId">>;
    deviceId: DeviceId | null;
    devicePolicy?: DevicePolicy | undefined;
    /** The target device's owner, when known; they are a party to a cross-user call. */
    deviceOwnerId?: UserId | undefined;
    ownerRequest: boolean;
    tool?: string | undefined;
    /** Hub-verified execution strictly inside the bot's own isolated sandbox/workspace. */
    inOwnSandbox?: boolean | undefined;
  },
): ApprovalMode {
  const defaultMode = defaultModeOf(storage, input.userId);
  const override =
    input.deviceId === null
      ? null
      : storage.botDeviceApprovalModes.get(
          input.userId,
          input.bot.id,
          input.deviceId,
        );
  if (!input.ownerRequest) {
    let mode = stricterMode(defaultMode, override ?? defaultMode);
    if (input.bot.userId !== undefined && input.bot.userId !== input.userId) {
      mode = stricterMode(mode, defaultModeOf(storage, input.bot.userId));
    }
    if (
      input.deviceOwnerId !== undefined &&
      input.deviceOwnerId !== input.userId
    ) {
      mode = stricterMode(mode, defaultModeOf(storage, input.deviceOwnerId));
    }
    return stricterMode(mode, NON_OWNER_MODE_CEILING);
  }
  // Hub config changes and `vault_ssh` (leaves local sandbox to remote hosts) never inherit sandbox Yolo.
  const leavesSandbox =
    input.tool !== undefined &&
    (input.tool === VAULT_SSH_TOOL ||
      (input.deviceId === null && HUB_CONFIG_CHANGE_TOOLS.has(input.tool)));
  // Honor an explicit device-level Yolo policy (e.g. set via `device.setPolicy`)
  // when no per-(bot, device) override is set and the call is an owner request.
  // Legacy risk-by-risk `ask` / `paranoid` device policies never override Auto/Yolo.
  const effectiveOverride =
    override ??
    (!leavesSandbox &&
    input.deviceId !== null &&
    input.devicePolicy !== undefined &&
    policyMode(input.devicePolicy) === "yolo"
      ? "yolo"
      : null);
  return effectiveApprovalMode({
    sandboxMode: leavesSandbox
      ? "host"
      : input.inOwnSandbox === true
        ? "sandboxed"
        : input.bot.sandbox?.mode,
    override: effectiveOverride,
    defaultMode,
  });
}

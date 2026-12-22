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

/** Hub tools that modify BokyBot config; never inherit a sandboxed bot's Yolo. */
export const HUB_CONFIG_CHANGE_TOOLS: ReadonlySet<string> = new Set([
  CREATE_BOT_TOOL,
  UPDATE_BOT_TOOL,
  DELETE_BOT_TOOL,
  CHANGE_SETTING_TOOL,
  CHANGE_POWER_TOOL,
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

/** Whether a call is the owner's own direct request on their own bot and device. */
export function isOwnerRequest(input: {
  userId: UserId;
  bot: Pick<Bot, "userId">;
  device: Pick<Device, "userId"> | null;
  emailRun?: boolean | undefined;
  externalApp?: boolean | undefined;
  botConfigChange?: "trusted" | "review" | undefined;
}): boolean {
  return (
    input.bot.userId === input.userId &&
    (input.device === null || input.device.userId === input.userId) &&
    input.emailRun !== true &&
    input.externalApp !== true &&
    input.botConfigChange !== "review"
  );
}

/** Effective approval mode for `bot` on `deviceId` (null = Hub tool) for `userId`. */
export function resolveEffectiveApprovalMode(
  storage: ModeStorage,
  input: {
    userId: UserId;
    bot: Pick<Bot, "id" | "sandbox"> & Partial<Pick<Bot, "userId">>;
    deviceId: DeviceId | null;
    devicePolicy?: DevicePolicy | undefined;
    ownerRequest: boolean;
    tool?: string | undefined;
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
    return mode;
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
    sandboxMode: leavesSandbox ? "host" : input.bot.sandbox?.mode,
    override: effectiveOverride,
    defaultMode,
  });
}

/**
 * Security and Approvals (decisions.md 2026-12-16): the one place the Hub decides which of
 * the three approval modes a bot's call runs in. Both the tool-call path
 * (`approvals/service.ts`) and the native harness path (`agent/harness/runner.ts`) use it,
 * so the two can never disagree.
 *
 * For the run user's own request (`ownerRequest`):
 * - A bot that isn't on full system access (`sandbox.mode` `sandboxed` or `scoped`) is
 *   always **Yolo**: the sandbox is its boundary, so nobody is asked.
 * - A bot on full system access (`host`) uses the user's explicit (bot, device) override,
 *   else the user's default mode, else Auto.
 *
 * A change to the Hub's own configuration (creating, changing or deleting a bot, or a
 * settings or power change through Boss's config tools) is never contained by a sandbox, so
 * it doesn't get the sandbox's Yolo: it runs in the user's default mode. Otherwise a
 * sandboxed bot could widen its own sandbox, share itself or delete other bots unasked.
 *
 * Not the owner's own request (a mail run, an external app's message, a reviewed change to
 * the bot's own power, someone else's bot or device): neither the sandbox shortcut nor a
 * looser override applies. The call runs in the stricter of the user's default and the
 * bot's mode on that device, so those untrusted-origin guards still ask in Paranoid and Auto.
 *
 * A device's stored `DevicePolicy` never decides the mode: a leftover risk-by-risk `ask`
 * from the old Approval Policy grid can't override Auto or Yolo. Only an explicit `deny` its
 * owner set is still honoured, by the caller, in every mode.
 */
import {
  type ApprovalMode,
  type Bot,
  DEFAULT_APPROVAL_MODE,
  type Device,
  type DeviceId,
  effectiveApprovalMode,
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

/**
 * The Hub tools that change BokyBot's own configuration: bots, settings and power. A
 * sandbox contains none of them, so they never inherit a sandboxed bot's Yolo.
 */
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

/**
 * Whether a call is its user's own request on their own bot: the bot is theirs, the call
 * stays on a device they own (or is a Hub tool), and nothing outside them started or shaped
 * it (no mail run, no external app, no reviewed change to the bot's own power).
 */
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

/**
 * The approval mode a call of `bot` on `deviceId` (null: a Hub tool) runs in, for `userId`.
 * `ownerRequest` comes from `isOwnerRequest`; see this module's header for the rules.
 */
export function resolveEffectiveApprovalMode(
  storage: ModeStorage,
  input: {
    userId: UserId;
    bot: Pick<Bot, "id" | "sandbox"> & Partial<Pick<Bot, "userId">>;
    deviceId: DeviceId | null;
    ownerRequest: boolean;
    /** The call's tool name: a Hub configuration change never gets the sandbox's Yolo. */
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
    // A member running someone else's shared bot cannot run looser than the bot owner's
    // account default mode.
    if (input.bot.userId !== undefined && input.bot.userId !== input.userId) {
      mode = stricterMode(mode, defaultModeOf(storage, input.bot.userId));
    }
    return mode;
  }
  const configChange =
    input.deviceId === null &&
    input.tool !== undefined &&
    HUB_CONFIG_CHANGE_TOOLS.has(input.tool);
  return effectiveApprovalMode({
    sandboxMode: configChange ? "host" : input.bot.sandbox?.mode,
    override,
    defaultMode,
  });
}

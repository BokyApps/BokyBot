/**
 * Security and Approvals (decisions.md 2026-12-16): the signed-in user's canonical approval
 * settings as `approval.settings.get` returns them, kept live by the user-scoped events
 * `user.approvalMode.changed` and `approval.botDeviceMode.changed`. Pure, so every app (web,
 * desktop, mobile) folds events the same way.
 */
import {
  type ApprovalMode,
  type BotDeviceApprovalOverride,
  type BotId,
  type ClientToHub,
  type DeviceId,
  type Event,
  effectiveApprovalMode,
  type ResultOf,
  type SandboxMode,
} from "@bokybot/protocol";

export type ApprovalSettings = ResultOf<
  typeof ClientToHub,
  "approval.settings.get"
>;

/**
 * Folds one live event into the settings; returns the same object when the event changes
 * nothing, so a React state setter can skip the re-render. `now` stamps a fresh override.
 */
export function applyApprovalSettingsEvent(
  settings: ApprovalSettings,
  event: Event,
  now: () => number = Date.now,
): ApprovalSettings {
  if (event.type === "user.approvalMode.changed") {
    return settings.defaultMode === event.data.mode
      ? settings
      : { ...settings, defaultMode: event.data.mode };
  }
  if (event.type === "approval.botDeviceMode.changed") {
    const { botId, deviceId, mode } = event.data;
    return {
      ...settings,
      overrides: withOverride(settings.overrides, botId, deviceId, mode, now),
    };
  }
  return settings;
}

/** The overrides with one (bot, device) set to `mode`, or removed for null. */
export function withOverride(
  overrides: readonly BotDeviceApprovalOverride[],
  botId: BotId,
  deviceId: DeviceId,
  mode: ApprovalMode | null,
  now: () => number = Date.now,
): BotDeviceApprovalOverride[] {
  const rest = overrides.filter(
    (o) => !(o.botId === botId && o.deviceId === deviceId),
  );
  return mode === null
    ? rest
    : [...rest, { botId, deviceId, mode, updatedAt: now() }];
}

/** The override the user chose for this bot on this device, or null (the default). */
export function overrideFor(
  settings: Pick<ApprovalSettings, "overrides">,
  botId: BotId,
  deviceId: DeviceId,
): ApprovalMode | null {
  return (
    settings.overrides.find((o) => o.botId === botId && o.deviceId === deviceId)
      ?.mode ?? null
  );
}

/** The mode the Hub runs this bot in on this device, exactly as it resolves it. */
export function effectiveModeFor(
  settings: Pick<ApprovalSettings, "overrides" | "defaultMode">,
  bot: { id: BotId; sandboxMode: SandboxMode },
  deviceId: DeviceId,
): ApprovalMode {
  return effectiveApprovalMode({
    sandboxMode: bot.sandboxMode,
    override: overrideFor(settings, bot.id, deviceId),
    defaultMode: settings.defaultMode,
  });
}

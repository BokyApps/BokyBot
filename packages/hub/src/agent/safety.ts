/** RA-24: built-in device tools granted by a bot's safety preset (shared with config tools). */
import type { Bot } from "@bokybot/protocol";

export const autoDeviceTools = (
  bot: Pick<Bot, "safetyPreset" | "sandbox">,
  deviceToolNames: readonly string[],
): readonly string[] =>
  bot.safetyPreset === "full_access" ? deviceToolNames : [];

/**
 * RA-24 (Sarel 2026-11-10): the built-in device tools a bot's safety preset adds to a run.
 * One function, used by the run to expand the preset and by the config tools to judge a
 * stored change, so the two can never disagree about what a preset actually grants.
 *
 * A `full_access` bot is offered every built-in device tool the Hub has, unioned per run
 * and never written to the bot. SB-03 still wins: a confined bot only gets what its
 * confinement can run, since the node refuses every other tool rather than let it reach
 * past the container (INV-26).
 */
import type { Bot } from "@bokybot/protocol";
import { canRunConfined } from "./sandbox.ts";

export function autoDeviceTools(
  bot: Pick<Bot, "safetyPreset" | "sandbox">,
  deviceToolNames: readonly string[],
): readonly string[] {
  if (bot.safetyPreset !== "full_access") return [];
  const confined = bot.sandbox.mode !== "host";
  return deviceToolNames.filter((name) => !confined || canRunConfined(name));
}

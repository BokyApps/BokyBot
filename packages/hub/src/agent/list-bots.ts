/** `list_bots` Hub tool (DF-64, RA-16). */
import {
  type Bot,
  type BotId,
  defineTool,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { HubTool } from "../tools/types.ts";

export const LIST_BOTS_TOOL = "list_bots";
export const MAX_LISTED_BOTS = 100;
const MAX_LISTED_DEVICES = 32;

export const listBotsDef = defineTool({
  name: LIST_BOTS_TOOL,
  description:
    "List the user's bots you can reach: each one's id, name, brain (\"api\" or the harness it runs on), the devices it can act on (by device handle) and which one is you. Hand one a task with delegate (or order) by its id; for a device you can't reach, order a bot that lists it.",
  params: z.object({}),
  targetable: false,
  risk: "read",
});

export interface RosterEntry {
  id: BotId;
  name: string;
  brain: string;
  you?: true;
  shared?: true;
  devices?: string[];
}

export function botRoster(
  visible: readonly Bot[],
  o: {
    userId: UserId;
    self: BotId;
    brainOf(bot: Bot): string;
    devicesOf?(bot: Bot): string[];
  },
): RosterEntry[] {
  return visible.map((b) => {
    const devices = o.devicesOf?.(b).slice(0, MAX_LISTED_DEVICES) ?? [];
    return {
      id: b.id,
      name: b.name,
      brain: o.brainOf(b),
      ...(b.id === o.self ? { you: true as const } : {}),
      ...(b.userId !== o.userId ? { shared: true as const } : {}),
      ...(devices.length > 0 ? { devices } : {}),
    };
  });
}

export function listBotsTool(
  roster: (userId: UserId, bot: Bot) => RosterEntry[],
): HubTool {
  return {
    def: listBotsDef,
    source: "other_user",
    taints: false,
    async run(_args, ctx) {
      const all = roster(ctx.userId, ctx.bot);
      const bots = all.slice(0, MAX_LISTED_BOTS);
      return {
        status: "ok",
        output: JSON.stringify({
          bots,
          ...(all.length > bots.length
            ? { more: all.length - bots.length }
            : {}),
        }),
        truncated: all.length > bots.length,
        // Shared bot names are written by another user (INV-10).
        ...(bots.some((b) => b.shared) ? { taintSources: ["other_user"] } : {}),
      };
    },
  };
}

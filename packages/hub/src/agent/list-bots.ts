/**
 * The `list_bots` tool (DF-64): which of the user's bots this run can reach, so a bot (a
 * harness one above all, whose roster is not in a tool description) can answer "what other
 * bots do we have" and pick one for `delegate` or `order`. Read-only and Hub-side.
 */
import {
  type Bot,
  type BotId,
  defineTool,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { HubTool } from "../tools/types.ts";

export const LIST_BOTS_TOOL = "list_bots";

/** Bounds the output: a family Hub has a handful, never this many (PLAN.md, "End goal"). */
export const MAX_LISTED_BOTS = 100;
/** RA-16: a bot's device handles, bounded the same way (a family Hub has a handful). */
const MAX_LISTED_DEVICES = 32;

export const listBotsDef = defineTool({
  name: LIST_BOTS_TOOL,
  description:
    "List the user's bots you can reach: each one's id, name, brain (\"api\" or the harness it runs on), the devices it can act on (by device handle) and which one is you. Hand one a task with delegate (or order) by its id; for a device you can't reach, order a bot that lists it.",
  params: z.object({}),
  targetable: false,
  risk: "read",
});

/** One reachable bot: display metadata only, never its instructions, model keys or owner. */
export interface RosterEntry {
  id: BotId;
  name: string;
  /** `api`, or the harness runtime it thinks with (DF-57). */
  brain: string;
  /** Owner-readable summary of what this bot is best suited for. */
  description?: string;
  /** Specialty tags used for Kanban task matching. */
  specialties?: string[];
  /** Default project role hint (`lead | planner | worker | reviewer`). */
  projectRole?: string;
  /** The bot this run is. */
  you?: true;
  /** Another user's bot, shared with this one (D-06). */
  shared?: true;
  /**
   * RA-16: the handles of the devices it can act on (in its device set, with a device tool
   * enabled), so a bot can hand a device request to one that reaches it. Absent: none.
   */
  devices?: string[];
}

/**
 * The roster, from `visible`: the run's user's `listVisible`, the very set `delegate` and
 * `order` resolve a name or id against, so nothing is listed that they would refuse.
 */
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
      ...(b.description ? { description: b.description } : {}),
      ...(b.specialties?.length ? { specialties: b.specialties } : {}),
      ...(b.projectRole ? { projectRole: b.projectRole } : {}),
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
        // A shared bot's name was written by another user (INV-10): it taints like one.
        ...(bots.some((b) => b.shared) ? { taintSources: ["other_user"] } : {}),
      };
    },
  };
}

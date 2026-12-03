/**
 * The group `handoff` tool (H-51): in a conversation with more than one participant, the bot
 * taking this turn can pass the conversation to another participant. Like `subagent`, it runs
 * inside the agent loop (it needs the run's participant list), so it has no `HubTool`
 * implementation of its own. It shares the `handoff` name and dispatch with DA-03's specialist
 * handoff; in a group the target is a peer bot rather than an operator's specialist. The
 * target's run starts once the current one has ended, so a conversation still runs one bot at
 * a time.
 */
import { defineTool, LIMITS, type ToolDef } from "@bokybot/protocol";
import { z } from "zod";
import { HANDOFF_TOOL } from "./specialists.ts";

/** A participant the turn may be handed to. Only what the description needs. */
export interface HandoffPeer {
  id: string;
  name: string;
}

/**
 * The `handoff` tool as a group conversation sees it: the model names a peer bot and the
 * whole conversation moves to it. Built with the peers' names so the description can list
 * them; the schema stays a plain string and the loop resolves it against the participants
 * (an unknown name is refused without echoing it).
 */
export function groupHandoffDef(peers: readonly HandoffPeer[]): ToolDef {
  // D-03: with ids, so a name two peers share can still be told apart.
  const list = peers.map((p) => `${p.name} (${p.id})`).join(", ");
  return defineTool({
    name: HANDOFF_TOOL,
    description: `Hand this conversation to another bot in the group, whose answer becomes the user's answer. Name them in \`bot\` (by id, or by display name when no other bot has it) and give them everything they need in \`task\`. Other bots in this group: ${list}. Use it when another bot is better suited to the task, not for work you can do yourself.`,
    params: z.object({
      /** A participant's display name, or its bot id. Resolved against this conversation. */
      // A display name (LIMITS.name) or a BotId (≤68): LIMITS.name covers both, as `delegate`.
      bot: z.string().min(1).max(LIMITS.name),
      task: z.string().min(1).max(8000),
    }),
    targetable: false,
    risk: "read",
  });
}

/**
 * How many handoffs one chain may make before it stops, so bots can't bounce a turn back
 * and forth without end. A handoff of a handoff counts, whatever the bots.
 */
export const DEFAULT_MAX_HANDOFFS = 4;

/** Group `handoff` tool definition (H-51). */
import { defineTool, LIMITS, type ToolDef } from "@bokybot/protocol";
import { z } from "zod";
import { HANDOFF_TOOL } from "./specialists.ts";

export interface HandoffPeer {
  id: string;
  name: string;
}

export function groupHandoffDef(peers: readonly HandoffPeer[]): ToolDef {
  const list = peers.map((p) => `${p.name} (${p.id})`).join(", ");
  return defineTool({
    name: HANDOFF_TOOL,
    description: `Hand this conversation to another bot in the group, whose answer becomes the user's answer. Name them in \`bot\` (by id, or by display name when no other bot has it) and give them everything they need in \`task\`. Other bots in this group: ${list}. Use it when another bot is better suited to the task, not for work you can do yourself.`,
    params: z.object({
      bot: z.string().min(1).max(LIMITS.name),
      task: z.string().min(1).max(8000),
    }),
    targetable: false,
    risk: "read",
  });
}

export const DEFAULT_MAX_HANDOFFS = 4;

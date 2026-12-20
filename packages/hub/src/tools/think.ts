/** `think` (DA-06): untainted Hub-side scratchpad echoing the model's thought. */
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";
import type { HubTool } from "./types.ts";

export const thinkDef = defineTool({
  name: "think",
  description:
    "Write down one thought to reason about it before you act: a plan, a check of your own reasoning, or a choice between options. Nothing else happens and no new information comes back: the thought is returned to you unchanged. This is not a reply to the user, so always end with an answer or a tool call.",
  params: z.object({ thought: z.string().min(1).max(4000) }),
  targetable: false,
  risk: "read",
});

export const thinkTool: HubTool = {
  def: thinkDef,
  source: "hub",
  taints: false,
  async run(args) {
    return {
      status: "ok",
      output: String(args.thought ?? ""),
      truncated: false,
    };
  },
};

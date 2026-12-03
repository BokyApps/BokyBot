/**
 * `think` (DA-06): a scratchpad. The model writes one thought into it and gets it back
 * unchanged; nothing else happens — no state is read or written, and nothing leaves the
 * Hub. It gives a model somewhere to reason before it acts, between tool calls, without
 * that reasoning becoming a `message` (INV-06) or looking like a step it took.
 *
 * Its output is the run's own text, so a call does not taint the run (`taints: false`):
 * planning must never be what turns a later write or command into an approval (INV-10).
 */
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";
import type { HubTool } from "./types.ts";

export const thinkDef = defineTool({
  name: "think",
  description:
    "Write down one thought to reason about it before you act: a plan, a check of your own reasoning, or a choice between options. Nothing else happens and no new information comes back: the thought is returned to you unchanged. This is not a reply to the user, so always end with an answer or a tool call.",
  params: z.object({
    thought: z.string().min(1).max(4000),
  }),
  targetable: false,
  risk: "read",
});

export const thinkTool: HubTool = {
  def: thinkDef,
  source: "hub",
  taints: false,
  async run(args) {
    // The loop validated the arguments against the spec; the echo is the whole tool.
    return {
      status: "ok",
      output: String(args.thought ?? ""),
      truncated: false,
    };
  },
};

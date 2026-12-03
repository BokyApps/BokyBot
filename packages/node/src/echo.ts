import { defineTool } from "@bokybot/protocol";
import { z } from "zod";
import type { Node } from "./node.ts";
import type { ToolHandler } from "./registry.ts";

/**
 * A trivial tool for tests and for checking a Hub/node link by hand. It is NOT part of
 * `registerBuiltinTools` and is registered without being advertised: the Hub has no spec
 * for it, so no model will ever call it. Real tools (shell, files) live next to it.
 */
export const echoTool = defineTool({
  name: "echo",
  description: "Returns its text argument. For testing the node link.",
  params: z.object({
    text: z.string().max(1_000_000),
    /** Streams the text back as progress, this many times, before returning. */
    repeat: z.number().int().min(0).max(100_000).optional(),
    /** Waits this long first (aborts early when the call is cancelled). */
    delayMs: z.number().int().min(0).max(60_000).optional(),
  }),
  targetable: true,
  risk: "read",
});

export const echoHandler: ToolHandler<
  z.output<typeof echoTool.params>
> = async (args, ctx) => {
  if (args.delayMs) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, args.delayMs);
      ctx.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
  for (let i = 0; i < (args.repeat ?? 0) && !ctx.signal.aborted; i++) {
    ctx.progress("stdout", args.text);
  }
  return { status: "ok", output: args.text };
};

/** Registers `echo` (not advertised in `node.hello`). */
export function registerEcho(node: Node): void {
  node.registerTool(echoTool, echoHandler, { advertise: false });
}

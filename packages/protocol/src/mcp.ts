import { z } from "zod";
import { DeviceId } from "./ids.ts";
import { ArgsHash, ToolName } from "./tools.ts";

/*
 * MCP tools (H-45). An MCP server runs on a node (stdio, configured by that device's owner)
 * and the node lists its tools to the Hub with `mcp.tools`. Unlike built-in tools (PR-16),
 * these descriptions and schemas come from the server's author: they are untrusted text
 * (T4.11, INV-15), kept apart from the built-in registry, and only ever reach a model fenced.
 *
 * The Hub names each one `mcp_<server>_<tool>`, so no MCP tool can take a built-in's name.
 */

/** A server's name in the node's config: short, lowercase, no `_` (the name's separator). */
export const McpServerName = z.string().regex(/^[a-z][a-z0-9]{0,15}$/);
export type McpServerName = z.infer<typeof McpServerName>;

/**
 * The Hub-side name of a server's tool, or null if it can't be made a valid tool name. Both
 * ends compute it, so the node maps a `tool.call` back to the server's own name.
 */
export function mcpToolName(server: string, tool: string): string | null {
  if (!McpServerName.safeParse(server).success) return null;
  const part = tool
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const name = `mcp_${server}_${part}`;
  return part !== "" && name.length <= 64 ? name : null;
}

/** One tool as its server described it. All of it is untrusted. */
export const McpToolListing = z.object({
  /** The server's own name for it (what `tools/call` takes). */
  name: z.string().min(1).max(128),
  description: z.string().max(4000).default(""),
  /** JSON Schema for the arguments. The Hub checks it before showing it to a model. */
  inputSchema: z.record(z.string(), z.unknown()),
});
export type McpToolListing = z.infer<typeof McpToolListing>;

export const McpToolsParams = z.object({
  servers: z
    .array(
      z.object({
        name: McpServerName,
        tools: z.array(McpToolListing).max(128),
      }),
    )
    .max(16),
});
export type McpToolsParams = z.infer<typeof McpToolsParams>;

/*
 * MCP security (SEC-41). Each tool a server lists is pinned by the hash of its listing; a
 * server seen for the first time is trusted as listed, and any later change to a tool, or a
 * new tool on a known server, is withheld until the device's owner approves that exact hash.
 * Per server, its owner can also make every call ask or turn the server off.
 */

/**
 * How a server's tools are handled: `on` follows the device's policy, `ask` asks for every
 * call (even in Yolo), `off` never offers them to a model.
 */
export const McpServerMode = z.enum(["on", "ask", "off"]);
export type McpServerMode = z.infer<typeof McpServerMode>;

/** `pending`: new or changed since it was pinned, not offered until approved. */
export const McpToolStatus = z.enum(["approved", "pending"]);
export type McpToolStatus = z.infer<typeof McpToolStatus>;

/** One server on one of the caller's devices, as the Hub last saw it. */
export const McpServerView = z.object({
  deviceId: DeviceId,
  server: McpServerName,
  mode: McpServerMode,
  tools: z
    .array(
      z.object({
        /** The Hub-side name (`mcp_<server>_<tool>`). */
        name: ToolName,
        status: McpToolStatus,
        /** The pin to approve: sha256 of the canonical JSON of the listing shown. */
        hash: ArgsHash,
        /**
         * What a model is shown for the pending (else approved) version, cut to 1000
         * characters: the server's description, fenced, and its parameters'. Untrusted.
         */
        description: z.string().max(1000),
        /** True if an approved version exists and this listing differs from it. */
        changed: z.boolean(),
      }),
    )
    .max(128),
});
export type McpServerView = z.infer<typeof McpServerView>;

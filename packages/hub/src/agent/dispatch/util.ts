/** RF-10: small helpers the loop and the dispatch pipeline share. */
import type { TrustSource } from "@bokybot/protocol";

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function errorName(e: unknown): string {
  return e instanceof Error ? e.name : typeof e;
}

/**
 * Where a node tool's output came from, in the protocol's trust vocabulary. Anything else a
 * node returns is still the node's own report about itself, untrusted all the same.
 */
export function sourceOf(tool: string): TrustSource {
  if (tool === "shell") return "shell";
  // RA-19: a terminal's screen is a shell's output, escape codes rendered away.
  if (tool.startsWith("terminal_")) return "shell";
  if (tool.startsWith("files_")) return "file";
  if (tool.startsWith("mcp_")) return "mcp";
  // N-20: what is on the user's screen, a phishing dialog included (T4.12).
  if (tool.startsWith("gui_")) return "screen";
  return "node_info";
}

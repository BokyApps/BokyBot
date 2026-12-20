/** Shared dispatch helpers (RF-10). */
import type { TrustSource } from "@bokybot/protocol";

export const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

export const errorName = (e: unknown): string =>
  e instanceof Error ? e.name : typeof e;

const SOURCE_PREFIXES: readonly (readonly [string, TrustSource])[] = [
  ["terminal_", "shell"],
  ["files_", "file"],
  ["mcp_", "mcp"],
  ["gui_", "screen"],
];

export function sourceOf(tool: string): TrustSource {
  if (tool === "shell") return "shell";
  if (tool === "desktop") return "screen";
  if (tool === "browser") return "web";
  for (const [prefix, source] of SOURCE_PREFIXES) {
    if (tool.startsWith(prefix)) return source;
  }
  return "node_info";
}

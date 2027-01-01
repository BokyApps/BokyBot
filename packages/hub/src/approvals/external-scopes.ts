import type { BridgeReadScope } from "@bokybot/protocol";

const PREFIX_SCOPES: ReadonlyArray<readonly [string, BridgeReadScope]> = [
  ["email_", "email"],
  ["calendar_", "calendar"],
  ["memory_", "memory"],
  ["wiki_", "wiki"],
  ["vault_", "vault"],
  ["secret_", "vault"],
  ["files_", "files"],
  ["mcp_", "mcp"],
  ["composio_", "composio"],
  ["repo_", "repo"],
  ["git_", "repo"],
  ["history_", "chat"],
  ["bot_gateway", "chat"],
  ["device_", "device"],
  ["gui_", "device"],
  ["terminal_", "device"],
];

const EXACT_SCOPES: Readonly<Record<string, BridgeReadScope>> = {
  send_email: "email",
  calendar_events: "calendar",
  browser: "device",
  desktop: "device",
  tool_telemetry: "chat",
  usage_summary: "chat",
};

/** Maps a tool name to the `BridgeReadScope` needed for external-app reads, or `null` if public. */
export function externalPrivateReadScope(
  toolName: string,
  spec?: { targetable?: boolean },
): BridgeReadScope | null {
  const exact = EXACT_SCOPES[toolName];
  if (exact) return exact;
  for (const [prefix, scope] of PREFIX_SCOPES) {
    if (toolName.startsWith(prefix)) return scope;
  }
  return spec?.targetable === true ? "device" : null;
}

/** Whether an external-app run lacks an explicit read grant covering `toolName`. */
export function isExternalPrivateReadDenied(
  toolName: string,
  readScopes: readonly BridgeReadScope[] | undefined,
  spec?: { targetable?: boolean },
): boolean {
  const scope = externalPrivateReadScope(toolName, spec);
  return scope !== null && !(readScopes ?? []).includes(scope);
}

import type { BridgeReadScope } from "@bokybot/protocol";

/**
 * Maps a tool name (and optional targetable spec flag) to the private-data `BridgeReadScope`
 * required for an external-app-triggered run to read from it without an owner approval card.
 *
 * Returns `null` for public or ephemeral non-private tools (`web_search`, `web_fetch`,
 * `think`, `todo`, `skill_read`, `external_apps_list`, `subagent`, etc.).
 */
export function externalPrivateReadScope(
  toolName: string,
  spec?: { targetable?: boolean },
): BridgeReadScope | null {
  if (toolName.startsWith("email_") || toolName === "send_email") {
    return "email";
  }
  if (toolName === "calendar_events" || toolName.startsWith("calendar_")) {
    return "calendar";
  }
  if (toolName.startsWith("memory_")) {
    return "memory";
  }
  if (toolName.startsWith("wiki_")) {
    return "wiki";
  }
  if (toolName.startsWith("vault_") || toolName.startsWith("secret_")) {
    return "vault";
  }
  if (toolName.startsWith("files_")) {
    return "files";
  }
  if (toolName.startsWith("mcp_")) {
    return "mcp";
  }
  if (toolName.startsWith("composio_")) {
    return "composio";
  }
  if (toolName.startsWith("repo_") || toolName.startsWith("git_")) {
    return "repo";
  }
  if (toolName.startsWith("history_")) {
    return "chat";
  }
  if (
    toolName.startsWith("device_") ||
    toolName.startsWith("gui_") ||
    toolName.startsWith("terminal_") ||
    toolName === "browser" ||
    toolName === "desktop" ||
    spec?.targetable === true
  ) {
    return "device";
  }
  return null;
}

/** Whether an external-app run has an explicit read grant covering `toolName`. */
export function isExternalPrivateReadDenied(
  toolName: string,
  readScopes: readonly BridgeReadScope[] | undefined,
  spec?: { targetable?: boolean },
): boolean {
  const scope = externalPrivateReadScope(toolName, spec);
  if (scope === null) return false;
  return !(readScopes ?? []).includes(scope);
}

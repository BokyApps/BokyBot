/**
 * Deep-link from Bot Settings (or elsewhere) to a specific bot's card in
 * Settings → Security and Approvals. Settings renders one section at a time,
 * so the target bot id is held here until SecurityApprovalsPanel mounts and
 * consumes it.
 */
let pending: string | undefined;

export const SECURITY_BOT_REQUESTED = "security-bot-requested";

export function requestSecurityBot(botId: string): void {
  pending = botId;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new window.Event(SECURITY_BOT_REQUESTED));
  }
}

export function takeSecurityBotRequest(
  has: (botId: string) => boolean,
): string | undefined {
  const id = pending;
  pending = undefined;
  return id !== undefined && has(id) ? id : undefined;
}

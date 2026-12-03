/**
 * OB-78d: the Capabilities screen's "Set up…" entries open Boss with a message already
 * typed. Settings is an overlay over the app, and the panel does not own the chat state, so
 * the request travels through here: the chat screen selects the owner's primary bot's main
 * chat, App closes Settings and hands the text to the composer, which never sends it.
 */
let pending: string | undefined;

export const BOSS_CHAT_REQUESTED = "boss-chat-requested";

/** The newest request wins; asking twice replaces the first. */
export function requestBossChat(text: string): void {
  pending = text;
  window.dispatchEvent(new window.Event(BOSS_CHAT_REQUESTED));
}

/** The text once: a panel remount must not reopen the chat for an old request. */
export function takeBossChatRequest(): string | undefined {
  const text = pending;
  pending = undefined;
  return text;
}

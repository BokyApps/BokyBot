/**
 * OB-08b (Sol's review of #401): "edit this bot" from outside the Bots section. Settings
 * shows one section at a time, so the bot's Edit button may not exist yet: the request is
 * kept here, Settings switches to Bots, and the Bots panel opens it once its list has loaded,
 * however long that takes.
 */
let pending: string | undefined;

export const BOT_EDIT_REQUESTED = "bot-edit-requested";

export function requestBotEdit(botId: string): void {
  pending = botId;
  window.location.hash = "#settings/bots";
  // A Bots panel already on screen hears this; a new one finds the request when it mounts.
  window.dispatchEvent(new window.Event(BOT_EDIT_REQUESTED));
}

/**
 * The requested bot, if `has` says it is in the loaded list. Either way the request is spent:
 * a bot that isn't there (deleted meanwhile) must not open later by surprise.
 */
export function takeBotEditRequest(
  has: (botId: string) => boolean,
): string | undefined {
  const id = pending;
  pending = undefined;
  return id !== undefined && has(id) ? id : undefined;
}

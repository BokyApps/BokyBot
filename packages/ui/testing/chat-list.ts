/**
 * DF-20's fixture: the live Hub's shape that showed a stray unlabeled list. Five bots, several
 * chats per bot titled only "Hi"/"hi", a chat whose bot is gone, and a DF-15 order chat (Boss
 * asked Researcher; the chat is Researcher's like any other). Shared by `chat-list.test.tsx`
 * and `chat-list-e2e.ts`. OB-66: the gone bot's chat is archived, and the column shows neither
 * an archived chat nor an "Archived bots" group.
 */
import {
  type Bot,
  BotId,
  type Conversation,
  ConversationId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";

// Boss without its primary flag: only one bot is pinned (D-03).
const { primary: _primary, ...plain } = f.boss;
const bot = (id: string, name: string, preset: string): Bot => ({
  ...plain,
  id: BotId.parse(id),
  name,
  avatar: `preset:${preset}`,
});

export const BOTS: readonly Bot[] = [
  f.boss,
  bot("bot_coder00001", "Coder", "coder"),
  bot("bot_research01", "Researcher", "researcher"),
  bot("bot_sysadmin01", "SysAdmin", "sysadmin"),
  bot("bot_personal01", "Personal assistant", "assistant"),
];

/** A bot that was deleted: its archived chat must not render anywhere (OB-66). */
export const GONE_BOT_ID = BotId.parse("bot_gone000001");

/** The order chat's title (DF-15: requested by Boss, lives under Researcher). */
export const ORDER_TITLE = "Summarise the server logs";

const chats: [string, string, string][] = [
  ["cnv_boss000001", f.boss.id, "Chat with Boss"],
  ["cnv_boss000002", f.boss.id, "Hi"],
  ["cnv_coder00001", "bot_coder00001", "hi"],
  ["cnv_coder00002", "bot_coder00001", "Hi"],
  ["cnv_coder00003", "bot_coder00001", "hi"],
  ["cnv_research01", "bot_research01", "hi"],
  ["cnv_research02", "bot_research01", ORDER_TITLE],
  ["cnv_sysadmin01", "bot_sysadmin01", "Hi"],
  ["cnv_sysadmin02", "bot_sysadmin01", "hi"],
  ["cnv_gone000001", GONE_BOT_ID, "Hi"],
];

/** Newest first, as the client's store hands them to the chat view. */
export const CONVERSATIONS: readonly Conversation[] = chats.map(
  ([id, botId, title], i) => ({
    ...f.conversation,
    id: ConversationId.parse(id),
    botId: BotId.parse(botId),
    title,
    ...(botId === GONE_BOT_ID ? { archivedAt: f.conversation.updatedAt } : {}),
    updatedAt: f.conversation.updatedAt + (chats.length - i) * 60_000,
  }),
);

/** What every row's accessible name must name: a live bot. */
export const OWNERS = BOTS.map((b) => b.name);

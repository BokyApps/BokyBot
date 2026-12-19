import {
  type Bot,
  type BotId,
  type Conversation,
  type ConversationId,
  newId,
  type Task,
  type UserId,
} from "@bokybot/protocol";
import type { Emit } from "../stream/event-stream.ts";

export interface TaskTargetLookup {
  getConversation(userId: UserId, id: ConversationId): Conversation | null;
  mainConversation(userId: UserId, botId: BotId): Conversation | null;
  getTaskByConversation(userId: UserId, id: ConversationId): Task | null;
  getBot(userId: UserId, botId: BotId): Bot | null;
}

export interface TaskTargetEnsurer extends TaskTargetLookup {
  getOrCreateMain(
    userId: UserId,
    input: { id: ConversationId; botId: BotId; title: string; at: number },
  ): Conversation;
}

function resolveLiveSource(
  lookup: TaskTargetLookup,
  userId: UserId,
  task: Task,
): Conversation | null {
  if (
    task.sourceConversationId === undefined ||
    task.sourceConversationId === task.conversationId ||
    lookup.getTaskByConversation(userId, task.sourceConversationId) !== null
  ) {
    return null;
  }
  const source = lookup.getConversation(userId, task.sourceConversationId);
  return source && source.archivedAt === undefined ? source : null;
}

export function resolveTaskTargetConversation(
  lookup: TaskTargetLookup,
  userId: UserId,
  task: Task,
): Conversation | null {
  const source = resolveLiveSource(lookup, userId, task);
  if (source) return source;
  const bot = lookup.getBot(userId, task.botId);
  if (!bot || bot.archivedAt !== undefined) return null;
  const main = lookup.mainConversation(userId, bot.id);
  return main &&
    main.id !== task.conversationId &&
    main.archivedAt === undefined
    ? main
    : null;
}

export function ensureTaskTargetConversation(
  ensurer: TaskTargetEnsurer,
  emit: Emit,
  userId: UserId,
  task: Task,
  at: number,
): { conversation: Conversation; created: boolean } | null {
  const source = resolveLiveSource(ensurer, userId, task);
  if (source) return { conversation: source, created: false };
  const bot = ensurer.getBot(userId, task.botId);
  if (!bot || bot.archivedAt !== undefined) return null;
  const existing = ensurer.mainConversation(userId, bot.id);
  if (
    existing &&
    existing.id !== task.conversationId &&
    existing.archivedAt === undefined
  ) {
    return { conversation: existing, created: false };
  }
  const createdId = newId("conversation");
  const target = ensurer.getOrCreateMain(userId, {
    id: createdId,
    botId: bot.id,
    title: bot.name,
    at,
  });
  if (target.id === task.conversationId) return null;
  const created = target.id === createdId;
  if (created) {
    emit(userId, {
      type: "conversation.created",
      data: { conversation: target },
    });
  }
  return { conversation: target, created };
}

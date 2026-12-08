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
    input: {
      id: ConversationId;
      botId: BotId;
      title: string;
      at: number;
    },
  ): Conversation;
}

function resolveLiveSourceConversation(
  lookup: TaskTargetLookup,
  userId: UserId,
  task: Task,
): Conversation | null {
  if (
    task.sourceConversationId === undefined ||
    task.sourceConversationId === task.conversationId
  ) {
    return null;
  }
  if (
    lookup.getTaskByConversation(userId, task.sourceConversationId) !== null
  ) {
    return null;
  }
  const source = lookup.getConversation(userId, task.sourceConversationId);
  if (source === null || source.archivedAt !== undefined) {
    return null;
  }
  return source;
}

/**
 * Resolves the user-facing target chat for a background task without mutating state:
 * 1. Live, unarchived, non-task `sourceConversationId` if present.
 * 2. Otherwise the currently assigned bot's active `main` conversation.
 */
export function resolveTaskTargetConversation(
  lookup: TaskTargetLookup,
  userId: UserId,
  task: Task,
): Conversation | null {
  const source = resolveLiveSourceConversation(lookup, userId, task);
  if (source !== null) {
    return source;
  }
  const assignedBot = lookup.getBot(userId, task.botId);
  if (!assignedBot || assignedBot.archivedAt !== undefined) {
    return null;
  }
  const main = lookup.mainConversation(userId, assignedBot.id);
  if (
    main !== null &&
    main.id !== task.conversationId &&
    main.archivedAt === undefined
  ) {
    return main;
  }
  return null;
}

/**
 * Resolves the target chat for a background task, creating and announcing the assigned
 * bot's `main` conversation if no live source chat or existing main chat exists.
 */
export function ensureTaskTargetConversation(
  ensurer: TaskTargetEnsurer,
  emit: Emit,
  userId: UserId,
  task: Task,
  at: number,
): { conversation: Conversation; created: boolean } | null {
  const source = resolveLiveSourceConversation(ensurer, userId, task);
  if (source !== null) {
    return { conversation: source, created: false };
  }
  const assignedBot = ensurer.getBot(userId, task.botId);
  if (!assignedBot || assignedBot.archivedAt !== undefined) {
    return null;
  }
  const existingMain = ensurer.mainConversation(userId, assignedBot.id);
  if (
    existingMain !== null &&
    existingMain.id !== task.conversationId &&
    existingMain.archivedAt === undefined
  ) {
    return { conversation: existingMain, created: false };
  }
  const createdId = newId("conversation");
  const targetConv = ensurer.getOrCreateMain(userId, {
    id: createdId,
    botId: assignedBot.id,
    title: assignedBot.name,
    at,
  });
  if (targetConv.id === task.conversationId) {
    return null;
  }
  const created = targetConv.id === createdId;
  if (created) {
    emit(userId, {
      type: "conversation.created",
      data: { conversation: targetConv },
    });
  }
  return { conversation: targetConv, created };
}

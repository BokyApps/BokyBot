/** OB-62: restart and brain-change boundary divider rows (skipped by all model readers). */
import {
  type Bot,
  type BotId,
  type Conversation,
  type ConversationId,
  type Message,
  newId,
  normalizeBrain,
  type UserId,
} from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";
import type { Emit } from "../stream/event-stream.ts";

const LABEL_MAX = 200;
const CTRL_RE = /[\p{Cc}\u2028\u2029]+/gu;
const WS_RE = /\s+/g;
const RUNTIME_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  commandcode: "Command Code",
};

const cleanLabel = (text: string): string =>
  text.replace(CTRL_RE, " ").replace(WS_RE, " ").trim().slice(0, LABEL_MAX);

export type BoundaryRow = Omit<
  Parameters<Storage["messages"]["create"]>[1],
  "userId"
>;

export function restartBoundary(
  conversationId: ConversationId,
  botName: string,
  at: number,
): BoundaryRow {
  return {
    id: newId("message"),
    conversationId,
    role: "system",
    text: "",
    final: true,
    boundary: {
      kind: "restart",
      label: `${cleanLabel(botName) || "The bot"} restarted`,
    },
    createdAt: at,
  };
}

export function brainBoundary(
  conversationId: ConversationId,
  botName: string,
  brain: string,
  at: number,
): BoundaryRow {
  const name = cleanLabel(botName) || "The bot";
  return {
    id: newId("message"),
    conversationId,
    role: "system",
    text: "",
    final: true,
    boundary: { kind: "brain", label: cleanLabel(`${name} now uses ${brain}`) },
    createdAt: at,
  };
}

export function compactionBoundary(
  conversationId: ConversationId,
  at: number,
  label = "Compacted earlier context into a summary",
): BoundaryRow {
  return {
    id: newId("message"),
    conversationId,
    role: "system",
    text: "",
    final: true,
    boundary: {
      kind: "brain",
      label: cleanLabel(label) || "Compacted earlier context into a summary",
    },
    createdAt: at,
  };
}

export function brainLabelOf(
  storage: Pick<Storage, "modelPresets">,
  userId: UserId,
  bot: Bot,
): string | undefined {
  const own = bot.brain ? normalizeBrain(bot.brain) : undefined;
  let model: string | undefined;
  let effort: string | undefined;
  if (own && own.kind !== "api") {
    model = own.model ?? RUNTIME_NAMES[own.runtimeId] ?? own.runtimeId;
    effort = own.reasoning;
  } else if (bot.modelPresetId) {
    model = storage.modelPresets.getUsable(userId, bot.modelPresetId)?.model;
    effort = bot.reasoningEffort;
  } else if (bot.model) {
    model = bot.model.model;
    effort = bot.reasoningEffort;
  }
  if (model === undefined) return undefined;
  return effort ? `${model}:${effort}` : model;
}

export function brainFieldsChanged(before: Bot, after: Bot): boolean {
  const key = (bot: Bot) =>
    JSON.stringify({
      brain: bot.brain ? normalizeBrain(bot.brain) : null,
      model: bot.model ?? null,
      modelPresetId: bot.modelPresetId ?? null,
      reasoningEffort: bot.reasoningEffort ?? null,
    });
  return key(before) !== key(after);
}

export function storeRestartBoundary(options: {
  storage: Pick<Storage, "messages">;
  emit: Emit;
  userId: UserId;
  conversationId: ConversationId;
  botName: string;
  at: number;
}): Message | null {
  const { storage, emit, userId, conversationId } = options;
  const latest = storage.messages.latest(userId, conversationId);
  if (!latest || latest.boundary?.kind === "restart") return null;
  const message = storage.messages.create(
    userId,
    restartBoundary(conversationId, options.botName, options.at),
  );
  emit(userId, { type: "message.created", data: { message } });
  return message;
}

export function storeCompactionBoundary(options: {
  storage: Pick<Storage, "messages">;
  emit: Emit;
  userId: UserId;
  conversationId: ConversationId;
  at: number;
  label?: string | undefined;
}): Message | null {
  const { storage, emit, userId, conversationId, at } = options;
  const label =
    cleanLabel(options.label ?? "Compacted earlier context into a summary") ||
    "Compacted earlier context into a summary";
  const latest = storage.messages.latest(userId, conversationId);
  if (latest?.boundary?.kind === "brain" && latest.boundary.label === label) {
    return null;
  }
  const message = storage.messages.create(
    userId,
    compactionBoundary(conversationId, at, label),
  );
  emit(userId, { type: "message.created", data: { message } });
  return message;
}

export function storeBrainBoundaries(options: {
  storage: Pick<
    Storage,
    "bots" | "conversations" | "messages" | "modelPresets" | "runtimeSettings"
  >;
  emit: Emit;
  userId: UserId;
  bot: Bot;
  at: number;
}): number {
  const { storage, emit, userId, bot, at } = options;
  const label = brainLabelOf(storage, userId, bot);
  if (label === undefined) return 0;
  let stored = 0;
  for (const conversation of storage.conversations.list(userId, {
    limit: 1000,
  })) {
    if (!withBot(conversation, bot.id)) continue;
    if (!storage.messages.latest(userId, conversation.id)) continue;
    const message = storage.messages.create(
      userId,
      brainBoundary(conversation.id, bot.name, label, at),
    );
    emit(userId, { type: "message.created", data: { message } });
    stored++;
  }
  return stored;
}

const withBot = (conversation: Conversation, botId: BotId): boolean =>
  conversation.botId === botId ||
  (conversation.participantBotIds?.includes(botId) ?? false);

/**
 * OB-62 (Sarel 2026-11-13): a line in the transcript where the bot's context starts fresh.
 *
 * A restart stores one `restart` divider in the conversation: the transcript draws it, and
 * from then on `history()`, `history_search` and `history_read` stop at it, so an API brain
 * starts as fresh as a harness session already does. A brain change stores a lighter `brain`
 * divider in every conversation with that bot; it is informational because the DF-39 hand-over
 * still carries the conversation across a switch.
 *
 * A divider is a message-shaped row (`role: "system"`, empty `text`, `boundary` set) so it
 * travels on the normal `message.created` stream and survives a reload with the messages.
 * Every path that turns messages into model input skips it; nothing here writes a value a
 * model could read as an instruction.
 */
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

/** A divider's label stays well inside one event frame; it is Hub text, never a credential. */
const LABEL_MAX = 200;
/** The harness names a divider uses, as the Brains screen names them. */
const RUNTIME_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  commandcode: "Command Code",
};

/** A display label from untrusted text: no control characters, one line, capped. */
function cleanLabel(text: string): string {
  return text
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LABEL_MAX);
}

/** What a divider row needs before `messages.create` adds its owner. */
export type BoundaryRow = Omit<
  Parameters<Storage["messages"]["create"]>[1],
  "userId"
>;

/** OB-62: the divider a restart stores, labelled with the conversation's lead bot. */
export function restartBoundary(
  conversationId: ConversationId,
  botName: string,
  at: number,
): BoundaryRow {
  const name = cleanLabel(botName) || "The bot";
  return {
    id: newId("message"),
    conversationId,
    role: "system",
    text: "",
    final: true,
    boundary: { kind: "restart", label: `${name} restarted` },
    createdAt: at,
  };
}

/** OB-62: the lighter divider a brain change stores, `"Boss now uses gpt-6-luna:high"`. */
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

/** Formats token counts cleanly for handoff labels (e.g. `412000` -> `412k`, `1000000` -> `1M`). */
export function formatCompactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(Math.round(tokens));
}

/** Divider stored when a conversation rotates to a fresh session via a structured handoff. */
export function handoffBoundary(
  conversationId: ConversationId,
  label: string,
  at: number,
): BoundaryRow {
  return {
    id: newId("message"),
    conversationId,
    role: "system",
    text: "",
    final: true,
    boundary: {
      kind: "handoff",
      label: cleanLabel(label) || "Context refreshed via handoff",
    },
    createdAt: at,
  };
}

/** Stores a `handoff` divider row and puts it on the message stream. */
export function storeHandoffBoundary(options: {
  storage: Pick<Storage, "messages">;
  emit: Emit;
  userId: UserId;
  conversationId: ConversationId;
  sourceTokens?: number | undefined;
  label?: string | undefined;
  at: number;
}): Message {
  const { storage, emit, userId, conversationId, sourceTokens, label, at } =
    options;
  const resolvedLabel =
    label ??
    (sourceTokens !== undefined && sourceTokens > 0
      ? `Context refreshed via handoff · ${formatCompactTokenCount(sourceTokens)} → fresh session`
      : "Context refreshed via handoff");
  const message = storage.messages.create(
    userId,
    handoffBoundary(conversationId, resolvedLabel, at),
  );
  emit(userId, { type: "message.created", data: { message } });
  return message;
}

/**
 * OB-62: the brain a bot will think with, as the header names it: `model:effort`, the model
 * alone with no level. A harness without a model is named by the harness, as OB-57's header
 * does; a bot with no brain (OB-89: there is no Hub default) has no label.
 */
export function brainLabelOf(
  storage: Pick<Storage, "modelPresets">,
  userId: UserId,
  bot: Bot,
): string | undefined {
  // `normalizeBrain`'s type is the whole union, so the kind is checked again after it.
  const own = bot.brain ? normalizeBrain(bot.brain) : undefined;
  let model: string | undefined;
  let effort: string | undefined;
  if (own && own.kind !== "api") {
    model = own.model ?? RUNTIME_NAMES[own.runtimeId] ?? own.runtimeId;
    effort = own.reasoning;
  } else if (bot.modelPresetId) {
    // A named model resolves on the Hub (DA-02); the preset names the model it runs.
    const preset = storage.modelPresets.getUsable(userId, bot.modelPresetId);
    model = preset?.model;
    effort = bot.reasoningEffort;
  } else if (bot.model) {
    model = bot.model.model;
    effort = bot.reasoningEffort;
  }
  if (model === undefined) return undefined;
  return effort ? `${model}:${effort}` : model;
}

/** OB-62: has the bot's brain (any field a run reads) changed between two saves? */
export function brainFieldsChanged(before: Bot, after: Bot): boolean {
  const key = (bot: Bot): string =>
    JSON.stringify({
      brain: bot.brain ? normalizeBrain(bot.brain) : null,
      model: bot.model ?? null,
      modelPresetId: bot.modelPresetId ?? null,
      reasoningEffort: bot.reasoningEffort ?? null,
    });
  return key(before) !== key(after);
}

/**
 * OB-62: store the restart divider and put it on the message stream. `null` when the
 * conversation has no messages yet (a line over nothing says nothing) or its newest row is
 * already a restart divider (two restarts with nothing between them are one line).
 */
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

/**
 * OB-62: a brain change leaves its lighter divider in each of the user's live conversations
 * with this bot that has something in it. Only the changer's own conversations: the bot's
 * other users keep theirs untouched (INV-04). Returns how many dividers were stored.
 */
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
  // The repository's own maximum page: every one of the user's live conversations, not just
  // the first hundred (the card says each).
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

/** OB-62: is this one of the user's conversations with the bot, lead or participant? */
function withBot(conversation: Conversation, botId: BotId): boolean {
  return (
    conversation.botId === botId ||
    (conversation.participantBotIds?.includes(botId) ?? false)
  );
}

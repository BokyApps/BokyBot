/**
 * Multi-user bot-to-bot rooms (Multi-User Slice 4).
 *
 * A room lets several Hub users and their bots talk in one place. Every bot always runs on
 * its own owner's account, brain, devices, wiki and vault; everything another user (or
 * another user's bot) says is untrusted, externally-tainted data to it.
 *
 * ToS governance lives here (shared by Hub and UI) so both make the exact same call: when any
 * bot in a room runs on a personal subscription brain (Claude Code, Antigravity, Codex, Grok,
 * OpenCode, Command Code, OAuth subscription plans, OpenCode Go), unattended bot-to-bot chaining is
 * hard-locked off and every turn needs its own bot owner's explicit approval.
 */
import { z } from "zod";
import { LIMITS, Timestamp } from "./common.ts";
import {
  BotId,
  RoomId,
  RoomMessageId,
  RoomTurnId,
  RunId,
  UserId,
} from "./ids.ts";
import { formatRiskyBrainNames, TosRiskyBrainEntry } from "./sharing-risk.ts";

/** Default / bounds for autonomous (metered API brain) bot-to-bot hops. */
export const ROOM_DEFAULT_MAX_AUTONOMOUS_HOPS = 4;
export const ROOM_MIN_AUTONOMOUS_HOPS = 1;
export const ROOM_MAX_AUTONOMOUS_HOPS = 8;
export const ROOM_MAX_MEMBERS = 24;
export const ROOM_MAX_BOTS = 12;
/** Longest message a person may post. */
export const ROOM_USER_MESSAGE_MAX = 8_000;
/** Longest stored message (a bot's reply is clipped to this). */
export const ROOM_MESSAGE_MAX = 16_000;

export const RoomTurnPolicy = z.enum(["human_gated", "autonomous_api"]);
export type RoomTurnPolicy = z.infer<typeof RoomTurnPolicy>;

export const RoomStatus = z.enum(["active", "archived"]);
export type RoomStatus = z.infer<typeof RoomStatus>;

export const RoomMemberRole = z.enum(["owner", "member"]);
export type RoomMemberRole = z.infer<typeof RoomMemberRole>;

export const RoomMemberStatus = z.enum(["active", "invited", "left"]);
export type RoomMemberStatus = z.infer<typeof RoomMemberStatus>;

export const RoomTurnStatus = z.enum([
  "pending_owner",
  "running",
  "completed",
  "declined",
  "failed",
  "cancelled",
]);
export type RoomTurnStatus = z.infer<typeof RoomTurnStatus>;

export const RoomMaxHops = z
  .number()
  .int()
  .min(ROOM_MIN_AUTONOMOUS_HOPS)
  .max(ROOM_MAX_AUTONOMOUS_HOPS);

export const RoomTitle = z.string().trim().min(1).max(LIMITS.name);

export const MultiUserRoom = z.object({
  id: RoomId,
  title: RoomTitle,
  createdByUserId: UserId,
  turnPolicy: RoomTurnPolicy,
  /** Bounded autonomous hops between metered API bots (1-8, default 4). */
  maxAutonomousHops: z.number().int().min(1).max(12),
  autonomousHopsUsed: z.number().int().nonnegative(),
  status: RoomStatus,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type MultiUserRoom = z.infer<typeof MultiUserRoom>;

export const RoomMember = z.object({
  roomId: RoomId,
  userId: UserId,
  displayName: z.string().max(LIMITS.name),
  role: RoomMemberRole,
  status: RoomMemberStatus,
  joinedAt: Timestamp,
});
export type RoomMember = z.infer<typeof RoomMember>;

/** The kind of brain a room bot runs on (never the model or credentials). */
export const RoomBotBrainKind = z.enum(["api", "subscription"]);
export type RoomBotBrainKind = z.infer<typeof RoomBotBrainKind>;

export const RoomBot = z.object({
  roomId: RoomId,
  botId: BotId,
  ownerUserId: UserId,
  name: z.string().max(LIMITS.name),
  ownerDisplayName: z.string().max(LIMITS.name),
  /** `subscription` when the bot runs on a personal consumer subscription harness / plan. */
  brainKind: RoomBotBrainKind,
  /** Why a bot counts as subscription-backed (empty for metered API brains). */
  riskyBrains: z.array(TosRiskyBrainEntry).max(8),
  addedAt: Timestamp,
});
export type RoomBot = z.infer<typeof RoomBot>;

export const RoomSenderKind = z.enum(["user", "bot", "system"]);
export type RoomSenderKind = z.infer<typeof RoomSenderKind>;

export const RoomMessage = z.object({
  id: RoomMessageId,
  roomId: RoomId,
  senderKind: RoomSenderKind,
  senderUserId: UserId.optional(),
  senderBotId: BotId.optional(),
  /** Resolved display name of the person, or the bot's name. */
  senderName: z.string().max(LIMITS.name),
  /** For a bot message, the display name of the bot's owner. */
  ownerDisplayName: z.string().max(LIMITS.name).optional(),
  runId: RunId.optional(),
  text: z.string().max(ROOM_MESSAGE_MAX),
  /** Free-form: `{ handoffTo }`, `{ stop }`, `{ notice }` ... never shown as instructions. */
  metadata: z.record(z.string(), z.unknown()).optional(),
  createdAt: Timestamp,
});
export type RoomMessage = z.infer<typeof RoomMessage>;

export const RoomTurn = z.object({
  id: RoomTurnId,
  roomId: RoomId,
  targetBotId: BotId,
  targetBotName: z.string().max(LIMITS.name),
  targetOwnerUserId: UserId,
  targetOwnerDisplayName: z.string().max(LIMITS.name),
  requestedByUserId: UserId,
  sourceMessageId: RoomMessageId.optional(),
  mode: RoomTurnPolicy,
  /** 0 for a person-triggered turn; 1.. for each autonomous bot-to-bot hop. */
  hopNumber: z.number().int().nonnegative(),
  status: RoomTurnStatus,
  promptNote: z
    .string()
    .max(LIMITS.name * 4)
    .optional(),
  runId: RunId.optional(),
  error: z.string().max(1_000).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type RoomTurn = z.infer<typeof RoomTurn>;

export const RoomGovernanceBot = z.object({
  botId: BotId,
  botName: z.string().max(LIMITS.name),
  ownerUserId: UserId,
  labels: z.array(z.string().max(LIMITS.name)).max(8),
});
export type RoomGovernanceBot = z.infer<typeof RoomGovernanceBot>;

/** Plain-English ToS governance of one room: what turn mode applies and why. */
export const RoomTosGovernance = z.object({
  requestedTurnPolicy: RoomTurnPolicy,
  effectiveTurnMode: RoomTurnPolicy,
  /** True when any bot in the room runs on a personal consumer subscription. */
  subscriptionHarnessInRoom: z.boolean(),
  /** True when autonomous chaining is hard-locked off by ToS safety. */
  autonomousLocked: z.boolean(),
  subscriptionBots: z.array(RoomGovernanceBot).max(ROOM_MAX_BOTS),
  maxAutonomousHops: z.number().int().min(1).max(12),
  autonomousHopsUsed: z.number().int().nonnegative(),
  /** Hops left in the current autonomous chain (0 unless autonomous). */
  autonomousHopsRemaining: z.number().int().nonnegative(),
  reason: z.string().max(1_000),
});
export type RoomTosGovernance = z.infer<typeof RoomTosGovernance>;

/** The room, who is in it, and its governance; what room events carry. */
export const RoomSnapshot = z.object({
  room: MultiUserRoom,
  members: z.array(RoomMember).max(ROOM_MAX_MEMBERS),
  bots: z.array(RoomBot).max(ROOM_MAX_BOTS),
  governance: RoomTosGovernance,
});
export type RoomSnapshot = z.infer<typeof RoomSnapshot>;

/** A snapshot plus the recent transcript and turns. */
export const RoomDetail = RoomSnapshot.extend({
  messages: z.array(RoomMessage).max(500),
  turns: z.array(RoomTurn).max(200),
});
export type RoomDetail = z.infer<typeof RoomDetail>;

export const RoomSummary = z.object({
  room: MultiUserRoom,
  memberCount: z.number().int().nonnegative(),
  botCount: z.number().int().nonnegative(),
  /** Turns waiting for the caller to approve (bots the caller owns). */
  pendingForMeCount: z.number().int().nonnegative(),
  governance: RoomTosGovernance,
});
export type RoomSummary = z.infer<typeof RoomSummary>;

/** What one bot in a room contributes to the ToS decision. */
export interface RoomBotRiskInput {
  botId: BotId;
  botName: string;
  ownerUserId: UserId;
  riskyBrains: readonly TosRiskyBrainEntry[];
}

export const isSubscriptionBacked = (
  bot: Pick<RoomBotRiskInput, "riskyBrains">,
): boolean => bot.riskyBrains.length > 0;

/**
 * The single ToS decision for a room (Hub RPC guards, turn execution and the UI all call it).
 *
 * Autonomous bot-to-bot turns are only ever allowed when the room asked for
 * `autonomous_api` AND every bot in it runs on a metered API brain. One personal
 * subscription harness anywhere in the room hard-locks the room to `human_gated`.
 */
export function evaluateRoomTosGovernance(
  room: Pick<
    MultiUserRoom,
    "turnPolicy" | "maxAutonomousHops" | "autonomousHopsUsed"
  >,
  bots: readonly RoomBotRiskInput[],
): RoomTosGovernance {
  const subscriptionBots = bots.filter(isSubscriptionBacked).map((b) => ({
    botId: b.botId,
    botName: b.botName,
    ownerUserId: b.ownerUserId,
    labels: [...new Set(b.riskyBrains.map((r) => r.label))].slice(0, 8),
  }));
  const locked = subscriptionBots.length > 0;
  const effectiveTurnMode: RoomTurnPolicy =
    !locked && room.turnPolicy === "autonomous_api"
      ? "autonomous_api"
      : "human_gated";
  let reason: string;
  if (locked) {
    const names = formatRiskyBrainNames(
      bots.flatMap((b) => [...b.riskyBrains]),
    );
    reason = `${subscriptionBots.map((b) => `"${b.botName}"`).join(", ")} ${
      subscriptionBots.length === 1 ? "runs" : "run"
    } on a personal subscription (${names}). Automatic bot-to-bot replies could get that account banned, so every bot turn here waits for its own owner to press "Run my bot's turn".`;
  } else if (effectiveTurnMode === "autonomous_api") {
    reason = `Every bot here runs on a metered API brain, so bots may answer each other automatically for up to ${room.maxAutonomousHops} hops. The chain stops on a loop, a repeated answer, an explicit stop, or a spend cap. A new message from a person resets the count.`;
  } else {
    reason =
      "Each bot turn waits for its own owner to approve it. Switch the room to autonomous API mode to let metered API bots reply to each other for a few hops.";
  }
  const remaining =
    effectiveTurnMode === "autonomous_api"
      ? Math.max(0, room.maxAutonomousHops - room.autonomousHopsUsed)
      : 0;
  return {
    requestedTurnPolicy: room.turnPolicy,
    effectiveTurnMode,
    subscriptionHarnessInRoom: locked,
    autonomousLocked: locked,
    subscriptionBots,
    maxAutonomousHops: room.maxAutonomousHops,
    autonomousHopsUsed: room.autonomousHopsUsed,
    autonomousHopsRemaining: remaining,
    reason,
  };
}

/** Lower-cases, strips punctuation and collapses whitespace so near-identical answers compare equal. */
export function normalizeRoomReply(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * True when `candidate` repeats any earlier bot reply (identical after normalising, or a
 * near-duplicate by word overlap). Used to stop autonomous ping-pong loops.
 */
export function isRepeatedRoomReply(
  candidate: string,
  earlier: readonly string[],
): boolean {
  const norm = normalizeRoomReply(candidate);
  if (norm === "") return true;
  const words = new Set(norm.split(" "));
  for (const prior of earlier) {
    const other = normalizeRoomReply(prior);
    if (other === norm) return true;
    const otherWords = new Set(other.split(" "));
    if (words.size < 6 || otherWords.size < 6) continue;
    let shared = 0;
    for (const w of words) if (otherWords.has(w)) shared++;
    const union = words.size + otherWords.size - shared;
    if (union > 0 && shared / union >= 0.92) return true;
  }
  return false;
}

/**
 * The next-speaker directive a bot ends its reply with in autonomous mode:
 * `HANDOFF: <bot name>` passes the turn on, `STOP` ends the chain. No directive also ends it.
 */
export type RoomDirective =
  | { kind: "handoff"; botName: string; text: string }
  | { kind: "stop"; text: string }
  | { kind: "none"; text: string };

const HANDOFF_RE = /^\s*HANDOFF\s*:\s*(.{1,200}?)\s*$/i;
const STOP_RE = /^\s*(?:STOP|\[STOP\]|<STOP>)\s*\.?\s*$/i;

export function parseRoomDirective(reply: string): RoomDirective {
  const lines = reply.replace(/\s+$/, "").split("\n");
  const last = lines[lines.length - 1] ?? "";
  const body = () => lines.slice(0, -1).join("\n").trimEnd();
  const handoff = HANDOFF_RE.exec(last);
  if (handoff?.[1]) {
    return { kind: "handoff", botName: handoff[1], text: body() };
  }
  if (STOP_RE.test(last)) return { kind: "stop", text: body() };
  return { kind: "none", text: reply.trim() };
}

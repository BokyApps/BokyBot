/**
 * Pure helpers for the multi-user Rooms screens: which bots a person may attach, which turns
 * they may approve, the autonomous chain on show, and how live room events fold into a
 * loaded room. Nothing here touches the Hub or React, so the rules are testable on their own.
 */
import type {
  Bot,
  Event,
  ProviderView,
  RoomBotRiskInput,
  RoomDetail,
  RoomMessage,
  RoomSnapshot,
  RoomTosGovernance,
  RoomTurn,
} from "@bokybot/protocol";
import { classifyBotTosSharingRisk } from "@bokybot/protocol";
import { visible } from "../shared/text.ts";

/** The most messages a loaded room keeps (the Hub never sends more). */
export const ROOM_MESSAGES_KEPT = 500;

/** A Hub person who can be invited, as the People directory knows them. */
export interface DirectoryEntry {
  userId: string;
  name: string;
}

/** The bots a person may attach to a room: their own, never archived ones. */
export function ownBots(
  bots: readonly Bot[],
  userId: string | undefined,
): Bot[] {
  if (userId === undefined) return [];
  return bots.filter((bot) => bot.userId === userId && !bot.archivedAt);
}

/**
 * What one of the caller's own bots contributes to a room's ToS decision. Uses the same
 * classifier the bot card does, so a personal-subscription brain reads the same everywhere.
 */
export function botRiskInput(
  bot: Bot,
  providers: readonly ProviderView[],
): RoomBotRiskInput {
  return {
    botId: bot.id,
    botName: bot.name,
    ownerUserId: bot.userId,
    riskyBrains: classifyBotTosSharingRisk(bot, { providers }),
  };
}

/** A room bot as the ToS decision sees it. */
export function roomBotRiskInputs(detail: RoomDetail): RoomBotRiskInput[] {
  return detail.bots.map((bot) => ({
    botId: bot.botId,
    botName: bot.name,
    ownerUserId: bot.ownerUserId,
    riskyBrains: bot.riskyBrains,
  }));
}

/** Only the owner of the target bot may run or decline its turn. */
export function isOwnTurn(turn: RoomTurn, userId: string | undefined): boolean {
  return userId !== undefined && turn.targetOwnerUserId === userId;
}

/** Turns waiting for an owner's go-ahead, oldest first. */
export function pendingTurns(turns: readonly RoomTurn[]): RoomTurn[] {
  return turns
    .filter((turn) => turn.status === "pending_owner")
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function runningTurns(turns: readonly RoomTurn[]): RoomTurn[] {
  return turns
    .filter((turn) => turn.status === "running")
    .sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * The turn of an autonomous API chain that is going on right now, if there is one: the room
 * must really be in autonomous mode (not locked back to human-gated) and a turn in that mode
 * must be pending or running. The newest such turn is the chain's current hop.
 */
export function activeChainTurn(detail: RoomDetail): RoomTurn | undefined {
  if (detail.governance.effectiveTurnMode !== "autonomous_api") {
    return undefined;
  }
  const live = detail.turns
    .filter(
      (turn) =>
        turn.mode === "autonomous_api" &&
        (turn.status === "running" || turn.status === "pending_owner"),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return live[0];
}

/** "Hop 2 of 4": the running hop (or the hops used so far) against the cap. */
export function hopLabel(
  governance: RoomTosGovernance,
  turn: RoomTurn | undefined,
): string {
  const hop = turn?.hopNumber ?? governance.autonomousHopsUsed;
  return `Hop ${hop} of ${governance.maxAutonomousHops}`;
}

/** The room owner, or the owner of the chain's bot, may stop it. */
export function canStopChain(
  detail: RoomDetail,
  turn: RoomTurn,
  userId: string | undefined,
): boolean {
  if (userId === undefined) return false;
  return detail.room.createdByUserId === userId || isOwnTurn(turn, userId);
}

export function withSnapshot(
  detail: RoomDetail,
  snapshot: RoomSnapshot,
): RoomDetail {
  return { ...detail, ...snapshot };
}

export function withMessage(
  detail: RoomDetail,
  message: RoomMessage,
): RoomDetail {
  if (message.roomId !== detail.room.id) return detail;
  if (detail.messages.some((m) => m.id === message.id)) return detail;
  const messages = [...detail.messages, message]
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-ROOM_MESSAGES_KEPT);
  return { ...detail, messages };
}

export function withTurn(detail: RoomDetail, turn: RoomTurn): RoomDetail {
  if (turn.roomId !== detail.room.id) return detail;
  const known = detail.turns.some((t) => t.id === turn.id);
  const turns = known
    ? detail.turns.map((t) => (t.id === turn.id ? turn : t))
    : [...detail.turns, turn];
  return { ...detail, turns };
}

/**
 * Folds one live event into a loaded room. An event about another room changes nothing
 * (the same object comes back); `null` means the room is gone for this person (they left, or
 * were removed).
 */
export function applyRoomEvent(
  detail: RoomDetail,
  event: Event,
): RoomDetail | null {
  switch (event.type) {
    case "room.updated": {
      if (event.data.roomId !== detail.room.id) return detail;
      if (event.data.snapshot === null) return null;
      return withSnapshot(detail, event.data.snapshot);
    }
    case "room.message.created": {
      if (event.data.roomId !== detail.room.id) return detail;
      return withMessage(detail, event.data.message);
    }
    case "room.turn.updated": {
      if (event.data.roomId !== detail.room.id) return detail;
      return withTurn(detail, event.data.turn);
    }
    default:
      return detail;
  }
}

/** True for the three live events that concern rooms. */
export function isRoomEvent(event: Event): boolean {
  return (
    event.type === "room.updated" ||
    event.type === "room.message.created" ||
    event.type === "room.turn.updated"
  );
}

/** A person's name as the room shows it: the text made visible, never markup. */
export function displayName(name: string): string {
  return visible(name);
}

/**
 * Message text as plain text: every hidden or reordering character is made visible, but line
 * breaks stay line breaks.
 */
export function visibleBlock(text: string): string {
  return text.split(/\r?\n/).map(visible).join("\n");
}

export function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? visible(err.message) : fallback;
}

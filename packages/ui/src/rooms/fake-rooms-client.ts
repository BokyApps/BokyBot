/**
 * A fake Hub client for the Rooms tests: an in-memory room that answers the `room.*` calls the
 * way the Hub does (turn state changes, snapshots) and lets a test push live events.
 */
import {
  type Bot,
  BotId,
  type Event,
  evaluateRoomTosGovernance,
  type RoomBot,
  type RoomBotBrainKind,
  type RoomDetail,
  type RoomMessage,
  type RoomSummary,
  type RoomTurn,
  type RoomTurnPolicy,
  type User,
  UserId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import type { RoomsPanelClient } from "./RoomsPanel.tsx";

export const T0 = 1_791_000_000_000;
export const OWNER = f.ids.owner;
export const PARTNER = f.ids.member;
export const STRANGER = UserId.parse("usr_stranger01");
export const BOSS = f.ids.boss;
export const CODER = BotId.parse("bot_coder00001");
export const HELPER = BotId.parse("bot_helper0001");
export const FOREIGN = BotId.parse("bot_foreign001");

/** Boss: Sarel's bot on a metered API brain. */
export const bossBot: Bot = { ...f.boss };

/** Coder: a bot on a personal Claude Code subscription. */
export const subscriptionBot: Bot = {
  ...f.boss,
  id: CODER,
  name: "Coder",
  brain: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
};

/** A bot that belongs to somebody else, which nobody else may attach. */
export const foreignBot: Bot = {
  ...f.boss,
  id: FOREIGN,
  userId: PARTNER,
  name: "Partner Bot",
};

export function roomBot(
  botId: BotId,
  name: string,
  ownerUserId: UserId,
  ownerDisplayName: string,
  brainKind: RoomBotBrainKind,
): RoomBot {
  return {
    roomId: f.ids.room,
    botId,
    ownerUserId,
    name,
    ownerDisplayName,
    brainKind,
    riskyBrains:
      brainKind === "subscription"
        ? [
            {
              slot: "primary",
              brainId: "harness:claude-code:default",
              label: "Claude Code",
              sourceKind: "harness",
              runtimeId: "claude-code",
            },
          ]
        : [],
    addedAt: T0,
  };
}

/** The fixture room with the given bots and policy, its governance worked out as the Hub does. */
export function roomDetail(
  over: {
    bots?: RoomBot[];
    turnPolicy?: RoomTurnPolicy;
    turns?: RoomTurn[];
    messages?: RoomMessage[];
    maxAutonomousHops?: number;
    autonomousHopsUsed?: number;
  } = {},
): RoomDetail {
  const base = f.roomDetail;
  const bots = over.bots ?? base.bots;
  const room = {
    ...base.room,
    turnPolicy: over.turnPolicy ?? base.room.turnPolicy,
    maxAutonomousHops: over.maxAutonomousHops ?? base.room.maxAutonomousHops,
    autonomousHopsUsed: over.autonomousHopsUsed ?? 0,
  };
  return {
    ...base,
    room,
    bots,
    members: [
      ...base.members,
      {
        roomId: room.id,
        userId: STRANGER,
        displayName: "Stranger",
        role: "member" as const,
        status: "active" as const,
        joinedAt: T0 + 2000,
      },
    ],
    governance: evaluateRoomTosGovernance(
      room,
      bots.map((b) => ({
        botId: b.botId,
        botName: b.name,
        ownerUserId: b.ownerUserId,
        riskyBrains: b.riskyBrains,
      })),
    ),
    messages: over.messages ?? base.messages,
    turns: over.turns ?? base.turns,
  };
}

export function turn(over: Partial<RoomTurn> = {}): RoomTurn {
  return { ...f.roomTurn, ...over };
}

export function summaryOf(detail: RoomDetail, userId: UserId): RoomSummary {
  return {
    room: detail.room,
    memberCount: detail.members.length,
    botCount: detail.bots.length,
    pendingForMeCount: detail.turns.filter(
      (t) => t.status === "pending_owner" && t.targetOwnerUserId === userId,
    ).length,
    governance: detail.governance,
  };
}

export function userNamed(id: UserId): User {
  return id === OWNER ? f.owner : { ...f.member, id };
}

export interface FakeRoomsOptions {
  userId?: UserId;
  detail?: RoomDetail;
  bots?: Bot[];
}

export function fakeRoomsClient(options: FakeRoomsOptions = {}) {
  const userId = options.userId ?? OWNER;
  let detail = options.detail ?? roomDetail();
  const listeners = new Set<(event: Event) => void>();
  const calls: [string, unknown][] = [];
  let seq = 100;

  const setTurn = (turnId: string, status: RoomTurn["status"]): RoomTurn => {
    const found = detail.turns.find((t) => t.id === turnId);
    if (!found) throw new Error("no such turn");
    const next = { ...found, status, updatedAt: found.updatedAt + 1 };
    detail = {
      ...detail,
      turns: detail.turns.map((t) => (t.id === turnId ? next : t)),
    };
    return next;
  };

  const client: RoomsPanelClient = {
    user: userNamed(userId),
    subscribeEvents: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    botList: (async () => ({
      bots: options.bots ?? [bossBot, subscriptionBot, foreignBot],
    })) as never,
    roomList: async () => {
      calls.push(["room.list", {}]);
      return { rooms: [summaryOf(detail, userId)] };
    },
    roomGet: async (roomId) => {
      calls.push(["room.get", { roomId }]);
      return { detail };
    },
    roomCreate: async (params) => {
      calls.push(["room.create", params]);
      return { detail };
    },
    roomUpdate: async (params) => {
      calls.push(["room.update", params]);
      return { snapshot: detail };
    },
    roomMemberAdd: async (roomId, memberId) => {
      calls.push(["room.member.add", { roomId, userId: memberId }]);
      return { snapshot: detail };
    },
    roomMemberRemove: async (roomId, memberId) => {
      calls.push(["room.member.remove", { roomId, userId: memberId }]);
      return { ok: true as const };
    },
    roomBotAdd: async (roomId, botId) => {
      calls.push(["room.bot.add", { roomId, botId }]);
      return { snapshot: detail };
    },
    roomBotRemove: async (roomId, botId) => {
      calls.push(["room.bot.remove", { roomId, botId }]);
      return { snapshot: detail };
    },
    roomMessageSend: async (params) => {
      calls.push(["room.message.send", params]);
      const message: RoomMessage = {
        id: `rmm_sent${calls.length}` as RoomMessage["id"],
        roomId: params.roomId as RoomMessage["roomId"],
        senderKind: "user",
        senderUserId: userId,
        senderName: userNamed(userId).displayName ?? "You",
        text: params.text,
        createdAt: T0 + 10_000 + calls.length,
      };
      return { message };
    },
    roomTurnApprove: async (turnId) => {
      calls.push(["room.turn.approve", { turnId }]);
      return { turn: setTurn(turnId, "running") };
    },
    roomTurnDecline: async (turnId) => {
      calls.push(["room.turn.decline", { turnId }]);
      return { turn: setTurn(turnId, "declined") };
    },
    roomTurnCancel: async (turnId) => {
      calls.push(["room.turn.cancel", { turnId }]);
      return { turn: setTurn(turnId, "cancelled") };
    },
  };

  /** Pushes a live event to everyone listening, as the Hub would. */
  const emit = (type: string, data: unknown) => {
    seq += 1;
    const event = { seq, ts: T0 + seq, type, data } as unknown as Event;
    for (const listener of [...listeners]) listener(event);
  };

  const setDetail = (next: RoomDetail) => {
    detail = next;
  };

  return { client, calls, emit, setDetail };
}

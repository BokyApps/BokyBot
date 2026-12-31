/**
 * Room read models: turns raw `multi_user_room_*` rows into the protocol views, adding
 * display names, each bot's brain kind and the room's ToS governance.
 */
import {
  type BotId,
  classifyBotTosRisk,
  evaluateRoomTosGovernance,
  LIMITS,
  type MultiUserRoom,
  normalizeBrain,
  type Provider,
  type ProviderId,
  type RoomBot,
  type RoomDetail,
  type RoomId,
  type RoomMember,
  type RoomMessage,
  type RoomSnapshot,
  type RoomSummary,
  type RoomTosGovernance,
  type RoomTurn,
  type TosRiskyBrainEntry,
  type TosRiskyBrainSlot,
  type UserId,
} from "@bokybot/protocol";
import { apiBrainId, brainAccess } from "../providers/brain-access.ts";
import type {
  Storage,
  StoredRoomBot,
  StoredRoomMessage,
  StoredRoomTurn,
} from "../storage/index.ts";

export type RuntimeAuthMode = (
  runtimeId: string,
) => "subscription" | "api-key" | undefined;

export interface RoomViewsOptions {
  storage: Pick<
    Storage,
    "rooms" | "users" | "bots" | "providers" | "modelPresets"
  > &
    Partial<Pick<Storage, "brainShares">>;
  runtimeAuthMode?: RuntimeAuthMode | undefined;
}

const DEFAULT_MESSAGE_LIMIT = 200;
const TURN_LIMIT = 100;
const clip = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, max);

export function createRoomViews(options: RoomViewsOptions) {
  const { storage } = options;

  const userName = (userId: UserId | undefined): string =>
    clip(
      (userId ? storage.users.get(userId)?.displayName : undefined) ??
        "Unknown user",
      LIMITS.name,
    );

  /** The ToS-risky (personal subscription) brains configured on an owner's bot. */
  function riskyBrainsOf(
    ownerUserId: UserId,
    botId: BotId,
  ): TosRiskyBrainEntry[] {
    const bot = storage.bots.get(ownerUserId, botId);
    if (!bot || bot.archivedAt !== undefined) return [];
    const modelPresets = storage.modelPresets.listUsable(ownerUserId, 256);
    const providersById = new Map<ProviderId, Provider>();
    for (const p of storage.providers.listUsable(ownerUserId)) {
      providersById.set(p.id, p);
    }

    const referenced: { slot: TosRiskyBrainSlot; providerId: ProviderId }[] =
      [];
    const normalizedPrimary = bot.brain ? normalizeBrain(bot.brain) : undefined;
    if (bot.modelPresetId) {
      const preset = modelPresets.find((p) => p.id === bot.modelPresetId);
      if (preset) {
        referenced.push({ slot: "preset", providerId: preset.providerId });
      }
    } else if (
      normalizedPrimary?.kind === "api" &&
      normalizedPrimary.providerId
    ) {
      referenced.push({
        slot: "primary",
        providerId: normalizedPrimary.providerId,
      });
    } else if (bot.model?.providerId) {
      referenced.push({ slot: "primary", providerId: bot.model.providerId });
    }
    if (bot.backupBrain) {
      const normalizedBackup = normalizeBrain(bot.backupBrain);
      if (normalizedBackup.kind === "api" && normalizedBackup.providerId) {
        referenced.push({
          slot: "backup",
          providerId: normalizedBackup.providerId,
        });
      }
    }

    const unresolved: TosRiskyBrainEntry[] = [];
    for (const ref of referenced) {
      if (providersById.has(ref.providerId)) continue;
      let resolved =
        storage.providers.get(ownerUserId, ref.providerId) ??
        brainAccess(storage, ownerUserId, ref.providerId)?.provider ??
        null;
      if (!resolved && storage.brainShares) {
        const grant = storage.brainShares.grantFor(
          ownerUserId,
          apiBrainId(ref.providerId),
        );
        if (grant) {
          resolved = storage.providers.get(grant.ownerUserId, ref.providerId);
        }
      }
      if (resolved) {
        providersById.set(resolved.id, resolved);
      } else {
        // Fail closed: an unresolvable provider ref cannot unlock autonomous mode.
        unresolved.push({
          slot: ref.slot,
          brainId: apiBrainId(ref.providerId),
          label: "Unverified brain",
          sourceKind: "subscription_api",
          providerId: ref.providerId,
        });
      }
    }

    const classified = classifyBotTosRisk(bot, {
      providers: [...providersById.values()],
      modelPresets,
      runtimeAuthMode: options.runtimeAuthMode,
    });
    const seen = new Set(classified.map((e) => `${e.slot}:${e.brainId}`));
    for (const entry of unresolved) {
      const key = `${entry.slot}:${entry.brainId}`;
      if (!seen.has(key)) {
        seen.add(key);
        classified.push(entry);
      }
    }
    return classified.slice(0, 8);
  }

  function botName(ownerUserId: UserId, botId: BotId): string {
    return clip(
      storage.bots.get(ownerUserId, botId)?.name ?? "Removed bot",
      LIMITS.name,
    );
  }

  function botView(row: StoredRoomBot): RoomBot {
    const riskyBrains = riskyBrainsOf(row.ownerUserId, row.botId);
    return {
      roomId: row.roomId,
      botId: row.botId,
      ownerUserId: row.ownerUserId,
      name: botName(row.ownerUserId, row.botId),
      ownerDisplayName: userName(row.ownerUserId),
      brainKind: riskyBrains.length > 0 ? "subscription" : "api",
      riskyBrains,
      addedAt: row.addedAt,
    };
  }

  function bots(roomId: RoomId): RoomBot[] {
    return storage.rooms.listBots(roomId).map(botView);
  }

  function members(roomId: RoomId): RoomMember[] {
    return storage.rooms.listActiveMembers(roomId).map((m) => ({
      roomId: m.roomId,
      userId: m.userId,
      displayName: userName(m.userId),
      role: m.role,
      status: m.status,
      joinedAt: m.joinedAt,
    }));
  }

  function governanceOf(
    room: MultiUserRoom,
    roomBots: readonly RoomBot[],
  ): RoomTosGovernance {
    return evaluateRoomTosGovernance(
      room,
      roomBots.map((b) => ({
        botId: b.botId,
        botName: b.name,
        ownerUserId: b.ownerUserId,
        riskyBrains: b.riskyBrains,
      })),
    );
  }

  /** The room's current governance, straight from storage (never cached). */
  function governance(roomId: RoomId): RoomTosGovernance | null {
    const room = storage.rooms.getRoom(roomId);
    return room ? governanceOf(room, bots(roomId)) : null;
  }

  function snapshot(roomId: RoomId): RoomSnapshot | null {
    const room = storage.rooms.getRoom(roomId);
    if (!room) return null;
    const roomBots = bots(roomId);
    return {
      room,
      members: members(roomId),
      bots: roomBots,
      governance: governanceOf(room, roomBots),
    };
  }

  function message(row: StoredRoomMessage): RoomMessage {
    const botOwner = row.senderBotId ? row.senderUserId : undefined;
    const senderName =
      row.senderKind === "bot"
        ? row.senderBotId && row.senderUserId
          ? botName(row.senderUserId, row.senderBotId)
          : "Removed bot"
        : row.senderKind === "system"
          ? "Room"
          : userName(row.senderUserId);
    return {
      id: row.id,
      roomId: row.roomId,
      senderKind: row.senderKind,
      ...(row.senderUserId ? { senderUserId: row.senderUserId } : {}),
      ...(row.senderBotId ? { senderBotId: row.senderBotId } : {}),
      senderName,
      ...(botOwner ? { ownerDisplayName: userName(botOwner) } : {}),
      ...(row.runId ? { runId: row.runId } : {}),
      text: row.text,
      ...(row.metadata ? { metadata: row.metadata } : {}),
      createdAt: row.createdAt,
    };
  }

  function turn(row: StoredRoomTurn): RoomTurn {
    return {
      id: row.id,
      roomId: row.roomId,
      targetBotId: row.targetBotId,
      targetBotName: botName(row.targetOwnerUserId, row.targetBotId),
      targetOwnerUserId: row.targetOwnerUserId,
      targetOwnerDisplayName: userName(row.targetOwnerUserId),
      requestedByUserId: row.requestedByUserId,
      ...(row.sourceMessageId ? { sourceMessageId: row.sourceMessageId } : {}),
      mode: row.mode,
      hopNumber: row.hopNumber,
      status: row.status,
      ...(row.promptNote ? { promptNote: row.promptNote } : {}),
      ...(row.runId ? { runId: row.runId } : {}),
      ...(row.error ? { error: clip(row.error, 1_000) } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  function detail(roomId: RoomId, messageLimit?: number): RoomDetail | null {
    const snap = snapshot(roomId);
    if (!snap) return null;
    return {
      ...snap,
      messages: storage.rooms
        .listMessages(roomId, messageLimit ?? DEFAULT_MESSAGE_LIMIT)
        .map(message),
      turns: storage.rooms.listTurns(roomId, TURN_LIMIT).map(turn),
    };
  }

  function summary(room: MultiUserRoom, viewerId: UserId): RoomSummary {
    const roomBots = bots(room.id);
    return {
      room,
      memberCount: storage.rooms.listActiveMembers(room.id).length,
      botCount: roomBots.length,
      pendingForMeCount:
        storage.rooms.pendingCountsFor(viewerId).get(room.id) ?? 0,
      governance: governanceOf(room, roomBots),
    };
  }

  return {
    userName,
    botName,
    riskyBrainsOf,
    bots,
    members,
    governance,
    snapshot,
    message,
    turn,
    detail,
    summary,
  };
}

export type RoomViews = ReturnType<typeof createRoomViews>;

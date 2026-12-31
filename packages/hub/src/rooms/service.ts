/**
 * Multi-user bot-to-bot rooms (Multi-User Slice 4).
 *
 * Security invariants this service enforces:
 * - Only ACTIVE members read or post; a member may attach only bots they OWN.
 * - A bot's turn always runs through `send(ownerUserId, ...)`: on its OWNER's account and
 *   brain, devices, wiki and vault, never another member's.
 * - Everything the owner did not write is fenced as untrusted in the prompt, and the run is
 *   force-tainted (`other_user`, so outside + external taint) whenever another user or another
 *   user's bot spoke in the room or asked for the turn.
 * - ToS governance (`evaluateRoomTosGovernance`): one personal subscription brain anywhere in the
 *   room hard-locks it to `human_gated`; another person's request for your bot always waits for
 *   YOU to approve it. Autonomous bot-to-bot hops exist only in `autonomous_api` rooms of
 *   metered API bots, bounded by `maxAutonomousHops`, and stop on loops, repeats, an explicit
 *   stop, a missing handoff or a spend cap.
 */
import {
  type BotId,
  BRAIN_SPEND_CAP_ERROR_CODE,
  type ClientToHub,
  type ConversationId,
  DEFAULT_TOPIC_EXPIRY_DAYS,
  ErrorCode,
  isRepeatedRoomReply,
  LIMITS,
  type MultiUserRoom,
  newId,
  parseRoomDirective,
  ROOM_DEFAULT_MAX_AUTONOMOUS_HOPS,
  ROOM_MAX_BOTS,
  ROOM_MAX_MEMBERS,
  ROOM_MESSAGE_MAX,
  type RoomBot,
  type RoomDetail,
  type RoomId,
  type RoomMessage,
  type RoomSnapshot,
  type RoomTurn,
  type RoomTurnId,
  type RoomTurnPolicy,
  RpcError,
  type Run,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import type { z } from "zod";
import type { AgentLoop } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type {
  Storage,
  StoredRoomMessage,
  StoredRoomTurn,
} from "../storage/index.ts";
import type { EventStream } from "../stream/event-stream.ts";
import { buildRoomPrompt, ROOM_PROMPT_MESSAGES } from "./prompt.ts";
import { createRoomViews, type RuntimeAuthMode } from "./views.ts";

export const ROOM_AUTONOMOUS_LOCKED_CODE = "room_autonomous_locked" as const;

export interface RoomServiceOptions {
  storage: Pick<
    Storage,
    | "rooms"
    | "users"
    | "bots"
    | "conversations"
    | "messages"
    | "providers"
    | "modelPresets"
  > &
    Partial<Pick<Storage, "brainShares">>;
  stream: Pick<EventStream, "commit">;
  send: AgentLoop["send"];
  cancel: (userId: UserId, runId: RunId) => boolean;
  runtimeAuthMode?: RuntimeAuthMode | undefined;
  logger: Logger;
  now?: () => number;
}

export interface RoomService {
  readonly handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
  /** Clean up room attachments and open turns when a bot is deleted. */
  onBotDeleted(botId: BotId): void;
  /** Settles when every started bot turn has ended. */
  close(): Promise<void>;
  /** Resolves once the turn's run (and any autonomous chain it starts) has settled. */
  idle(): Promise<void>;
}

const notFound = () => new RpcError(ErrorCode.NotFound, "room not found");
const forbidden = (message: string) =>
  new RpcError(ErrorCode.Forbidden, message);
const conflict = (message: string, data?: unknown) =>
  new RpcError(ErrorCode.Conflict, message, data);
const invalid = (message: string) =>
  new RpcError(ErrorCode.InvalidParams, message);

export function createRooms(options: RoomServiceOptions): RoomService {
  const { storage, stream, logger } = options;
  const now = options.now ?? Date.now;
  const views = createRoomViews({
    storage,
    runtimeAuthMode: options.runtimeAuthMode,
  });
  const inFlight = new Set<Promise<void>>();
  let closing = false;

  // A turn marked running at boot can't still be running: its run died with the last process.
  for (const stale of storage.rooms.runningTurns()) {
    storage.rooms.transitionTurn(stale.id, ["running"], "failed", {
      error: "The Hub restarted before this turn finished.",
      at: now(),
    });
  }

  // --- events --------------------------------------------------------------

  function emitSnapshot(roomId: RoomId, droppedFor: readonly UserId[] = []) {
    const snapshot = views.snapshot(roomId);
    if (!snapshot) return;
    const members = storage.rooms.listActiveMembers(roomId);
    stream.commit((emit) => {
      for (const m of members) {
        emit(m.userId, {
          type: "room.updated",
          data: { roomId, snapshot },
        });
      }
      for (const userId of droppedFor) {
        emit(userId, {
          type: "room.updated",
          data: { roomId, snapshot: null },
        });
      }
    });
  }

  function emitMessage(row: StoredRoomMessage): RoomMessage {
    const message = views.message(row);
    const members = storage.rooms.listActiveMembers(row.roomId);
    stream.commit((emit) => {
      for (const m of members) {
        emit(m.userId, {
          type: "room.message.created",
          data: { roomId: row.roomId, message },
        });
      }
    });
    return message;
  }

  function emitTurn(row: StoredRoomTurn): RoomTurn {
    const turn = views.turn(row);
    const members = storage.rooms.listActiveMembers(row.roomId);
    stream.commit((emit) => {
      for (const m of members) {
        emit(m.userId, {
          type: "room.turn.updated",
          data: { roomId: row.roomId, turn },
        });
      }
    });
    return turn;
  }

  function post(input: {
    roomId: RoomId;
    kind: "user" | "bot" | "system";
    userId?: UserId | undefined;
    botId?: BotId | undefined;
    runId?: RunId | undefined;
    text: string;
    metadata?: Record<string, unknown> | undefined;
  }): StoredRoomMessage {
    const row = storage.rooms.addMessage({
      id: newId("roomMessage"),
      roomId: input.roomId,
      senderKind: input.kind,
      senderUserId: input.userId,
      senderBotId: input.botId,
      runId: input.runId,
      text: input.text.slice(0, ROOM_MESSAGE_MAX),
      metadata: input.metadata,
      at: now(),
    });
    emitMessage(row);
    return row;
  }

  const notice = (
    roomId: RoomId,
    text: string,
    metadata: Record<string, unknown> = { notice: true },
  ) => post({ roomId, kind: "system", text, metadata });

  // --- access --------------------------------------------------------------

  /** The room, if the caller is an ACTIVE member; NotFound otherwise (no existence leak). */
  function requireMember(userId: UserId, roomId: RoomId): MultiUserRoom {
    const room = storage.rooms.getRoom(roomId);
    if (!room || !storage.rooms.isActiveMember(roomId, userId))
      throw notFound();
    return room;
  }

  function requireOwner(userId: UserId, roomId: RoomId): MultiUserRoom {
    const room = requireMember(userId, roomId);
    if (room.createdByUserId !== userId) {
      throw forbidden("only the room owner can do that");
    }
    return room;
  }

  function requireActiveRoom(room: MultiUserRoom): void {
    if (room.status !== "active") throw conflict("this room is archived");
  }

  function lockedError(roomId: RoomId): RpcError {
    const governance = views.governance(roomId);
    return conflict(
      `Automatic bot-to-bot turns are locked for this room. ${governance?.reason ?? ""}`.trim(),
      { code: ROOM_AUTONOMOUS_LOCKED_CODE },
    );
  }

  function snapshotOrThrow(roomId: RoomId): RoomSnapshot {
    const snapshot = views.snapshot(roomId);
    if (!snapshot) throw notFound();
    return snapshot;
  }

  // --- turn lifecycle -------------------------------------------------------

  function openTurnFor(
    roomId: RoomId,
    botId: BotId,
  ): StoredRoomTurn | undefined {
    return storage.rooms
      .openTurns(roomId)
      .find((turn) => turn.targetBotId === botId);
  }

  /** Stop every open turn matching `pick` (pending ones are cancelled, running ones aborted). */
  function cancelOpenTurns(
    roomId: RoomId,
    pick: (turn: StoredRoomTurn) => boolean,
    reason: string,
  ): void {
    for (const turn of storage.rooms.openTurns(roomId).filter(pick)) {
      const ended = storage.rooms.transitionTurn(
        turn.id,
        ["pending_owner", "running"],
        "cancelled",
        { error: reason, at: now() },
      );
      if (!ended) continue;
      if (turn.status === "running" && turn.runId) {
        options.cancel(turn.targetOwnerUserId, turn.runId);
      }
      emitTurn(ended);
    }
  }

  /** No more automatic hops until a person speaks again. */
  function haltChain(roomId: RoomId): void {
    storage.rooms.exhaustHops(roomId, now());
  }

  function createTurn(input: {
    room: MultiUserRoom;
    botId: BotId;
    ownerUserId: UserId;
    requestedByUserId: UserId;
    sourceMessageId?: StoredRoomMessage["id"] | undefined;
    mode: RoomTurnPolicy;
    hopNumber: number;
    status: "pending_owner" | "running";
    note?: string | undefined;
  }): StoredRoomTurn {
    const turn = storage.rooms.insertTurn({
      id: newId("roomTurn"),
      roomId: input.room.id,
      targetBotId: input.botId,
      targetOwnerUserId: input.ownerUserId,
      requestedByUserId: input.requestedByUserId,
      sourceMessageId: input.sourceMessageId,
      mode: input.mode,
      hopNumber: input.hopNumber,
      status: input.status,
      promptNote: input.note,
      at: now(),
    });
    emitTurn(turn);
    return turn;
  }

  /**
   * Open a turn for one room bot. Its OWNER asking runs it at once (their own account, their
   * own click). Anyone else asking leaves it `pending_owner` until the owner approves.
   */
  function requestTurn(input: {
    userId: UserId;
    room: MultiUserRoom;
    botId: BotId;
    note?: string | undefined;
    sourceMessageId?: StoredRoomMessage["id"] | undefined;
  }): StoredRoomTurn {
    requireActiveRoom(input.room);
    const roomBot = storage.rooms.getBot(input.room.id, input.botId);
    if (!roomBot) throw invalid("botId: that bot is not in this room");
    if (openTurnFor(input.room.id, input.botId)) {
      throw conflict("that bot already has a turn waiting or running");
    }
    const byOwner = roomBot.ownerUserId === input.userId;
    const turn = createTurn({
      room: input.room,
      botId: input.botId,
      ownerUserId: roomBot.ownerUserId,
      requestedByUserId: input.userId,
      sourceMessageId: input.sourceMessageId,
      mode: "human_gated",
      hopNumber: 0,
      status: byOwner ? "running" : "pending_owner",
      note: input.note,
    });
    if (byOwner) startTurn(turn);
    return turn;
  }

  function startTurn(turn: StoredRoomTurn, approvedAt?: number): void {
    if (closing) return;
    const task: Promise<void> = runTurn(turn, approvedAt)
      .catch((error: unknown) => {
        logger.error("room turn crashed", {
          turnId: turn.id,
          error: error instanceof Error ? error.name : "unknown",
        });
        endTurn(turn.id, "failed", "The bot's turn failed unexpectedly.");
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  }

  function endTurn(
    turnId: RoomTurnId,
    status: "completed" | "failed" | "cancelled",
    error?: string,
  ): StoredRoomTurn | null {
    const ended = storage.rooms.transitionTurn(turnId, ["running"], status, {
      error,
      at: now(),
    });
    if (ended) emitTurn(ended);
    return ended;
  }

  function failTurn(turn: StoredRoomTurn, reason: string): void {
    const ended = endTurn(turn.id, "failed", reason);
    if (!ended) return;
    haltChain(turn.roomId);
    notice(
      turn.roomId,
      `${views.botName(turn.targetOwnerUserId, turn.targetBotId)} couldn't take its turn: ${reason}`,
    );
  }

  async function runTurn(
    turn: StoredRoomTurn,
    approvedAt?: number,
  ): Promise<void> {
    const owner = turn.targetOwnerUserId;
    const room = storage.rooms.getRoom(turn.roomId);
    // Strictly the OWNER's own bot, on the OWNER's own account; never anyone else's.
    const ownerUser = storage.users.get(owner);
    const bot = storage.bots.get(owner, turn.targetBotId);
    const roomBot = storage.rooms.getBot(turn.roomId, turn.targetBotId);
    if (
      room?.status !== "active" ||
      !ownerUser ||
      ownerUser.disabled ||
      !bot ||
      bot.userId !== owner ||
      bot.archivedAt !== undefined ||
      !roomBot ||
      roomBot.ownerUserId !== owner ||
      !storage.rooms.isActiveMember(room.id, owner)
    ) {
      return failTurn(turn, "the bot is no longer available in this room");
    }
    const governance = views.governance(room.id);
    if (
      turn.mode === "autonomous_api" &&
      governance?.effectiveTurnMode !== "autonomous_api"
    ) {
      return failTurn(
        turn,
        "automatic bot-to-bot turns are not allowed in this room right now",
      );
    }

    const allMessages = storage.rooms
      .listMessages(room.id, ROOM_PROMPT_MESSAGES)
      .map(views.message);
    // L2: When the owner explicitly approved a pending turn, freeze the transcript to what
    // existed at approval time so messages posted afterward are never smuggled into this turn.
    const messages =
      approvedAt !== undefined
        ? allMessages.filter((m) => m.createdAt <= approvedAt)
        : allMessages;
    // Anything said by someone other than the owner (or asked for by someone else) is outside data.
    const foreign =
      storage.rooms.hasMessageFromOthers(room.id, owner) ||
      turn.requestedByUserId !== owner;
    const otherBotNames = views
      .bots(room.id)
      .filter((b) => b.botId !== bot.id)
      .map((b) => b.name);
    const prompt = buildRoomPrompt({
      roomTitle: room.title,
      botName: bot.name,
      ownerUserId: owner,
      ownerName: views.userName(owner),
      messages,
      requestedByName: views.userName(turn.requestedByUserId),
      requestedByOther: turn.requestedByUserId !== owner,
      promptNote: turn.promptNote,
      autonomous:
        governance?.effectiveTurnMode === "autonomous_api"
          ? {
              hopNumber: turn.hopNumber,
              maxHops: room.maxAutonomousHops,
              otherBotNames,
            }
          : undefined,
    });

    const at = now();
    const conversationId = newId("conversation");
    const messageId = newId("message");
    stream.commit((emit) => {
      const conversation = storage.conversations.create(owner, {
        id: conversationId,
        botId: bot.id,
        title: `Room: ${room.title}`.slice(0, LIMITS.name),
        createdAt: at,
        updatedAt: at,
        kind: "topic",
        expiryDays: DEFAULT_TOPIC_EXPIRY_DAYS,
      });
      emit(owner, { type: "conversation.created", data: { conversation } });
      const created = storage.messages.create(owner, {
        id: messageId,
        conversationId,
        role: "user",
        text: prompt,
        final: true,
        createdAt: at,
      });
      emit(owner, { type: "message.created", data: { message: created } });
    });

    // P0-1: Pre-bind the run ID on the room turn row BEFORE starting the agent loop so
    // the very first tool authorization check sees `roomRun = true` with zero race window.
    const runId = newId("run");
    storage.rooms.setTurnRun(turn.id, runId, at);

    let sent: Awaited<ReturnType<AgentLoop["send"]>>;
    try {
      sent = await options.send(
        owner,
        {
          conversationId,
          text: prompt,
          // Multi-user room turns always run in external/untrusted mode with zero private
          // read scopes: disables native harness tools, suppresses pinned-wiki injection,
          // and blocks delegation/task/vault/private-read tools.
          external: true,
          externalReadScopes: [],
        },
        {
          queued: {
            messageId,
            runId,
            taintSources: foreign ? ["other_user"] : [],
          },
        },
      );
    } catch (error) {
      const reason =
        error instanceof RpcError ? error.message : "it could not start";
      return failTurn(turn, reason);
    }
    if (sent.runId !== runId) {
      storage.rooms.setTurnRun(turn.id, sent.runId, now());
    }
    const live = storage.rooms.getTurn(turn.id);
    if (live) emitTurn(live);
    if (live?.status !== "running") {
      // Stopped while the run was starting.
      options.cancel(owner, sent.runId);
      await sent.done.catch(() => undefined);
      return;
    }

    const run = await sent.done;
    await finishTurn(turn, room, run, conversationId);
  }

  async function finishTurn(
    turn: StoredRoomTurn,
    room: MultiUserRoom,
    run: Run,
    conversationId: ConversationId,
  ): Promise<void> {
    const owner = turn.targetOwnerUserId;
    if (storage.rooms.getTurn(turn.id)?.status !== "running") return;
    if (run.status === "cancelled") {
      endTurn(turn.id, "cancelled", "stopped");
      return;
    }
    if (run.status !== "succeeded") {
      const message = run.error?.message ?? "the run did not finish";
      const spendCap =
        run.error?.code === BRAIN_SPEND_CAP_ERROR_CODE ||
        run.error?.code === "budget_exhausted";
      failTurn(
        turn,
        spendCap ? `the spend cap was reached (${message})` : message,
      );
      return;
    }
    const final = storage.messages.finalForRun(owner, conversationId, run.id);
    const reply = final?.text.trim() ?? "";
    if (reply === "") {
      failTurn(turn, "the bot gave no answer");
      return;
    }
    const directive = parseRoomDirective(reply);
    const shown = directive.text === "" ? reply : directive.text;
    const posted = post({
      roomId: room.id,
      kind: "bot",
      userId: owner,
      botId: turn.targetBotId,
      runId: run.id,
      text: shown,
      metadata: {
        turnId: turn.id,
        hop: turn.hopNumber,
        ...(directive.kind === "handoff"
          ? { handoffTo: directive.botName }
          : directive.kind === "stop"
            ? { stop: true }
            : {}),
      },
    });
    endTurn(turn.id, "completed");
    continueChain(turn, room.id, directive, posted);
  }

  type ChainVerdict =
    | { kind: "quiet" }
    | { kind: "stop"; why: string }
    | { kind: "go"; target: RoomBot };

  /** Whether (and to whom) an autonomous chain may continue after `posted`. */
  function chainVerdict(
    turn: StoredRoomTurn,
    room: MultiUserRoom,
    directive: ReturnType<typeof parseRoomDirective>,
    posted: StoredRoomMessage,
  ): ChainVerdict {
    if (directive.kind !== "handoff") {
      // A plain answer to a person's request just ends there; only a running chain needs a notice.
      if (turn.hopNumber === 0) return { kind: "quiet" };
      return {
        kind: "stop",
        why:
          directive.kind === "stop"
            ? "the bot said it was finished."
            : "the bot didn't hand off to anyone.",
      };
    }
    const wanted = directive.botName.trim().toLowerCase();
    const target = views
      .bots(room.id)
      .find((b) => b.name.trim().toLowerCase() === wanted);
    if (!target || target.botId === turn.targetBotId) {
      return {
        kind: "stop",
        why: `"${directive.botName.slice(0, 60)}" isn't another bot in this room.`,
      };
    }
    const earlier = storage.rooms.botRepliesSinceHuman(room.id).slice(0, -1);
    if (isRepeatedRoomReply(posted.text, earlier)) {
      return {
        kind: "stop",
        why: "a loop was detected (the same answer came back).",
      };
    }
    if (openTurnFor(room.id, target.botId)) {
      return { kind: "stop", why: `${target.name} is already busy.` };
    }
    if (!storage.rooms.claimHop(room.id, now())) {
      return {
        kind: "stop",
        why: `the ${room.maxAutonomousHops}-hop limit was reached.`,
      };
    }
    return { kind: "go", target };
  }

  /**
   * After a bot reply: pass the turn on to the bot it named, if (and only if) the room is an
   * autonomous API room, the chain is under its hop cap, and nothing looks like a loop.
   */
  function continueChain(
    turn: StoredRoomTurn,
    roomId: RoomId,
    directive: ReturnType<typeof parseRoomDirective>,
    posted: StoredRoomMessage,
  ): void {
    const room = storage.rooms.getRoom(roomId);
    const governance = views.governance(roomId);
    if (
      room?.status !== "active" ||
      governance?.effectiveTurnMode !== "autonomous_api"
    ) {
      return;
    }
    const verdict = chainVerdict(turn, room, directive, posted);
    if (verdict.kind === "quiet") return;
    if (verdict.kind === "stop") {
      haltChain(roomId);
      notice(roomId, `Automatic chain stopped: ${verdict.why}`, {
        notice: true,
        chainStopped: true,
      });
      return;
    }
    const target = verdict.target;
    const targetRoomBot = storage.rooms.getBot(roomId, target.botId);
    const targetBotRecord = storage.bots.get(target.ownerUserId, target.botId);
    // M4: Never auto-chain a bot backed by a lent brain whose lender is outside this room.
    const lentOutsideRoom = ((): boolean => {
      if (!targetBotRecord || !storage.brainShares) return false;
      const primaryProviderId =
        targetBotRecord.brain?.kind === "api"
          ? targetBotRecord.brain.providerId
          : targetBotRecord.model?.providerId;
      if (!primaryProviderId) return false;
      const own = storage.providers.get(target.ownerUserId, primaryProviderId);
      if (own && own.userId === target.ownerUserId) return false;
      const grant = storage.brainShares.grantFor(
        target.ownerUserId,
        `api:${primaryProviderId}`,
      );
      if (!grant) return false;
      return !storage.rooms.isActiveMember(roomId, grant.ownerUserId);
    })();
    const consented =
      !lentOutsideRoom &&
      (target.ownerUserId === room.createdByUserId ||
        targetRoomBot?.autonomousConsent === true);
    const used = storage.rooms.getRoom(roomId)?.autonomousHopsUsed ?? 1;
    if (!consented) {
      // H4: Never auto-spend another user's API brain unless they opted their bot into
      // automatic turns (by adding it to an already-autonomous room). Fall back to owner approval.
      createTurn({
        room,
        botId: target.botId,
        ownerUserId: target.ownerUserId,
        requestedByUserId: turn.targetOwnerUserId,
        sourceMessageId: posted.id,
        mode: "human_gated",
        hopNumber: used,
        status: "pending_owner",
      });
      notice(
        roomId,
        `${target.name} is waiting for ${target.ownerDisplayName} to approve this turn because it hasn't been opted into automatic turns.`,
      );
      emitSnapshot(roomId);
      return;
    }
    const next = createTurn({
      room,
      botId: target.botId,
      ownerUserId: target.ownerUserId,
      requestedByUserId: turn.targetOwnerUserId,
      sourceMessageId: posted.id,
      mode: "autonomous_api",
      hopNumber: used,
      status: "running",
    });
    emitSnapshot(roomId);
    startTurn(next);
  }

  // --- operations -----------------------------------------------------------

  function validateMembers(
    ownerId: UserId,
    ids: readonly UserId[] | undefined,
  ): UserId[] {
    const wanted = [...new Set(ids ?? [])].filter((id) => id !== ownerId);
    for (const id of wanted) {
      const user = storage.users.get(id);
      if (!user || user.disabled) throw invalid("memberUserIds: unknown user");
    }
    return wanted;
  }

  function requireOwnBot(userId: UserId, botId: BotId) {
    const bot = storage.bots.get(userId, botId);
    if (!bot || bot.userId !== userId) {
      throw forbidden("you can only add bots you own");
    }
    return bot;
  }

  function create(userId: UserId, p: Params<"room.create">): RoomDetail {
    const policy = p.turnPolicy ?? "human_gated";
    const members = validateMembers(userId, p.memberUserIds);
    if (members.length + 1 > ROOM_MAX_MEMBERS)
      throw invalid("too many members");
    const botIds = [...new Set(p.botIds ?? [])];
    if (botIds.length > ROOM_MAX_BOTS) throw invalid("too many bots");
    for (const botId of botIds) requireOwnBot(userId, botId);
    if (
      policy === "autonomous_api" &&
      botIds.some((id) => views.riskyBrainsOf(userId, id).length > 0)
    ) {
      throw conflict(
        "Automatic bot-to-bot turns can't be used with a bot on a personal subscription (Claude Code, Antigravity, Codex, Grok, OpenCode, Command Code or an OAuth plan). Use metered API bots, or keep the room human-gated.",
        { code: ROOM_AUTONOMOUS_LOCKED_CODE },
      );
    }
    const at = now();
    const roomId = newId("room");
    storage.rooms.insertRoom({
      id: roomId,
      title: p.title,
      createdByUserId: userId,
      turnPolicy: policy,
      maxAutonomousHops:
        p.maxAutonomousHops ?? ROOM_DEFAULT_MAX_AUTONOMOUS_HOPS,
      at,
    });
    for (const memberId of members) {
      storage.rooms.upsertMember(roomId, memberId, "member", "active", at);
    }
    for (const botId of botIds) {
      storage.rooms.addBot(roomId, botId, userId, at, true);
    }
    emitSnapshot(roomId);
    const detail = views.detail(roomId);
    if (!detail) throw notFound();
    return detail;
  }

  function update(userId: UserId, p: Params<"room.update">): RoomSnapshot {
    const room = requireOwner(userId, p.roomId);
    const turnPolicy = p.turnPolicy ?? room.turnPolicy;
    if (turnPolicy === "autonomous_api" && p.turnPolicy !== undefined) {
      const governance = views.governance(room.id);
      if (governance?.autonomousLocked) throw lockedError(room.id);
    }
    storage.rooms.updateRoom(
      room.id,
      {
        ...(p.title !== undefined ? { title: p.title } : {}),
        ...(p.turnPolicy !== undefined ? { turnPolicy: p.turnPolicy } : {}),
        ...(p.maxAutonomousHops !== undefined
          ? { maxAutonomousHops: p.maxAutonomousHops }
          : {}),
        ...(p.status !== undefined ? { status: p.status } : {}),
        // A new policy starts a fresh chain; going back to human-gated halts any chain.
        ...(p.turnPolicy === "autonomous_api" ? { autonomousHopsUsed: 0 } : {}),
      },
      now(),
    );
    if (p.turnPolicy !== undefined && p.turnPolicy !== room.turnPolicy) {
      storage.rooms.clearAutonomousConsent(room.id, room.createdByUserId);
      if (p.turnPolicy === "autonomous_api") {
        notice(
          room.id,
          "Automatic bot-to-bot turns are now enabled. Other members' bots still need their owners' approval until re-added to this automatic room.",
        );
      }
    }
    if (p.turnPolicy === "human_gated") haltChain(room.id);
    if (p.status === "archived") {
      cancelOpenTurns(room.id, () => true, "the room was archived");
    }
    emitSnapshot(room.id);
    return snapshotOrThrow(room.id);
  }

  function addMember(
    userId: UserId,
    p: Params<"room.member.add">,
  ): RoomSnapshot {
    const room = requireOwner(userId, p.roomId);
    requireActiveRoom(room);
    const [target] = validateMembers(userId, [p.userId]);
    if (target === undefined)
      throw invalid("userId: you are already in the room");
    if (storage.rooms.isActiveMember(room.id, target)) {
      return snapshotOrThrow(room.id);
    }
    if (storage.rooms.listActiveMembers(room.id).length >= ROOM_MAX_MEMBERS) {
      throw conflict("the room is full");
    }
    storage.rooms.upsertMember(room.id, target, "member", "active", now());
    notice(room.id, `${views.userName(target)} joined the room.`);
    emitSnapshot(room.id);
    return snapshotOrThrow(room.id);
  }

  function removeMember(
    userId: UserId,
    p: Params<"room.member.remove">,
  ): { ok: true } {
    const room = requireMember(userId, p.roomId);
    const isOwner = room.createdByUserId === userId;
    if (!isOwner && p.userId !== userId) {
      throw forbidden("only the room owner can remove other members");
    }
    if (p.userId === room.createdByUserId) {
      throw conflict("the room owner can't leave; archive the room instead");
    }
    const target = storage.rooms.getMember(room.id, p.userId);
    if (target?.status !== "active") throw notFound();
    // Their bots and anything waiting on them go first, so nothing runs for a departed member.
    cancelOpenTurns(
      room.id,
      (turn) =>
        turn.targetOwnerUserId === p.userId ||
        (turn.requestedByUserId === p.userId &&
          turn.status === "pending_owner"),
      "a member left the room",
    );
    storage.rooms.removeBotsOwnedBy(room.id, p.userId);
    storage.rooms.setMemberStatus(room.id, p.userId, "left");
    notice(room.id, `${views.userName(p.userId)} left the room.`);
    emitSnapshot(room.id, [p.userId]);
    return { ok: true };
  }

  function addBot(userId: UserId, p: Params<"room.bot.add">): RoomSnapshot {
    const room = requireMember(userId, p.roomId);
    requireActiveRoom(room);
    const bot = requireOwnBot(userId, p.botId);
    if (storage.rooms.getBot(room.id, bot.id)) return snapshotOrThrow(room.id);
    if (storage.rooms.listBots(room.id).length >= ROOM_MAX_BOTS) {
      throw conflict("the room has too many bots");
    }
    const autonomousConsent =
      room.turnPolicy === "autonomous_api" || userId === room.createdByUserId;
    storage.rooms.addBot(room.id, bot.id, userId, now(), autonomousConsent);
    const risky = views.riskyBrainsOf(userId, bot.id).length > 0;
    if (risky && room.turnPolicy === "autonomous_api") {
      // A personal subscription just joined: unattended chaining is no longer allowed.
      storage.rooms.updateRoom(room.id, { turnPolicy: "human_gated" }, now());
      haltChain(room.id);
      notice(
        room.id,
        `${bot.name} runs on a personal subscription, so automatic bot-to-bot turns are now off. Each bot turn needs its own owner's approval.`,
      );
    } else {
      notice(room.id, `${views.userName(userId)} added their bot ${bot.name}.`);
    }
    emitSnapshot(room.id);
    return snapshotOrThrow(room.id);
  }

  function removeBot(
    userId: UserId,
    p: Params<"room.bot.remove">,
  ): RoomSnapshot {
    const room = requireMember(userId, p.roomId);
    const roomBot = storage.rooms.getBot(room.id, p.botId);
    if (!roomBot) throw notFound();
    if (roomBot.ownerUserId !== userId && room.createdByUserId !== userId) {
      throw forbidden("only the bot's owner or the room owner can remove it");
    }
    const name = views.botName(roomBot.ownerUserId, roomBot.botId);
    cancelOpenTurns(
      room.id,
      (turn) => turn.targetBotId === roomBot.botId,
      "the bot left the room",
    );
    storage.rooms.removeBot(room.id, roomBot.botId);
    notice(room.id, `${name} left the room.`);
    emitSnapshot(room.id);
    return snapshotOrThrow(room.id);
  }

  function sendMessage(
    userId: UserId,
    p: Params<"room.message.send">,
  ): { message: RoomMessage; turn?: RoomTurn } {
    const room = requireMember(userId, p.roomId);
    requireActiveRoom(room);
    if (p.targetBotId !== undefined) {
      if (!storage.rooms.getBot(room.id, p.targetBotId)) {
        throw invalid("targetBotId: that bot is not in this room");
      }
      if (openTurnFor(room.id, p.targetBotId)) {
        throw conflict("that bot already has a turn waiting or running");
      }
    }
    const row = post({
      roomId: room.id,
      kind: "user",
      userId,
      text: p.text,
    });
    // A person spoke: start a fresh hop budget unless an automatic turn is already mid-flight.
    const chainRunning = storage.rooms
      .openTurns(room.id)
      .some((t) => t.status === "running" && t.mode === "autonomous_api");
    if (!chainRunning) {
      storage.rooms.resetHops(room.id, now());
    }
    const message = views.message(row);
    if (p.targetBotId === undefined) {
      emitSnapshot(room.id);
      return { message };
    }
    const turn = requestTurn({
      userId,
      room,
      botId: p.targetBotId,
      sourceMessageId: row.id,
    });
    emitSnapshot(room.id);
    return { message, turn: views.turn(turn) };
  }

  function turnRequest(
    userId: UserId,
    p: Params<"room.turn.request">,
  ): { turn: RoomTurn } {
    const room = requireMember(userId, p.roomId);
    const turn = requestTurn({
      userId,
      room,
      botId: p.botId,
      note: p.note,
    });
    return { turn: views.turn(turn) };
  }

  /** The turn, but only when the caller is its target bot's OWNER (nobody else, not even the room owner). */
  function requireTargetOwner(
    userId: UserId,
    turnId: RoomTurnId,
  ): StoredRoomTurn {
    const turn = storage.rooms.getTurn(turnId);
    if (!turn || !storage.rooms.isActiveMember(turn.roomId, userId)) {
      throw notFound();
    }
    if (turn.targetOwnerUserId !== userId) {
      throw forbidden("only the bot's owner can decide this turn");
    }
    return turn;
  }

  function approve(userId: UserId, turnId: RoomTurnId): { turn: RoomTurn } {
    const turn = requireTargetOwner(userId, turnId);
    const room = requireMember(userId, turn.roomId);
    requireActiveRoom(room);
    if (!storage.rooms.getBot(turn.roomId, turn.targetBotId)) {
      throw conflict("that bot is no longer in the room");
    }
    const approvedAt = now();
    const running = storage.rooms.transitionTurn(
      turn.id,
      ["pending_owner"],
      "running",
      { at: approvedAt },
    );
    if (!running) throw conflict("this turn is no longer waiting for approval");
    emitTurn(running);
    startTurn(running, approvedAt);
    return { turn: views.turn(running) };
  }

  function decline(userId: UserId, turnId: RoomTurnId): { turn: RoomTurn } {
    const turn = requireTargetOwner(userId, turnId);
    const declined = storage.rooms.transitionTurn(
      turn.id,
      ["pending_owner"],
      "declined",
      { at: now() },
    );
    if (!declined)
      throw conflict("this turn is no longer waiting for approval");
    notice(
      turn.roomId,
      `${views.userName(userId)} declined to run ${views.botName(userId, turn.targetBotId)}.`,
    );
    return { turn: emitTurn(declined) };
  }

  function cancelTurn(userId: UserId, turnId: RoomTurnId): { turn: RoomTurn } {
    const turn = storage.rooms.getTurn(turnId);
    if (!turn) throw notFound();
    const room = requireMember(userId, turn.roomId);
    if (room.createdByUserId !== userId && turn.targetOwnerUserId !== userId) {
      throw forbidden("only the room owner or the bot's owner can stop a turn");
    }
    const cancelled = storage.rooms.transitionTurn(
      turn.id,
      ["pending_owner", "running"],
      "cancelled",
      { error: "stopped", at: now() },
    );
    if (!cancelled) throw conflict("this turn has already ended");
    // Stopping any turn also halts an automatic chain.
    haltChain(room.id);
    if (turn.status === "running" && turn.runId) {
      options.cancel(turn.targetOwnerUserId, turn.runId);
    }
    notice(room.id, `${views.userName(userId)} stopped the chain.`, {
      notice: true,
      chainStopped: true,
    });
    emitSnapshot(room.id);
    return { turn: emitTurn(cancelled) };
  }

  const handler: RoomService["handler"] = {
    client: {
      methods: {
        "room.list": (conn) => {
          const userId = conn.identity.userId;
          return {
            rooms: storage.rooms
              .listRoomsFor(userId)
              .map((room) => views.summary(room, userId)),
          };
        },
        "room.get": (conn, p) => {
          const userId = conn.identity.userId;
          requireMember(userId, p.roomId);
          const detail = views.detail(p.roomId, p.messageLimit);
          if (!detail) throw notFound();
          return { detail };
        },
        "room.create": (conn, p) => ({
          detail: create(conn.identity.userId, p),
        }),
        "room.update": (conn, p) => ({
          snapshot: update(conn.identity.userId, p),
        }),
        "room.member.add": (conn, p) => ({
          snapshot: addMember(conn.identity.userId, p),
        }),
        "room.member.remove": (conn, p) =>
          removeMember(conn.identity.userId, p),
        "room.bot.add": (conn, p) => ({
          snapshot: addBot(conn.identity.userId, p),
        }),
        "room.bot.remove": (conn, p) => ({
          snapshot: removeBot(conn.identity.userId, p),
        }),
        "room.message.send": (conn, p) => sendMessage(conn.identity.userId, p),
        "room.turn.request": (conn, p) => turnRequest(conn.identity.userId, p),
        "room.turn.approve": (conn, p) =>
          approve(conn.identity.userId, p.turnId),
        "room.turn.decline": (conn, p) =>
          decline(conn.identity.userId, p.turnId),
        "room.turn.cancel": (conn, p) =>
          cancelTurn(conn.identity.userId, p.turnId),
      },
    },
  };

  function onBotDeleted(botId: BotId): void {
    const affectedRooms = storage.rooms.removeBotEverywhere(botId);
    for (const roomId of affectedRooms) {
      cancelOpenTurns(
        roomId,
        (turn) => turn.targetBotId === botId,
        "the bot was deleted",
      );
      emitSnapshot(roomId);
    }
  }

  return {
    handler,
    onBotDeleted,
    async idle() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
    async close() {
      closing = true;
      await Promise.allSettled([...inFlight]);
    },
  };
}

type Params<M extends keyof typeof ClientToHub> = z.output<
  (typeof ClientToHub)[M]["params"]
>;

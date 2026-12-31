/**
 * One room: who is in it, what is waiting on whom, the transcript and the message box.
 *
 * Everything another person (or their bot) says is untrusted text, and every bot runs only on
 * its own owner's account; the standing security note says so. Stays live through the Hub's
 * `room.*` events.
 */
import type { HubClient } from "@bokybot/client";
import type {
  Bot,
  BotId,
  ProviderView,
  RoomId,
  RoomTurn,
  RoomTurnPolicy,
  UserId,
} from "@bokybot/protocol";
import { useCallback, useMemo, useState } from "react";
import { SecurityBadge } from "./badges.tsx";
import { RoomComposer } from "./RoomComposer.tsx";
import { RoomPeoplePanel } from "./RoomPeoplePanel.tsx";
import { RoomSettings } from "./RoomSettings.tsx";
import { RoomTranscript } from "./RoomTranscript.tsx";
import {
  activeChainTurn,
  canStopChain,
  type DirectoryEntry,
  displayName,
  errorText,
  pendingTurns,
  runningTurns,
  withMessage,
  withSnapshot,
  withTurn,
} from "./rooms-model.ts";
import { pillBase, secondaryButton } from "./styles.ts";
import { ChainBar, TurnActionCards } from "./TurnCards.tsx";
import { useRoomDetail } from "./use-room-detail.ts";

export type RoomViewClient = Pick<
  HubClient,
  | "roomGet"
  | "subscribeEvents"
  | "roomUpdate"
  | "roomMemberAdd"
  | "roomMemberRemove"
  | "roomBotAdd"
  | "roomBotRemove"
  | "roomMessageSend"
  | "roomTurnApprove"
  | "roomTurnDecline"
  | "roomTurnCancel"
>;

export function RoomView({
  client,
  roomId,
  currentUserId,
  myBots,
  providers,
  directory,
  onBack,
  onLeft,
}: {
  client: RoomViewClient;
  roomId: RoomId;
  currentUserId: string | undefined;
  /** The caller's own bots; the only ones the "add my bot" picker may offer. */
  myBots: readonly Bot[];
  providers: readonly ProviderView[];
  directory: readonly DirectoryEntry[] | undefined;
  onBack: () => void;
  /** The person left, or lost, the room. */
  onLeft: () => void;
}) {
  const { detail, gone, loadError, update, reload } = useRoomDetail(
    client,
    roomId,
  );
  const [busy, setBusy] = useState(false);
  const [busyTurnId, setBusyTurnId] = useState<string>();
  const [error, setError] = useState<string>();

  const run = useCallback(
    async (task: () => Promise<void>, fallback: string) => {
      setBusy(true);
      setError(undefined);
      try {
        await task();
      } catch (err) {
        setError(errorText(err, fallback));
      } finally {
        setBusy(false);
        setBusyTurnId(undefined);
      }
    },
    [],
  );

  const attachable = useMemo(() => {
    const inRoom = new Set<string>(detail?.bots.map((b) => b.botId));
    return myBots.filter((bot) => !inRoom.has(bot.id));
  }, [detail, myBots]);

  if (gone) {
    return (
      <section aria-label="Room" className="flex flex-col gap-3">
        <p role="status" className="text-sm text-fg">
          You are no longer in this room.
        </p>
        <button type="button" className={secondaryButton} onClick={onLeft}>
          Back to rooms
        </button>
      </section>
    );
  }
  if (!detail) {
    return (
      <section aria-label="Room" className="flex flex-col gap-3">
        <button
          type="button"
          className={`${secondaryButton} self-start md:hidden`}
          onClick={onBack}
        >
          ‹ Rooms
        </button>
        {loadError ? (
          <p role="alert" className="text-sm text-danger">
            {loadError}
          </p>
        ) : (
          <p role="status" className="text-sm text-muted">
            Loading room…
          </p>
        )}
      </section>
    );
  }

  const { room, governance } = detail;
  const isRoomOwner = room.createdByUserId === currentUserId;
  const archived = room.status === "archived";
  const chain = activeChainTurn(detail);
  const autonomous = governance.effectiveTurnMode === "autonomous_api";

  const approve = (turn: RoomTurn) => {
    setBusyTurnId(turn.id);
    void run(async () => {
      const { turn: next } = await client.roomTurnApprove(turn.id);
      update((d) => withTurn(d, next));
    }, "Couldn't run that turn.");
  };
  const decline = (turn: RoomTurn) => {
    setBusyTurnId(turn.id);
    void run(async () => {
      const { turn: next } = await client.roomTurnDecline(turn.id);
      update((d) => withTurn(d, next));
    }, "Couldn't decline that turn.");
  };
  const stopChain = (turn: RoomTurn) => {
    setBusyTurnId(turn.id);
    void run(async () => {
      const { turn: next } = await client.roomTurnCancel(turn.id);
      update((d) => withTurn(d, next));
    }, "Couldn't stop the chain.");
  };
  const send = async (text: string, targetBotId: BotId | undefined) => {
    const { message, turn } = await client.roomMessageSend({
      roomId,
      text,
      ...(targetBotId !== undefined ? { targetBotId } : {}),
    });
    update((d) => {
      const withNew = withMessage(d, message);
      return turn ? withTurn(withNew, turn) : withNew;
    });
  };
  const changeSettings = (policy: RoomTurnPolicy, maxHops: number) => {
    void run(async () => {
      const { snapshot } = await client.roomUpdate({
        roomId,
        turnPolicy: policy,
        maxAutonomousHops: maxHops,
      });
      update((d) => withSnapshot(d, snapshot));
    }, "Couldn't change the room settings.");
  };
  const archive = () => {
    void run(async () => {
      const { snapshot } = await client.roomUpdate({
        roomId,
        status: "archived",
      });
      update((d) => withSnapshot(d, snapshot));
    }, "Couldn't archive the room.");
  };
  const removeMember = (userId: UserId) => {
    void run(async () => {
      await client.roomMemberRemove(roomId, userId);
      if (userId === currentUserId) {
        onLeft();
        return;
      }
      await reload();
    }, "Couldn't remove that person.");
  };

  return (
    <section
      aria-label={`Room ${displayName(room.title)}`}
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
    >
      <header className="flex min-w-0 flex-wrap items-center gap-2">
        <button
          type="button"
          className={`${secondaryButton} md:hidden`}
          onClick={onBack}
        >
          ‹ Rooms
        </button>
        <h2 className="min-w-0 flex-1 text-lg font-semibold wrap-anywhere">
          {displayName(room.title)}
        </h2>
        <span
          className={`${pillBase} ${
            autonomous
              ? "border-accent/40 bg-accent/10 text-accent"
              : "border-border text-muted"
          }`}
        >
          {autonomous ? "Autonomous API" : "Human-gated"}
        </span>
        {archived ? (
          <span className={`${pillBase} border-border text-muted`}>
            Archived
          </span>
        ) : null}
      </header>

      <SecurityBadge />
      <p
        data-testid="room-governance-reason"
        className="text-sm text-muted wrap-anywhere"
      >
        {governance.reason}
      </p>

      {autonomous && chain ? (
        <ChainBar
          governance={governance}
          turn={chain}
          canStop={canStopChain(detail, chain, currentUserId)}
          busy={busyTurnId === chain.id}
          onStop={stopChain}
        />
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}

      <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-h-0 min-w-0 flex-col gap-3">
          <RoomTranscript
            messages={detail.messages}
            bots={detail.bots}
            currentUserId={currentUserId}
          />
          <TurnActionCards
            pending={pendingTurns(detail.turns)}
            running={runningTurns(detail.turns)}
            members={detail.members}
            currentUserId={currentUserId}
            busyTurnId={busyTurnId}
            onApprove={approve}
            onDecline={decline}
          />
          {archived ? (
            <p className="text-sm text-muted">
              This room is archived, so it is read-only.
            </p>
          ) : null}
          <RoomComposer
            bots={detail.bots}
            currentUserId={currentUserId}
            disabled={archived}
            onSend={send}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          <RoomPeoplePanel
            detail={detail}
            currentUserId={currentUserId}
            attachableBots={archived ? [] : attachable}
            providers={providers}
            directory={directory}
            busy={busy}
            actions={{
              addBot: (botId) =>
                void run(async () => {
                  const { snapshot } = await client.roomBotAdd(roomId, botId);
                  update((d) => withSnapshot(d, snapshot));
                }, "Couldn't add that bot."),
              removeBot: (botId) =>
                void run(async () => {
                  const { snapshot } = await client.roomBotRemove(
                    roomId,
                    botId,
                  );
                  update((d) => withSnapshot(d, snapshot));
                }, "Couldn't remove that bot."),
              addMember: (userId) =>
                void run(async () => {
                  const { snapshot } = await client.roomMemberAdd(
                    roomId,
                    userId,
                  );
                  update((d) => withSnapshot(d, snapshot));
                }, "Couldn't add that person."),
              removeMember,
            }}
          />
          {isRoomOwner ? (
            <RoomSettings
              detail={detail}
              busy={busy}
              onSave={changeSettings}
              onArchive={archive}
            />
          ) : null}
        </div>
      </div>
    </section>
  );
}

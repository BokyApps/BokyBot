/**
 * Multi-user Rooms: the list of rooms you are in, a "New Room" creator, and the open room.
 *
 * A room puts several Hub users and their bots in one place. It is ToS-safe by construction:
 * every bot runs only on its own owner's account, and a bot on a personal subscription is
 * never chained automatically (see `TurnPolicyPicker`). The list stays current through the
 * Hub's `room.*` events.
 */
import type { HubClient } from "@bokybot/client";
import type {
  Bot,
  ProviderView,
  RoomDetail,
  RoomId,
  RoomSummary,
} from "@bokybot/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RoomCreator, type RoomCreatorClient } from "./RoomCreator.tsx";
import { RoomView, type RoomViewClient } from "./RoomView.tsx";
import {
  type DirectoryEntry,
  displayName,
  errorText,
  isRoomEvent,
  ownBots,
} from "./rooms-model.ts";
import { pillBase, primaryButton } from "./styles.ts";

export type RoomsPanelClient = RoomViewClient &
  RoomCreatorClient &
  Pick<HubClient, "roomList" | "botList"> &
  Partial<Pick<HubClient, "providerList" | "user">>;

export interface RoomsPanelProps {
  client: RoomsPanelClient;
  /**
   * The Hub's People list, when the signed-in person may read it. Without it (or when it is
   * empty or fails) inviting falls back to typing a Hub user ID.
   */
  loadDirectory?: (() => Promise<readonly DirectoryEntry[]>) | undefined;
  initialRoomId?: RoomId | undefined;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function RoomRow({
  summary,
  selected,
  onSelect,
}: {
  summary: RoomSummary;
  selected: boolean;
  onSelect: () => void;
}) {
  const { room, governance } = summary;
  const autonomous = governance.effectiveTurnMode === "autonomous_api";
  return (
    <li>
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={onSelect}
        className={`flex min-h-11 w-full min-w-0 flex-col gap-1 rounded-card border p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          selected ? "border-accent bg-accent/10" : "border-border bg-surface"
        }`}
      >
        <span className="min-w-0 text-sm font-semibold text-fg wrap-anywhere">
          {displayName(room.title)}
        </span>
        <span className="flex flex-wrap items-center gap-2 text-xs text-muted">
          <span>{`${plural(summary.memberCount, "person", "people")} · ${plural(summary.botCount, "bot", "bots")}`}</span>
          <span className={`${pillBase} border-border`}>
            {autonomous ? "Autonomous API" : "Human-gated"}
          </span>
          {room.status === "archived" ? <span>Archived</span> : null}
          {summary.pendingForMeCount > 0 ? (
            <span
              className={`${pillBase} border-accent bg-accent text-accent-fg`}
            >
              {`${summary.pendingForMeCount} waiting for you`}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

export function RoomsPanel({
  client,
  loadDirectory,
  initialRoomId,
}: RoomsPanelProps) {
  const [rooms, setRooms] = useState<readonly RoomSummary[]>();
  const [listError, setListError] = useState<string>();
  const [bots, setBots] = useState<readonly Bot[]>([]);
  const [providers, setProviders] = useState<readonly ProviderView[]>([]);
  const [directory, setDirectory] = useState<readonly DirectoryEntry[]>();
  const [selectedId, setSelectedId] = useState<RoomId | undefined>(
    initialRoomId,
  );
  const [creating, setCreating] = useState(false);
  const alive = useRef(true);
  const currentUserId = client.user?.id;
  const myBots = useMemo(
    () => ownBots(bots, currentUserId),
    [bots, currentUserId],
  );

  const refreshList = useCallback(async () => {
    try {
      const { rooms: fresh } = await client.roomList();
      if (!alive.current) return;
      setRooms(fresh);
      setListError(undefined);
    } catch (err) {
      if (alive.current) setListError(errorText(err, "Couldn't load rooms."));
    }
  }, [client]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  useEffect(() => {
    return client.subscribeEvents((event) => {
      if (isRoomEvent(event)) void refreshList();
    });
  }, [client, refreshList]);

  useEffect(() => {
    void (async () => {
      try {
        const { bots: all } = await client.botList();
        if (alive.current) setBots(all);
      } catch {
        // Without the bot list the picker is simply empty.
      }
      try {
        const result = await client.providerList?.();
        if (alive.current && result) setProviders(result.providers);
      } catch {
        // Providers only sharpen the ToS preview; the Hub enforces it regardless.
      }
      try {
        const entries = await loadDirectory?.();
        if (alive.current && entries) setDirectory(entries);
      } catch {
        // Typing a user ID still works.
      }
    })();
  }, [client, loadDirectory]);

  const created = (detail: RoomDetail) => {
    setCreating(false);
    setSelectedId(detail.room.id);
    void refreshList();
  };

  const showRight = creating || selectedId !== undefined;
  return (
    <section
      aria-label="Rooms"
      className="flex min-h-0 min-w-0 flex-col gap-4 md:flex-row"
    >
      <div
        className={`${showRight ? "hidden md:flex" : "flex"} w-full min-w-0 flex-col gap-3 md:w-72 md:shrink-0`}
      >
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-xl font-semibold">Rooms</h1>
          <button
            type="button"
            className={primaryButton}
            onClick={() => {
              setCreating(true);
              setSelectedId(undefined);
            }}
          >
            New Room
          </button>
        </div>
        <p className="text-sm text-muted">
          Talk with other people and their bots in one place. Each bot only ever
          runs on its own owner's account.
        </p>
        {listError ? (
          <p role="alert" className="text-sm text-danger">
            {listError}
          </p>
        ) : null}
        {rooms === undefined && !listError ? (
          <p role="status" className="text-sm text-muted">
            Loading rooms…
          </p>
        ) : null}
        {rooms?.length === 0 ? (
          <p className="text-sm text-muted">
            You are not in any rooms yet. Start one with New Room.
          </p>
        ) : null}
        {rooms && rooms.length > 0 ? (
          <nav aria-label="Your rooms">
            <ul className="flex flex-col gap-2">
              {rooms.map((summary) => (
                <RoomRow
                  key={summary.room.id}
                  summary={summary}
                  selected={!creating && summary.room.id === selectedId}
                  onSelect={() => {
                    setCreating(false);
                    setSelectedId(summary.room.id);
                  }}
                />
              ))}
            </ul>
          </nav>
        ) : null}
      </div>

      <div
        className={`${showRight ? "flex" : "hidden md:flex"} min-h-0 min-w-0 flex-1 flex-col`}
      >
        {creating ? (
          <RoomCreator
            client={client}
            currentUserId={currentUserId}
            bots={myBots}
            providers={providers}
            directory={directory}
            onCreated={created}
            onCancel={() => setCreating(false)}
          />
        ) : selectedId !== undefined ? (
          <RoomView
            key={selectedId}
            client={client}
            roomId={selectedId}
            currentUserId={currentUserId}
            myBots={myBots}
            providers={providers}
            directory={directory}
            onBack={() => setSelectedId(undefined)}
            onLeft={() => {
              setSelectedId(undefined);
              void refreshList();
            }}
          />
        ) : (
          <p className="text-sm text-muted">Pick a room, or start a new one.</p>
        )}
      </div>
    </section>
  );
}

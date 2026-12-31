/**
 * One room, kept live: loads it with `room.get`, then folds `room.updated`,
 * `room.message.created` and `room.turn.updated` events into it. Events about other rooms are
 * ignored; a `room.updated` with no snapshot means this person no longer has the room.
 */
import type { HubClient } from "@bokybot/client";
import type { RoomDetail, RoomId } from "@bokybot/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { applyRoomEvent, errorText } from "./rooms-model.ts";

export type RoomDetailClient = Pick<HubClient, "roomGet" | "subscribeEvents">;

export interface RoomDetailState {
  detail: RoomDetail | undefined;
  /** True once the Hub says this person is no longer in the room. */
  gone: boolean;
  loadError: string | undefined;
  /** Applies a change the caller already knows (the answer to its own request). */
  update: (change: (detail: RoomDetail) => RoomDetail) => void;
  reload: () => Promise<void>;
}

export function useRoomDetail(
  client: RoomDetailClient,
  roomId: RoomId,
): RoomDetailState {
  const [detail, setDetail] = useState<RoomDetail>();
  const [gone, setGone] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  // The latest room, readable from event callbacks without re-subscribing on every change.
  const latest = useRef<RoomDetail | undefined>(undefined);
  const wanted = useRef(roomId);
  wanted.current = roomId;

  const commit = useCallback((next: RoomDetail | undefined) => {
    latest.current = next;
    setDetail(next);
  }, []);

  const reload = useCallback(async () => {
    try {
      const { detail: fresh } = await client.roomGet(roomId);
      if (wanted.current !== roomId) return;
      commit(fresh);
      setGone(false);
      setLoadError(undefined);
    } catch (err) {
      if (wanted.current !== roomId) return;
      setLoadError(errorText(err, "Couldn't load this room."));
    }
  }, [client, roomId, commit]);

  useEffect(() => {
    commit(undefined);
    setGone(false);
    setLoadError(undefined);
    void reload();
  }, [reload, commit]);

  useEffect(() => {
    return client.subscribeEvents((event) => {
      const prev = latest.current;
      if (!prev || prev.room.id !== roomId) return;
      const next = applyRoomEvent(prev, event);
      if (next === prev) return;
      if (next === null) {
        setGone(true);
        return;
      }
      commit(next);
    });
  }, [client, roomId, commit]);

  const update = useCallback(
    (change: (prev: RoomDetail) => RoomDetail) => {
      const prev = latest.current;
      if (prev) commit(change(prev));
    },
    [commit],
  );

  return { detail, gone, loadError, update, reload };
}

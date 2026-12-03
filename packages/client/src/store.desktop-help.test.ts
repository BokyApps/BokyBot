/**
 * RD-05: the desktop hand-off card in the client store. The event is an upsert keyed by
 * help id: a waiting card appears, a terminal status hides it from the waiting selector,
 * and deleting its conversation drops it. Nothing the person did inside the box ever
 * enters this state, which the cache would persist.
 */
import { describe, expect, test } from "bun:test";
import { fixtures } from "@bokybot/protocol/testing";
import {
  initialState,
  reduce,
  selectWaitingDesktopHelps,
  toSnapshot,
} from "./store.ts";

const { desktopHelp } = fixtures;
const at = desktopHelp.createdAt;

const event = (
  help: typeof desktopHelp,
  seq = 1,
): Parameters<typeof reduce>[1] => ({
  seq,
  ts: at + seq,
  type: "desktop.help",
  data: { help },
});

describe("RD-05 the desktop hand-off card's state", () => {
  test("a waiting hand-off appears for its conversation, naming the box", () => {
    const state = reduce(initialState, event(desktopHelp));
    expect(
      selectWaitingDesktopHelps(state, desktopHelp.conversationId),
    ).toEqual([desktopHelp]);
    expect(selectWaitingDesktopHelps(state, "cnv_other0001")).toEqual([]);
  });

  test("done, cancelled and expired are kept as the outcome but leave the waiting list", () => {
    for (const status of ["done", "cancelled", "expired"] as const) {
      let state = reduce(initialState, event(desktopHelp, 1));
      state = reduce(state, event({ ...desktopHelp, status }, 2));
      expect(state.desktopHelps[desktopHelp.id as string]?.status).toBe(status);
      expect(
        selectWaitingDesktopHelps(state, desktopHelp.conversationId),
      ).toEqual([]);
    }
  });

  test("a deleted conversation drops its hand-off, and nothing done in the box is in the cache", () => {
    let state = reduce(initialState, event(desktopHelp, 1));
    state = reduce(state, {
      seq: 2,
      ts: at + 2,
      type: "conversation.deleted",
      data: { conversationId: desktopHelp.conversationId },
    });
    expect(state.desktopHelps).toEqual({});
    // The persisted snapshot has no place for anything a person did in the box, by
    // construction: the hand-off carries only the bot's one line.
    expect(JSON.stringify(toSnapshot(state))).not.toContain("frame");
  });
});

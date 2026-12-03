/**
 * RD-01: the help card in the client store. The event is an upsert keyed by help id: a
 * waiting card appears, watching keeps it, a terminal status hides it from the waiting
 * selector, and deleting its conversation drops it. Nothing typed ever enters this state,
 * which the cache would persist.
 */
import { describe, expect, test } from "bun:test";
import { fixtures } from "@bokybot/protocol/testing";
import {
  initialState,
  reduce,
  selectConversationBrowserHelps,
  selectWaitingBrowserHelps,
  toSnapshot,
} from "./store.ts";

const { browserHelp } = fixtures;
const at = browserHelp.createdAt;

const event = (
  help: typeof browserHelp,
  seq = 1,
): Parameters<typeof reduce>[1] => ({
  seq,
  ts: at + seq,
  type: "browser.help",
  data: { help },
});

describe("RD-01 the help card's state", () => {
  test("a waiting help appears for its conversation and in the waiting list", () => {
    const state = reduce(initialState, event(browserHelp));
    expect(
      selectConversationBrowserHelps(state, browserHelp.conversationId),
    ).toEqual([browserHelp]);
    expect(
      selectWaitingBrowserHelps(state, browserHelp.conversationId),
    ).toEqual([browserHelp]);
  });

  test("watching is an upsert of the same card: no duplicate, still waiting on you", () => {
    let state = reduce(initialState, event(browserHelp, 1));
    state = reduce(state, event({ ...browserHelp, status: "watching" }, 2));
    expect(
      selectConversationBrowserHelps(state, browserHelp.conversationId),
    ).toHaveLength(1);
    expect(
      selectWaitingBrowserHelps(state, browserHelp.conversationId)[0]?.status,
    ).toBe("watching");
  });

  test("done, cancelled and expired are kept as the outcome but leave the waiting list", () => {
    for (const status of ["done", "cancelled", "expired"] as const) {
      let state = reduce(initialState, event(browserHelp, 1));
      state = reduce(state, event({ ...browserHelp, status }, 2));
      expect(
        selectConversationBrowserHelps(state, browserHelp.conversationId)[0]
          ?.status,
      ).toBe(status);
      expect(
        selectWaitingBrowserHelps(state, browserHelp.conversationId),
      ).toEqual([]);
    }
  });

  test("a deleted conversation drops its help, and nothing typed is ever in the cache", () => {
    let state = reduce(initialState, event(browserHelp, 1));
    state = reduce(state, {
      seq: 2,
      ts: at + 2,
      type: "conversation.deleted",
      data: { conversationId: browserHelp.conversationId },
    });
    expect(state.browserHelps).toEqual({});
    // The persisted snapshot has no place for a frame or an input, by construction.
    expect(JSON.stringify(toSnapshot(state))).not.toContain("frame");
  });
});

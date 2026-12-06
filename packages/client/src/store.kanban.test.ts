/**
 * Bot-collaborative Kanban in the store: `card.deleted` leaves no ghost card or orphan note,
 * `card.get` / `card.notes` answers hydrate the store (deduplicated, never older than the
 * stream), and a card run's subagents are derived from its trace steps.
 */
import { describe, expect, test } from "bun:test";
import type { Card, CardNote, Event, TraceStep } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import {
  applyEvents,
  countRunningSubagents,
  createStore,
  initialState,
  NO_SUBAGENTS,
  selectCardNotes,
  selectProjectCards,
  selectProjectNotes,
  selectRunSubagents,
} from "./store.ts";

const { ids, card, cardNote } = fixtures;
const T0 = card.createdAt;

const ev = (seq: number, e: Omit<Event, "seq" | "ts">): Event =>
  ({ seq, ts: T0 + seq, ...e }) as Event;

const otherCard: Card = {
  ...card,
  id: ids.card1,
  title: "Auth middleware",
  deps: [],
  column: "complete",
};
const otherNote: CardNote = {
  ...cardNote,
  id: "cnt_note0002" as CardNote["id"],
  cardId: ids.card1,
  createdAt: T0 + 80_000,
};

describe("card.deleted", () => {
  test("removes the card and its notes, and leaves the rest of the board", () => {
    const s = applyEvents(initialState, [
      ev(1, { type: "card.updated", data: { card: otherCard } }),
      ev(2, { type: "card.updated", data: { card } }),
      ev(3, { type: "card.note", data: { note: cardNote } }),
      ev(4, { type: "card.note", data: { note: otherNote } }),
      ev(5, {
        type: "card.deleted",
        data: { projectId: ids.project, cardId: card.id, userId: ids.owner },
      }),
    ]);
    expect(selectProjectCards(s, ids.project).map((c) => c.id)).toEqual([
      otherCard.id,
    ]);
    expect(selectProjectNotes(s, ids.project).map((n) => n.id)).toEqual([
      otherNote.id,
    ]);
    expect(selectCardNotes(s, card.id)).toEqual([]);
  });

  test("an unknown card is a no-op that still advances lastSeq", () => {
    const s = applyEvents(initialState, [
      ev(7, {
        type: "card.deleted",
        data: { projectId: ids.project, cardId: card.id, userId: ids.owner },
      }),
    ]);
    expect(s.lastSeq).toBe(7);
    expect(s.cards).toEqual({});
  });
});

describe("card.get and card.notes hydration", () => {
  test("putCards lands a full card, but never one older than the stream's", () => {
    const store = createStore();
    store.applyEvents([ev(1, { type: "card.updated", data: { card } })]);
    const full: Card = { ...card, output: "The deliverable.\nLine two." };
    store.putCards([full]);
    expect(store.getState().cards[card.id]?.output).toBe(full.output);

    const stale: Card = {
      ...card,
      title: "Old",
      updatedAt: card.updatedAt - 1,
    };
    store.putCards([stale]);
    expect(store.getState().cards[card.id]?.title).toBe(card.title);
  });

  test("putCardNotes dedupes by id and selectors keep them in time order", () => {
    const store = createStore();
    store.applyEvents([ev(1, { type: "card.note", data: { note: cardNote } })]);
    let calls = 0;
    store.subscribe(() => calls++);
    // The same note a live event already brought: nothing changes, no notification.
    store.putCardNotes([cardNote]);
    expect(calls).toBe(0);

    const later: CardNote = {
      ...cardNote,
      id: "cnt_note0003" as CardNote["id"],
      author: "lead",
      botId: ids.boss,
      createdAt: cardNote.createdAt + 5,
    };
    const earlier: CardNote = {
      ...cardNote,
      id: "cnt_note0004" as CardNote["id"],
      author: "planner",
      createdAt: cardNote.createdAt - 5,
    };
    // A `card.notes` page is newest first; the store sorts oldest first.
    store.putCardNotes([later, cardNote, earlier]);
    expect(calls).toBe(1);
    expect(selectCardNotes(store.getState(), card.id).map((n) => n.id)).toEqual(
      [earlier.id, cardNote.id, later.id],
    );
  });

  test("removeCards drops a deleted card and its notes at once", () => {
    const store = createStore();
    store.applyEvents([
      ev(1, { type: "card.updated", data: { card } }),
      ev(2, { type: "card.note", data: { note: cardNote } }),
    ]);
    store.removeCards([card.id]);
    expect(store.getState().cards).toEqual({});
    expect(store.getState().cardNotes).toEqual({});
  });

  test("project-level room notes appear in selectProjectNotes without polluting selectCardNotes", () => {
    const store = createStore();
    const roomNote: CardNote = {
      id: "cnt_room0001" as CardNote["id"],
      projectId: ids.project,
      userId: ids.owner,
      author: "owner",
      text: "Focus on dark mode first",
      reason: "Room message",
      createdAt: T0 + 90_000,
    };
    store.applyEvents([
      ev(1, { type: "card.note", data: { note: cardNote } }),
      ev(2, { type: "card.note", data: { note: roomNote } }),
    ]);
    expect(
      selectProjectNotes(store.getState(), ids.project).map((n) => n.id),
    ).toEqual([cardNote.id, roomNote.id]);
    expect(selectCardNotes(store.getState(), card.id).map((n) => n.id)).toEqual(
      [cardNote.id],
    );
  });
});

describe("a card run's subagents, from its trace", () => {
  const base = {
    userId: ids.owner,
    runId: ids.run,
    conversationId: ids.conversation,
  };
  const call = (index: number, callId: string, args: Record<string, unknown>) =>
    ({
      ...base,
      id: `stp_kanban${index}`,
      index,
      kind: "tool_call",
      callId,
      tool: "subagent",
      args,
      risk: "read",
      startedAt: T0 + index,
    }) as unknown as TraceStep;
  const result = (index: number, callId: string, output: string) =>
    ({
      ...base,
      id: `stp_kanban${index}`,
      index,
      kind: "tool_result",
      callId,
      status: "ok",
      output,
      truncated: false,
      trust: "untrusted",
      startedAt: T0 + index,
      endedAt: T0 + index + 1,
    }) as unknown as TraceStep;
  const other = {
    ...call(2, "call_files", { path: "~" }),
    tool: "files_list",
  } as TraceStep;

  test("pairs each subagent call with its result; other tools are left out", () => {
    const s = applyEvents(initialState, [
      ev(1, {
        type: "trace.step",
        data: { step: call(0, "call_a", { task: "Find sources", label: "a" }) },
      }),
      ev(2, {
        type: "trace.step",
        data: { step: call(1, "call_b", { task: "Draft outline" }) },
      }),
      ev(3, { type: "trace.step", data: { step: other } }),
      ev(4, {
        type: "trace.step",
        data: { step: result(3, "call_a", "Three sources found") },
      }),
    ]);
    const subs = selectRunSubagents(s, ids.run);
    expect(
      subs.map((x) => [x.callId, x.label, x.task, x.status, x.output]),
    ).toEqual([
      ["call_a", "a", "Find sources", "ok", "Three sources found"],
      ["call_b", undefined, "Draft outline", "running", undefined],
    ]);
    expect(countRunningSubagents(subs)).toBe(1);
    // Same steps, same answer: safe as a useSyncExternalStore snapshot.
    expect(selectRunSubagents(s, ids.run)).toBe(subs);
  });

  test("no run, an unknown run or a run with no subagents is the shared empty list", () => {
    expect(selectRunSubagents(initialState, undefined)).toBe(NO_SUBAGENTS);
    expect(selectRunSubagents(initialState, ids.run)).toBe(NO_SUBAGENTS);
    const s = applyEvents(initialState, [
      ev(1, { type: "trace.step", data: { step: other } }),
    ]);
    expect(selectRunSubagents(s, ids.run)).toBe(NO_SUBAGENTS);
  });
});

import { describe, expect, test } from "bun:test";
import type {
  Approval,
  Conversation,
  Device,
  Event,
  Message,
  Run,
  SecretQuarantine,
  SecretRequest,
  Task,
  TraceStep,
} from "@bokybot/protocol";
import { DEFAULT_UI_PREFERENCES } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import {
  applyEvents,
  createStore,
  fromSnapshot,
  type HubState,
  initialState,
  MAX_FINISHED_TRACE_RUNS,
  MAX_RESOLVED_QUARANTINES,
  MAX_STEPS_PER_RUN,
  MAX_TOMBSTONES,
  NO_TASKS,
  reduce,
  selectActiveRun,
  selectConversationApprovals,
  selectConversationQuarantines,
  selectConversationScreenSessions,
  selectConversationSecretRequests,
  selectConversations,
  selectDevice,
  selectDevices,
  selectMessages,
  selectPendingApprovals,
  selectQuarantines,
  selectRun,
  selectRunApprovals,
  selectTask,
  selectTaskByConversation,
  selectTasks,
  selectTrace,
  selectWaitingApprovals,
  selectWorkingTaskCount,
  toSnapshot,
} from "./store.ts";

const { ids } = fixtures;
const T0 = 1_791_000_000_000;

/** Builds an event without going through the schema, so a test can bend the rules. */
function ev<E extends Event>(seq: number, e: Omit<E, "seq" | "ts">): Event {
  return { seq, ts: T0 + seq, ...e } as Event;
}
const conversationCreated = (seq: number, conversation: Conversation) =>
  ev(seq, { type: "conversation.created", data: { conversation } });
const messageCreated = (seq: number, message: Message) =>
  ev(seq, { type: "message.created", data: { message } });
const messageUpdated = (seq: number, message: Message) =>
  ev(seq, { type: "message.updated", data: { message } });
const runStarted = (seq: number, run: Run) =>
  ev(seq, { type: "run.started", data: { run } });
const runFinished = (seq: number, run: Run) =>
  ev(seq, { type: "run.finished", data: { run } });
const traceStep = (seq: number, step: TraceStep) =>
  ev(seq, { type: "trace.step", data: { step } });
const approvalRequested = (seq: number, approval: Approval) =>
  ev(seq, { type: "approval.requested", data: { approval } });
const deviceUpdated = (seq: number, device: Device) =>
  ev(seq, { type: "device.updated", data: { device } });

const { conversation, userMessage, answer, run, traceSteps, approval } =
  fixtures;
const runningRun: Run = { ...run, status: "running" };
delete (runningRun as { finishedAt?: number }).finishedAt;
const streaming: Message = { ...answer, text: "Your VM", final: false };

function apply(...events: Event[]): HubState {
  return applyEvents(initialState, events);
}

describe("reducer: every event type", () => {
  test("push.preferences.changed keeps the user's latest notification categories", () => {
    const prefs = {
      messages: false,
      approvals: true,
      errors: true,
      routines: true,
      tasks: true,
    };
    expect(apply().notificationPreferences).toBeUndefined();
    let s = apply(
      ev(1, { type: "push.preferences.changed", data: { preferences: prefs } }),
    );
    expect(s.notificationPreferences).toEqual(prefs);
    s = reduce(
      s,
      ev(2, {
        type: "push.preferences.changed",
        data: { preferences: { ...prefs, tasks: false } },
      }),
    );
    expect(s.notificationPreferences?.tasks).toBe(false);
    expect(s.lastSeq).toBe(2);
  });

  test("user.preferences.changed keeps the user's latest UI appearance preferences", () => {
    expect(apply().uiPreferences).toBeUndefined();
    let s = apply(
      ev(1, {
        type: "user.preferences.changed",
        data: {
          preferences: {
            ...DEFAULT_UI_PREFERENCES,
            themeScheme: "catppuccin",
            themeMode: "dark",
          },
        },
      }),
    );
    expect(s.uiPreferences).toEqual({
      ...DEFAULT_UI_PREFERENCES,
      themeScheme: "catppuccin",
      themeMode: "dark",
    });
    s = reduce(
      s,
      ev(2, {
        type: "user.preferences.changed",
        data: {
          preferences: {
            ...DEFAULT_UI_PREFERENCES,
            themeScheme: "gruvbox",
            themeMode: "light",
          },
        },
      }),
    );
    expect(s.uiPreferences).toEqual({
      ...DEFAULT_UI_PREFERENCES,
      themeScheme: "gruvbox",
      themeMode: "light",
    });
    expect(s.lastSeq).toBe(2);
  });

  test("user.preferences.changed carries synced voice dictation preferences", () => {
    const s = apply(
      ev(1, {
        type: "user.preferences.changed",
        data: {
          preferences: {
            ...DEFAULT_UI_PREFERENCES,
            dictationAutoSend: true,
            dictationLanguage: "af",
            dictationVocabulary: "BokyBot, Hilda",
            dictationShortcut: "",
          },
        },
      }),
    );
    expect(s.uiPreferences?.dictationAutoSend).toBe(true);
    expect(s.uiPreferences?.dictationLanguage).toBe("af");
    expect(s.uiPreferences?.dictationVocabulary).toBe("BokyBot, Hilda");
    expect(s.uiPreferences?.dictationShortcut).toBe("");
  });

  test("setUiPreferences ignores identical values but stores a dictation-only change", () => {
    const store = createStore();
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    store.setUiPreferences({ ...DEFAULT_UI_PREFERENCES });
    expect(notified).toBe(1);
    store.setUiPreferences({ ...DEFAULT_UI_PREFERENCES });
    expect(notified).toBe(1);
    store.setUiPreferences({
      ...DEFAULT_UI_PREFERENCES,
      dictationLanguage: "en",
    });
    expect(notified).toBe(2);
    expect(store.getState().uiPreferences?.dictationLanguage).toBe("en");
  });

  test("conversation.created and conversation.updated upsert by id", () => {
    let s = apply(conversationCreated(1, conversation));
    expect(s.conversations[conversation.id]).toEqual(conversation);
    const renamed = { ...conversation, title: "Renamed", updatedAt: T0 + 99 };
    s = reduce(
      s,
      ev(2, { type: "conversation.updated", data: { conversation: renamed } }),
    );
    expect(selectConversations(s)).toEqual([renamed]);
    expect(s.lastSeq).toBe(2);
  });

  test("conversations are listed most recently updated first, archived ones hidden", () => {
    const older = {
      ...conversation,
      id: "cnv_older0001" as Conversation["id"],
      updatedAt: T0,
    };
    const archived = {
      ...conversation,
      id: "cnv_archive01" as Conversation["id"],
      updatedAt: T0 + 5_000_000,
      archivedAt: T0 + 6_000_000,
    };
    const s = apply(
      conversationCreated(1, older),
      conversationCreated(2, conversation),
      conversationCreated(3, archived),
    );
    expect(selectConversations(s).map((c) => c.id)).toEqual([
      conversation.id,
      older.id,
    ]);
    expect(
      selectConversations(s, { includeArchived: true }).map((c) => c.id),
    ).toEqual([archived.id, conversation.id, older.id]);
  });

  test("message.created / message.updated: a streamed answer is hidden until final", () => {
    let s = apply(messageCreated(1, userMessage), messageCreated(2, streaming));
    // The final-only view has the user message, not the half-written answer.
    expect(selectMessages(s, ids.conversation)).toEqual([userMessage]);
    expect(selectMessages(s, ids.conversation, { streaming: true })).toEqual([
      userMessage,
      streaming,
    ]);

    const grown = { ...streaming, text: "Your VM home has" };
    s = reduce(s, messageUpdated(3, grown));
    expect(selectMessages(s, ids.conversation)).toEqual([userMessage]);
    expect(selectMessages(s, ids.conversation, { streaming: true })[1]).toEqual(
      grown,
    );

    s = reduce(s, messageUpdated(4, answer));
    expect(selectMessages(s, ids.conversation)).toEqual([userMessage, answer]);
    // Upserted, not duplicated.
    expect(
      selectMessages(s, ids.conversation, { streaming: true }),
    ).toHaveLength(2);
  });

  test("OB-62: a context divider is kept with the messages and survives the snapshot reload", () => {
    const divider: Message = {
      id: "msg_restart01" as Message["id"],
      userId: userMessage.userId,
      conversationId: userMessage.conversationId,
      role: "system",
      text: "",
      final: true,
      boundary: { kind: "restart", label: "Boss restarted" },
      createdAt: T0 + 15_000,
    };
    const s = apply(
      messageCreated(1, userMessage),
      messageCreated(2, divider),
      messageCreated(3, answer),
    );
    expect(selectMessages(s, ids.conversation).map((m) => m.id)).toEqual([
      userMessage.id,
      divider.id,
      answer.id,
    ]);
    // A reload rebuilds from the cache snapshot, not from the view's own memory.
    const reloaded = fromSnapshot(structuredClone(toSnapshot(s)));
    expect(selectMessages(reloaded, ids.conversation).map((m) => m.id)).toEqual(
      [userMessage.id, divider.id, answer.id],
    );
    expect(
      selectMessages(reloaded, ids.conversation).find(
        (m) => m.id === divider.id,
      )?.boundary,
    ).toEqual({ kind: "restart", label: "Boss restarted" });
  });

  test("messages are ordered by createdAt, ties by arrival", () => {
    const m = (n: number, createdAt: number): Message => ({
      ...userMessage,
      id: `msg_order${n}00` as Message["id"],
      createdAt,
    });
    const s = apply(
      messageCreated(1, m(3, T0 + 30)),
      messageCreated(2, m(1, T0 + 10)),
      messageCreated(3, m(2, T0 + 20)),
      messageCreated(4, m(4, T0 + 20)),
    );
    expect(
      selectMessages(s, ids.conversation).map((x) => x.id as string),
    ).toEqual(["msg_order100", "msg_order200", "msg_order400", "msg_order300"]);
  });

  test("run.started / run.updated / run.finished track the active run", () => {
    expect(selectActiveRun(apply(), ids.conversation)).toBeUndefined();
    let s = apply(runStarted(1, runningRun));
    expect(selectActiveRun(s, ids.conversation)).toEqual(runningRun);
    const waiting: Run = { ...runningRun, status: "awaiting_approval" };
    s = reduce(s, ev(2, { type: "run.updated", data: { run: waiting } }));
    expect(selectActiveRun(s, ids.conversation)).toEqual(waiting);
    expect(selectRun(s, ids.run)?.status).toBe("awaiting_approval");
    s = reduce(s, runFinished(3, run));
    expect(selectActiveRun(s, ids.conversation)).toBeUndefined();
    expect(selectRun(s, ids.run)).toEqual(run);
  });

  test("the active run is the latest unfinished one", () => {
    const second: Run = {
      ...runningRun,
      id: "run_second001" as Run["id"],
      startedAt: T0 + 5,
    };
    const s = apply(runStarted(1, run), runStarted(2, second));
    expect(selectActiveRun(s, ids.conversation)?.id).toBe(second.id);
    expect(selectActiveRun(s, "cnv_other0001")).toBeUndefined();
  });

  test("trace.step upserts by step id and orders by index", () => {
    const [reasoning, call, result] = traceSteps as [
      TraceStep,
      TraceStep,
      TraceStep,
    ];
    let s = apply(
      traceStep(1, result),
      traceStep(2, reasoning),
      traceStep(3, call),
    );
    expect(selectTrace(s, ids.run).map((x) => x.index)).toEqual([0, 1, 2]);

    // A step is sent again when it ends: same id, now with endedAt.
    const ended = { ...call, endedAt: T0 + 5 } as TraceStep;
    s = reduce(s, traceStep(4, ended));
    const trace = selectTrace(s, ids.run);
    expect(trace).toHaveLength(3);
    expect(trace[1]).toEqual(ended);
  });

  test("the trace is not part of the messages: only final answers are messages", () => {
    const s = apply(
      messageCreated(1, userMessage),
      ...traceSteps.map((step, i) => traceStep(2 + i, step)),
      messageCreated(10, answer),
    );
    expect(selectMessages(s, ids.conversation).map((m) => m.role)).toEqual([
      "user",
      "assistant",
    ]);
    expect(selectTrace(s, ids.run)).toHaveLength(traceSteps.length);
  });

  test("approval.requested / approval.resolved", () => {
    let s = apply(approvalRequested(1, approval));
    expect(selectPendingApprovals(s)).toEqual([approval]);
    expect(selectRunApprovals(s, ids.run)).toEqual([approval]);
    const resolved: Approval = {
      ...approval,
      status: "approved",
      decidedBy: ids.owner,
      decidedAt: T0,
    };
    s = reduce(
      s,
      ev(2, { type: "approval.resolved", data: { approval: resolved } }),
    );
    expect(selectPendingApprovals(s)).toEqual([]);
    expect(selectRunApprovals(s, ids.run)).toEqual([resolved]);
    expect(selectRunApprovals(s, "run_nothing001")).toEqual([]);
  });

  test("approvals are listed per conversation, decided ones included (U-14)", () => {
    const elsewhere: Conversation = {
      ...conversation,
      id: "cnv_elsewhere1" as Conversation["id"],
      title: "Elsewhere",
    };
    const theirs: Approval = {
      ...approval,
      id: "apr_elsewhere1" as Approval["id"],
      conversationId: elsewhere.id,
      runId: "run_elsewhere1" as Run["id"],
    };
    let s = apply(
      conversationCreated(0, elsewhere),
      approvalRequested(1, approval),
    );
    // Each conversation sees only its own approvals: the chat of one never shows
    // another conversation's card.
    expect(selectConversationApprovals(s, ids.conversation)).toEqual([
      approval,
    ]);
    expect(selectConversationApprovals(s, elsewhere.id)).toEqual([]);
    s = reduce(s, approvalRequested(2, theirs));
    expect(selectConversationApprovals(s, elsewhere.id)).toEqual([theirs]);
    expect(selectConversationApprovals(s, ids.conversation)).toEqual([
      approval,
    ]);

    const resolved: Approval = {
      ...approval,
      status: "denied",
      decidedBy: ids.owner,
      decidedAt: T0 + 5,
    };
    s = reduce(
      s,
      ev(3, { type: "approval.resolved", data: { approval: resolved } }),
    );
    // A decided card stays in the conversation's list, so the chat can show its
    // outcome instead of the ask vanishing without a trace.
    expect(selectConversationApprovals(s, ids.conversation)).toEqual([
      resolved,
    ]);
    // Stable between reads, and an unknown conversation shares the empty list.
    expect(selectConversationApprovals(s, ids.conversation)).toBe(
      selectConversationApprovals(s, ids.conversation),
    );
    expect(selectConversationApprovals(s, "cnv_nothing001")).toBe(
      selectConversationApprovals(s, "cnv_nothing002"),
    );
  });

  test("an approval in a conversation of somebody else's waits for its decider (U-14)", () => {
    // OQ-01: a call on a device shared with the run's user is decided by the device's
    // owner. The owner's chat never shows the sharee's conversation, so the card has no
    // conversation to sit in — it waits for the owner, or it expires to deny.
    const theirs: Approval = {
      ...approval,
      id: "apr_theirs0001" as Approval["id"],
      userId: ids.member,
      deciderId: ids.owner,
      conversationId: "cnv_theirs0001" as Approval["conversationId"],
      runId: "run_theirs0001" as Run["id"],
    };
    let s = apply(
      conversationCreated(1, conversation),
      approvalRequested(2, theirs),
    );
    expect(selectWaitingApprovals(s)).toEqual([theirs]);
    // It is in no conversation of this user's, so no chat of theirs shows it.
    expect(selectConversationApprovals(s, ids.conversation)).toEqual([]);
    // A card of one's own conversation is not waiting: it sits in that chat.
    const mine = apply(
      conversationCreated(1, conversation),
      approvalRequested(2, approval),
    );
    expect(selectWaitingApprovals(mine)).toEqual([]);
    // A decided card is not waiting any more.
    s = reduce(
      s,
      ev(3, {
        type: "approval.resolved",
        data: {
          approval: { ...theirs, status: "approved", decidedBy: ids.owner },
        },
      }),
    );
    expect(selectWaitingApprovals(s)).toEqual([]);
  });

  test("device.updated and device.status: the list has online devices first", () => {
    let s = apply(
      deviceUpdated(1, fixtures.pc),
      deviceUpdated(2, fixtures.vm),
      deviceUpdated(3, fixtures.phone),
    );
    expect(selectDevices(s).map((d) => d.name)).toEqual([
      "Sarel's PC",
      "VM",
      "Phone",
    ]);

    s = reduce(
      s,
      ev(4, {
        type: "device.status",
        data: { deviceId: ids.pc, status: "offline", lastSeenAt: T0 + 9 },
      }),
    );
    expect(selectDevice(s, ids.pc)).toMatchObject({
      status: "offline",
      lastSeenAt: T0 + 9,
    });
    expect(selectDevices(s).map((d) => d.name)).toEqual([
      "VM",
      "Phone",
      "Sarel's PC",
    ]);

    s = reduce(
      s,
      ev(5, {
        type: "device.status",
        data: { deviceId: ids.phone, status: "online" },
      }),
    );
    // lastSeenAt is kept when the event doesn't carry one.
    expect(selectDevice(s, ids.phone)).toMatchObject({ status: "online" });
    expect(selectDevice(s, ids.vm)?.lastSeenAt).toBe(fixtures.vm.lastSeenAt);
    expect(selectDevices(s)[0]?.status).toBe("online");
  });

  test("device.status for an unknown device changes nothing but lastSeq", () => {
    const s = apply(
      ev(1, {
        type: "device.status",
        data: { deviceId: ids.vm, status: "online" },
      }),
    );
    expect(s.devices).toEqual({});
    expect(s.lastSeq).toBe(1);
    // ... and its device.updated, which is newer, is authoritative.
    const later = reduce(
      s,
      deviceUpdated(2, { ...fixtures.vm, status: "offline" }),
    );
    expect(selectDevice(later, ids.vm)?.status).toBe("offline");

    const withDesktop = reduce(
      later,
      ev(3, {
        type: "desktop.updated",
        data: {
          desktop: {
            deviceId: ids.vm,
            online: true,
            runtime: "podman",
            boxes: [],
          },
        },
      }),
    );
    expect(withDesktop.desktops[ids.vm]).toBeDefined();

    const removed = reduce(
      withDesktop,
      ev(4, { type: "device.deleted", data: { deviceId: ids.vm } }),
    );
    expect(selectDevice(removed, ids.vm)).toBeUndefined();
    expect(selectDevices(removed)).toEqual([]);
    expect(removed.desktops[ids.vm]).toBeUndefined();
  });

  test("store.putDesktop updates desktops immediately without overwriting newer stream events", () => {
    const store = createStore();
    const initial = {
      deviceId: ids.vm,
      online: true,
      runtime: "podman" as const,
      boxes: [],
    };
    const before = store.getState().desktops;
    store.putDesktop(initial, before);
    expect(store.getState().desktops[ids.vm]).toEqual(initial);

    // Simulate a newer stream event arriving before a stale RPC resolves.
    const beforeStaleRpc = store.getState().desktops;
    const fromStream = {
      deviceId: ids.vm,
      online: true,
      runtime: "podman" as const,
      boxes: [
        {
          id: "dsb_stream00001" as never,
          deviceId: ids.vm,
          name: "Desktop",
          state: "running" as const,
          createdAt: 1_791_000_000_000,
        },
      ],
    };
    store.applyEvents([
      ev(1, { type: "desktop.updated", data: { desktop: fromStream } }),
    ]);
    store.putDesktop({ ...initial, online: false }, beforeStaleRpc);
    expect(store.getState().desktops[ids.vm]).toEqual(fromStream);
  });

  test("store.pruneDevices drops cached devices missing from server deviceIds", () => {
    const store = createStore();
    store.applyEvents([
      deviceUpdated(1, fixtures.pc),
      deviceUpdated(2, fixtures.vm),
      deviceUpdated(3, fixtures.phone),
    ]);
    const before = store.getState();
    store.pruneDevices(new Set([ids.pc, ids.vm, ids.phone, "dev_other"]));
    expect(store.getState()).toBe(before);

    store.pruneDevices(new Set([ids.pc]));
    expect(selectDevices(store.getState()).map((d) => d.id)).toEqual([ids.pc]);
    expect(selectDevice(store.getState(), ids.vm)).toBeUndefined();
    expect(selectDevice(store.getState(), ids.phone)).toBeUndefined();
  });

  test("conversation.deleted removes the conversation and everything under it", () => {
    const other: Conversation = {
      ...conversation,
      id: "cnv_keepme001" as Conversation["id"],
    };
    const keptMessage: Message = {
      ...userMessage,
      id: "msg_keepme001" as Message["id"],
      conversationId: other.id,
    };
    const s0 = apply(
      conversationCreated(1, conversation),
      conversationCreated(2, other),
      messageCreated(3, userMessage),
      messageCreated(4, keptMessage),
      runStarted(5, runningRun),
      ...traceSteps.map((step, i) => traceStep(6 + i, step)),
      approvalRequested(20, approval),
    );
    const s = reduce(
      s0,
      ev(21, {
        type: "conversation.deleted",
        data: { conversationId: ids.conversation },
      }),
    );
    expect(Object.keys(s.conversations)).toEqual([other.id]);
    expect(selectMessages(s, ids.conversation)).toEqual([]);
    expect(selectMessages(s, other.id)).toEqual([keptMessage]);
    expect(selectRun(s, ids.run)).toBeUndefined();
    expect(selectTrace(s, ids.run)).toEqual([]);
    expect(selectActiveRun(s, ids.conversation)).toBeUndefined();
    expect(selectPendingApprovals(s)).toEqual([]);
    expect(s.lastSeq).toBe(21);
  });

  test("a deleted conversation stays deleted: late events cannot resurrect it", () => {
    const s = apply(
      conversationCreated(1, conversation),
      ev(2, {
        type: "conversation.deleted",
        data: { conversationId: ids.conversation },
      }),
      // A run that finishes after the delete, a late step and message, a stale update.
      runFinished(3, run),
      traceStep(4, traceSteps[0] as TraceStep),
      messageUpdated(5, answer),
      approvalRequested(6, approval),
      ev(7, { type: "conversation.updated", data: { conversation } }),
    );
    expect(s.conversations).toEqual({});
    expect(s.messages).toEqual({});
    expect(s.runs).toEqual({});
    expect(s.steps).toEqual({});
    expect(s.approvals).toEqual({});
    expect(s.lastSeq).toBe(7);
  });

  test("tombstones are bounded", () => {
    const events: Event[] = [];
    for (let i = 0; i < MAX_TOMBSTONES + 5; i++) {
      events.push(
        ev(i + 1, {
          type: "conversation.deleted",
          data: {
            conversationId:
              `cnv_t${String(i).padStart(7, "0")}` as Conversation["id"],
          },
        }),
      );
    }
    const s = apply(...events);
    const kept = Object.keys(s.deleted);
    expect(kept).toHaveLength(MAX_TOMBSTONES);
    expect(kept[0]).toBe("cnv_t0000005"); // the oldest ones went first
  });
});

describe("RA-25 screen-control grants", () => {
  test("a changed event adds a grant, and a null one removes it", () => {
    const base = apply(conversationCreated(1, conversation));
    const changed = reduce(
      base,
      ev(2, {
        type: "screen_session.changed",
        data: {
          deviceId: ids.pc,
          botId: ids.boss,
          conversationId: ids.conversation,
          expiresAt: T0 + 600_000,
        },
      }),
    );
    expect(selectConversationScreenSessions(changed, ids.conversation)).toEqual(
      [
        {
          deviceId: ids.pc,
          botId: ids.boss,
          conversationId: ids.conversation,
          expiresAt: T0 + 600_000,
        },
      ],
    );
    const ended = reduce(
      changed,
      ev(3, {
        type: "screen_session.changed",
        data: {
          deviceId: ids.pc,
          botId: ids.boss,
          conversationId: ids.conversation,
          expiresAt: null,
        },
      }),
    );
    expect(selectConversationScreenSessions(ended, ids.conversation)).toEqual(
      [],
    );
  });

  test("a grant for a deleted conversation is ignored, and grants are never cached", () => {
    const deleted = apply(
      conversationCreated(1, conversation),
      ev(2, {
        type: "conversation.deleted",
        data: { conversationId: conversation.id },
      }),
      ev(3, {
        type: "screen_session.changed",
        data: {
          deviceId: ids.pc,
          botId: ids.boss,
          conversationId: conversation.id,
          expiresAt: T0 + 600_000,
        },
      }),
    );
    expect(selectConversationScreenSessions(deleted, conversation.id)).toEqual(
      [],
    );
    expect(toSnapshot(deleted)).not.toHaveProperty("screenSessions");

    // A grant that was live when its chat was deleted goes with it.
    const live = apply(
      conversationCreated(1, conversation),
      ev(2, {
        type: "screen_session.changed",
        data: {
          deviceId: ids.pc,
          botId: ids.boss,
          conversationId: conversation.id,
          expiresAt: T0 + 600_000,
        },
      }),
    );
    expect(
      selectConversationScreenSessions(live, conversation.id),
    ).toHaveLength(1);
    const gone = reduce(
      live,
      ev(3, {
        type: "conversation.deleted",
        data: { conversationId: conversation.id },
      }),
    );
    expect(selectConversationScreenSessions(gone, conversation.id)).toEqual([]);
  });
});

describe("reducer: seq rules", () => {
  test("applying the same events twice is a no-op and returns the same state", () => {
    const events = fixtures.events.slice(0, 17);
    const once = apply(...events);
    const twice = applyEvents(once, events);
    expect(twice).toBe(once);
    expect(reduce(once, events[3] as Event)).toBe(once);
  });

  test("an older or equal seq is skipped, even if its content differs", () => {
    const s = apply(conversationCreated(5, conversation));
    const stale = ev(5, {
      type: "conversation.updated",
      data: { conversation: { ...conversation, title: "stale" } },
    });
    const older = ev(3, {
      type: "conversation.updated",
      data: { conversation: { ...conversation, title: "older" } },
    });
    expect(reduce(s, stale)).toBe(s);
    expect(reduce(s, older)).toBe(s);
    expect(s.lastSeq).toBe(5);
  });

  test("out-of-order delivery: what arrives after a higher seq counts as already applied", () => {
    const s = apply(messageCreated(10, userMessage), messageCreated(7, answer));
    expect(s.lastSeq).toBe(10);
    expect(selectMessages(s, ids.conversation)).toEqual([userMessage]);
  });

  test("seq may have gaps: lastSeq is the last applied, not the next expected", () => {
    const s = apply(
      conversationCreated(1, conversation),
      messageCreated(40, userMessage),
    );
    expect(s.lastSeq).toBe(40);
    expect(selectMessages(s, ids.conversation)).toEqual([userMessage]);
  });

  test("a batch with duplicates inside applies each event once", () => {
    const e = messageCreated(1, userMessage);
    const s = apply(e, e, e);
    expect(selectMessages(s, ids.conversation)).toEqual([userMessage]);
  });

  test("a batch gives the same state as one event at a time", () => {
    const events = fixtures.events.slice(0, 17);
    const batch = apply(...events);
    const oneByOne = events.reduce(reduce, initialState);
    expect(batch).toEqual(oneByOne);
    expect(batch.lastSeq).toBe(17);
    // And a replay on top of a partial state converges to the same thing.
    const resumed = applyEvents(apply(...events.slice(0, 8)), events);
    expect(resumed).toEqual(batch);
  });

  test("the whole fixture stream ends with the conversation deleted", () => {
    const s = apply(...fixtures.events);
    // Two secret-entry events (P-08), two quarantine events (P-09), background task
    // events, a sign-in step (DF-48), and Hub settings (DF-65) follow the delete. A hold
    // isn't the conversation's (U-34), so the kept one stays for Settings.
    expect(s.lastSeq).toBe(fixtures.events.at(-1)?.seq ?? 0);
    expect(Object.values(s.quarantines).map((q) => q.status)).toEqual(["kept"]);
    expect(s.conversations).toEqual({});
    expect(selectMessages(s, ids.conversation)).toEqual([]);
    // device.status for the VM (seq 1) came before any device.updated: ignored.
    expect(Object.keys(s.devices)).toEqual([ids.pc]);
  });

  test("DF-50: the owner's sign-in step is kept by runtime, the newest wins, and it is never cached", () => {
    const s = apply(...fixtures.events);
    expect(s.runtimeLogins["claude-code"]).toMatchObject({
      state: "waiting",
      paste: true,
    });
    const done = reduce(s, {
      seq: s.lastSeq + 1,
      ts: 1,
      type: "runtime.login",
      data: { login: { runtimeId: "claude-code", state: "signed-in" } },
    });
    expect(done.runtimeLogins["claude-code"]).toEqual({
      runtimeId: "claude-code",
      state: "signed-in",
    });
    expect(JSON.stringify(toSnapshot(done))).not.toContain("claude.ai");
    expect(fromSnapshot(toSnapshot(done)).runtimeLogins).toEqual({});
  });

  test("OB-03: each bot.changed bumps botsVersion, so a bot list is read again, and it is never cached", () => {
    const s = apply(...fixtures.events);
    const before = s.botsVersion;
    const after = reduce(s, {
      seq: s.lastSeq + 1,
      ts: 1,
      type: "bot.changed",
      data: { bot: fixtures.boss },
    });
    expect(after.botsVersion).toBe(before + 1);
    // A replayed event (an old seq) changes nothing.
    expect(
      reduce(after, {
        seq: after.lastSeq,
        ts: 1,
        type: "bot.changed",
        data: { bot: fixtures.boss },
      }).botsVersion,
    ).toBe(before + 1);
    expect(fromSnapshot(toSnapshot(after)).botsVersion).toBe(0);
  });

  test("OB-66: bot.deleted bumps botsVersion too, so an open switcher drops the bot", () => {
    const s = apply(...fixtures.events);
    const before = s.botsVersion;
    const after = reduce(s, {
      seq: s.lastSeq + 1,
      ts: 1,
      type: "bot.deleted",
      data: { botId: fixtures.boss.id },
    });
    expect(after.botsVersion).toBe(before + 1);
    // A replayed tombstone changes nothing.
    expect(
      reduce(after, {
        seq: after.lastSeq,
        ts: 1,
        type: "bot.deleted",
        data: { botId: fixtures.boss.id },
      }).botsVersion,
    ).toBe(before + 1);
  });

  test("the fixture run, before the delete", () => {
    const s = apply(...fixtures.events.slice(0, 17));
    expect(selectMessages(s, ids.conversation).map((m) => m.id)).toEqual([
      ids.userMessage,
      ids.answer,
    ]);
    expect(selectMessages(s, ids.conversation)[1]?.final).toBe(true);
    expect(selectTrace(s, ids.run)).toHaveLength(traceSteps.length);
    expect(selectActiveRun(s, ids.conversation)).toBeUndefined();
    expect(selectRun(s, ids.run)?.status).toBe("succeeded");
    expect(selectRunApprovals(s, ids.run)[0]?.status).toBe("approved");
  });

  test("the state is never mutated", () => {
    const before = apply(...fixtures.events.slice(0, 6));
    const copy = structuredClone(before);
    applyEvents(before, fixtures.events);
    expect(before).toEqual(copy);
  });
});

describe("selectors and structural sharing", () => {
  test("an event only changes the slices it touches", () => {
    const s1 = apply(
      conversationCreated(1, conversation),
      deviceUpdated(2, fixtures.pc),
    );
    const s2 = reduce(s1, messageCreated(3, userMessage));
    expect(s2).not.toBe(s1);
    expect(s2.conversations).toBe(s1.conversations);
    expect(s2.devices).toBe(s1.devices);
    expect(selectConversations(s2)).toBe(selectConversations(s1));
    expect(selectDevices(s2)).toBe(selectDevices(s1));
    expect(selectMessages(s2, ids.conversation)).not.toBe(
      selectMessages(s1, ids.conversation),
    );
  });

  test("selections are stable between reads and empty ones are shared", () => {
    const s = apply(messageCreated(1, userMessage));
    expect(selectMessages(s, ids.conversation)).toBe(
      selectMessages(s, ids.conversation),
    );
    expect(selectMessages(s, "cnv_nothing001")).toBe(
      selectMessages(s, "cnv_nothing002"),
    );
    expect(selectTrace(s, "run_nothing001")).toBe(
      selectTrace(s, "run_nothing002"),
    );
    expect(selectDevices(s)).toBe(selectDevices(s));
  });

  test("a streaming update keeps the final-only view's identity", () => {
    const s1 = apply(
      messageCreated(1, userMessage),
      messageCreated(2, streaming),
    );
    const s2 = reduce(
      s1,
      messageUpdated(3, { ...streaming, text: "Your VM home" }),
    );
    expect(selectMessages(s2, ids.conversation)).toBe(
      selectMessages(s1, ids.conversation),
    );
    expect(selectMessages(s2, ids.conversation, { streaming: true })).not.toBe(
      selectMessages(s1, ids.conversation, { streaming: true }),
    );
  });

  test("ids that collide with Object.prototype never resolve to inherited values", () => {
    const s = apply(conversationCreated(1, conversation));
    for (const key of [
      "__proto__",
      "constructor",
      "toString",
      "hasOwnProperty",
    ]) {
      expect(selectMessages(s, key)).toEqual([]);
      expect(selectTrace(s, key)).toEqual([]);
      expect(selectRun(s, key)).toBeUndefined();
      expect(selectActiveRun(s, key)).toBeUndefined();
      expect(selectDevice(s, key)).toBeUndefined();
    }
  });
});

describe("secret requests (U-33)", () => {
  const { secretRequest } = fixtures;
  const requested = (seq: number, request: SecretRequest) =>
    ev(seq, { type: "secret.requested", data: { request } });
  const resolved = (seq: number, request: SecretRequest) =>
    ev(seq, { type: "secret.resolved", data: { request } });

  test("a request is upserted by id and listed under its conversation", () => {
    const later: SecretRequest = {
      ...secretRequest,
      id: "srq_secret0002" as SecretRequest["id"],
      createdAt: secretRequest.createdAt + 1,
    };
    const s = apply(
      conversationCreated(1, conversation),
      requested(2, later),
      requested(3, secretRequest),
      resolved(4, { ...secretRequest, status: "submitted" }),
    );
    const list = selectConversationSecretRequests(s, ids.conversation);
    expect(list.map((r) => [r.id, r.status])).toEqual([
      [secretRequest.id, "submitted"],
      [later.id, "pending"],
    ]);
    // Unchanged state, same array: safe as a useSyncExternalStore snapshot.
    expect(selectConversationSecretRequests(s, ids.conversation)).toBe(list);
    expect(selectConversationSecretRequests(s, "cnv_other0001")).toEqual([]);
  });

  test("a deleted conversation takes its requests with it, and a late one stays out", () => {
    const s = apply(
      conversationCreated(1, conversation),
      requested(2, secretRequest),
      ev(3, {
        type: "conversation.deleted",
        data: { conversationId: ids.conversation },
      }),
      resolved(4, { ...secretRequest, status: "expired" }),
    );
    expect(s.secretRequests).toEqual({});
  });

  test("requests survive a snapshot, so a pending card is still there after a reload", () => {
    const s = apply(
      conversationCreated(1, conversation),
      requested(2, secretRequest),
    );
    expect(fromSnapshot(structuredClone(toSnapshot(s)))).toEqual(s);
  });
});

describe("held secrets (U-34)", () => {
  const { quarantine } = fixtures;
  const held = (seq: number, q: SecretQuarantine) =>
    ev(seq, { type: "secret.quarantined", data: { quarantine: q } });
  const resolved = (seq: number, q: SecretQuarantine) =>
    ev(seq, { type: "secret.quarantineResolved", data: { quarantine: q } });
  const run = (seq: number) =>
    ev(seq, { type: "run.started", data: { run: fixtures.run } });
  // A sweep found it: no run, so no conversation to show it in.
  const { runId: _, ...swept } = {
    ...quarantine,
    id: "q_swept0001" as SecretQuarantine["id"],
    createdAt: quarantine.createdAt + 1,
  };

  test("a hold joins its conversation through its run, and a resolve updates it in place", () => {
    const s = apply(
      conversationCreated(1, conversation),
      run(2),
      held(3, quarantine),
      held(4, swept),
      resolved(5, { ...quarantine, status: "kept", resolvedAt: 9 }),
    );
    const chat = selectConversationQuarantines(s, ids.conversation);
    expect(chat.map((q) => [q.id, q.status])).toEqual([
      [quarantine.id, "kept"],
    ]);
    // Settings lists every hold, the sweep's too, newest first.
    expect(selectQuarantines(s).map((q) => q.id)).toEqual([
      swept.id,
      quarantine.id,
    ]);
    // Unchanged state, same arrays: safe as useSyncExternalStore snapshots.
    expect(selectConversationQuarantines(s, ids.conversation)).toBe(chat);
    expect(selectQuarantines(s)).toBe(selectQuarantines(s));
    expect(selectConversationQuarantines(s, "cnv_other0001")).toEqual([]);
  });

  test("a hold from a run this store doesn't know shows in Settings only", () => {
    // The device's owner is asked about another user's run on their device (P-09).
    const s = apply(held(1, quarantine));
    expect(selectConversationQuarantines(s, ids.conversation)).toEqual([]);
    expect(selectQuarantines(s)).toEqual([quarantine]);
  });

  test("holds survive a snapshot, so a pending card is still there after a reload", () => {
    const s = apply(conversationCreated(1, conversation), held(2, quarantine));
    expect(fromSnapshot(structuredClone(toSnapshot(s)))).toEqual(s);
  });

  test("resolved holds are bounded, and a fresh pending hold is not pruned (review #3)", () => {
    const pending: SecretQuarantine = {
      ...quarantine,
      id: "q_pending001" as SecretQuarantine["id"],
    };
    const events: Event[] = [held(1, pending)];
    for (let i = 0; i < MAX_RESOLVED_QUARANTINES + 5; i++) {
      const q: SecretQuarantine = {
        ...quarantine,
        id: `q_done${String(i).padStart(7, "0")}` as SecretQuarantine["id"],
        status: "discarded",
        resolvedAt: quarantine.createdAt + i,
      };
      events.push(held(2 + i * 2, q), resolved(3 + i * 2, q));
    }
    const s = apply(...events);
    const all = selectQuarantines(s);
    expect(all.filter((q) => q.status === "pending")).toEqual([pending]);
    expect(all.filter((q) => q.status !== "pending")).toHaveLength(
      MAX_RESOLVED_QUARANTINES,
    );
    // The oldest resolves went first, the newest stayed.
    const newest = `q_done${String(MAX_RESOLVED_QUARANTINES + 4).padStart(7, "0")}`;
    expect(all.some((q) => q.id === "q_done0000000")).toBe(false);
    expect(all.some((q) => q.id === newest)).toBe(true);
  });

  test("a pending hold the Hub never resolved is pruned once an event is past its expiry (review #5)", () => {
    const stale: SecretQuarantine = {
      ...quarantine,
      id: "q_stale00001" as SecretQuarantine["id"],
      expiresAt: T0 + 1_000,
    };
    const fresh: SecretQuarantine = {
      ...quarantine,
      id: "q_fresh00001" as SecretQuarantine["id"],
      expiresAt: T0 + 10 * 60 * 60_000,
    };
    // At ts T0 + 2 the stale hold is not yet an hour past its expiry, so it stays.
    expect(
      selectQuarantines(apply(held(1, stale), held(2, fresh))),
    ).toHaveLength(2);
    // A later event (ts T0 + 5_000_000, ~1.4 h) puts `stale` past the grace: only it drops.
    const s = apply(held(1, stale), held(2, fresh), run(5_000_000));
    const ids = selectQuarantines(s).map((q) => q.id);
    expect(ids).not.toContain(stale.id);
    expect(ids).toContain(fresh.id);
  });
});

describe("snapshots", () => {
  test("a state survives toSnapshot / fromSnapshot", () => {
    const s = apply(
      ...fixtures.events.slice(0, 17),
      ev(18, {
        type: "conversation.deleted",
        data: { conversationId: "cnv_gone00001" as Conversation["id"] },
      }),
    );
    const snap = toSnapshot(s);
    expect(snap.steps).toEqual([]);
    const restored = fromSnapshot(snap);
    expect(restored).toEqual({ ...s, steps: {} });
    expect(restored.lastSeq).toBe(18);
    // A snapshot is plain data: it survives structured cloning (what IndexedDB does).
    expect(fromSnapshot(structuredClone(snap))).toEqual({ ...s, steps: {} });
  });

  test("an empty snapshot is the empty state", () => {
    expect(fromSnapshot(toSnapshot(initialState))).toEqual(initialState);
  });

  test("tombstones in a snapshot keep a deleted conversation deleted", () => {
    const s = fromSnapshot({
      ...toSnapshot(initialState),
      lastSeq: 4,
      deleted: [ids.conversation],
    });
    expect(
      reduce(s, conversationCreated(5, conversation)).conversations,
    ).toEqual({});
  });
});

describe("Background tasks", () => {
  const { taskWorking, task } = fixtures;

  test("task.updated upserts by id and selectTasks orders working first, then updatedAt DESC, id ASC", () => {
    const workingOlder: Task = {
      ...taskWorking,
      id: "tsk_workold1" as Task["id"],
      conversationId: "cnv_workold1" as Task["conversationId"],
      updatedAt: taskWorking.updatedAt - 10_000,
    };
    const workingTieA: Task = {
      ...taskWorking,
      id: "tsk_aaa00001" as Task["id"],
      conversationId: "cnv_tiea0001" as Task["conversationId"],
      updatedAt: taskWorking.updatedAt + 5_000,
    };
    const workingTieB: Task = {
      ...taskWorking,
      id: "tsk_bbb00001" as Task["id"],
      conversationId: "cnv_tieb0001" as Task["conversationId"],
      updatedAt: taskWorking.updatedAt + 5_000,
    };
    const settledNewer: Task = {
      ...task,
      updatedAt: taskWorking.updatedAt + 100_000,
    };

    const s = apply(
      ev(1, { type: "task.updated", data: { task: settledNewer } }),
      ev(2, { type: "task.updated", data: { task: workingOlder } }),
      ev(3, { type: "task.updated", data: { task: workingTieB } }),
      ev(4, { type: "task.updated", data: { task: workingTieA } }),
      ev(5, { type: "task.updated", data: { task: taskWorking } }),
    );

    const ordered = selectTasks(s);
    expect(ordered.map((t) => t.id)).toEqual([
      workingTieA.id,
      workingTieB.id,
      taskWorking.id,
      workingOlder.id,
      settledNewer.id,
    ]);
    expect(selectTasks(s)).toBe(ordered);
    expect(selectWorkingTaskCount(s)).toBe(4);
    expect(selectTask(s, taskWorking.id)).toEqual(taskWorking);
    expect(selectTaskByConversation(s, taskWorking.conversationId)).toEqual(
      taskWorking,
    );
    expect(selectTaskByConversation(s, "toString")).toBeUndefined();
    expect(selectTasks(initialState)).toBe(NO_TASKS);
    expect(selectWorkingTaskCount(initialState)).toBe(0);
  });

  test("task.updated replaces an existing task rather than duplicating it, and survives a snapshot", () => {
    const settled: Task = {
      ...taskWorking,
      state: "settled",
      settledAt: taskWorking.updatedAt + 1_000,
      updatedAt: taskWorking.updatedAt + 1_000,
    };
    const s = apply(
      ev(1, { type: "task.updated", data: { task: taskWorking } }),
      ev(2, { type: "task.updated", data: { task: settled } }),
    );
    const list = selectTasks(s);
    expect(list).toHaveLength(1);
    expect(list[0]?.state).toBe("settled");
    expect(selectWorkingTaskCount(s)).toBe(0);
    expect(fromSnapshot(structuredClone(toSnapshot(s)))).toEqual(s);
  });

  test("task.deleted drops a task by id and ignores missing ids", () => {
    const s = apply(
      ev(1, { type: "task.updated", data: { task: taskWorking } }),
      ev(2, { type: "task.updated", data: { task } }),
      ev(3, {
        type: "task.deleted",
        data: { taskId: taskWorking.id, userId: ids.owner },
      }),
      ev(4, {
        type: "task.deleted",
        data: { taskId: "tsk_missing1" as Task["id"], userId: ids.owner },
      }),
    );
    expect(selectTask(s, taskWorking.id)).toBeUndefined();
    expect(
      selectTaskByConversation(s, taskWorking.conversationId),
    ).toBeUndefined();
    expect(selectTasks(s)).toEqual([task]);
    expect(selectWorkingTaskCount(s)).toBe(0);
  });

  test("store putTasks keeps newer streamed versions and removeTasks removes tasks", () => {
    const store = createStore();
    store.applyEvents([
      ev(1, { type: "task.updated", data: { task: taskWorking } }),
    ]);
    store.putTasks([
      { ...taskWorking, title: "Stale", updatedAt: taskWorking.updatedAt - 1 },
    ]);
    expect(selectTask(store.getState(), taskWorking.id)?.title).toBe(
      taskWorking.title,
    );

    store.putTasks([task]);
    expect(selectTask(store.getState(), task.id)).toEqual(task);
    expect(selectWorkingTaskCount(store.getState())).toBe(1);

    store.removeTasks([taskWorking.id]);
    expect(selectTask(store.getState(), taskWorking.id)).toBeUndefined();
    expect(selectTasks(store.getState())).toEqual([task]);
    expect(selectWorkingTaskCount(store.getState())).toBe(0);
  });
});

describe("createStore", () => {
  test("notifies subscribers once per batch, and not at all for a no-op", () => {
    const store = createStore();
    let calls = 0;
    const off = store.subscribe(() => calls++);
    store.applyEvents(fixtures.events.slice(0, 5));
    expect(calls).toBe(1);
    store.applyEvents(fixtures.events.slice(0, 5));
    expect(calls).toBe(1);
    store.reset();
    expect(calls).toBe(2);
    expect(store.getState()).toBe(initialState);
    off();
    store.applyEvents(fixtures.events.slice(0, 5));
    expect(calls).toBe(2);
  });

  test("hydrate replaces the state, and subscribe is bound for useSyncExternalStore", () => {
    const source = createStore();
    source.applyEvents(fixtures.events.slice(0, 10));
    const store = createStore();
    const { subscribe, getState } = store; // detached on purpose
    let seen = 0;
    subscribe(() => seen++);
    store.hydrate(toSnapshot(source.getState()));
    expect(seen).toBe(1);
    expect(getState()).toEqual({ ...source.getState(), steps: {} });
  });

  test("caps in-memory trace storage to 12 finished runs LRU (never evicting active runs) and 500 steps per run", () => {
    const baseStep = fixtures.traceSteps[0];
    if (!baseStep) throw new Error("missing fixture traceStep");
    let seq = 1;
    const events: Event[] = [conversationCreated(seq++, conversation)];

    // 2 active runs that MUST NOT be evicted even when 16 finished runs follow.
    for (let a = 1; a <= 2; a++) {
      const activeId = `run_active00${a}` as Run["id"];
      events.push(
        ev(seq++, {
          type: "run.started",
          data: {
            run: {
              ...fixtures.run,
              id: activeId,
              status: "running",
            },
          },
        }),
        ev(seq++, {
          type: "trace.step",
          data: {
            step: {
              ...baseStep,
              id: `stp_act${a}0000` as TraceStep["id"],
              runId: activeId,
              index: 0,
            },
          },
        }),
      );
    }

    // 16 finished runs -> only the 12 most recent finished runs stay in state.steps.
    const finishedIds: Run["id"][] = [];
    for (let i = 1; i <= 16; i++) {
      const rId = `run_finish${String(i).padStart(3, "0")}` as Run["id"];
      finishedIds.push(rId);
      events.push(
        ev(seq++, {
          type: "run.started",
          data: { run: { ...fixtures.run, id: rId, status: "running" } },
        }),
        ev(seq++, {
          type: "trace.step",
          data: {
            step: {
              ...baseStep,
              id: `stp_fin${String(i).padStart(3, "0")}` as TraceStep["id"],
              runId: rId,
              index: 0,
            },
          },
        }),
        ev(seq++, {
          type: "run.finished",
          data: {
            run: {
              ...fixtures.run,
              id: rId,
              status: "succeeded",
              finishedAt: T0 + i * 1000,
            },
          },
        }),
      );
    }

    let state = apply(...events);
    expect(selectTrace(state, "run_active001")).toHaveLength(1);
    expect(selectTrace(state, "run_active002")).toHaveLength(1);
    for (const evicted of finishedIds.slice(0, 4)) {
      expect(selectTrace(state, evicted)).toHaveLength(0);
    }
    for (const kept of finishedIds.slice(4)) {
      expect(selectTrace(state, kept)).toHaveLength(1);
    }
    expect(
      Object.keys(state.steps).filter((id) => id.startsWith("run_finish")),
    ).toHaveLength(MAX_FINISHED_TRACE_RUNS);

    // 520 steps on one run -> capped at MAX_STEPS_PER_RUN (500), keeping newest 500.
    const bigRunId = "run_bigsteps01" as Run["id"];
    const stepEvents: Event[] = [
      ev(seq++, {
        type: "run.started",
        data: { run: { ...fixtures.run, id: bigRunId, status: "running" } },
      }),
    ];
    for (let idx = 0; idx < MAX_STEPS_PER_RUN + 20; idx++) {
      stepEvents.push(
        ev(seq++, {
          type: "trace.step",
          data: {
            step: {
              ...baseStep,
              id: `stp_big${String(idx).padStart(4, "0")}` as TraceStep["id"],
              runId: bigRunId,
              index: idx,
            },
          },
        }),
      );
    }
    state = applyEvents(state, stepEvents);
    const bigTrace = selectTrace(state, bigRunId);
    expect(bigTrace).toHaveLength(MAX_STEPS_PER_RUN);
    expect(bigTrace[0]?.index).toBe(20);
    expect(bigTrace.at(-1)?.index).toBe(MAX_STEPS_PER_RUN + 19);
    expect(toSnapshot(state).steps).toEqual([]);
  });
});

test("device update hydration preserves newer progress and deletion, and is never cached", () => {
  const store = createStore();
  const device = fixtures.deviceUpdate;
  store.setDeviceUpdates([device]);
  const before = store.getState().deviceUpdates;
  expect(before[ids.vm]).toEqual(device);
  store.applyEvents([
    ev(1, {
      type: "device.update",
      data: { device: { ...device, stage: "verifying" } },
    }),
  ]);
  store.setDeviceUpdates([device], before);
  expect(store.getState().deviceUpdates[ids.vm]?.stage).toBe("verifying");
  expect(before[ids.vm]?.stage).toBe("downloading");
  expect(toSnapshot(store.getState())).not.toHaveProperty("deviceUpdates");
  store.applyEvents([
    ev(2, { type: "device.deleted", data: { deviceId: ids.vm } }),
  ]);
  store.setDeviceUpdates([device], before);
  expect(store.getState().deviceUpdates).toEqual({});
});

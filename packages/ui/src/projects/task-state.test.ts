import { describe, expect, test } from "bun:test";
import {
  ConversationId,
  ProviderId,
  RunId,
  type Task,
  TaskId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import {
  compareScheduled,
  formatScheduledTime,
  isOverdueScheduled,
  isPendingScheduledTask,
  isQueuedTask,
  SCHEDULED_OVERDUE_GRACE_MS,
  taskBrainLabel,
  taskLaneLabel,
} from "./task-state.ts";

function makeScheduledTask(overrides: Partial<Task> = {}): Task {
  return {
    ...fixtures.task,
    id: TaskId.parse("tsk_0123456789abcdefghjkmnpq01"),
    conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpq01"),
    title: "Future audit",
    state: "working",
    scheduledAt: Date.UTC(2027, 0, 20, 9, 0),
    lastRunId: undefined,
    lastRunStatus: undefined,
    settledAt: undefined,
    checkinAt: undefined,
    ...overrides,
  };
}

describe("isPendingScheduledTask", () => {
  test("returns true for working tasks with scheduledAt and no run yet", () => {
    const task = makeScheduledTask();
    expect(isPendingScheduledTask(task)).toBe(true);
    expect(isPendingScheduledTask(task, undefined)).toBe(true);
  });

  test("returns true even when scheduledAt is in the past (awaiting scheduler tick)", () => {
    const task = makeScheduledTask({ scheduledAt: 1_000 });
    expect(isPendingScheduledTask(task)).toBe(true);
  });

  test("returns false when scheduledAt is undefined", () => {
    const task = makeScheduledTask({ scheduledAt: undefined });
    expect(isPendingScheduledTask(task)).toBe(false);
  });

  test("returns false when task is settled", () => {
    const task = makeScheduledTask({ state: "settled" });
    expect(isPendingScheduledTask(task)).toBe(false);
  });

  test("returns false when task has already run (lastRunId or lastRunStatus set)", () => {
    const withRunId = makeScheduledTask({
      lastRunId: RunId.parse("run_0123456789abcdefghjkmnpq01"),
    });
    const withStatus = makeScheduledTask({ lastRunStatus: "failed" });
    expect(isPendingScheduledTask(withRunId)).toBe(false);
    expect(isPendingScheduledTask(withStatus)).toBe(false);
  });

  test("returns false as soon as a live run status exists (run.started before task.updated)", () => {
    const task = makeScheduledTask();
    expect(isPendingScheduledTask(task, "queued")).toBe(false);
    expect(isPendingScheduledTask(task, "running")).toBe(false);
    expect(isPendingScheduledTask(task, "awaiting_approval")).toBe(false);
    expect(isPendingScheduledTask(task, "succeeded")).toBe(false);
    expect(isPendingScheduledTask(task, "failed")).toBe(false);
  });

  test("returns false for active check-in tasks", () => {
    const checkinTask: Task = {
      ...fixtures.taskWorking,
      scheduledAt: undefined,
      checkinAt: fixtures.taskWorking.updatedAt + 300_000,
    };
    expect(isPendingScheduledTask(checkinTask)).toBe(false);
  });

  test("returns false for queued tasks and detects queued state cleanly", () => {
    const queuedTask = makeScheduledTask({
      scheduledAt: undefined,
      queuedAt: Date.UTC(2026, 11, 20, 15, 0),
      queuePosition: 2,
      lane: "quick",
      lastRunStatus: "queued",
    });
    expect(isPendingScheduledTask(queuedTask)).toBe(false);
    expect(isQueuedTask(queuedTask)).toBe(true);
    expect(isQueuedTask(queuedTask, "running")).toBe(false);
    expect(taskLaneLabel("quick")).toBe("Quick");
    expect(taskLaneLabel("long")).toBe("Long");
    expect(taskLaneLabel("normal")).toBeUndefined();
  });
});

describe("compareScheduled", () => {
  test("sorts soonest scheduledAt first, then createdAt, then id", () => {
    const late = makeScheduledTask({
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpqa1"),
      scheduledAt: 3_000,
      createdAt: 100,
    });
    const soonB = makeScheduledTask({
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpqb2"),
      scheduledAt: 2_000,
      createdAt: 200,
    });
    const soonA = makeScheduledTask({
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpqa2"),
      scheduledAt: 2_000,
      createdAt: 200,
    });
    const soonEarlierCreated = makeScheduledTask({
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpqz1"),
      scheduledAt: 2_000,
      createdAt: 150,
    });

    const sorted = [late, soonB, soonA, soonEarlierCreated].sort(
      compareScheduled,
    );
    expect(sorted.map((t) => t.id)).toEqual([
      soonEarlierCreated.id,
      soonA.id,
      soonB.id,
      late.id,
    ]);
  });
});

describe("formatScheduledTime", () => {
  test("returns an unreadable time for NaN / invalid timestamps", () => {
    expect(formatScheduledTime(Number.NaN)).toBe("an unreadable time");
    expect(
      formatScheduledTime(Number.POSITIVE_INFINITY, {
        now: Date.now(),
        compact: true,
      }),
    ).toBe("an unreadable time");
  });

  test("returns Starting soon within the grace window and Overdue past the grace window in compact mode", () => {
    const now = new Date(2026, 5, 10, 12, 0).getTime();
    expect(isOverdueScheduled(now - 60_000, now)).toBe(false);
    expect(
      isOverdueScheduled(now - SCHEDULED_OVERDUE_GRACE_MS - 1_000, now),
    ).toBe(true);
    expect(formatScheduledTime(now, { now, compact: true })).toBe(
      "Starting soon",
    );
    expect(formatScheduledTime(now - 60_000, { now, compact: true })).toBe(
      "Starting soon",
    );
    const overdueTs = now - SCHEDULED_OVERDUE_GRACE_MS - 60_000;
    const overdueText = formatScheduledTime(overdueTs, { now, compact: true });
    expect(overdueText).toStartWith("Overdue · ");
    expect(overdueText).toContain("Jun");
  });

  test("omits year in compact mode for same-year future timestamps and includes year for different years", () => {
    const now = new Date(2026, 0, 10, 9, 0).getTime();
    const sameYear = new Date(2026, 4, 20, 14, 30).getTime();
    const nextYear = new Date(2027, 0, 20, 9, 0).getTime();

    const expectedSameYear = new Intl.DateTimeFormat("en-GB", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(sameYear));
    const expectedNextYear = new Intl.DateTimeFormat("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(nextYear));

    expect(formatScheduledTime(sameYear, { now, compact: true })).toBe(
      expectedSameYear,
    );
    expect(formatScheduledTime(nextYear, { now, compact: true })).toBe(
      expectedNextYear,
    );
  });

  test("keeps full format including year when compact is false or omitted", () => {
    const now = new Date(2026, 0, 10, 9, 0).getTime();
    const sameYear = new Date(2026, 4, 20, 14, 30).getTime();
    const pastDue = new Date(2026, 0, 9, 8, 15).getTime();

    expect(formatScheduledTime(sameYear)).toContain("2026");
    expect(formatScheduledTime(sameYear, { now, compact: false })).toContain(
      "2026",
    );
    // Non-compact always renders the actual date/time (suitable for title tooltips)
    expect(formatScheduledTime(pastDue, { now })).toContain("2026");
    expect(formatScheduledTime(pastDue, { now })).not.toBe("Starting soon");
  });
});

describe("taskBrainLabel", () => {
  test("formats harness and API overrides with model, effort, and provider source", () => {
    const provId = ProviderId.parse("prv_0123456789abcdefghjkmnpq01");
    expect(
      taskBrainLabel({
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-helium",
        reasoning: "low",
      }),
    ).toBe("gemini-4-helium:low · Antigravity");

    expect(
      taskBrainLabel(
        {
          kind: "api",
          providerId: provId,
          model: "deepseek/deepseek-r1",
          reasoning: "medium",
        },
        [{ id: provId, name: "OpenRouter" }],
      ),
    ).toBe("deepseek/deepseek-r1:medium · OpenRouter API");

    expect(
      taskBrainLabel({
        kind: "api",
        providerId: provId,
        model: "deepseek/deepseek-r1",
      }),
    ).toBe("deepseek/deepseek-r1");
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { ErrorCode, newId, type TraceStep } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/event-stream.ts";
import { checkPostMergeIntegration } from "./post-merge-guard.ts";
import { createProjectService } from "./service.ts";

let cleanup: (() => void) | undefined;

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

function makeToolPair(
  index: number,
  command: string,
  status: "ok" | "error" = "ok",
  exitCode = 0,
): TraceStep[] {
  const callId = newId("toolCall");
  const base = {
    userId: newId("user"),
    runId: newId("run"),
    conversationId: newId("conversation"),
    startedAt: 1000 + index * 10,
    endedAt: 1005 + index * 10,
  };
  return [
    {
      ...base,
      id: newId("traceStep"),
      index: index * 2,
      kind: "tool_call",
      callId,
      tool: "shell",
      args: { command },
      risk: "exec",
    },
    {
      ...base,
      id: newId("traceStep"),
      index: index * 2 + 1,
      kind: "tool_result",
      callId,
      status,
      exitCode,
      output: "ok",
      truncated: false,
      trust: "untrusted",
    },
  ];
}

describe("post-merge integration verification guard", () => {
  test("allows tasks with no git merge activity", () => {
    const steps = [...makeToolPair(0, "git status && ls -la")];
    expect(checkPostMergeIntegration(steps)).toEqual({ blocked: false });
  });

  test("blocks when git merge/cherry-pick/rebase ran without a subsequent passing integration check", () => {
    const mergeOnly = [...makeToolPair(0, "git merge feat/worker-1")];
    const res = checkPostMergeIntegration(mergeOnly);
    expect(res.blocked).toBe(true);
    expect(res.onlySyntaxCheck).toBeUndefined();
    expect(res.reason).toContain("Post-merge integration check required");

    // Failed test after merge does NOT satisfy the guard.
    const failedTest = [
      ...makeToolPair(0, "git merge feat/worker-1"),
      ...makeToolPair(1, "bun test", "error", 1),
    ];
    expect(checkPostMergeIntegration(failedTest).blocked).toBe(true);
  });

  test("explicitly rejects syntax-only `node --check` after merge because it misses ESM export mismatches", () => {
    const syntaxOnly = [
      ...makeToolPair(0, "git merge feat/slice-a && git merge feat/slice-b"),
      ...makeToolPair(1, "node --check src/server.js"),
    ];
    const res = checkPostMergeIntegration(syntaxOnly);
    expect(res.blocked).toBe(true);
    expect(res.onlySyntaxCheck).toBe(true);
    expect(res.reason).toContain("node --check");
  });

  test("passes when a real cross-slice test, typecheck, build, or ESM import check succeeds after merge", () => {
    expect(
      checkPostMergeIntegration([
        ...makeToolPair(0, "git merge feat/slice-a"),
        ...makeToolPair(1, "bun test"),
      ]),
    ).toEqual({ blocked: false });

    expect(
      checkPostMergeIntegration([
        ...makeToolPair(0, "git merge feat/slice-a && npm run typecheck"),
      ]),
    ).toEqual({ blocked: false });

    expect(
      checkPostMergeIntegration([
        ...makeToolPair(0, "git cherry-pick abc1234"),
        ...makeToolPair(1, "node -e \"import('./src/index.mjs')\""),
      ]),
    ).toEqual({ blocked: false });

    // A second merge AFTER a test inside one chained command MUST still be blocked!
    expect(
      checkPostMergeIntegration([
        ...makeToolPair(
          0,
          "git merge feat/slice-a && bun test && git merge feat/slice-b",
        ),
      ]).blocked,
    ).toBe(true);
  });

  test("ProjectService enforces post-merge guard on bot task_settle while allowing user cancel, not_completed, and verified settles", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice");
    const stream = createEventStream({ storage, logger: silentLogger });
    const nowMs = T0;
    const svc = createProjectService({
      db: storage.db,
      stream,
      bots: storage.bots,
      conversations: storage.conversations,
      messages: storage.messages,
      runs: storage.runs,
      runtimeSessions: storage.runtimeSessions,
      users: storage.users,
      isOwner: () => true,
      send: async (userId, params) => {
        const conversationId = params.conversationId ?? newId("conversation");
        const run = storage.runs.create(userId, {
          id: newId("run"),
          conversationId,
          botId: alice.bot.id,
          trigger: "task",
          status: "running",
          startedAt: nowMs,
        });
        return {
          conversationId,
          runId: run.id,
          messageId: newId("message"),
          done: Promise.resolve(run),
        };
      },
      stopConversation: () => 0,
      now: () => nowMs,
    });
    cleanup = () => {
      svc.close();
      storage.close();
    };

    const task = await svc.createTask(
      alice.user.id,
      { kind: "user" },
      {
        title: "Merge parallel worker slices",
        prompt: "Merge worker branches and verify",
        botId: alice.bot.id,
      },
    );
    const runId = task.lastRunId;
    if (!runId) throw new Error("missing runId");

    // Record a passing `git merge` followed ONLY by `node --check` in trace steps.
    const addStepPair = (idx: number, command: string) => {
      const callId = newId("toolCall");
      storage.traceSteps.put(alice.user.id, {
        id: newId("traceStep"),
        runId,
        conversationId: task.conversationId,
        index: idx * 2,
        kind: "tool_call",
        callId,
        tool: "shell",
        args: { command },
        risk: "exec",
        startedAt: nowMs + idx,
      });
      storage.traceSteps.put(alice.user.id, {
        id: newId("traceStep"),
        runId,
        conversationId: task.conversationId,
        index: idx * 2 + 1,
        kind: "tool_result",
        callId,
        status: "ok",
        exitCode: 0,
        output: "ok",
        truncated: false,
        trust: "untrusted",
        startedAt: nowMs + idx,
        endedAt: nowMs + idx + 1,
      });
    };

    addStepPair(0, "git merge worktree-slice-a");
    addStepPair(1, "node --check server.mjs");

    // Bot attempting to settle completed MUST be blocked!
    let caught: unknown;
    try {
      svc.updateTaskWithResult(
        alice.user.id,
        { kind: "bot", botId: alice.bot.id },
        { taskId: task.id, state: "settled" },
      );
    } catch (err) {
      caught = err;
    }
    expect((caught as { code?: number })?.code).toBe(ErrorCode.Conflict);
    expect(String((caught as Error)?.message)).toContain("node --check");

    // Bot marking outcome: "not_completed" is allowed (e.g. blocked by merge failure).
    const blocked = svc.updateTaskWithResult(
      alice.user.id,
      { kind: "bot", botId: alice.bot.id },
      { taskId: task.id, state: "settled", outcome: "not_completed" },
    );
    expect(blocked.task.state).toBe("settled");

    // Reopen, schedule a check-in, and confirm bot cancelTask is NEVER blocked by post-merge guard
    // and clears pending check-ins.
    svc.updateTaskWithResult(
      alice.user.id,
      { kind: "user" },
      { taskId: task.id, state: "working" },
    );
    svc.scheduleCheckin(
      alice.user.id,
      { kind: "bot", botId: alice.bot.id },
      { taskId: task.id, delayMs: 60_000, note: "Waiting on merge checks" },
    );
    const cancelled = svc.cancelTask(
      alice.user.id,
      { kind: "bot", botId: alice.bot.id },
      task.id,
    );
    expect(cancelled.task.state).toBe("settled");
    expect(cancelled.task.checkinAt).toBeUndefined();
    expect(cancelled.cancelledCheckins).toBe(1);

    // Reopen, run a real passing integration test (`bun test`), then bot settle succeeds!
    svc.updateTaskWithResult(
      alice.user.id,
      { kind: "user" },
      { taskId: task.id, state: "working" },
    );
    addStepPair(2, "bun test");
    const settled = svc.updateTaskWithResult(
      alice.user.id,
      { kind: "bot", botId: alice.bot.id },
      { taskId: task.id, state: "settled" },
    );
    expect(settled.task.state).toBe("settled");
  });
});

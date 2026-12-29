import { describe, expect, test } from "bun:test";
import type {
  Bot,
  ConversationId,
  DeviceId,
  RunId,
  TaskCheckinWatchState,
} from "@bokybot/protocol";
import {
  MAX_COORDINATOR_CHECKINS,
  MAX_TASK_CHECKINS,
  newId,
} from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { WATCH_NUDGE_FINAL, WATCH_NUDGE_FIRST } from "../agent/watchdog.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/event-stream.ts";
import { createProjectService } from "./service.ts";
import { createProjectTools } from "./tools.ts";
import {
  buildT3NudgeCommand,
  buildT3ShowCommand,
  detectStatusDirective,
  evaluateCommandWatchPoll,
  evaluateT3WatchPoll,
  evaluateTasksWatch,
  isReadOnlyWatchProbeCommand,
  MAX_WATCH_POLLS,
  parseT3ThreadShowOutput,
  stepWatchStallLadder,
  type WatchCommandOutput,
} from "./watch.ts";

const DEV_ID = "dev_0123456789abcdef01234567" as DeviceId;

function makeWatchHarness(options?: {
  onCommand?: (req: {
    deviceId: DeviceId;
    command: string;
    cwd?: string | undefined;
    risk: "read" | "write";
  }) => Promise<WatchCommandOutput>;
  allowedDevices?: "all" | DeviceId[];
}) {
  const storage = memoryStorage();
  let clock = T0;
  const now = () => clock;
  const owner = seedTenant(storage, "Owner", "owner");
  const user = owner.user;
  const bot =
    storage.bots.update(user.id, owner.bot.id, {
      tools: ["task_spawn", "task_checkin", "task_settle"],
      allowedDevices: options?.allowedDevices ?? "all",
    }) ?? owner.bot;
  const stream = createEventStream({ storage, logger: silentLogger });
  const sentPrompts: Array<{
    conversationId: ConversationId;
    text: string;
    tainted?: boolean | undefined;
    taintSources?: readonly string[] | undefined;
  }> = [];
  const commandsRun: Array<{
    deviceId: DeviceId;
    command: string;
    risk: "read" | "write";
  }> = [];

  const buildService = () =>
    createProjectService({
      db: storage.db,
      stream,
      bots: storage.bots,
      conversations: storage.conversations,
      messages: storage.messages,
      runs: storage.runs,
      runtimeSessions: storage.runtimeSessions,
      users: storage.users,
      isOwner: (uid) => uid === user.id,
      send: async (_uid, params, origin) => {
        const taskOrigin = origin && "task" in origin ? origin.task : undefined;
        const conversationId =
          params.conversationId ?? ("cnv_fallback" as ConversationId);
        sentPrompts.push({
          conversationId,
          text: params.text,
          tainted: taskOrigin?.tainted,
          taintSources: taskOrigin?.taintSources,
        });
        const runId = newId("run");
        const messageId = newId("message");
        return {
          conversationId,
          messageId,
          runId,
          done: Promise.resolve({
            id: runId,
            userId: user.id,
            conversationId,
            botId: bot.id,
            trigger: "task",
            status: "succeeded",
            tainted: taskOrigin?.tainted === true,
            taintSources: taskOrigin?.taintSources
              ? [...taskOrigin.taintSources]
              : [],
            startedAt: now(),
            finishedAt: now(),
            usage: { inputTokens: 0, outputTokens: 0 },
          }),
        };
      },
      stopConversation: () => 0,
      resolveWatchDevice: (_uid, b, ref) => {
        if (ref !== "devbox" && ref !== DEV_ID) {
          return {
            ok: false,
            code: "invalid_params",
            message: `Unknown device ${ref}`,
          };
        }
        if (b.allowedDevices !== "all" && !b.allowedDevices.includes(DEV_ID)) {
          return {
            ok: false,
            code: "forbidden",
            message: "Bot not allowed on device",
          };
        }
        return { ok: true, deviceId: DEV_ID };
      },
      runWatchCommand: async (req) => {
        commandsRun.push({
          deviceId: req.deviceId,
          command: req.command,
          risk: req.risk,
        });
        if (options?.onCommand) return options.onCommand(req);
        return { ok: true, output: "", exitCode: 0 };
      },
      now,
    });

  let service = buildService();
  return {
    storage,
    user,
    bot,
    get service() {
      return service;
    },
    /** Simulates a Hub restart with a fresh TaskService over the same SQLite database. */
    restartHub() {
      service.stop();
      service = buildService();
      return service;
    },
    sentPrompts,
    commandsRun,
    now,
    advance(ms: number) {
      clock += ms;
    },
  };
}

describe("deterministic check-in watch pure helpers", () => {
  test("builds injection-safe T3 show and static nudge commands and rejects malicious threadIds", () => {
    const show = buildT3ShowCommand(
      "mcp:4f493945-f5d0-41e2-8eff-5e91b487dafa",
      5,
    );
    expect(show).toContain(
      "t3 thread show --messages 5 --json 'mcp:4f493945-f5d0-41e2-8eff-5e91b487dafa'",
    );

    const nudge1 = buildT3NudgeCommand("mcp:abc-123", 1, 2);
    expect(nudge1).toContain(WATCH_NUDGE_FIRST);
    expect(nudge1).toContain("t3 thread send --json 'mcp:abc-123' -");

    const nudge2 = buildT3NudgeCommand("mcp:abc-123", 2, 2);
    expect(nudge2).toContain(WATCH_NUDGE_FINAL);

    for (const bad of [
      "abc; rm -rf /",
      "$(whoami)",
      "-flag",
      "thread with space",
      "a'b",
      "",
    ]) {
      expect(() => buildT3ShowCommand(bad)).toThrow();
      expect(() => buildT3NudgeCommand(bad, 1, 2)).toThrow();
    }
  });

  test("parses t3 thread show JSON while excluding user/nudge messages from assistant tail", () => {
    const parsed = parseT3ThreadShowOutput(
      JSON.stringify({
        thread: {
          threadId: "mcp:123",
          status: "running",
          activeRunId: "run:1",
          itemCount: 5,
          pendingRequestCount: 0,
        },
        messages: [
          { role: "user", text: WATCH_NUDGE_FIRST },
          { role: "assistant", text: "Working on step 2." },
        ],
        error: null,
      }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.snapshot.itemCount).toBe(5);
      expect(parsed.snapshot.assistantMessages).toEqual(["Working on step 2."]);
    }
  });

  test("detects machine-readable STATUS directives", () => {
    expect(detectStatusDirective("All done.\nSTATUS: DONE — verified")).toBe(
      "DONE",
    );
    expect(detectStatusDirective("STATUS: BLOCKED — missing token")).toBe(
      "BLOCKED",
    );
    expect(detectStatusDirective("STATUS: NEEDS_INPUT — pick branch")).toBe(
      "NEEDS_INPUT",
    );
    expect(detectStatusDirective("Still running")).toBeNull();
  });

  test("command watch prioritizes errorExitCodes and errorRegex over done conditions", () => {
    const state: TaskCheckinWatchState = {
      version: 1,
      spec: {
        kind: "command",
        deviceId: DEV_ID,
        command: "tail -n 20 /tmp/job.log",
        doneRegex: "DONE",
        errorRegex: "FATAL",
        doneExitCodes: [0],
        errorExitCodes: [1, 2],
      },
      pollIntervalMs: 60_000,
      startedAt: T0,
      maxWaitAt: T0 + 3_600_000,
      pollCount: 0,
      nudgesSent: 0,
      consecutiveProbeErrors: 0,
    };

    const errCode = evaluateCommandWatchPoll({
      state,
      output: "DONE",
      exitCode: 1,
      now: T0 + 60_000,
    });
    expect(errCode.action).toBe("wake");
    if (errCode.action === "wake") expect(errCode.reason).toBe("error");

    const errRe = evaluateCommandWatchPoll({
      state,
      output: "FATAL crash\nDONE",
      exitCode: 0,
      now: T0 + 60_000,
    });
    expect(errRe.action).toBe("wake");
    if (errRe.action === "wake") expect(errRe.reason).toBe("error_regex");
  });

  test("t3_thread anti-loop guard: own nudge incrementing itemCount by +1 does NOT reset stall counter", () => {
    let state: TaskCheckinWatchState = {
      version: 1,
      spec: {
        kind: "t3_thread",
        deviceId: DEV_ID,
        threadId: "mcp:worker-1",
        stallSeconds: 600,
        maxNudges: 2,
      },
      pollIntervalMs: 120_000,
      startedAt: T0,
      maxWaitAt: T0 + 3_600_000,
      pollCount: 0,
      nudgesSent: 0,
      consecutiveProbeErrors: 0,
    };

    const snap = (itemCount: number, assistantText = "Working...") => ({
      threadId: "mcp:worker-1",
      status: "running",
      activeRunId: "run:1",
      itemCount,
      pendingRequestCount: 0,
      waitingForInput: false,
      settled: false,
      archived: false,
      error: null,
      assistantMessages: [assistantText],
      latestAssistantText: assistantText,
    });

    // Poll 1: initial baseline at T0 + 2m
    const p1 = evaluateT3WatchPoll({
      state,
      snapshot: snap(4),
      now: T0 + 120_000,
    });
    expect(p1.action).toBe("rearm");
    if (p1.action === "rearm") state = p1.nextState;

    // Poll 2: 10 minutes later, unchanged -> sends static nudge #1 (0 owner tokens!)
    const p2 = evaluateT3WatchPoll({
      state,
      snapshot: snap(4),
      now: T0 + 120_000 + 600_000,
    });
    expect(p2.action).toBe("nudge");
    if (p2.action === "nudge") {
      expect(p2.attempt).toBe(1);
      state = p2.nextState;
    }

    // Poll 3: 5m after nudge #1, itemCount is 5 (ONLY +1 from our own queued user nudge!) -> sends nudge #2, does NOT reset!
    const p3 = evaluateT3WatchPoll({
      state,
      snapshot: snap(5),
      now: T0 + 120_000 + 600_000 + 300_000,
    });
    expect(p3.action).toBe("nudge");
    if (p3.action === "nudge") {
      expect(p3.attempt).toBe(2);
      state = p3.nextState;
    }

    // Poll 4: 5m after nudge #2, itemCount is 6 (ONLY +1 from nudge #2!) -> escalates to task owner!
    const p4 = evaluateT3WatchPoll({
      state,
      snapshot: snap(6),
      now: T0 + 120_000 + 600_000 + 600_000,
    });
    expect(p4.action).toBe("wake");
    if (p4.action === "wake") {
      expect(p4.reason).toBe("stall_nudges_exhausted");
    }
  });
});

describe("TaskService deterministic watch integration & restart persistence", () => {
  test("healthy running T3 thread polls silently at 0 owner tokens without burning checkinCount, then wakes on completion", async () => {
    let pollStep = 0;
    const h = makeWatchHarness({
      onCommand: async () => {
        pollStep++;
        if (pollStep < 3) {
          return {
            ok: true,
            exitCode: 0,
            output: JSON.stringify({
              thread: {
                threadId: "mcp:worker-healthy",
                status: "running",
                activeRunId: "run:1",
                itemCount: pollStep * 2,
                pendingRequestCount: 0,
              },
              messages: [{ role: "assistant", text: `Progress ${pollStep}` }],
              error: null,
            }),
          };
        }
        return {
          ok: true,
          exitCode: 0,
          output: JSON.stringify({
            thread: {
              threadId: "mcp:worker-healthy",
              status: "idle",
              activeRunId: null,
              itemCount: 8,
              pendingRequestCount: 0,
            },
            messages: [{ role: "assistant", text: "Finished tests." }],
            error: null,
          }),
        };
      },
    });

    const task = await h.service.createTask(
      h.user.id,
      { kind: "user" },
      { title: "Build feature", prompt: "Implement feature", botId: h.bot.id },
    );
    // Clear initial run prompt count and mark initial run completed so check-ins can fire.
    h.sentPrompts.length = 0;
    h.service.repo.update(h.user.id, {
      ...h.service.getTask(h.user.id, { kind: "user" }, task.id),
      lastRunStatus: "succeeded",
    });

    h.service.scheduleCheckin(
      h.user.id,
      { kind: "bot", botId: h.bot.id },
      {
        taskId: task.id,
        delayMs: 120_000,
        note: "Monitor worker-healthy",
        watch: {
          kind: "t3_thread",
          device: "devbox",
          threadId: "mcp:worker-healthy",
        },
      },
    );

    // Poll 1: running -> 0 owner wakeups, checkinCount stays 0!
    h.advance(120_000);
    h.service.tick();
    await Bun.sleep(20);
    expect(h.sentPrompts.length).toBe(0);
    let cur = h.service.getTask(h.user.id, { kind: "user" }, task.id);
    expect(cur.checkinCount ?? 0).toBe(0);
    expect(cur.checkinWatch?.pollCount).toBe(1);

    // Poll 2: still advancing -> still 0 owner wakeups!
    h.advance(120_000);
    h.service.tick();
    await Bun.sleep(20);
    expect(h.sentPrompts.length).toBe(0);
    cur = h.service.getTask(h.user.id, { kind: "user" }, task.id);
    expect(cur.checkinWatch?.pollCount).toBe(2);

    // Poll 3: worker finished (idle, activeRunId: null) -> wakes task owner once!
    h.advance(120_000);
    h.service.tick();
    await Bun.sleep(20);
    expect(h.sentPrompts.length).toBe(1);
    expect(h.sentPrompts[0]?.text).toContain("Watch triggered: completed");
    expect(h.sentPrompts[0]?.text).toContain("<<<WATCH-OUTPUT-");
    expect(h.sentPrompts[0]?.tainted).toBe(true);
    cur = h.service.getTask(h.user.id, { kind: "user" }, task.id);
    expect(cur.checkinWatch).toBeUndefined();
    expect(cur.checkinCount).toBe(1);
  });

  test("10-min unchanged tail sends static nudge, stays off owner model if nudge succeeds, and persists across Hub restarts", async () => {
    let phase: "stalled" | "recovered" = "stalled";
    let items = 3;
    const h = makeWatchHarness({
      onCommand: async (req) => {
        if (req.command.includes("t3 thread send")) {
          // Simulate nudge arriving and unsticking the worker!
          items += 1;
          phase = "recovered";
          return {
            ok: true,
            exitCode: 0,
            output: JSON.stringify({ delivery: "queued" }),
          };
        }
        return {
          ok: true,
          exitCode: 0,
          output: JSON.stringify({
            thread: {
              threadId: "mcp:worker-nudge",
              status: "running",
              activeRunId: "run:1",
              itemCount: phase === "recovered" ? items + 3 : items,
              pendingRequestCount: 0,
            },
            messages: [
              {
                role: "assistant",
                text:
                  phase === "recovered"
                    ? "Resumed and running tests now."
                    : "Thinking...",
              },
            ],
            error: null,
          }),
        };
      },
    });

    const task = await h.service.createTask(
      h.user.id,
      { kind: "user" },
      { title: "Long task", prompt: "Run work", botId: h.bot.id },
    );
    h.sentPrompts.length = 0;
    h.service.repo.update(h.user.id, {
      ...h.service.getTask(h.user.id, { kind: "user" }, task.id),
      lastRunStatus: "succeeded",
    });

    h.service.scheduleCheckin(
      h.user.id,
      { kind: "bot", botId: h.bot.id },
      {
        taskId: task.id,
        delayMs: 120_000,
        watch: {
          kind: "t3_thread",
          device: "devbox",
          threadId: "mcp:worker-nudge",
          stallSeconds: 600,
          maxNudges: 2,
        },
      },
    );

    // Poll 1: baseline at +2m.
    h.advance(120_000);
    h.service.tick();
    await Bun.sleep(20);
    expect(h.sentPrompts.length).toBe(0);

    // Simulate Hub restart mid-watch!
    h.restartHub();

    // Advance 10 minutes -> triggers static nudge #1 on restarted Hub without waking owner model!
    h.advance(600_000);
    h.service.tick();
    await Bun.sleep(20);
    expect(h.sentPrompts.length).toBe(0);
    expect(
      h.commandsRun.some(
        (c) =>
          c.command.includes("t3 thread send") &&
          c.command.includes(WATCH_NUDGE_FIRST),
      ),
    ).toBe(true);
    let cur = h.service.getTask(h.user.id, { kind: "user" }, task.id);
    expect(cur.checkinWatch?.nudgesSent).toBe(1);

    // Restart Hub again! Verify next poll sees recovery, resets nudgesSent -> 0, and NEVER wakes owner model!
    h.restartHub();
    h.advance(120_000);
    h.service.tick();
    await Bun.sleep(20);
    expect(h.sentPrompts.length).toBe(0);
    cur = h.service.getTask(h.user.id, { kind: "user" }, task.id);
    expect(cur.checkinWatch?.nudgesSent).toBe(0);
  });

  test("rejects unsafe ReDoS regexes, destructive probe commands, and unauthorized devices", async () => {
    const h = makeWatchHarness({ allowedDevices: [] });
    const task = await h.service.createTask(
      h.user.id,
      { kind: "user" },
      { title: "Sec check", prompt: "Verify", botId: h.bot.id },
    );

    expect(() =>
      h.service.scheduleCheckin(
        h.user.id,
        { kind: "bot", botId: h.bot.id },
        {
          taskId: task.id,
          watch: {
            kind: "command",
            device: "devbox",
            command: "tail -n 20 /tmp/a.log",
            doneRegex: "(a+)+$",
          },
        },
      ),
    ).toThrow(/Nested quantifiers/i);

    expect(() =>
      h.service.scheduleCheckin(
        h.user.id,
        { kind: "bot", botId: h.bot.id },
        {
          taskId: task.id,
          watch: {
            kind: "command",
            device: "devbox",
            command: "rm -rf /tmp/foo",
          },
        },
      ),
    ).toThrow(/destructive/i);

    expect(() =>
      h.service.scheduleCheckin(
        h.user.id,
        { kind: "bot", botId: h.bot.id },
        {
          taskId: task.id,
          watch: {
            kind: "t3_thread",
            device: "devbox",
            threadId: "mcp:ok-1",
          },
        },
      ),
    ).toThrow(/not allowed/i);
  });

  test("approvalFor gates write/exec watch commands, shell nudges, and paranoid devices while keeping read-only checks smooth", () => {
    const h = makeWatchHarness();
    const tools = createProjectTools({
      service: h.service,
      isOwner: (uid) => uid === h.user.id,
      isFeatureEnabled: () => true,
      watchDeviceApprovalMode: (_uid, _b, ref) =>
        ref === "paranoid-box" ? "paranoid" : "auto",
    });
    const checkin = tools.find((t) => t.def.spec.name === "task_checkin");
    expect(checkin?.approvalFor).toBeDefined();
    const ctx = {
      userId: h.user.id,
      bot: h.bot as Bot,
      runId: "run_1" as RunId,
      conversationId: "cnv_1" as ConversationId,
      unattended: false,
      tainted: false,
    };

    // Plain timer check-in -> no forced approval.
    expect(checkin?.approvalFor?.({ delaySeconds: 120 }, ctx)).toBeNull();
    // Read-only command watch on auto device -> no forced approval.
    expect(
      checkin?.approvalFor?.(
        {
          watch: {
            kind: "command",
            device: "devbox",
            command: "git status -sb",
          },
        },
        ctx,
      ),
    ).toBeNull();
    // Subshell/redirection smuggling inside a seemingly read-only command -> alwaysAsk!
    expect(
      checkin?.approvalFor?.(
        {
          watch: {
            kind: "command",
            device: "devbox",
            command: "cat $(whoami)",
          },
        },
        ctx,
      ),
    ).toMatchObject({ alwaysAsk: true });
    expect(
      checkin?.approvalFor?.(
        {
          watch: {
            kind: "command",
            device: "devbox",
            command: "tail -n 20 /tmp/a.log > /tmp/b.log",
          },
        },
        ctx,
      ),
    ).toMatchObject({ alwaysAsk: true });
    // Write/exec command watch -> alwaysAsk!
    const writeWatch = checkin?.approvalFor?.(
      {
        watch: {
          kind: "command",
          device: "devbox",
          command: "touch /tmp/foo",
        },
      },
      ctx,
    );
    expect(writeWatch).toMatchObject({ alwaysAsk: true });
    // Read-only command watch WITH shell nudge command -> alwaysAsk!
    const shellNudge = checkin?.approvalFor?.(
      {
        watch: {
          kind: "command",
          device: "devbox",
          command: "git status -sb",
          nudge: { kind: "command", command: "kill -HUP 123" },
        },
      },
      ctx,
    );
    expect(shellNudge).toMatchObject({ alwaysAsk: true });
    // Any watch on a paranoid-mode device -> alwaysAsk!
    const paranoidWatch = checkin?.approvalFor?.(
      {
        watch: {
          kind: "t3_thread",
          device: "paranoid-box",
          threadId: "mcp:abc",
        },
      },
      ctx,
    );
    expect(paranoidWatch).toMatchObject({ alwaysAsk: true });

    // Any watch from a tainted run -> alwaysAsk!
    const taintedWatch = checkin?.approvalFor?.(
      {
        watch: {
          kind: "t3_thread",
          device: "devbox",
          threadId: "mcp:abc",
        },
      },
      { ...ctx, tainted: true },
    );
    expect(taintedWatch).toMatchObject({ alwaysAsk: true });

    // Dual-review probe allowlist hardening: rejects flag-confusion, follow hangs, secret paths, and write escapes.
    for (const safe of [
      "git status -sb",
      "git -C /tmp/repo log -n 3 --oneline",
      "systemctl --user is-active bokybot-hub",
      "podman ps",
      "tail -n 40 /tmp/build.log",
      "t3 thread show --messages 5 --json mcp:abc",
    ]) {
      expect(isReadOnlyWatchProbeCommand(safe)).toBe(true);
    }
    for (const unsafe of [
      "git --namespace status push origin HEAD",
      "git log --output=/tmp/pwn",
      "git diff --ext-diff",
      "rg --pre=sh . /tmp/dir",
      "docker --config ps run alpine sh",
      "systemctl -p status stop sshd",
      "journalctl --vacuum-time=1s",
      "tail -f /tmp/build.log",
      "cat ~/.netrc",
      "tail -n 5 /proc/self/environ",
      "ls ~/.ssh/*",
    ]) {
      expect(isReadOnlyWatchProbeCommand(unsafe)).toBe(false);
    }
  });

  test("hard maxWaitSeconds deadline wakes owner even while command output is still changing", async () => {
    let tick = 0;
    const h = makeWatchHarness({
      onCommand: async () => ({
        ok: true,
        exitCode: 0,
        output: `line ${++tick}`,
      }),
    });
    const task = await h.service.createTask(
      h.user.id,
      { kind: "user" },
      { title: "Bounded wait", prompt: "Wait", botId: h.bot.id },
    );
    h.sentPrompts.length = 0;
    h.service.repo.update(h.user.id, {
      ...h.service.getTask(h.user.id, { kind: "user" }, task.id),
      lastRunStatus: "succeeded",
    });

    h.service.scheduleCheckin(
      h.user.id,
      { kind: "bot", botId: h.bot.id },
      {
        taskId: task.id,
        delayMs: 60_000,
        watch: {
          kind: "command",
          device: "devbox",
          command: "tail -n 5 /tmp/x.log",
          maxWaitSeconds: 120,
        },
      },
    );

    h.advance(60_000);
    h.service.tick();
    await Bun.sleep(20);
    expect(h.sentPrompts.length).toBe(0);

    // Hit hard 120s deadline -> wakes task owner!
    h.advance(60_000);
    h.service.tick();
    await Bun.sleep(20);
    expect(h.sentPrompts.length).toBe(1);
    expect(h.sentPrompts[0]?.text).toContain(
      "Watch triggered: max_wait_expired",
    );
    expect(h.sentPrompts[0]?.text).toContain(
      `[Check-in 1/${MAX_COORDINATOR_CHECKINS}`,
    );
  });

  test("event-driven kind:tasks watch wakes immediately on all_settled, any_settled, child_failed, child_needs_approval, and already-settled children at 0 polling tokens", async () => {
    let commandCalls = 0;
    const h = makeWatchHarness({
      onCommand: async () => {
        commandCalls++;
        return { ok: true, output: "", exitCode: 0 };
      },
    });
    const u = h.user.id;
    const actor = { kind: "bot" as const, botId: h.bot.id };

    const parent = await h.service.createTask(
      u,
      { kind: "user" },
      { title: "Coordinator", prompt: "Coordinate workers", botId: h.bot.id },
    );
    const c1 = await h.service.createTask(u, actor, {
      title: "Worker 1",
      prompt: "Slice 1",
      botId: h.bot.id,
      sourceConversationId: parent.conversationId,
    });
    const c2 = await h.service.createTask(u, actor, {
      title: "Worker 2",
      prompt: "Slice 2",
      botId: h.bot.id,
      sourceConversationId: parent.conversationId,
    });

    // Mark parent's initial run succeeded (still working while waiting on children).
    const markParentIdle = (runId: RunId) => {
      h.service.onRunEvent({
        type: "run.finished",
        data: {
          run: {
            id: runId,
            userId: u,
            conversationId: parent.conversationId,
            botId: h.bot.id,
            trigger: "task",
            status: "succeeded",
            tainted: false,
            taintSources: [],
            startedAt: h.now(),
            finishedAt: h.now(),
          },
        },
      });
    };
    h.service.scheduleCheckin(u, actor, {
      taskId: parent.id,
      delayMs: 300_000,
      note: "Wait for both workers",
      watch: { kind: "tasks", taskIds: [c1.id, c2.id], mode: "all_settled" },
    });
    const parentRunId1 = parent.lastRunId;
    if (!parentRunId1) throw new Error("missing parentRunId1");
    markParentIdle(parentRunId1);
    h.sentPrompts.length = 0;

    // Self-watch is rejected.
    expect(() =>
      h.service.scheduleCheckin(u, actor, {
        taskId: parent.id,
        watch: { kind: "tasks", taskIds: [parent.id] },
      }),
    ).toThrow(/cannot watch itself/i);

    // Settling only c1 keeps parent asleep (0 prompts, 0 shell probes).
    h.service.updateTask(u, actor, { taskId: c1.id, state: "settled" });
    await Bun.sleep(15);
    expect(h.sentPrompts).toEqual([]);
    expect(commandCalls).toBe(0);

    // Settling c2 wakes coordinator IMMEDIATELY via Hub event without needing tick()!
    h.service.updateTask(u, actor, { taskId: c2.id, state: "settled" });
    await Bun.sleep(20);
    expect(h.sentPrompts).toHaveLength(1);
    expect(h.sentPrompts[0]?.text).toContain(
      "Watch triggered: tasks_all_settled",
    );
    expect(h.sentPrompts[0]?.text).toContain(
      "event-driven wake: 0 polling tokens",
    );
    expect(commandCalls).toBe(0);

    // Immediate wakeup when a child needs approval (via onTaskStateHint)!
    const c3 = await h.service.createTask(u, actor, {
      title: "Worker 3",
      prompt: "Slice 3",
      botId: h.bot.id,
      sourceConversationId: parent.conversationId,
    });
    const parentRunId2 = h.service.getTask(u, actor, parent.id).lastRunId;
    if (!parentRunId2) throw new Error("missing parentRunId2");
    h.service.scheduleCheckin(u, actor, {
      taskId: parent.id,
      note: "Watch worker 3",
      watch: { kind: "tasks", taskIds: [c3.id], mode: "all_settled" },
    });
    markParentIdle(parentRunId2);
    h.sentPrompts.length = 0;

    const c3RunId = c3.lastRunId;
    if (!c3RunId) throw new Error("missing c3 runId");
    h.storage.runs.create(u, {
      id: c3RunId,
      conversationId: c3.conversationId,
      botId: h.bot.id,
      trigger: "task",
      status: "awaiting_approval",
      startedAt: h.now(),
    });
    const approval = h.storage.approvals.create(u, {
      id: newId("approval"),
      runId: c3RunId,
      conversationId: c3.conversationId,
      callId: newId("toolCall"),
      tool: "shell",
      args: { command: "rm -rf /tmp/x" },
      argsHash: `sha256:${"0".repeat(64)}`,
      risk: "destructive",
      reason: "policy",
      summary: "Remove temp dir",
      status: "pending",
      createdAt: h.now(),
      expiresAt: h.now() + 60_000,
    });
    h.service.onTaskStateHint({
      type: "approval.requested",
      data: { approval },
    });
    await Bun.sleep(20);
    expect(h.sentPrompts).toHaveLength(1);
    expect(h.sentPrompts[0]?.text).toContain(
      "Watch triggered: child_needs_approval",
    );

    // Lost-wakeup prevention: watching an already-settled child wakes on next microtask.
    const parentRunId3 = h.service.getTask(u, actor, parent.id).lastRunId;
    if (!parentRunId3) throw new Error("missing parent runId3");
    h.service.scheduleCheckin(u, actor, {
      taskId: parent.id,
      watch: { kind: "tasks", taskIds: [c1.id], mode: "all_settled" },
    });
    markParentIdle(parentRunId3);
    h.sentPrompts.length = 0;
    // Re-arming after idle wakes immediately on microtask because c1 is already settled.
    h.service.scheduleCheckin(u, actor, {
      taskId: parent.id,
      watch: { kind: "tasks", taskIds: [c1.id], mode: "all_settled" },
    });
    await Bun.sleep(25);
    expect(h.sentPrompts).toHaveLength(1);
    expect(h.sentPrompts[0]?.text).toContain(
      "Watch triggered: tasks_all_settled",
    );
  });

  test("coordinator check-in ceiling allows >12 supervised wakes up to MAX_COORDINATOR_CHECKINS (40) while plain workers cap at 12", async () => {
    const h = makeWatchHarness();
    const u = h.user.id;
    const actor = { kind: "bot" as const, botId: h.bot.id };

    const worker = await h.service.createTask(
      u,
      { kind: "user" },
      { title: "Worker", prompt: "Do work", botId: h.bot.id },
    );
    // Simulate 12 plain check-ins on a non-coordinator worker -> 13th plain timer check-in fails.
    h.storage.db
      .query("UPDATE tasks SET checkin_count = ? WHERE id = ?")
      .run(MAX_TASK_CHECKINS, worker.id);
    expect(() =>
      h.service.scheduleCheckin(u, actor, {
        taskId: worker.id,
        delayMs: 60_000,
        note: "Poll again",
      }),
    ).toThrow(/Maximum automatic check-ins reached/i);

    // Coordinator task (has child task) CAN schedule past 12 up to MAX_COORDINATOR_CHECKINS (40), then caps at 40!
    const coord = await h.service.createTask(
      u,
      { kind: "user" },
      { title: "Coordinator", prompt: "Supervise", botId: h.bot.id },
    );
    const child = await h.service.createTask(u, actor, {
      title: "Child",
      prompt: "Subtask",
      botId: h.bot.id,
      sourceConversationId: coord.conversationId,
    });
    h.storage.db
      .query("UPDATE tasks SET checkin_count = ? WHERE id = ?")
      .run(MAX_TASK_CHECKINS, coord.id);
    const scheduled = h.service.scheduleCheckin(u, actor, {
      taskId: coord.id,
      note: "Supervise child",
      watch: { kind: "tasks", taskIds: [child.id] },
    });
    expect(scheduled.checkinWatch?.spec.kind).toBe("tasks");

    // At MAX_COORDINATOR_CHECKINS (40), runaway safety stops further check-ins.
    h.storage.db
      .query("UPDATE tasks SET checkin_count = ? WHERE id = ?")
      .run(MAX_COORDINATOR_CHECKINS, coord.id);
    expect(() =>
      h.service.scheduleCheckin(u, actor, {
        taskId: coord.id,
        watch: { kind: "tasks", taskIds: [child.id] },
      }),
    ).toThrow(/Maximum automatic check-ins reached/i);
  });

  test("evaluateTasksWatch pure logic handles child_failed, child_stalled, any_settled, and max_wait_expired", () => {
    const id1 = newId("task");
    const id2 = newId("task");
    const state: TaskCheckinWatchState = {
      version: 1,
      spec: {
        kind: "tasks",
        taskIds: [id1, id2],
        mode: "all_settled",
      },
      pollIntervalMs: 300_000,
      startedAt: 1_000,
      maxWaitAt: 10_000,
      pollCount: 0,
      nudgesSent: 0,
      consecutiveProbeErrors: 0,
    };

    expect(
      evaluateTasksWatch({
        state,
        now: 5_000,
        children: [
          {
            id: id1,
            title: "A",
            exists: true,
            state: "working",
            lastRunStatus: "running",
          },
          {
            id: id2,
            title: "B",
            exists: true,
            state: "settled",
            outcome: "not_completed",
          },
        ],
      }),
    ).toMatchObject({ action: "wake", reason: "child_failed" });

    expect(
      evaluateTasksWatch({
        state,
        now: 5_000,
        children: [
          {
            id: id1,
            title: "A",
            exists: true,
            state: "working",
            liveState: "stalled",
          },
          {
            id: id2,
            title: "B",
            exists: true,
            state: "working",
            lastRunStatus: "running",
          },
        ],
      }),
    ).toMatchObject({ action: "wake", reason: "child_stalled" });

    expect(
      evaluateTasksWatch({
        state: {
          ...state,
          spec: { kind: "tasks", taskIds: [id1, id2], mode: "any_settled" },
        },
        now: 5_000,
        children: [
          {
            id: id1,
            title: "A",
            exists: true,
            state: "settled",
            outcome: "completed",
          },
          {
            id: id2,
            title: "B",
            exists: true,
            state: "working",
            lastRunStatus: "running",
          },
        ],
      }),
    ).toMatchObject({ action: "wake", reason: "tasks_any_settled" });

    expect(
      evaluateTasksWatch({
        state,
        now: 10_000,
        children: [
          {
            id: id1,
            title: "A",
            exists: true,
            state: "working",
            lastRunStatus: "running",
          },
          {
            id: id2,
            title: "B",
            exists: true,
            state: "working",
            lastRunStatus: "running",
          },
        ],
      }),
    ).toMatchObject({ action: "wake", reason: "max_wait_expired" });

    // Security invariant (INV-10): tainted child or child detail propagates taintedOutput: true.
    expect(
      evaluateTasksWatch({
        state,
        now: 5_000,
        children: [
          {
            id: id1,
            title: "A",
            exists: true,
            state: "settled",
            outcome: "completed",
            tainted: true,
          },
          {
            id: id2,
            title: "B",
            exists: true,
            state: "settled",
            outcome: "completed",
          },
        ],
      }),
    ).toMatchObject({
      action: "wake",
      reason: "tasks_all_settled",
      taintedOutput: true,
    });
  });

  test("evaluateT3WatchPoll and evaluateCommandWatchPoll enforce hard maxWaitAt and MAX_WATCH_POLLS deadlines after terminal checks", () => {
    const t3State: TaskCheckinWatchState = {
      version: 1,
      spec: {
        kind: "t3_thread",
        deviceId: DEV_ID,
        threadId: "mcp:deadline-1",
        stallSeconds: 600,
        maxNudges: 2,
      },
      pollIntervalMs: 60_000,
      startedAt: T0,
      maxWaitAt: T0 + 300_000,
      pollCount: 1,
      nudgesSent: 0,
      totalNudgesSent: 0,
      consecutiveProbeErrors: 0,
    };
    const runningSnap = {
      threadId: "mcp:deadline-1",
      status: "running",
      activeRunId: "run:1",
      itemCount: 5,
      pendingRequestCount: 0,
      waitingForInput: false,
      settled: false,
      archived: false,
      error: null,
      assistantMessages: ["Still working"],
      latestAssistantText: "Still working",
    };

    // T3: wakes at now >= maxWaitAt instead of re-arming.
    expect(
      evaluateT3WatchPoll({
        state: t3State,
        snapshot: runningSnap,
        now: T0 + 300_000,
      }),
    ).toMatchObject({ action: "wake", reason: "max_wait_expired" });

    // T3: wakes at pollCount + 1 >= MAX_WATCH_POLLS even before maxWaitAt.
    expect(
      evaluateT3WatchPoll({
        state: { ...t3State, pollCount: MAX_WATCH_POLLS - 1 },
        snapshot: runningSnap,
        now: T0 + 60_000,
      }),
    ).toMatchObject({ action: "wake", reason: "max_wait_expired" });

    // T3: terminal/error checks still take priority over maxWaitAt deadline!
    expect(
      evaluateT3WatchPoll({
        state: t3State,
        snapshot: { ...runningSnap, status: "idle", activeRunId: null },
        now: T0 + 300_000,
      }),
    ).toMatchObject({ action: "wake", reason: "completed" });

    const cmdState: TaskCheckinWatchState = {
      version: 1,
      spec: {
        kind: "command",
        deviceId: DEV_ID,
        command: "tail -n 20 /tmp/job.log",
        doneRegex: "DONE",
        errorRegex: "FATAL",
      },
      pollIntervalMs: 60_000,
      startedAt: T0,
      maxWaitAt: T0 + 300_000,
      pollCount: 1,
      nudgesSent: 0,
      totalNudgesSent: 0,
      consecutiveProbeErrors: 0,
    };

    // Command: wakes at now >= maxWaitAt instead of re-arming.
    expect(
      evaluateCommandWatchPoll({
        state: cmdState,
        output: "still building...",
        exitCode: 0,
        now: T0 + 300_000,
      }),
    ).toMatchObject({ action: "wake", reason: "max_wait_expired" });

    // Command: wakes at pollCount + 1 >= MAX_WATCH_POLLS even before maxWaitAt.
    expect(
      evaluateCommandWatchPoll({
        state: { ...cmdState, pollCount: MAX_WATCH_POLLS - 1 },
        output: "still building...",
        exitCode: 0,
        now: T0 + 60_000,
      }),
    ).toMatchObject({ action: "wake", reason: "max_wait_expired" });

    // Command: terminal errorRegex still takes priority over maxWaitAt deadline!
    expect(
      evaluateCommandWatchPoll({
        state: cmdState,
        output: "FATAL boom",
        exitCode: 0,
        now: T0 + 300_000,
      }),
    ).toMatchObject({ action: "wake", reason: "error_regex" });
  });

  test("legacy T3 watch (totalNudgesSent undefined, nudgesSent: 2) preserves cumulative nudge count across recovery and hits cumulative cap", () => {
    const snap = (itemCount: number, assistantText: string) => ({
      threadId: "mcp:legacy-cap",
      status: "running",
      activeRunId: "run:1",
      itemCount,
      pendingRequestCount: 0,
      waitingForInput: false,
      settled: false,
      archived: false,
      error: null,
      assistantMessages: [assistantText],
      latestAssistantText: assistantText,
    });

    // Legacy state with maxNudges: 1 -> maxCumulativeNudges = Math.max(1 * 2, 2) = 2,
    // totalNudgesSent omitted (undefined), nudgesSent = 2!
    const legacyState: TaskCheckinWatchState = {
      version: 1,
      spec: {
        kind: "t3_thread",
        deviceId: DEV_ID,
        threadId: "mcp:legacy-cap",
        stallSeconds: 600,
        maxNudges: 1,
      },
      pollIntervalMs: 60_000,
      startedAt: T0,
      maxWaitAt: T0 + 3_600_000,
      pollCount: 5,
      nudgesSent: 2,
      preNudgeItemCount: 4,
      preNudgeAssistantHash: "old-hash",
      lastNudgeAt: T0 + 300_000,
      tailUnchangedSince: T0 + 60_000,
      consecutiveProbeErrors: 0,
    };

    // Worker recovers (new assistant text + itemCount >= preNudgeItemCount + 2):
    // nudgesSent resets to 0, but totalNudgesSent MUST be preserved as 2!
    const recovered = evaluateT3WatchPoll({
      state: legacyState,
      snapshot: snap(7, "Resumed work"),
      now: T0 + 400_000,
    });
    expect(recovered.action).toBe("rearm");
    if (recovered.action !== "rearm") return;
    expect(recovered.nextState.nudgesSent).toBe(0);
    expect(recovered.nextState.totalNudgesSent).toBe(2);

    // Worker stalls again for 10m -> MUST wake with stall_nudges_exhausted (cumulative cap 2 already reached)!
    const stalledAgain = evaluateT3WatchPoll({
      state: recovered.nextState,
      snapshot: snap(7, "Resumed work"),
      now: T0 + 400_000 + 600_000,
    });
    expect(stalledAgain).toMatchObject({
      action: "wake",
      reason: "stall_nudges_exhausted",
    });
  });

  test("stepWatchStallLadder enforces stall window, cooldown, streak cap, and cumulative cap", () => {
    const baseState: TaskCheckinWatchState = {
      version: 1,
      spec: {
        kind: "command",
        deviceId: DEV_ID,
        command: "tail -n 20 /tmp/job.log",
        stallSeconds: 600,
        maxNudges: 2,
        nudge: { kind: "t3_thread", threadId: "mcp:ladder-1" },
      },
      pollIntervalMs: 60_000,
      startedAt: T0,
      maxWaitAt: T0 + 3_600_000,
      pollCount: 1,
      tailUnchangedSince: T0,
      nudgesSent: 0,
      totalNudgesSent: 0,
      consecutiveProbeErrors: 0,
    };
    const baseNext = (s: TaskCheckinWatchState, now: number) => ({
      ...s,
      pollCount: s.pollCount + 1,
      lastPollAt: now,
    });
    const target = { kind: "t3_thread" as const, threadId: "mcp:ladder-1" };

    // 1. Before stall window -> rearm.
    const beforeStall = stepWatchStallLadder({
      state: baseState,
      baseNext: baseNext(baseState, T0 + 300_000),
      now: T0 + 300_000,
      stallMs: 600_000,
      nudgeCooldownMs: 300_000,
      maxNudges: 2,
      maxCumulativeNudges: 4,
      totalNudgesSent: 0,
      target,
      subject: "Watched command",
      snippet: "tail",
    });
    expect(beforeStall.action).toBe("rearm");

    // 2. At stall window -> nudge 1/2.
    const nudge1 = stepWatchStallLadder({
      state: baseState,
      baseNext: baseNext(baseState, T0 + 600_000),
      now: T0 + 600_000,
      stallMs: 600_000,
      nudgeCooldownMs: 300_000,
      maxNudges: 2,
      maxCumulativeNudges: 4,
      totalNudgesSent: 0,
      target,
      subject: "Watched command",
      snippet: "tail",
    });
    expect(nudge1).toMatchObject({ action: "nudge", attempt: 1, maxNudges: 2 });
    if (nudge1.action !== "nudge") return;

    // 3. Inside cooldown after nudge 1 -> rearm waiting for response.
    const cooldownWait = stepWatchStallLadder({
      state: nudge1.nextState,
      baseNext: baseNext(nudge1.nextState, T0 + 720_000),
      now: T0 + 720_000,
      stallMs: 600_000,
      nudgeCooldownMs: 300_000,
      maxNudges: 2,
      maxCumulativeNudges: 4,
      totalNudgesSent: 1,
      target,
      subject: "Watched command",
      snippet: "tail",
    });
    expect(cooldownWait.action).toBe("rearm");

    // 4. Past cooldown -> nudge 2/2.
    const nudge2 = stepWatchStallLadder({
      state: nudge1.nextState,
      baseNext: baseNext(nudge1.nextState, T0 + 900_000),
      now: T0 + 900_000,
      stallMs: 600_000,
      nudgeCooldownMs: 300_000,
      maxNudges: 2,
      maxCumulativeNudges: 4,
      totalNudgesSent: 1,
      target,
      subject: "Watched command",
      snippet: "tail",
    });
    expect(nudge2).toMatchObject({ action: "nudge", attempt: 2, maxNudges: 2 });
    if (nudge2.action !== "nudge") return;

    // 5. Inside cooldown after final nudge 2/2 -> rearm (give worker time to respond!).
    const cooldownAfterFinal = stepWatchStallLadder({
      state: nudge2.nextState,
      baseNext: baseNext(nudge2.nextState, T0 + 1_020_000),
      now: T0 + 1_020_000,
      stallMs: 600_000,
      nudgeCooldownMs: 300_000,
      maxNudges: 2,
      maxCumulativeNudges: 4,
      totalNudgesSent: 2,
      target,
      subject: "Watched command",
      snippet: "tail",
    });
    expect(cooldownAfterFinal.action).toBe("rearm");

    // 6. Past cooldown with streak cap reached -> wake stall_nudges_exhausted.
    const exhausted = stepWatchStallLadder({
      state: nudge2.nextState,
      baseNext: baseNext(nudge2.nextState, T0 + 1_200_000),
      now: T0 + 1_200_000,
      stallMs: 600_000,
      nudgeCooldownMs: 300_000,
      maxNudges: 2,
      maxCumulativeNudges: 4,
      totalNudgesSent: 2,
      target,
      subject: "Watched command",
      snippet: "tail",
    });
    expect(exhausted).toMatchObject({
      action: "wake",
      reason: "stall_nudges_exhausted",
    });

    // 7. Cumulative cap reached after prior recovery (nudgesSent = 0, totalNudgesSent = 4) -> wake immediately after stall window.
    const cumulativeHit = stepWatchStallLadder({
      state: { ...baseState, nudgesSent: 0, totalNudgesSent: 4 },
      baseNext: baseNext(baseState, T0 + 600_000),
      now: T0 + 600_000,
      stallMs: 600_000,
      nudgeCooldownMs: 300_000,
      maxNudges: 2,
      maxCumulativeNudges: 4,
      totalNudgesSent: 4,
      target,
      subject: "Watched command",
      snippet: "tail",
    });
    expect(cumulativeHit).toMatchObject({
      action: "wake",
      reason: "stall_nudges_exhausted",
    });
  });
});

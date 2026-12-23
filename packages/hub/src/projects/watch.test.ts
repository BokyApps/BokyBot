import { describe, expect, test } from "bun:test";
import type {
  Bot,
  ConversationId,
  DeviceId,
  MessageId,
  RunId,
  TaskCheckinWatchState,
} from "@bokybot/protocol";
import { MAX_TASK_CHECKINS } from "@bokybot/protocol";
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
  isReadOnlyWatchProbeCommand,
  parseT3ThreadShowOutput,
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
        const runId = `run_w_${sentPrompts.length}` as RunId;
        const messageId = `msg_w_${sentPrompts.length}` as MessageId;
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
      `[Check-in 1/${MAX_TASK_CHECKINS}`,
    );
  });
});

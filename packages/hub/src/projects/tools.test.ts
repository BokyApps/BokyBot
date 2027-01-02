import { afterEach, describe, expect, test } from "bun:test";
import {
  type ConversationId,
  type DeviceId,
  MAX_TASK_CHECKINS,
  newId,
  type Run,
  type RunId,
  TASKS_MAX,
  type TaskId,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import {
  ARGS_HASH,
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { RunOrigin, SendParams } from "../agent/runs/types.ts";
import { silentLogger } from "../log.ts";
import { secretsRepo } from "../secrets/repo.ts";
import { createEventStream, type EventStream } from "../stream/event-stream.ts";
import type { HubToolContext } from "../tools/types.ts";
import type {
  BrowserHelpLookup,
  DesktopHelpLookup,
  TaskInspection,
} from "./inspect.ts";
import { createProjectService } from "./service.ts";
import { createProjectTools, taskSettleDef } from "./tools.ts";

function must<T>(value: T | null | undefined, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`Expected ${label}`);
  }
  return value;
}

describe("createProjectTools", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function setup(opts?: {
    featureEnabled?: boolean;
    hasActiveRun?: (conversationId: ConversationId) => boolean;
    desktopHelp?: DesktopHelpLookup;
    browserHelp?: BrowserHelpLookup;
    cancelApprovals?: () => number;
    stopCount?: () => number;
    sendDelivery?: (origin?: RunOrigin) => "run" | "steer" | undefined;
  }) {
    let nowMs = T0 + 1_000;
    const storage = memoryStorage(() => nowMs);
    const owner = seedTenant(storage, "Owner", "owner");
    const member = seedTenant(storage, "Member", "member");
    const helper = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Research Helper",
      avatar: "preset:scientist",
      instructions: "Help with research.",
      allowedDevices: "all",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });

    const sent: Array<{
      userId: UserId;
      params: SendParams;
      origin?: RunOrigin | undefined;
    }> = [];
    const stopped: Array<{ userId: UserId; conversationId: ConversationId }> =
      [];
    let featureEnabled = opts?.featureEnabled ?? true;

    const stream: Pick<EventStream, "commit" | "deleteConversation"> =
      createEventStream({ storage, logger: silentLogger });

    const isOwner = (userId: UserId) =>
      storage.users.get(userId)?.role === "owner";

    const service = createProjectService({
      db: storage.db,
      stream,
      bots: storage.bots,
      conversations: storage.conversations,
      messages: storage.messages,
      runs: storage.runs,
      runtimeSessions: storage.runtimeSessions,
      users: storage.users,
      runtimeSettings: storage.runtimeSettings,
      modelPresets: storage.modelPresets,
      runtimeAccounts: storage.runtimeAccounts,
      ...(opts?.hasActiveRun ? { hasActiveRun: opts.hasActiveRun } : {}),
      ...(opts?.desktopHelp ? { desktopHelp: opts.desktopHelp } : {}),
      ...(opts?.browserHelp ? { browserHelp: opts.browserHelp } : {}),
      ...(opts?.cancelApprovals
        ? {
            cancelApprovalsForConversation: () => opts.cancelApprovals?.() ?? 0,
          }
        : {}),
      isOwner,
      isFeatureEnabled: () => featureEnabled,
      now: () => nowMs,
      stopConversation: (userId, conversationId) => {
        stopped.push({ userId, conversationId });
        return opts?.stopCount?.() ?? 0;
      },
      send: async (userId, params, origin) => {
        sent.push({ userId, params, origin });
        const convId = params.conversationId ?? owner.conversation.id;
        const isTask = origin !== undefined && "task" in origin;
        const runId = newId("run");
        const delivery = opts?.sendDelivery?.(origin);
        return {
          conversationId: convId,
          messageId: newId("message"),
          runId,
          ...(delivery ? { delivery } : {}),
          done: Promise.resolve({
            id: runId,
            userId,
            botId: owner.bot.id,
            conversationId: convId,
            trigger: isTask ? "task" : "user",
            status: "succeeded",
            tainted: false,
            taintSources: [],
            startedAt: nowMs,
          }),
        };
      },
    });
    cleanups.push(() => service.close());

    const tools = createProjectTools({
      service,
      isOwner,
      isFeatureEnabled: () => featureEnabled,
    });
    const byName = new Map(tools.map((t) => [t.def.spec.name, t]));
    const toolCtx = (overrides?: Partial<HubToolContext>): HubToolContext => ({
      userId: owner.user.id,
      bot: owner.bot,
      conversationId: owner.conversation.id,
      runId: owner.run.id,
      signal: new AbortController().signal,
      unattended: false,
      tainted: false,
      ...overrides,
    });

    return {
      storage,
      owner,
      member,
      helper,
      sent,
      stopped,
      service,
      tools,
      byName,
      toolCtx,
      setFeatureEnabled: (v: boolean) => {
        featureEnabled = v;
      },
      setNow: (ms: number) => {
        nowMs = ms;
      },
      getNow: () => nowMs,
    };
  }

  test("exposes expected tool metadata and owner/bot offering checks", () => {
    const { owner, member, byName } = setup();
    expect([...byName.keys()]).toEqual([
      "task_spawn",
      "task_brains",
      "task_list",
      "task_inspect",
      "task_steer",
      "task_checkin",
      "task_handoff",
      "task_settle",
      "task_cancel",
    ]);

    const spawn = must(byName.get("task_spawn"), "task_spawn");
    const brains = must(byName.get("task_brains"), "task_brains");
    const list = must(byName.get("task_list"), "task_list");
    const inspect = must(byName.get("task_inspect"), "task_inspect");
    const steer = must(byName.get("task_steer"), "task_steer");
    const checkin = must(byName.get("task_checkin"), "task_checkin");
    const handoff = must(byName.get("task_handoff"), "task_handoff");
    const settle = must(byName.get("task_settle"), "task_settle");
    const cancel = must(byName.get("task_cancel"), "task_cancel");

    expect(brains.def.spec.risk).toBe("read");
    expect(brains.def.spec.targetable).toBe(false);
    expect(cancel.ownProjects).toBe(true);
    expect(cancel.taints).toBe(false);
    expect(cancel.def.spec.risk).toBe("write");
    expect(cancel.def.spec.targetable).toBe(false);
    expect(steer.ownProjects).toBe(true);
    expect(steer.taints).toBe(false);
    expect(steer.def.spec.risk).toBe("write");
    expect(steer.def.spec.targetable).toBe(false);
    expect(inspect.def.spec.risk).toBe("read");
    expect(inspect.def.spec.targetable).toBe(false);
    expect(inspect.source).toBe("memory");
    expect(inspect.taints).toBeUndefined();
    expect(spawn.ownProjects).toBe(true);
    expect(checkin.ownProjects).toBe(true);
    expect(handoff.ownProjects).toBe(true);
    expect(settle.ownProjects).toBe(true);
    expect(list.def.spec.risk).toBe("read");
    expect(list.source).toBe("memory");
    expect(spawn.taints).toBe(false);
    expect(checkin.taints).toBe(false);
    expect(handoff.taints).toBe(false);
    expect(settle.taints).toBe(false);

    for (const tool of [
      spawn,
      list,
      inspect,
      steer,
      checkin,
      handoff,
      settle,
      cancel,
    ]) {
      expect(tool.offeredTo?.(owner.user.id, owner.bot)).toBe(true);
      expect(tool.offeredTo?.(member.user.id, member.bot)).toBe(false);
      expect(tool.offeredTo?.(owner.user.id, member.bot)).toBe(false);
    }
  });

  test("gates all task tools on feature toggle and blocks unattended mutations", async () => {
    const { byName, toolCtx, setFeatureEnabled } = setup({
      featureEnabled: false,
    });
    for (const name of [
      "task_spawn",
      "task_list",
      "task_inspect",
      "task_steer",
      "task_checkin",
      "task_handoff",
      "task_settle",
      "task_cancel",
    ]) {
      const res = await must(byName.get(name), name).run({}, toolCtx());
      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.output).toContain("Tasks are turned off for now");
      }
    }

    setFeatureEnabled(true);
    const unattendedCtx = toolCtx({ unattended: true });
    for (const name of [
      "task_spawn",
      "task_steer",
      "task_checkin",
      "task_handoff",
      "task_settle",
      "task_cancel",
    ]) {
      const res = await must(byName.get(name), name).run({}, unattendedCtx);
      expect(res).toMatchObject({
        status: "error",
        error: { code: "refused_unattended" },
      });
    }
  });

  test("task_spawn resolves bot by name or ID, parses ISO scheduledAt, forwards taint, and reports swarm mode", async () => {
    const { storage, owner, helper, sent, byName, toolCtx } = setup();
    const spawn = must(byName.get("task_spawn"), "task_spawn");

    // Swarm enabled on helper bot via runtime setting.
    const swarmBot = must(
      storage.bots.update(owner.user.id, helper.id, {
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
      }),
      "swarmBot",
    );
    storage.runtimeSettings.setAllowSwarm(
      "harness:claude-code:default",
      true,
      T0,
    );

    const taintSources: TrustSource[] = ["web"];
    const runId = newId("run") as RunId;
    const spawned = await spawn.run(
      {
        title: "Audit docs",
        prompt: "Read docs and summarize findings.",
        bot: "research helper",
      },
      toolCtx({ runId, tainted: true, taintSources }),
    );
    expect(spawned.status).toBe("ok");
    if (spawned.status !== "ok") throw new Error("unexpected");
    const parsed = JSON.parse(spawned.output) as {
      taskId: string;
      conversationId: string;
      botId: string;
      botName: string;
      mode: string;
      started: boolean;
    };
    expect(parsed.botId).toBe(swarmBot.id);
    expect(parsed.botName).toBe("Research Helper");
    expect(parsed.mode).toBe("swarm");
    expect(parsed.started).toBe(true);
    const firstOrigin = sent[0]?.origin;
    expect(
      firstOrigin && "task" in firstOrigin ? firstOrigin.task : undefined,
    ).toMatchObject({
      taskId: parsed.taskId,
      sourceRunId: runId,
      tainted: true,
      taintSources,
    });

    // Scheduled ISO timestamp + default bot + single mode.
    const futureIso = new Date(T0 + 120_000).toISOString();
    const scheduled = await spawn.run(
      {
        title: "Later check",
        prompt: "Run later.",
        scheduledAt: futureIso,
      },
      toolCtx(),
    );
    expect(scheduled.status).toBe("ok");
    if (scheduled.status === "ok") {
      const data = JSON.parse(scheduled.output) as {
        botId: string;
        scheduledAt?: string;
        mode: string;
        started: boolean;
      };
      expect(data.botId).toBe(owner.bot.id);
      expect(data.scheduledAt).toBe(futureIso);
      expect(data.mode).toBe("single");
      expect(data.started).toBe(false);
    }

    // Invalid scheduledAt rejected.
    const badDate = await spawn.run(
      {
        title: "Bad date",
        prompt: "Run.",
        scheduledAt: "not-a-timestamp",
      },
      toolCtx(),
    );
    expect(badDate).toMatchObject({
      status: "error",
      error: { code: "invalid_params" },
    });

    // Duplicate bot names require bot ID disambiguation.
    storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Research Helper",
      avatar: "preset:worker",
      instructions: "Dup",
      allowedDevices: "all",
      createdAt: T0 + 20,
      updatedAt: T0 + 20,
    });
    const ambiguous = await spawn.run(
      { title: "Dup", prompt: "Who?", bot: "Research Helper" },
      toolCtx(),
    );
    expect(ambiguous).toMatchObject({
      status: "error",
      error: { code: "invalid_params" },
    });
    if (ambiguous.status === "error") {
      expect(ambiguous.output).toContain("Multiple bots named");
    }
  });

  test("task_list, task_handoff (deferred in-thread vs immediate), and task_settle work cleanly", async () => {
    const { owner, helper, byName, service, toolCtx } = setup();
    const spawn = must(byName.get("task_spawn"), "task_spawn");
    const list = must(byName.get("task_list"), "task_list");
    const handoff = must(byName.get("task_handoff"), "task_handoff");
    const settle = must(byName.get("task_settle"), "task_settle");

    const empty = await list.run({}, toolCtx());
    expect(empty).toMatchObject({ status: "ok", output: "No tasks found." });

    const sp = await spawn.run(
      { title: "Migrate DB", prompt: "Handle migration" },
      toolCtx(),
    );
    if (sp.status !== "ok") throw new Error("spawn failed");
    const created = JSON.parse(sp.output) as {
      taskId: TaskId;
      conversationId: ConversationId;
    };

    const listed = await list.run({ state: "working" }, toolCtx());
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") {
      expect(listed.output).toContain(created.taskId);
      expect(listed.output).toContain("Migrate DB");
    }

    // Handoff from inside the task thread sets deferred: true.
    const inThreadHandoff = await handoff.run(
      {
        taskId: created.taskId,
        bot: helper.id,
        note: "Please double-check indexes.",
      },
      toolCtx({ conversationId: created.conversationId }),
    );
    expect(inThreadHandoff.status).toBe("ok");
    if (inThreadHandoff.status === "ok") {
      expect(JSON.parse(inThreadHandoff.output)).toMatchObject({
        taskId: created.taskId,
        botId: helper.id,
        deferred: true,
      });
    }

    // Settle and reopen via task_settle.
    const settled = await settle.run({ taskId: created.taskId }, toolCtx());
    expect(settled.status).toBe("ok");
    if (settled.status === "ok") {
      expect(JSON.parse(settled.output)).toMatchObject({
        taskId: created.taskId,
        state: "settled",
      });
    }

    const reopened = await settle.run(
      { taskId: created.taskId, state: "working" },
      toolCtx(),
    );
    expect(reopened.status).toBe("ok");
    if (reopened.status === "ok") {
      expect(JSON.parse(reopened.output)).toMatchObject({
        taskId: created.taskId,
        state: "working",
      });
    }

    // Handoff from external conversation sets deferred: false.
    const extHandoff = await handoff.run(
      { taskId: created.taskId, bot: owner.bot.id },
      toolCtx(),
    );
    expect(extHandoff.status).toBe("ok");
    if (extHandoff.status === "ok") {
      expect(JSON.parse(extHandoff.output)).toMatchObject({
        taskId: created.taskId,
        botId: owner.bot.id,
        deferred: false,
      });
    }
    expect(
      service.getTask(owner.user.id, { kind: "user" }, created.taskId).botId,
    ).toBe(owner.bot.id);
  });

  test("task_checkin auto-resolves current thread taskId, defaults to 300s, validates bounds, shows in task_list, and enforces cap", async () => {
    const { owner, byName, service, toolCtx } = setup();
    const spawn = must(byName.get("task_spawn"), "task_spawn");
    const list = must(byName.get("task_list"), "task_list");
    const checkin = must(byName.get("task_checkin"), "task_checkin");

    const sp = await spawn.run(
      { title: "Build ISO", prompt: "Run mmdebstrap and write USB" },
      toolCtx(),
    );
    if (sp.status !== "ok") throw new Error("spawn failed");
    const created = JSON.parse(sp.output) as {
      taskId: TaskId;
      conversationId: ConversationId;
    };

    // Outside task thread with no taskId fails cleanly.
    const missingId = await checkin.run({}, toolCtx());
    expect(missingId).toMatchObject({
      status: "error",
      error: { code: "invalid_params" },
    });

    // Out-of-bounds delay rejected.
    const tooShort = await checkin.run(
      { delaySeconds: 5 },
      toolCtx({ conversationId: created.conversationId }),
    );
    expect(tooShort).toMatchObject({
      status: "error",
      error: { code: "invalid_params" },
    });

    // Inside task thread without taskId defaults to 300s.
    const okRes = await checkin.run(
      { note: "Verify apt finished in rootfs" },
      toolCtx({ conversationId: created.conversationId }),
    );
    expect(okRes.status).toBe("ok");
    if (okRes.status === "ok") {
      expect(JSON.parse(okRes.output)).toMatchObject({
        taskId: created.taskId,
        delaySeconds: 300,
        remainingCheckins: MAX_TASK_CHECKINS,
      });
    }

    // Finish the initial run so task_list surfaces checkin timestamp cleanly.
    const initialTask = service.getTask(
      owner.user.id,
      { kind: "user" },
      created.taskId,
    );
    if (initialTask.lastRunId) {
      service.onRunEvent({
        type: "run.finished",
        data: {
          run: {
            id: initialTask.lastRunId,
            userId: owner.user.id,
            botId: owner.bot.id,
            conversationId: created.conversationId,
            trigger: "task",
            status: "succeeded",
            tainted: false,
            taintSources: [],
            startedAt: T0 + 1_000,
            finishedAt: T0 + 1_100,
          },
        },
      });
    }
    const listed = await list.run({}, toolCtx());
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") {
      expect(listed.output).toContain("checkin:");
    }

    // Enforces MAX_TASK_CHECKINS cap.
    const maxed = {
      ...service.getTask(owner.user.id, { kind: "user" }, created.taskId),
      checkinCount: MAX_TASK_CHECKINS,
    };
    service.repo.update(owner.user.id, maxed);
    const capped = await checkin.run(
      { taskId: created.taskId },
      toolCtx({ conversationId: created.conversationId }),
    );
    expect(capped).toMatchObject({
      status: "error",
      error: { code: "conflict" },
    });
  });

  test("task_settle passes callerMeta for in-thread keep-open opt-out and clears keep-open on settle or cross-conversation calls", async () => {
    const { storage, owner, byName, service, toolCtx } = setup();
    const spawn = must(byName.get("task_spawn"), "task_spawn");
    const settle = must(byName.get("task_settle"), "task_settle");

    expect(taskSettleDef.spec.description).toContain("settled");
    expect(taskSettleDef.spec.description).toContain("state: 'working'");

    // 1. Calling task_settle({ state: "working" }) inside the task turn keeps the task open on run.finished.
    const sp1 = await spawn.run(
      { title: "Need confirmation", prompt: "Ask owner" },
      toolCtx(),
    );
    if (sp1.status !== "ok") throw new Error("spawn 1 failed");
    const t1Data = JSON.parse(sp1.output) as {
      taskId: TaskId;
      conversationId: ConversationId;
    };
    const t1 = service.getTask(owner.user.id, { kind: "user" }, t1Data.taskId);
    const run1Id = must(t1.lastRunId, "t1.lastRunId");

    const keepRes = await settle.run(
      { taskId: t1.id, state: "working" },
      toolCtx({ runId: run1Id, conversationId: t1.conversationId }),
    );
    expect(keepRes.status).toBe("ok");

    storage.messages.create(owner.user.id, {
      id: newId("message"),
      conversationId: t1.conversationId,
      role: "assistant",
      text: "Should I restart the database?",
      final: true,
      runId: run1Id,
      createdAt: T0 + 1_100,
    });
    const run1Done: Run = {
      id: run1Id,
      userId: owner.user.id,
      botId: owner.bot.id,
      conversationId: t1.conversationId,
      trigger: "task",
      status: "succeeded",
      tainted: false,
      taintSources: [],
      startedAt: T0 + 1_000,
      finishedAt: T0 + 1_200,
    };
    service.onRunEvent({ type: "run.finished", data: { run: run1Done } });

    const t1After = service.getTask(owner.user.id, { kind: "user" }, t1.id);
    expect(t1After.state).toBe("working");
    expect(t1After.settledAt).toBeUndefined();
    const convMsgsAfterKeep = storage.messages.listByConversation(
      owner.user.id,
      owner.conversation.id,
    );
    expect(convMsgsAfterKeep.at(-1)?.text).toBe(
      "**Task update:** Need confirmation\n\nShould I restart the database?",
    );

    // 2. Calling task_settle({ state: "working" }) then task_settle() (default "settled") in the same run clears keep-open.
    const sp2 = await spawn.run(
      { title: "Changed mind", prompt: "Do work" },
      toolCtx(),
    );
    if (sp2.status !== "ok") throw new Error("spawn 2 failed");
    const t2Data = JSON.parse(sp2.output) as {
      taskId: TaskId;
      conversationId: ConversationId;
    };
    const t2 = service.getTask(owner.user.id, { kind: "user" }, t2Data.taskId);
    const run2Id = must(t2.lastRunId, "t2.lastRunId");

    await settle.run(
      { taskId: t2.id, state: "working" },
      toolCtx({ runId: run2Id, conversationId: t2.conversationId }),
    );
    const settledRes = await settle.run(
      { taskId: t2.id },
      toolCtx({ runId: run2Id, conversationId: t2.conversationId }),
    );
    expect(settledRes.status).toBe("ok");
    const t2AfterSettle = service.getTask(
      owner.user.id,
      { kind: "user" },
      t2.id,
    );
    expect(t2AfterSettle.state).toBe("settled");
    expect(t2AfterSettle.settledAt).toBeDefined();

    // 3. Calling task_settle({ state: "working" }) from another conversation does NOT suppress auto-settle.
    const sp3 = await spawn.run(
      { title: "External reopen", prompt: "Run cleanly" },
      toolCtx(),
    );
    if (sp3.status !== "ok") throw new Error("spawn 3 failed");
    const t3Data = JSON.parse(sp3.output) as {
      taskId: TaskId;
      conversationId: ConversationId;
    };
    const t3 = service.getTask(owner.user.id, { kind: "user" }, t3Data.taskId);
    const run3Id = must(t3.lastRunId, "t3.lastRunId");

    await settle.run(
      { taskId: t3.id, state: "working" },
      toolCtx({ runId: run3Id, conversationId: owner.conversation.id }),
    );
    storage.messages.create(owner.user.id, {
      id: newId("message"),
      conversationId: t3.conversationId,
      role: "assistant",
      text: "Completed cleanly.",
      final: true,
      runId: run3Id,
      createdAt: T0 + 1_300,
    });
    service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: run3Id,
          userId: owner.user.id,
          botId: owner.bot.id,
          conversationId: t3.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 1_250,
          finishedAt: T0 + 1_400,
        },
      },
    });
    const t3After = service.getTask(owner.user.id, { kind: "user" }, t3.id);
    expect(t3After.state).toBe("settled");
    expect(t3After.settledAt).toBeDefined();
    expect(
      storage.messages
        .listByConversation(owner.user.id, owner.conversation.id)
        .at(-1)?.text,
    ).toBe("**Task completed:** External reopen\n\nCompleted cleanly.");
  });

  test("task_spawn and task_handoff propagate ctx.originDeviceId to spawned and handed-off task runs", async () => {
    const { owner, helper: secondBot, byName, sent, toolCtx } = setup();
    const spawnTool = must(byName.get("task_spawn"), "task_spawn");
    const handoffTool = must(byName.get("task_handoff"), "task_handoff");

    const spawned = await spawnTool.run(
      {
        title: "Device routed task",
        prompt: "Check local machine",
        bot: owner.bot.id,
      },
      toolCtx({ originDeviceId: owner.device.id }),
    );
    expect(spawned.status).toBe("ok");
    const { taskId } = JSON.parse(spawned.output) as { taskId: TaskId };
    expect(sent[0]?.params.originDeviceId).toBe(owner.device.id);

    const handed = await handoffTool.run(
      {
        taskId,
        bot: secondBot.id,
        note: "Continue on same device",
      },
      toolCtx({ originDeviceId: owner.device.id }),
    );
    expect(handed.status).toBe("ok");
    expect(sent[1]?.params.originDeviceId).toBe(owner.device.id);
  });

  test("task_spawn supports lane and returns queued: true with queuePosition when Hub slots are full, surfaced in task_list", async () => {
    const storage = memoryStorage(() => T0 + 1_000);
    const owner = seedTenant(storage, "Owner", "owner");
    const helper = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Chuck",
      avatar: "preset:worker",
      instructions: "Work.",
      allowedDevices: "all",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    const stream = createEventStream({ storage, logger: silentLogger });
    const activeConvs = new Set<ConversationId>();
    const service = createProjectService({
      db: storage.db,
      stream,
      bots: storage.bots,
      conversations: storage.conversations,
      messages: storage.messages,
      runs: storage.runs,
      runtimeSessions: storage.runtimeSessions,
      users: storage.users,
      isOwner: (userId) => storage.users.get(userId)?.role === "owner",
      isFeatureEnabled: () => true,
      maxConcurrentTasks: 1,
      activeTaskConversations: () => activeConvs,
      hasActiveRun: (id) => activeConvs.has(id),
      now: () => T0 + 1_000,
      stopConversation: (_u, c) => (activeConvs.delete(c) ? 1 : 0),
      send: async (userId, params) => {
        const convId = params.conversationId ?? owner.conversation.id;
        activeConvs.add(convId);
        const runId = newId("run");
        storage.runs.create(userId, {
          id: runId,
          botId: owner.bot.id,
          conversationId: convId,
          trigger: "task",
          status: "running",
          startedAt: T0 + 1_000,
        });
        return {
          conversationId: convId,
          messageId: newId("message"),
          runId,
          done: new Promise<Run>(() => {}),
        };
      },
    });
    const tools = createProjectTools({
      service,
      isOwner: (userId) => storage.users.get(userId)?.role === "owner",
      isFeatureEnabled: () => true,
    });
    const byName = new Map(tools.map((t) => [t.def.spec.name, t]));
    const spawn = must(byName.get("task_spawn"), "task_spawn");
    const list = must(byName.get("task_list"), "task_list");
    const ctx: HubToolContext = {
      userId: owner.user.id,
      bot: owner.bot,
      conversationId: owner.conversation.id,
      runId: owner.run.id,
      tainted: false,
      signal: new AbortController().signal,
    };

    const first = await spawn.run(
      { title: "Long refactor", prompt: "Refactor everything", lane: "long" },
      ctx,
    );
    expect(first.status).toBe("ok");
    if (first.status !== "ok") throw new Error("first failed");
    expect(JSON.parse(first.output)).toMatchObject({
      started: true,
      queued: false,
      lane: "long",
    });

    const second = await spawn.run(
      {
        title: "Quick health check",
        prompt: "Check /healthz",
        bot: helper.id,
        lane: "quick",
      },
      ctx,
    );
    expect(second.status).toBe("ok");
    if (second.status !== "ok") throw new Error("second failed");
    expect(JSON.parse(second.output)).toMatchObject({
      started: false,
      queued: true,
      lane: "quick",
      queuePosition: 1,
    });

    const listed = await list.run({ state: "working" }, ctx);
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") {
      expect(listed.output).toContain("(queued:#1 lane:quick)");
      expect(listed.output).toContain("Quick health check");
    }
    await service.close();
  });

  test("task_inspect and enriched task_list report running, queued, waiting_approval, waiting_person, and stalled states without leaking secrets", async () => {
    let activeRunPresent = true;
    const desktopSessions: Array<{
      id: string;
      conversationId: ConversationId;
      deviceId: DeviceId;
      reason: string;
      status: string;
      createdAt: number;
      expiresAt: number;
    }> = [];
    const browserSessions: Array<{
      id: string;
      conversationId: ConversationId;
      deviceId: DeviceId;
      host: string;
      reason: string;
      status: string;
      createdAt: number;
      expiresAt: number;
    }> = [];
    const { storage, owner, member, byName, service, toolCtx, setNow, getNow } =
      setup({
        hasActiveRun: () => activeRunPresent,
        desktopHelp: {
          listForConversation: (_u, cid) =>
            desktopSessions.filter((s) => s.conversationId === cid),
        },
        browserHelp: {
          listForConversation: (_u, cid) =>
            browserSessions.filter((s) => s.conversationId === cid),
        },
      });
    const spawn = must(byName.get("task_spawn"), "task_spawn");
    const list = must(byName.get("task_list"), "task_list");
    const inspect = must(byName.get("task_inspect"), "task_inspect");

    // Missing taskId outside a task thread fails clearly.
    const missing = await inspect.run({}, toolCtx());
    expect(missing).toMatchObject({
      status: "error",
      error: { code: "invalid_params" },
    });

    // Spawn task and create a real run + trace steps + messages.
    const sp = await spawn.run(
      {
        title: "Sign in to LinkedIn on Hilda",
        prompt: "Sign in using vault login",
      },
      toolCtx(),
    );
    if (sp.status !== "ok") throw new Error("spawn failed");
    const { taskId, conversationId } = JSON.parse(sp.output) as {
      taskId: TaskId;
      conversationId: ConversationId;
    };
    const task = service.getTask(owner.user.id, { kind: "user" }, taskId);
    const runId = must(task.lastRunId, "lastRunId");

    storage.runs.create(owner.user.id, {
      id: runId,
      conversationId,
      botId: owner.bot.id,
      status: "running",
      trigger: "task",
      startedAt: getNow(),
    });
    const callId = newId("toolCall");
    storage.traceSteps.put(owner.user.id, {
      id: newId("traceStep"),
      runId,
      conversationId,
      index: 0,
      kind: "tool_call",
      callId,
      tool: "shell",
      args: { command: "echo SUPER_SECRET_TOKEN_12345" },
      deviceId: owner.device.id,
      risk: "exec",
      startedAt: getNow() + 5_000,
    });
    storage.messages.create(owner.user.id, {
      id: newId("message"),
      conversationId,
      role: "assistant",
      text: "Checking the desktop box on Hilda.",
      final: true,
      runId,
      createdAt: getNow() + 2_000,
    });
    storage.messages.create(owner.user.id, {
      id: newId("message"),
      conversationId,
      role: "user",
      text: "[Check-in 2/12] Waiting for Playwright fix.",
      final: true,
      createdAt: getNow() + 4_000,
    });

    // 1. Actively running with an in-flight tool call (and raw args never leaked!).
    setNow(getNow() + 30_000);
    const runningRes = await inspect.run({ taskId }, toolCtx());
    expect(runningRes.status).toBe("ok");
    if (runningRes.status !== "ok") throw new Error("inspect running failed");
    expect(runningRes.output).not.toContain("SUPER_SECRET_TOKEN_12345");
    const runningData = JSON.parse(runningRes.output) as TaskInspection;
    expect(runningData.liveState).toBe("running");
    expect(runningData.idleSeconds).toBe(25);
    expect(runningData.run?.inFlightTool).toBe("shell");
    expect(runningData.pendingApprovals).toEqual([]);
    expect(runningData.pendingPrompts).toEqual([]);
    expect(runningData.recentSteps).toHaveLength(1);
    expect(runningData.recentSteps[0]?.summary).toContain("Called shell");
    expect(runningData.recentSteps[0]?.summary).toContain("[in progress]");
    expect(runningData.latestMessage?.role).toBe("user");
    expect(runningData.latestAssistantMessage?.text).toContain(
      "Checking the desktop box on Hilda.",
    );

    // Auto-resolves taskId when called inside the task conversation.
    const autoResolved = await inspect.run({}, toolCtx({ conversationId }));
    expect(autoResolved.status).toBe("ok");

    // Non-owner / member cannot inspect owner's tasks.
    const denied = await inspect.run(
      { taskId },
      toolCtx({ userId: member.user.id, bot: member.bot }),
    );
    expect(denied).toMatchObject({
      status: "error",
      error: { code: "forbidden" },
    });

    // 2. Waiting on approval (plain-English summary, NEVER raw args!).
    const approval = storage.approvals.create(owner.user.id, {
      id: newId("approval"),
      runId,
      conversationId,
      callId,
      deviceId: owner.device.id,
      tool: "shell",
      risk: "exec",
      summary: "Run shell command on hilda",
      args: { command: "curl -H 'Authorization: Bearer SECRET_XYZ'" },
      argsHash: ARGS_HASH,
      reason: "policy",
      status: "pending",
      createdAt: getNow() - 12_000,
      expiresAt: getNow() + 60_000,
    });
    const waitApprovalRes = await inspect.run({ taskId }, toolCtx());
    expect(waitApprovalRes.status).toBe("ok");
    if (waitApprovalRes.status !== "ok") throw new Error("approval inspect");
    expect(waitApprovalRes.output).not.toContain("SECRET_XYZ");
    const waitApproval = JSON.parse(waitApprovalRes.output) as TaskInspection;
    expect(waitApproval.liveState).toBe("waiting_approval");
    expect(waitApproval.pendingApprovals).toHaveLength(1);
    expect(waitApproval.pendingApprovals[0]).toMatchObject({
      tool: "shell",
      risk: "exec",
      summary: "Run shell command on hilda",
      waitingSeconds: 12,
    });
    const listApproval = await list.run({ state: "working" }, toolCtx());
    expect(listApproval.status).toBe("ok");
    if (listApproval.status === "ok") {
      expect(listApproval.output).toContain("waiting_approval");
      expect(listApproval.output).toContain(
        "1 approval: Run shell command on hilda",
      );
    }

    // Resolve approval -> test waiting_person (desktop_help + browser_help + secret_request).
    storage.approvals.resolve(owner.user.id, approval.id, {
      status: "approved",
      decidedBy: owner.user.id,
      decidedAt: getNow(),
    });
    desktopSessions.push({
      id: "dsh_1",
      conversationId,
      deviceId: owner.device.id,
      reason: "Complete LinkedIn CAPTCHA",
      status: "waiting",
      createdAt: getNow() - 20_000,
      expiresAt: getNow() + 300_000,
    });
    browserSessions.push({
      id: "brh_1",
      conversationId,
      deviceId: owner.device.id,
      host: "linkedin.com",
      reason: "Approve 2FA prompt",
      status: "waiting",
      createdAt: getNow() - 10_000,
      expiresAt: getNow() + 300_000,
    });
    const secrets = secretsRepo(storage.db);
    secrets.createRequest({
      id: newId("secretRequest"),
      userId: owner.user.id,
      botId: owner.bot.id,
      runId,
      conversationId,
      callId: newId("toolCall"),
      label: "Sudo password",
      purpose: "Install Playwright deps on hilda",
      use: { kind: "sudo", deviceId: owner.device.id },
      tainted: false,
      status: "pending",
      createdAt: getNow() - 5_000,
      expiresAt: getNow() + 120_000,
    });
    const waitPersonRes = await inspect.run({ taskId }, toolCtx());
    expect(waitPersonRes.status).toBe("ok");
    if (waitPersonRes.status !== "ok") throw new Error("person inspect");
    const waitPerson = JSON.parse(waitPersonRes.output) as TaskInspection;
    expect(waitPerson.liveState).toBe("waiting_person");
    expect(waitPerson.pendingPrompts.map((p) => p.kind)).toEqual([
      "desktop_help",
      "browser_help",
      "secret_request",
    ]);
    expect(waitPerson.pendingPrompts[0]?.summary).toContain(
      "Complete LinkedIn CAPTCHA",
    );
    expect(waitPerson.pendingPrompts[1]?.summary).toContain("linkedin.com");
    expect(waitPerson.pendingPrompts[2]?.summary).toContain("Sudo password");
    const listPerson = await list.run({ state: "working" }, toolCtx());
    expect(listPerson.status).toBe("ok");
    if (listPerson.status === "ok") {
      expect(listPerson.output).toContain("waiting_person");
      expect(listPerson.output).toContain(
        "waiting on user: Complete LinkedIn CAPTCHA",
      );
    }

    // Clear person prompts -> test queued (rate-limit backoff).
    desktopSessions.length = 0;
    browserSessions.length = 0;
    storage.db.query("DELETE FROM secret_requests").run();
    storage.runs.update(owner.user.id, runId, {
      waiting: { runtimeId: "claude-code", until: getNow() + 90_000 },
    });
    const queuedRes = await inspect.run({ taskId }, toolCtx());
    expect(queuedRes.status).toBe("ok");
    if (queuedRes.status === "ok") {
      const queued = JSON.parse(queuedRes.output) as TaskInspection;
      expect(queued.liveState).toBe("queued");
      expect(queued.run?.waitingUntil).toBeDefined();
    }
    storage.runs.update(owner.user.id, runId, { waiting: null });

    // 3. Stalled detection (Alfred's LinkedIn bug!): tool finished, then ONLY
    // periodic "Progress check after ..." notes for 35 minutes -> MUST be stalled!
    storage.traceSteps.put(owner.user.id, {
      id: newId("traceStep"),
      runId,
      conversationId,
      index: 1,
      kind: "tool_result",
      callId,
      status: "ok",
      output: "ok",
      truncated: false,
      trust: "untrusted",
      startedAt: getNow(),
      endedAt: getNow(),
    });
    const baseAt = getNow();
    for (let m = 5; m <= 35; m += 5) {
      storage.traceSteps.put(owner.user.id, {
        id: newId("traceStep"),
        runId,
        conversationId,
        index: 1 + m / 5,
        kind: "note",
        level: "info",
        text: `Progress check after ${m} minutes: still getting somewhere.`,
        startedAt: baseAt + m * 60_000,
        endedAt: baseAt + m * 60_000,
      });
    }
    setNow(baseAt + 37 * 60_000);
    const stalledRes = await inspect.run({ taskId }, toolCtx());
    expect(stalledRes.status).toBe("ok");
    if (stalledRes.status !== "ok") throw new Error("stalled inspect");
    const stalled = JSON.parse(stalledRes.output) as TaskInspection;
    expect(stalled.liveState).toBe("stalled");
    expect(stalled.idleSeconds).toBe(37 * 60);
    expect(stalled.pendingApprovals).toEqual([]);
    expect(stalled.pendingPrompts).toEqual([]);
    expect(stalled.statusSummary).toContain("37m");
    const listStalled = await list.run({ state: "working" }, toolCtx());
    expect(listStalled.status).toBe("ok");
    if (listStalled.status === "ok") {
      expect(listStalled.output).toContain(
        "stalled, idle 37m; no active tool call",
      );
    }

    // 4. Orphaned running task (hasActiveRun === false even at low idle time) -> stalled.
    setNow(baseAt + 10_000);
    activeRunPresent = false;
    const orphanRes = await inspect.run({ taskId }, toolCtx());
    expect(orphanRes.status).toBe("ok");
    if (orphanRes.status === "ok") {
      const orphan = JSON.parse(orphanRes.output) as TaskInspection;
      expect(orphan.liveState).toBe("stalled");
      expect(orphan.statusSummary).toContain("no active worker");
    }
  });

  test("task_steer steers active runs, starts idle/settled tasks, restarts stalled runs, and refuses self-steer", async () => {
    let deliveryMode: "run" | "steer" | undefined = "steer";
    let approvalsCancelled = 0;
    let activeStopped = 0;
    const { owner, byName, sent, stopped, service, toolCtx } = setup({
      sendDelivery: (origin) =>
        origin && "task" in origin && origin.task.allowSteer
          ? deliveryMode
          : undefined,
      cancelApprovals: () => {
        approvalsCancelled += 2;
        return 2;
      },
      stopCount: () => {
        activeStopped += 1;
        return 1;
      },
    });
    const spawn = must(byName.get("task_spawn"), "task_spawn");
    const steer = must(byName.get("task_steer"), "task_steer");
    const settle = must(byName.get("task_settle"), "task_settle");

    const sp = await spawn.run(
      { title: "LinkedIn sign-in", prompt: "Sign in to LinkedIn" },
      toolCtx(),
    );
    if (sp.status !== "ok") throw new Error("spawn failed");
    const { taskId, conversationId } = JSON.parse(sp.output) as {
      taskId: TaskId;
      conversationId: ConversationId;
    };

    // Cannot steer a task from inside its own thread.
    const selfSteer = await steer.run(
      { taskId, message: "Keep going" },
      toolCtx({ conversationId }),
    );
    expect(selfSteer).toMatchObject({
      status: "error",
      error: { code: "invalid_params" },
    });

    // Steer active run mid-flight (sets allowSteer: true and forwards taint/device).
    const steered = await steer.run(
      { taskId, message: "Skip checking Boss task and try vault_sign_in now." },
      toolCtx({
        originDeviceId: owner.device.id,
        tainted: true,
        taintSources: ["web"],
      }),
    );
    expect(steered.status).toBe("ok");
    if (steered.status === "ok") {
      expect(JSON.parse(steered.output)).toMatchObject({
        taskId,
        conversationId,
        state: "working",
        delivery: "steer",
      });
    }
    const steerSend = sent.at(-1);
    expect(steerSend?.params.originDeviceId).toBe(owner.device.id);
    expect(
      steerSend?.origin && "task" in steerSend.origin
        ? steerSend.origin.task
        : undefined,
    ).toMatchObject({
      taskId,
      allowSteer: true,
      tainted: true,
      taintSources: ["web"],
    });

    // Restart a stalled/stuck task (cancels approvals + stops run + starts fresh turn).
    const restarted = await steer.run(
      {
        taskId,
        message: "Previous turn wedged; check Hilda desktop and retry cleanly.",
        restart: true,
      },
      toolCtx({ originDeviceId: owner.device.id }),
    );
    expect(restarted.status).toBe("ok");
    if (restarted.status === "ok") {
      expect(JSON.parse(restarted.output)).toMatchObject({
        taskId,
        conversationId,
        state: "working",
        delivery: "restarted",
        cancelledRun: true,
        cancelledApprovals: 2,
      });
    }
    expect(approvalsCancelled).toBe(2);
    expect(activeStopped).toBeGreaterThanOrEqual(1);
    expect(stopped.some((s) => s.conversationId === conversationId)).toBe(true);

    // Steering a settled task reopens it and starts a new run (`delivery: "started"`).
    await settle.run({ taskId }, toolCtx());
    expect(service.getTask(owner.user.id, { kind: "user" }, taskId).state).toBe(
      "settled",
    );
    deliveryMode = undefined;
    const reopened = await steer.run(
      { taskId, message: "Also summarize the salary range from that listing." },
      toolCtx(),
    );
    expect(reopened.status).toBe("ok");
    if (reopened.status === "ok") {
      expect(JSON.parse(reopened.output)).toMatchObject({
        taskId,
        state: "working",
        delivery: "started",
      });
    }
    expect(service.getTask(owner.user.id, { kind: "user" }, taskId).state).toBe(
      "working",
    );
  });

  test("task_settle outcome: not_completed delivers Task could not be completed and surfaces in task_list and task_inspect", async () => {
    const { storage, owner, service, byName, toolCtx } = setup();
    const spawn = must(byName.get("task_spawn"), "task_spawn");
    const settle = must(byName.get("task_settle"), "task_settle");
    const list = must(byName.get("task_list"), "task_list");
    const inspect = must(byName.get("task_inspect"), "task_inspect");

    expect(settle.def.spec.description).toContain("outcome: 'not_completed'");
    expect(settle.def.spec.description).toContain(
      "Task could not be completed:",
    );

    // Omitting taskId outside a background task thread returns invalid_params.
    const missingId = await settle.run(
      { outcome: "not_completed" },
      toolCtx({ conversationId: owner.conversation.id }),
    );
    expect(missingId.status).toBe("error");
    expect(missingId.error?.code).toBe("invalid_params");

    // Spawn task and settle inside its own thread without passing taskId explicitly.
    const sp = await spawn.run(
      {
        title: "Open Stremio on Asus",
        prompt: "Open Stremio and play Arcane.",
      },
      toolCtx(),
    );
    if (sp.status !== "ok") throw new Error("spawn failed");
    const { taskId, conversationId } = JSON.parse(sp.output) as {
      taskId: TaskId;
      conversationId: ConversationId;
    };
    const task = service.getTask(owner.user.id, { kind: "user" }, taskId);
    const runId = must(task.lastRunId, "task.lastRunId");

    // Reject outcome with state: "working".
    const badState = await settle.run(
      { taskId, state: "working", outcome: "not_completed" },
      toolCtx({ runId, conversationId }),
    );
    expect(badState.status).toBe("error");
    expect(badState.error?.code).toBe("invalid_params");

    const settled = await settle.run(
      { outcome: "not_completed" },
      toolCtx({ runId, conversationId }),
    );
    expect(settled.status).toBe("ok");
    if (settled.status === "ok") {
      expect(JSON.parse(settled.output)).toMatchObject({
        taskId,
        state: "settled",
        outcome: "not_completed",
      });
    }

    storage.messages.create(owner.user.id, {
      id: newId("message"),
      conversationId,
      role: "assistant",
      text: "Couldn't run the GUI check because desktop access is unavailable on Asus.",
      final: true,
      runId,
      createdAt: T0 + 1_100,
    });
    service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: runId,
          userId: owner.user.id,
          botId: owner.bot.id,
          conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 1_000,
          finishedAt: T0 + 1_200,
        },
      },
    });

    expect(
      storage.messages
        .listByConversation(owner.user.id, owner.conversation.id)
        .at(-1)?.text,
    ).toBe(
      "**Task could not be completed:** Open Stremio on Asus\n\nCouldn't run the GUI check because desktop access is unavailable on Asus.",
    );

    const listed = await list.run({ state: "settled" }, toolCtx());
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") {
      expect(listed.output).toContain(
        `${taskId} [settled] (not_completed) Open Stremio on Asus`,
      );
    }

    const inspected = await inspect.run({ taskId }, toolCtx());
    expect(inspected.status).toBe("ok");
    if (inspected.status === "ok") {
      expect(JSON.parse(inspected.output)).toMatchObject({
        taskId,
        state: "settled",
        outcome: "not_completed",
        liveState: "settled",
        statusSummary: "Task settled as not completed.",
      });
    }

    // Normal settled task (default outcome) still reports outcome: "completed" in task_inspect.
    const sp2 = await spawn.run(
      { title: "Check uptime", prompt: "Check uptime" },
      toolCtx(),
    );
    if (sp2.status !== "ok") throw new Error("spawn 2 failed");
    const { taskId: taskId2, conversationId: conv2 } = JSON.parse(
      sp2.output,
    ) as { taskId: TaskId; conversationId: ConversationId };
    const task2 = service.getTask(owner.user.id, { kind: "user" }, taskId2);
    const runId2 = must(task2.lastRunId, "task2.lastRunId");
    await settle.run(
      { taskId: taskId2 },
      toolCtx({ runId: runId2, conversationId: conv2 }),
    );
    const inspected2 = await inspect.run({ taskId: taskId2 }, toolCtx());
    expect(inspected2.status).toBe("ok");
    if (inspected2.status === "ok") {
      expect(JSON.parse(inspected2.output)).toMatchObject({
        taskId: taskId2,
        state: "settled",
        outcome: "completed",
      });
    }
  });

  test("task_checkin immediately persists run taint onto the task before run completion", async () => {
    const { owner, service, byName, toolCtx } = setup();
    const spawn = must(byName.get("task_spawn"), "task_spawn");
    const checkin = must(byName.get("task_checkin"), "task_checkin");

    const sp = await spawn.run(
      { title: "Build container", prompt: "Build and check container" },
      toolCtx(),
    );
    expect(sp.status).toBe("ok");
    if (sp.status !== "ok") throw new Error("spawn failed");
    const { taskId, conversationId } = JSON.parse(sp.output) as {
      taskId: TaskId;
      conversationId: ConversationId;
    };
    const before = service.getTask(owner.user.id, { kind: "user" }, taskId);
    expect(before.tainted).toBeUndefined();

    const res = await checkin.run(
      { delaySeconds: 60, note: "Waiting on podman build" },
      toolCtx({
        conversationId,
        tainted: true,
        taintSources: ["web", "shell"],
      }),
    );
    expect(res.status).toBe("ok");

    const after = service.getTask(owner.user.id, { kind: "user" }, taskId);
    expect(after.tainted).toBe(true);
    expect(after.taintSources).toEqual(["web", "shell"]);
  });

  test("task_spawn succeeds past 200 settled tasks and task_list bounds settled history without truncating active tasks", async () => {
    const { storage, owner, service, byName, toolCtx } = setup();
    const spawn = must(byName.get("task_spawn"), "task_spawn");
    const list = must(byName.get("task_list"), "task_list");

    for (let i = 0; i < TASKS_MAX + 15; i++) {
      const conv = storage.conversations.create(owner.user.id, {
        id: newId("conversation"),
        botId: owner.bot.id,
        kind: "topic",
        expiryDays: null,
        title: `Old settled task ${i}`,
        createdAt: T0 + i * 1_000,
        updatedAt: T0 + i * 1_000,
      });
      service.repo.insert({
        id: newId("task"),
        userId: owner.user.id,
        botId: owner.bot.id,
        conversationId: conv.id,
        title: `Old settled task ${i}`,
        prompt: "done",
        state: "settled",
        lastRunStatus: "succeeded",
        createdBy: { kind: "user" },
        createdAt: T0 + i * 1_000,
        updatedAt: T0 + i * 1_000,
        settledAt: T0 + i * 1_000,
      });
    }

    // Spawning via task_spawn succeeds even with 215 settled tasks already in SQLite.
    const sp = await spawn.run(
      { title: "Neon review", prompt: "Review the diff" },
      toolCtx(),
    );
    expect(sp.status).toBe("ok");
    if (sp.status !== "ok") throw new Error("spawn failed");
    const { taskId } = JSON.parse(sp.output) as { taskId: TaskId };

    // Default task_list includes the working task + 50 newest settled tasks + clear omission footer.
    const allListed = await list.run({}, toolCtx());
    expect(allListed.status).toBe("ok");
    if (allListed.status === "ok") {
      expect(allListed.truncated).toBe(false);
      expect(allListed.output).toContain(taskId);
      expect(allListed.output).toContain("Neon review");
      expect(allListed.output).toContain(
        `… and ${TASKS_MAX + 15 - 50} older settled tasks`,
      );
      expect(allListed.output.split("\n")).toHaveLength(52);
    }

    // Explicit state: "settled" with limit returns the requested count + footer.
    const settledOnly = await list.run(
      { state: "settled", limit: 10 },
      toolCtx(),
    );
    expect(settledOnly.status).toBe("ok");
    if (settledOnly.status === "ok") {
      expect(settledOnly.output).not.toContain(taskId);
      expect(settledOnly.output).toContain(
        `… and ${TASKS_MAX + 15 - 10} older settled tasks`,
      );
      expect(settledOnly.output.split("\n")).toHaveLength(11);
    }
  });
});

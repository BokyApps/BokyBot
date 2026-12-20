import { afterEach, describe, expect, test } from "bun:test";
import {
  type ConversationId,
  MAX_TASK_CHECKINS,
  newId,
  type Run,
  type RunId,
  type TaskId,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { RunOrigin, SendParams } from "../agent/runs/types.ts";
import { silentLogger } from "../log.ts";
import { createEventStream, type EventStream } from "../stream/event-stream.ts";
import type { HubToolContext } from "../tools/types.ts";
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

  function setup(opts?: { featureEnabled?: boolean }) {
    const nowMs = T0 + 1_000;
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
      runtimeSessions: storage.runtimeSessions,
      users: storage.users,
      runtimeSettings: storage.runtimeSettings,
      modelPresets: storage.modelPresets,
      runtimeAccounts: storage.runtimeAccounts,
      isOwner,
      isFeatureEnabled: () => featureEnabled,
      now: () => nowMs,
      stopConversation: (userId, conversationId) => {
        stopped.push({ userId, conversationId });
        return 0;
      },
      send: async (userId, params, origin) => {
        sent.push({ userId, params, origin });
        const convId = params.conversationId ?? owner.conversation.id;
        const isTask = origin !== undefined && "task" in origin;
        const runId = newId("run");
        return {
          conversationId: convId,
          messageId: newId("message"),
          runId,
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
    };
  }

  test("exposes expected tool metadata and owner/bot offering checks", () => {
    const { owner, member, byName } = setup();
    expect([...byName.keys()]).toEqual([
      "task_spawn",
      "task_list",
      "task_checkin",
      "task_handoff",
      "task_settle",
      "task_cancel",
    ]);

    const spawn = must(byName.get("task_spawn"), "task_spawn");
    const list = must(byName.get("task_list"), "task_list");
    const checkin = must(byName.get("task_checkin"), "task_checkin");
    const handoff = must(byName.get("task_handoff"), "task_handoff");
    const settle = must(byName.get("task_settle"), "task_settle");

    const cancel = must(byName.get("task_cancel"), "task_cancel");
    expect(cancel.ownProjects).toBe(true);
    expect(cancel.taints).toBe(false);
    expect(cancel.def.spec.risk).toBe("write");
    expect(cancel.def.spec.targetable).toBe(false);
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

    for (const tool of [spawn, list, checkin, handoff, settle, cancel]) {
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
});

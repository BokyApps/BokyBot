import { describe, expect, test } from "bun:test";
import { newId, type UserId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../../testing/storage/testing.ts";
import { featureTool } from "../../features.ts";
import { silentLogger } from "../../log.ts";
import { createProjectService } from "../../projects/service.ts";
import { createProjectTools } from "../../projects/tools.ts";
import { createRoutines } from "../../routines/index.ts";
import { createEventStream } from "../../stream/event-stream.ts";
import { createToolCatalogue, prepareRunTools } from "./tools.ts";
import type { AgentLoopOptions } from "./types.ts";

describe("prepareRunTools task ownership auto-offering", () => {
  function setup() {
    const storage = memoryStorage(() => T0);
    const owner = seedTenant(storage, "Owner", "owner");
    const member = seedTenant(storage, "Member", "member");
    const stream = createEventStream({ storage, logger: silentLogger });
    const isOwner = (id: UserId) => storage.users.get(id)?.role === "owner";
    const projects = createProjectService({
      db: storage.db,
      stream,
      bots: storage.bots,
      conversations: storage.conversations,
      messages: storage.messages,
      runtimeSessions: storage.runtimeSessions,
      users: storage.users,
      isOwner,
      now: () => T0,
      stopConversation: () => 0,
      send: async () => {
        throw new Error("not used");
      },
    });
    const hubTools = createProjectTools({
      service: projects,
      isOwner,
      isFeatureEnabled: () => true,
    });
    const options: AgentLoopOptions = {
      storage,
      stream,
      router: {
        call: async () => {
          throw new Error("not used");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => null,
      tools: [],
      hubTools,
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    };
    const tools = createToolCatalogue(options, []);
    return { storage, owner, member, projects, options, tools };
  }

  test("auto-offers task_inspect and task_steer to existing task-capable owner bots while respecting read-only, routine freeze, unattended, external, and member boundaries", async () => {
    const { storage, owner, member, projects, options, tools } = setup();

    const makeBot = (userId: UserId, toolList: string[]) =>
      storage.bots.create(userId, {
        id: newId("bot"),
        name: "TestBot",
        avatar: "preset:boss",
        instructions: "Help.",
        tools: toolList,
        allowedDevices: "all",
        createdAt: T0,
        updatedAt: T0,
      });

    const runNames = (
      userId: UserId,
      bot: ReturnType<typeof makeBot>,
      flags?: {
        fromRoutine?: boolean;
        unattended?: boolean;
        external?: boolean;
      },
    ) =>
      prepareRunTools({
        options,
        tools,
        userId,
        bot,
        conversationId: owner.conversation.id,
        allowedDevices: bot.allowedDevices,
        unattended: flags?.unattended ?? false,
        fromRoutine: flags?.fromRoutine ?? false,
        delegation: undefined,
        fromHandoff: undefined,
        handoffDepth: 0,
        maxHandoffs: 3,
        runtimeBrain: undefined,
        external: flags?.external ?? false,
      }).enabled.map((s) => s.name);

    // Existing owner bot with task_spawn automatically gets task_inspect, task_steer, and task_brains.
    const spawner = makeBot(owner.user.id, ["task_spawn", "task_list"]);
    expect(runNames(owner.user.id, spawner)).toEqual(
      expect.arrayContaining([
        "task_spawn",
        "task_brains",
        "task_list",
        "task_inspect",
        "task_steer",
      ]),
    );

    // Read-only task_list bot gets task_inspect only (NOT task_steer or task_brains).
    const reader = makeBot(owner.user.id, ["task_list"]);
    const readerTools = runNames(owner.user.id, reader);
    expect(readerTools).toContain("task_inspect");
    expect(readerTools).not.toContain("task_steer");
    expect(readerTools).not.toContain("task_brains");

    // Bot without any task tools gets neither.
    const plain = makeBot(owner.user.id, []);
    const plainTools = runNames(owner.user.id, plain);
    expect(plainTools).not.toContain("task_inspect");
    expect(plainTools).not.toContain("task_steer");

    // Routine runs preserve SEC-33 frozen tool snapshots (no auto-grant).
    const routineTools = runNames(owner.user.id, spawner, {
      fromRoutine: true,
    });
    expect(routineTools).not.toContain("task_inspect");
    expect(routineTools).not.toContain("task_steer");

    // Unattended runs still allow read-only task_inspect, but do NOT auto-offer task_steer.
    const unattendedTools = runNames(owner.user.id, spawner, {
      unattended: true,
    });
    expect(unattendedTools).toContain("task_inspect");
    expect(unattendedTools).not.toContain("task_steer");

    // External-app runs never get any task_* tools.
    const externalTools = runNames(owner.user.id, spawner, { external: true });
    expect(externalTools.filter((n) => n.startsWith("task_"))).toEqual([]);

    // Non-owner member bots never get task_inspect or task_steer.
    const memberBot = makeBot(member.user.id, ["task_spawn", "task_list"]);
    const memberTools = runNames(member.user.id, memberBot);
    expect(memberTools).not.toContain("task_inspect");
    expect(memberTools).not.toContain("task_steer");

    await projects.close();
    storage.close();
  });

  test("offers history_search, history_read, and history_list to both API and harness bots, excludes delegations, and enforces external chat scope", async () => {
    const { storage, owner, projects, options, tools } = setup();
    const bot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Helper",
      avatar: "preset:boss",
      instructions: "Help.",
      tools: [],
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const historyNames = ["history_search", "history_read", "history_list"];

    // API brain: offered in enabled, llmTools, and runTools.
    const apiPrepared = prepareRunTools({
      options,
      tools,
      userId: owner.user.id,
      bot,
      conversationId: owner.conversation.id,
      allowedDevices: bot.allowedDevices,
      unattended: false,
      fromRoutine: false,
      delegation: undefined,
      fromHandoff: undefined,
      handoffDepth: 0,
      maxHandoffs: 3,
      runtimeBrain: undefined,
    });
    for (const name of historyNames) {
      expect(apiPrepared.enabled.map((s) => s.name)).toContain(name);
      expect(apiPrepared.llmTools.map((s) => s.name)).toContain(name);
      expect(apiPrepared.runTools.has(name)).toBe(true);
    }

    // Harness brain: offered in enabled and runTools.
    const harnessPrepared = prepareRunTools({
      options,
      tools,
      userId: owner.user.id,
      bot,
      conversationId: owner.conversation.id,
      allowedDevices: bot.allowedDevices,
      unattended: false,
      fromRoutine: false,
      delegation: undefined,
      fromHandoff: undefined,
      handoffDepth: 0,
      maxHandoffs: 3,
      runtimeBrain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
      },
    });
    for (const name of historyNames) {
      expect(harnessPrepared.enabled.map((s) => s.name)).toContain(name);
      expect(harnessPrepared.runTools.has(name)).toBe(true);
    }

    // Delegated child: never offered history tools.
    const delegatedPrepared = prepareRunTools({
      options,
      tools,
      userId: owner.user.id,
      bot,
      conversationId: owner.conversation.id,
      allowedDevices: bot.allowedDevices,
      unattended: false,
      fromRoutine: false,
      delegation: {
        task: "subtask",
        allowedDevices: "all",
        taint: [],
        unattended: false,
        turns: { used: 0 },
        spend: { parent: () => 0, children: 0 },
      },
      fromHandoff: undefined,
      handoffDepth: 0,
      maxHandoffs: 3,
      runtimeBrain: undefined,
    });
    for (const name of historyNames) {
      expect(delegatedPrepared.enabled.map((s) => s.name)).not.toContain(name);
      expect(delegatedPrepared.llmTools.map((s) => s.name)).not.toContain(name);
      expect(delegatedPrepared.runTools.has(name)).toBe(false);
    }

    // External app without "chat" read scope: denied.
    const extDenied = prepareRunTools({
      options,
      tools,
      userId: owner.user.id,
      bot,
      conversationId: owner.conversation.id,
      allowedDevices: bot.allowedDevices,
      unattended: false,
      fromRoutine: false,
      delegation: undefined,
      fromHandoff: undefined,
      handoffDepth: 0,
      maxHandoffs: 3,
      runtimeBrain: undefined,
      external: true,
      externalReadScopes: ["wiki"],
    });
    for (const name of historyNames) {
      expect(extDenied.enabled.map((s) => s.name)).not.toContain(name);
      expect(extDenied.llmTools.map((s) => s.name)).not.toContain(name);
      expect(extDenied.runTools.has(name)).toBe(false);
    }

    // External app WITH "chat" read scope: allowed, but strictly scoped to current conversation.
    const extAllowed = prepareRunTools({
      options,
      tools,
      userId: owner.user.id,
      bot,
      conversationId: owner.conversation.id,
      allowedDevices: bot.allowedDevices,
      unattended: false,
      fromRoutine: false,
      delegation: undefined,
      fromHandoff: undefined,
      handoffDepth: 0,
      maxHandoffs: 3,
      runtimeBrain: undefined,
      external: true,
      externalReadScopes: ["chat"],
    });
    for (const name of historyNames) {
      expect(extAllowed.enabled.map((s) => s.name)).toContain(name);
      expect(extAllowed.llmTools.map((s) => s.name)).toContain(name);
      expect(extAllowed.runTools.has(name)).toBe(true);
    }

    // Routine runs and non-task unattended runs do NOT get history_* tools.
    const routinePrepared = prepareRunTools({
      options,
      tools,
      userId: owner.user.id,
      bot,
      conversationId: owner.conversation.id,
      allowedDevices: bot.allowedDevices,
      unattended: true,
      fromRoutine: true,
      delegation: undefined,
      fromHandoff: undefined,
      handoffDepth: 0,
      maxHandoffs: 3,
      runtimeBrain: undefined,
    });
    const unattendedPrepared = prepareRunTools({
      options,
      tools,
      userId: owner.user.id,
      bot,
      conversationId: owner.conversation.id,
      allowedDevices: bot.allowedDevices,
      unattended: true,
      fromRoutine: false,
      delegation: undefined,
      fromHandoff: undefined,
      handoffDepth: 0,
      maxHandoffs: 3,
      runtimeBrain: undefined,
    });
    for (const name of historyNames) {
      expect(routinePrepared.enabled.map((s) => s.name)).not.toContain(name);
      expect(routinePrepared.runTools.has(name)).toBe(false);
      expect(unattendedPrepared.enabled.map((s) => s.name)).not.toContain(name);
      expect(unattendedPrepared.runTools.has(name)).toBe(false);
    }

    // User-spawned taskContext runs (even if unattended) keep history_* tools, unless fromRoutine.
    const taskPrepared = prepareRunTools({
      options,
      tools,
      userId: owner.user.id,
      bot,
      conversationId: owner.conversation.id,
      allowedDevices: bot.allowedDevices,
      unattended: true,
      fromRoutine: false,
      delegation: undefined,
      fromHandoff: undefined,
      handoffDepth: 0,
      maxHandoffs: 3,
      runtimeBrain: undefined,
      taskContext: { taskId: newId("task"), allowSwarm: false },
    });
    for (const name of historyNames) {
      expect(taskPrepared.enabled.map((s) => s.name)).toContain(name);
      expect(taskPrepared.runTools.has(name)).toBe(true);
    }

    // tool_telemetry and usage_summary are offered on normal & task runs, and excluded on routine, unattended non-task, and external runs.
    expect(taskPrepared.enabled.map((s) => s.name)).toContain("tool_telemetry");
    expect(taskPrepared.runTools.has("tool_telemetry")).toBe(true);
    expect(taskPrepared.enabled.map((s) => s.name)).toContain("usage_summary");
    expect(taskPrepared.runTools.has("usage_summary")).toBe(true);
    expect(extAllowed.enabled.map((s) => s.name)).not.toContain(
      "tool_telemetry",
    );
    expect(extAllowed.enabled.map((s) => s.name)).not.toContain(
      "usage_summary",
    );
    expect(routinePrepared.enabled.map((s) => s.name)).not.toContain(
      "tool_telemetry",
    );
    expect(routinePrepared.enabled.map((s) => s.name)).not.toContain(
      "usage_summary",
    );
    expect(unattendedPrepared.enabled.map((s) => s.name)).not.toContain(
      "tool_telemetry",
    );
    expect(unattendedPrepared.enabled.map((s) => s.name)).not.toContain(
      "usage_summary",
    );

    await projects.close();
    storage.close();
  });

  test("auto-offers self-scoped routines to any owned bot while withholding on routine, unattended, delegated, external, shared-bot, and feature-off runs", async () => {
    const storage = memoryStorage(() => T0);
    const owner = seedTenant(storage, "Owner", "owner");
    const member = seedTenant(storage, "Member", "member");
    const stream = createEventStream({ storage, logger: silentLogger });
    let routinesEnabled = true;
    const routines = createRoutines({
      storage,
      stream,
      send: async () => {
        throw new Error("not used");
      },
      cancel: () => false,
      active: () => routinesEnabled,
      logger: silentLogger,
      now: () => T0,
    });
    const options: AgentLoopOptions = {
      storage,
      stream,
      router: {
        call: async () => {
          throw new Error("not used");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => null,
      tools: [],
      hubTools: [featureTool(routines.tool, "routines", () => routinesEnabled)],
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    };
    const tools = createToolCatalogue(options, []);

    // Non-Boss bot whose stored tool list omits "routines" still receives self-scoped routines.
    const coder = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Coder",
      avatar: "preset:coder",
      instructions: "Code.",
      tools: ["think"],
      allowedDevices: "all",
      visibility: "shared",
      sharedWith: [member.user.id],
      createdAt: T0,
      updatedAt: T0,
    });
    const memberOwnBot = storage.bots.create(member.user.id, {
      id: newId("bot"),
      name: "MemberHelper",
      avatar: "preset:default",
      instructions: "Help member.",
      tools: ["think"],
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });

    const namesFor = (
      userId: UserId,
      bot: typeof coder,
      flags?: {
        unattended?: boolean;
        fromRoutine?: boolean;
        delegated?: boolean;
        external?: boolean;
      },
    ) =>
      prepareRunTools({
        options,
        tools,
        userId,
        bot,
        conversationId:
          userId === owner.user.id
            ? owner.conversation.id
            : member.conversation.id,
        allowedDevices: bot.allowedDevices,
        unattended: flags?.unattended ?? false,
        fromRoutine: flags?.fromRoutine ?? false,
        delegation: flags?.delegated
          ? {
              task: "subtask",
              allowedDevices: "all",
              taint: [],
              unattended: false,
              turns: { used: 0 },
              spend: { parent: () => 0, children: 0 },
            }
          : undefined,
        fromHandoff: undefined,
        handoffDepth: 0,
        maxHandoffs: 3,
        runtimeBrain: undefined,
        external: flags?.external ?? false,
      }).enabled.map((s) => s.name);

    expect(namesFor(owner.user.id, coder)).toContain("routines");
    expect(namesFor(member.user.id, memberOwnBot)).toContain("routines");

    // Shared-bot guest never sees routines even if the bot has routines in its tools.
    const sharedWithRoutines = { ...coder, tools: ["think", "routines"] };
    expect(namesFor(member.user.id, sharedWithRoutines)).not.toContain(
      "routines",
    );

    // Routine runs, unattended runs, delegations, and external runs do NOT auto-offer routines.
    expect(namesFor(owner.user.id, coder, { fromRoutine: true })).not.toContain(
      "routines",
    );
    expect(namesFor(owner.user.id, coder, { unattended: true })).not.toContain(
      "routines",
    );
    expect(namesFor(owner.user.id, coder, { delegated: true })).not.toContain(
      "routines",
    );
    expect(
      namesFor(owner.user.id, sharedWithRoutines, { external: true }),
    ).not.toContain("routines");

    // Hub routines feature switch OFF suppresses routines everywhere.
    routinesEnabled = false;
    expect(namesFor(owner.user.id, sharedWithRoutines)).not.toContain(
      "routines",
    );

    await routines.close();
    storage.close();
  });
});

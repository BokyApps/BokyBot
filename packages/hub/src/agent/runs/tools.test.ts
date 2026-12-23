import { describe, expect, test } from "bun:test";
import { newId, type UserId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../../testing/storage/testing.ts";
import { silentLogger } from "../../log.ts";
import { createProjectService } from "../../projects/service.ts";
import { createProjectTools } from "../../projects/tools.ts";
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
});

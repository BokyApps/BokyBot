import { expect, test } from "bun:test";
import {
  CARD_OUTPUT_MAX,
  type ModelRef,
  newId,
  Project,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { createAgentLoop } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import { memoryStorage, seedTenant } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import { captureLogs } from "../testing.ts";
import { thinkTool } from "../tools/index.ts";
import { WorkerAdmission } from "./admission.ts";
import {
  boardHandoff,
  boardTools,
  createBoardRunners,
  exportBoard,
  HANDOFF_TOTAL_MAX,
} from "./board-runner.ts";
import { boardOutputDigest, parseBoardOutcome } from "./card-outcome.ts";
import { projectBot } from "./card-session.ts";
import { createProjects } from "./service.ts";
import { createProjectTicks } from "./tick.ts";

test("board outcomes preserve markdown, accept natural prose, unwrap bold/code DONE lines and reject empty or malformed work", () => {
  const output = "# Findings\n\n- A result\n- Another result";
  expect(parseBoardOutcome(`${output}\nDONE: Research finished`)).toEqual({
    kind: "done",
    output,
    summary: "Research finished",
    outputDigest: boardOutputDigest(output),
    outputPreview: "# Findings - A result - Another result",
  });
  expect(
    parseBoardOutcome(`${output}\n**DONE: Research finished**\n\n---\n`),
  ).toMatchObject({
    kind: "done",
    output,
    summary: "Research finished",
  });
  expect(
    parseBoardOutcome(`${output}\n\`DONE: Research finished\``),
  ).toMatchObject({
    kind: "done",
    output,
    summary: "Research finished",
  });
  expect(
    parseBoardOutcome(`${output}\n**DONE:** Research finished`),
  ).toMatchObject({
    kind: "done",
    output,
    summary: "Research finished",
  });
  expect(
    parseBoardOutcome(`${output}\n**DONE**: Research finished`),
  ).toMatchObject({
    kind: "done",
    output,
    summary: "Research finished",
  });
  expect(parseBoardOutcome("DONE: Nothing")).toEqual({ kind: "zero-result" });
  expect(parseBoardOutcome("Just prose")).toEqual({
    kind: "done",
    output: "Just prose",
    summary: "Just prose",
    outputDigest: boardOutputDigest("Just prose"),
    outputPreview: "Just prose",
  });
  expect(parseBoardOutcome("")).toEqual({ kind: "zero-result" });
  expect(parseBoardOutcome("   \n  ")).toEqual({ kind: "zero-result" });
  expect(parseBoardOutcome("x".repeat(CARD_OUTPUT_MAX + 1))).toEqual({
    kind: "malformed",
  });
  expect(parseBoardOutcome("bad\x00output")).toMatchObject({
    kind: "done",
    output: "badoutput",
  });
  expect(parseBoardOutcome(`${"a".repeat(900)}\nDONE: Done`)).toMatchObject({
    outputPreview: "a".repeat(280),
  });
});

test("handoff includes only completed same-project dependencies and stays within the prompt budget", () => {
  const other = newId("card");
  const dep = newId("card");
  const card = { ...fixtures.card, deps: [dep, other] };
  const result = boardHandoff(card, [
    {
      ...fixtures.card,
      id: dep,
      column: "complete",
      output: "A".repeat(16_000),
    },
    {
      ...fixtures.card,
      id: other,
      projectId: newId("project"),
      column: "complete",
      output: "Private",
    },
  ]);
  expect(result.length).toBeLessThanOrEqual(HANDOFF_TOTAL_MAX);
  expect(result).toContain("project_read_card");
  expect(result).not.toContain("Private");
});

test("board tools reject write and targetable specs, and exports include only accepted deliverables", () => {
  const denied = {
    ...thinkTool,
    def: {
      ...thinkTool.def,
      spec: { ...thinkTool.def.spec, name: "files_write" },
    },
  };
  expect(boardTools([denied, thinkTool])).toEqual([thinkTool]);
  const cards = exportBoard(fixtures.project, [
    { ...fixtures.card, output: "Pending" },
    {
      ...fixtures.card,
      id: newId("card"),
      column: "complete",
      output: "Accepted",
    },
  ]).cards;
  expect(cards[0]?.output).toBeUndefined();
  expect(cards[1]?.output).toBe("Accepted");
});

test("owner approves a held board plan, then accepts a worker deliverable when only one model is available", async () => {
  const storage = memoryStorage();
  try {
    const { user } = seedTenant(storage, "board-owner", "owner");
    const { id: _id, userId: _userId, ...template } = fixtures.boss;
    const worker = storage.bots.create(user.id, {
      ...template,
      id: newId("bot"),
    });
    const logger = captureLogs().logger;
    const stream = createEventStream({ storage, logger });
    const resolveModel = (ref: ModelRef) => ({
      ...ref,
      llm: new mockLlm.MockLlm([
        {
          turn: mockLlm.reply({
            text: "CARD\nTITLE: Research\nDESC: Gather evidence\nWHEN: Evidence documented\nEND",
          }),
        },
      ]),
    });
    const projects = createProjects({
      storage,
      stream,
      logger,
      isOwner: (id) => id === user.id,
      resolveModel: (_id, ref) => resolveModel(ref),
    });
    const conn = { identity: { userId: user.id } } as ClientConnection;
    const methods = projects.handler.client.methods;
    const changed = Promise.withResolvers<void>();
    projects.onChange(() => changed.resolve());
    const created = await methods?.["project.create"]?.(conn, {
      mode: "bots",
      goal: "Gather evidence",
      workspace: { kind: "board" },
      botTeam: {
        plannerBotId: worker.id,
        workerBotIds: [worker.id],
        autoMatch: true,
        peerReview: true,
      },
    });
    if (!created) throw new Error("Missing project");
    const project = Project.parse(created.project);
    await changed.promise;
    const [planned] = projects.repo.listCards(user.id, project.id);
    if (!planned) throw new Error("Missing card");
    expect(planned).toMatchObject({
      held: true,
      column: "blocked",
      assigneeBotId: worker.id,
    });
    const ready = planned;
    await projects.handler.client.methods?.["project.approvePlan"]?.(conn, {
      projectId: project.id,
    });
    expect(projects.repo.getCard(user.id, ready.id)?.column).toBe("ready");
    await methods?.["card.move"]?.(conn, {
      cardId: ready.id,
      column: "blocked",
    });
    expect(projects.repo.getCard(user.id, ready.id)).toMatchObject({
      parked: true,
      column: "blocked",
    });
    await methods?.["card.update"]?.(conn, {
      cardId: ready.id,
      title: "Evidence review",
    });
    expect(projects.repo.getCard(user.id, ready.id)).toMatchObject({
      parked: true,
      title: "Evidence review",
    });
    await methods?.["card.move"]?.(conn, { cardId: ready.id, column: "ready" });
    expect(projects.repo.getCard(user.id, ready.id)?.parked).toBeUndefined();
    const runners = createBoardRunners(project, {
      projects,
      bots: storage.bots,
      resolveModel,
      loop: {
        runCard: (_owner, spec) => {
          expect(spec.bot.archivedAt).toBeDefined();
          expect(spec.bot.id).not.toBe(worker.id);
          expect(spec.allowSubagent).toBe(true);
          return {
            runId: spec.runId,
            conversationId: fixtures.conversation.id,
            cancel() {},
            done: Promise.resolve({
              turns: 1,
              answer: "## Evidence\n\nSources collected.\nDONE: Complete",
              run: {
                ...fixtures.run,
                id: spec.runId,
                status: "succeeded",
                userId: user.id,
                botId: spec.bot.id,
              },
            }),
          };
        },
      },
    });
    await runners.dispatch({ id: ready.id, column: "ready", tier: ready.tier })
      .done;
    const submitted = projects.repo.getCard(user.id, ready.id);
    if (!submitted) throw new Error("Missing submitted card");
    expect(submitted).toMatchObject({
      column: "for_review",
      outputPreview: "## Evidence Sources collected.",
    });
    expect(submitted.output).toBeUndefined();
    expect(projects.repo.getCardFull(user.id, ready.id)?.output).toContain(
      "\n\n",
    );
    expect(projects.repo.listNotes(user.id, project.id, ready.id)).toHaveLength(
      1,
    );
    await runners.review(submitted);
    expect(projects.repo.getCard(user.id, ready.id)?.needsYou?.kind).toBe(
      "decision",
    );
    await projects.handler.client.methods?.["card.accept"]?.(conn, {
      cardId: ready.id,
    });
    expect(projects.repo.getCard(user.id, ready.id)).toMatchObject({
      column: "complete",
      boardReview: { digest: submitted.outputDigest },
    });
    expect(projects.repo.getProject(user.id, project.id)).toMatchObject({
      mode: "bots",
      status: "complete",
    });
    expect(projects.repo.getProject(user.id, project.id)?.team).toBeUndefined();
  } finally {
    storage.close();
  }
});

test("the API loop confines a card subagent and charges its model turn to the card", async () => {
  const storage = memoryStorage();
  try {
    const { user } = seedTenant(storage, "helper-owner", "owner");
    const logger = captureLogs().logger;
    const stream = createEventStream({ storage, logger });
    const llm = new mockLlm.MockLlm([
      mockLlm.reply({
        toolCalls: [{ name: "subagent", args: { task: "Check the evidence" } }],
      }),
      mockLlm.reply({ text: "Evidence verified" }),
      mockLlm.reply({ text: "Evidence collected.\nDONE: Complete" }),
    ]);
    const model = { llm, model: "board-worker" };
    const agent = createAgentLoop({
      storage,
      stream,
      logger,
      router: {
        call: async () => {
          throw new Error("A board run reached a device");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => model,
      tools: [],
      authorize: () => {
        throw new Error("A board run exited CardContext");
      },
      subagents: {},
    });
    const run = agent.runCard(user.id, {
      runId: newId("run"),
      cardId: newId("card"),
      bot: projectBot(storage.bots, user.id, Date.now()),
      model,
      tools: [thinkTool],
      allowSubagent: true,
      maxTurns: 3,
      system: "Check the evidence.",
      task: "Collect the evidence.",
      title: "Evidence",
    });
    const ended = await run.done;
    expect(ended.run.status).toBe("succeeded");
    expect(ended.run.taintSources).toContain("model");
    expect(ended.turns).toBe(3);
    const requests = llm.requests;
    expect(requests[0]?.tools?.map((tool) => tool.name)).toEqual([
      "think",
      "subagent",
    ]);
    expect(requests[1]?.tools?.map((tool) => tool.name)).toEqual(["think"]);
  } finally {
    storage.close();
  }
});

test("a harness worker executes a Bot Board card strictly via Hub MCP tools and is peer-reviewed by a distinct harness bot", async () => {
  const { mkdtempSync, readdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fakeRuntime } = await import("../runtimes/fake.ts");
  const { runtimeRegistry } = await import("../runtimes/index.ts");
  const { resolveHarnessProjectBot } = await import("./harness-model.ts");

  const dataDir = mkdtempSync(join(tmpdir(), "boky-board-harness-"));
  const storage = memoryStorage();
  try {
    const { user } = seedTenant(storage, "harness-board-owner", "owner");
    const logger = captureLogs().logger;
    const stream = createEventStream({ storage, logger });

    const codexWorker = storage.bots.create(user.id, {
      id: newId("bot"),
      name: "CodexWriter",
      avatar: "preset:coder",
      instructions: "Write crisp docs.",
      projectRole: "worker",
      tools: ["shell", "files_write"],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      safetyPreset: "full_access",
      sandbox: { mode: "host" },
      brain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
        model: "gpt-5",
      },
      createdAt: 1,
      updatedAt: 1,
    });
    const claudeReviewer = storage.bots.create(user.id, {
      id: newId("bot"),
      name: "ClaudeReviewer",
      avatar: "preset:researcher",
      instructions: "Review strictly.",
      projectRole: "reviewer",
      tools: [],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "claude-sonnet-4",
      },
      createdAt: 2,
      updatedAt: 2,
    });

    const codexFake = fakeRuntime(
      [
        [
          {
            type: "ask",
            id: "native_1",
            approval: {
              tool: "Bash",
              args: { command: "cat /etc/passwd" },
              risk: "exec",
            },
            output: "must not run",
          },
          {
            type: "hub",
            name: "mcp_hub_think",
            args: { thought: "Organize key points." },
          },
          {
            type: "text",
            text: "# Board Deliverable\n\nVerified findings.\nDONE: Completed deliverable",
          },
          { type: "done" },
        ],
      ],
      "codex",
    );
    const claudeFake = fakeRuntime(
      [
        [
          {
            type: "text",
            text: "VERDICT: pass\nDONE_WHEN: Verified findings included\nNOTES: Clear deliverable",
          },
          { type: "done" },
        ],
      ],
      "claude-code",
    );
    const registry = runtimeRegistry([codexFake.adapter, claudeFake.adapter]);
    const resolveHarnessBot = (bot: typeof codexWorker) =>
      resolveHarnessProjectBot(bot, {
        dataDir,
        registry,
        isOwner: (id) => id === user.id,
        isEnabled: () => true,
        logger,
      });

    const agent = createAgentLoop({
      storage,
      stream,
      logger,
      router: {
        call: async () => {
          throw new Error("A board run must not touch a device");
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
      hubTools: [thinkTool],
      authorize: () => {
        throw new Error(
          "A harness board card must never hit options.authorize",
        );
      },
      runtimes: {
        registry,
        dataDir,
        folders: () => {
          throw new Error(
            "Board harness runs must not require options.runtimes.folders",
          );
        },
      },
    });

    const projects = createProjects({
      storage,
      stream,
      logger,
      isOwner: (id) => id === user.id,
      resolveHarnessBot,
    });

    const project = projects.repo.createProject(user.id, {
      id: newId("project"),
      goal: "Produce brief",
      status: "running",
      mode: "bots",
      botTeam: {
        workerBotIds: [codexWorker.id, claudeReviewer.id],
        autoMatch: true,
        peerReview: true,
      },
      limits: { concurrency: 2, maxTurns: 10, maxAttempts: 4 },
      workspace: { kind: "board" },
      createdAt: 1,
    });
    const card = projects.repo.insertCard(user.id, {
      id: newId("card"),
      projectId: project.id,
      title: "Draft brief",
      description: "Write findings",
      doneWhen: "Includes verified findings",
      deps: [],
      tier: "medium",
      tags: [],
      column: "ready",
      attempts: 0,
      createdAt: 1,
    });

    const runners = createBoardRunners(project, {
      projects,
      loop: agent,
      bots: storage.bots,
      tools: [thinkTool],
      resolveModel: () => null,
      resolveHarnessBot,
    });

    const outcome = await runners.dispatch(card).done;
    expect(outcome.turns).toBe(1);
    expect(codexFake.decisions).toEqual(["deny"]);
    expect(codexFake.opened[0]?.roots).toEqual([]);
    expect(codexFake.opened[0]?.sandbox.writableRoots).toEqual([]);
    expect(codexFake.opened[0]?.hostAccess).toBeUndefined();
    expect(codexFake.opened[0]?.approvals?.()).toBe("hub");
    expect(codexFake.opened[0]?.servedProxy).toBe(false);
    expect(codexFake.opened[0]?.instructions).toContain(
      "Hub bokybot MCP tools",
    );
    expect(codexFake.hubResults[0]).toContain("Organize key points.");

    const forReview = projects.repo.getCard(user.id, card.id);
    expect(forReview?.column).toBe("for_review");
    expect(forReview?.authorBotId).toBe(codexWorker.id);
    if (!forReview) throw new Error("expected forReview card");

    await runners.review(forReview);
    const completed = projects.repo.getCard(user.id, card.id);
    expect(completed?.column).toBe("complete");
    expect(completed?.reviewerBotId).toBe(claudeReviewer.id);
    expect(
      readdirSync(join(dataDir, "bots", claudeReviewer.id, "rules")),
    ).toEqual([]);
    await new Promise((r) => setTimeout(r, 10));
    expect(readdirSync(join(dataDir, "bots", codexWorker.id, "rules"))).toEqual(
      [],
    );
  } finally {
    storage.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("end-to-end Bot Board project: create todo app, admit under cold swap, steer via Lead chat, request changes, accept, and export", async () => {
  const storage = memoryStorage();
  const logger = captureLogs().logger;
  const stream = createEventStream({ storage, logger });
  const providerId = newId("provider");
  const plannerModel: ModelRef = { providerId, model: "planner-model" };
  const workerModel: ModelRef = { providerId, model: "worker-model" };

  let currentPlannerLlm = new mockLlm.MockLlm([
    mockLlm.reply({
      text: "CARD\nTITLE: Build todo list app\nDESC: Create a clean HTML and JavaScript todo list widget\nWHEN: Complete working todo HTML snippet included\nEND",
    }),
  ]);
  const workerLlm = new mockLlm.MockLlm([
    mockLlm.reply({
      text: "# Todo App v1\n\n```html\n<ul id='todos'></ul>\n```\n**DONE: Built initial todo app**",
    }),
    mockLlm.reply({
      text: "# Todo App v2\n\n```html\n<input id='todo-in' onkeydown='if(event.key===\"Enter\")add()' /><ul id='todos'></ul>\n```\n**DONE:** Added Enter key support",
    }),
  ]);

  const seenWorkerTasks: string[] = [];
  const capturedWorkerLlm = {
    stream: (req: Parameters<typeof workerLlm.stream>[0]) => {
      const text = req.messages
        .map((m) => (typeof m.content === "string" ? m.content : ""))
        .join("\n");
      seenWorkerTasks.push(text);
      return workerLlm.stream(req);
    },
  } as unknown as typeof workerLlm;
  const agent = createAgentLoop({
    storage,
    stream,
    logger,
    hubTools: [],
    tools: [],
    router: {
      call: async () => {
        throw new Error("Board run reached a device");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    provider: () => ({ ...workerModel, llm: capturedWorkerLlm }),
    authorize: () => {
      throw new Error("Board run exited CardContext");
    },
  });

  const { user } = seedTenant(storage, "todo-owner", "owner");
  const plannerBot = storage.bots.create(user.id, {
    id: newId("bot"),
    name: "PlannerLead",
    avatar: "preset:boss",
    instructions: "Plan and coordinate.",
    model: plannerModel,
    tools: [],
    skills: [],
    allowedDevices: "all",
    visibility: "personal",
    createdAt: 1,
    updatedAt: 1,
  });
  const workerBot = storage.bots.create(user.id, {
    id: newId("bot"),
    name: "FrontendCoder",
    avatar: "preset:coder",
    instructions: "Build concise HTML/JS deliverables.",
    model: workerModel,
    tools: [],
    skills: [],
    allowedDevices: "all",
    visibility: "personal",
    createdAt: 1,
    updatedAt: 1,
  });

  const admission = new WorkerAdmission({
    probe: () => ({
      memAvailableMb: 12_400,
      swapUsedMb: 3_715,
      load: 0.4,
      cores: 4,
      oom: false,
    }),
  });
  expect(admission.admit(0)).toBe(true);

  const resolveModel = (ref: ModelRef) =>
    ref.model === plannerModel.model
      ? { ...ref, llm: currentPlannerLlm }
      : { ...ref, llm: capturedWorkerLlm };

  const projects = createProjects({
    storage,
    stream,
    logger,
    isOwner: (id) => id === user.id,
    resolveModel: (_uid, ref) => resolveModel(ref),
    resolveOwnerBot: (bot) => (bot.model ? resolveModel(bot.model) : null),
    leadLoop: () => agent,
  });

  const ticks = createProjectTicks({
    projects,
    owner: user.id,
    logger,
    admit: (active) => admission.admit(active),
    setup: (project) =>
      createBoardRunners(project, {
        projects,
        loop: agent,
        bots: storage.bots,
        tools: [],
        resolveModel,
        resolveOwnerBot: (bot) => (bot.model ? resolveModel(bot.model) : null),
      }),
  });
  projects.onChange((projectId) => ticks.notify(projectId));

  try {
    const conn = { identity: { userId: user.id } } as ClientConnection;
    const methods = projects.handler.client.methods;
    if (!methods) throw new Error("Missing methods");

    const planChanged = Promise.withResolvers<void>();
    projects.onChange(() => planChanged.resolve());
    const created = (await methods["project.create"]?.(conn, {
      mode: "bots",
      goal: "Create a simple todo list app",
      workspace: { kind: "board" },
      botTeam: {
        plannerBotId: plannerBot.id,
        workerBotIds: [workerBot.id],
        autoMatch: true,
        peerReview: true,
      },
    })) as { project: { id: string } };
    const project = Project.parse(created.project);
    await planChanged.promise;

    const planned = projects.repo.listCards(user.id, project.id);
    expect(planned).toHaveLength(1);
    const todoCard = planned[0];
    if (!todoCard) throw new Error("expected todo card");

    // Steer via Live Room chat before approving plan (exercises planner-as-Lead fallback since leadBotId was omitted)
    currentPlannerLlm = new mockLlm.MockLlm([
      mockLlm.reply({
        toolCalls: [
          {
            name: "project_comment_card",
            args: {
              cardId: todoCard.id,
              comment: "Keep it single-file HTML using localStorage",
            },
          },
        ],
      }),
      mockLlm.reply({
        text: "Added your localStorage steering note to the card.",
      }),
    ]);

    await methods["project.leadAct"]?.(conn, {
      projectId: project.id,
      instruction: "Use localStorage only, no backend",
    });
    for (
      let i = 0;
      i < 60 &&
      !projects.repo
        .listNotes(user.id, project.id)
        .some((n) => n.author === "lead" && n.cardId === undefined);
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    await methods["project.approvePlan"]?.(conn, { projectId: project.id });

    // Dispatch worker run #1 via tick under cold swap admission
    await ticks.tick(project.id);
    for (
      let i = 0;
      i < 60 &&
      projects.repo.getCard(user.id, todoCard.id)?.column !== "for_review";
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await ticks.tick(project.id);
    for (
      let i = 0;
      i < 60 &&
      projects.repo.getCard(user.id, todoCard.id)?.needsYou?.kind !==
        "decision";
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(seenWorkerTasks[0]).toContain("Use localStorage only, no backend");
    expect(seenWorkerTasks[0]).toContain(
      "Keep it single-file HTML using localStorage",
    );
    expect(projects.repo.getCardFull(user.id, todoCard.id)).toMatchObject({
      column: "for_review",
      output: "# Todo App v1\n\n```html\n<ul id='todos'></ul>\n```",
      needsYou: { kind: "decision" },
    });

    // Owner requests changes directly on the for_review board card
    await methods["card.answer"]?.(conn, {
      cardId: todoCard.id,
      answer: "Support Enter key to add todos",
    });
    expect(
      projects.repo
        .listNotes(user.id, project.id, todoCard.id)
        .some(
          (n) =>
            n.reason === "Requested changes on deliverable" &&
            n.text === "Support Enter key to add todos",
        ),
    ).toBe(true);

    // Notify automatically triggers worker run #2 (or tick advances it)
    await ticks.tick(project.id);
    for (
      let i = 0;
      i < 60 &&
      !(
        projects.repo.getCard(user.id, todoCard.id)?.column === "for_review" &&
        (projects.repo.getCard(user.id, todoCard.id)?.attempts ?? 0) >= 2
      );
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await ticks.tick(project.id);
    for (
      let i = 0;
      i < 60 &&
      projects.repo.getCard(user.id, todoCard.id)?.needsYou?.kind !==
        "decision";
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(seenWorkerTasks[1]).toContain("Support Enter key to add todos");

    // Accept final deliverable & export board
    await methods["card.accept"]?.(conn, { cardId: todoCard.id });
    expect(projects.repo.getCard(user.id, todoCard.id)?.column).toBe(
      "complete",
    );
    expect(projects.repo.getProject(user.id, project.id)?.status).toBe(
      "complete",
    );
    const exported = (await methods["project.exportBoard"]?.(conn, {
      projectId: project.id,
    })) as {
      export: {
        completedCount: number;
        totalCount: number;
        cards: Array<{ output?: string }>;
      };
    };
    expect(exported.export.completedCount).toBe(1);
    expect(exported.export.totalCount).toBe(1);
    expect(exported.export.cards[0]?.output).toContain("Todo App v2");
  } finally {
    ticks.close();
    await agent.close();
    storage.close();
  }
});

test("default Bot Board workflow completes plain-prose deliverables immediately without invoking a peer reviewer", async () => {
  const storage = memoryStorage();
  try {
    const { user } = seedTenant(storage, "no-review-owner", "owner");
    const logger = captureLogs().logger;
    const stream = createEventStream({ storage, logger });
    const providerId = newId("provider");
    const workerModel: ModelRef = { providerId, model: "worker-model" };
    const reviewerModel: ModelRef = { providerId, model: "reviewer-model" };

    const worker = storage.bots.create(user.id, {
      id: newId("bot"),
      name: "Coder",
      avatar: "preset:coder",
      instructions: "Say hi briefly.",
      projectRole: "worker",
      model: workerModel,
      tools: [],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      createdAt: 1,
      updatedAt: 1,
    });
    const reviewer = storage.bots.create(user.id, {
      id: newId("bot"),
      name: "Reviewer",
      avatar: "preset:researcher",
      instructions: "Review.",
      projectRole: "reviewer",
      model: reviewerModel,
      tools: [],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      createdAt: 2,
      updatedAt: 2,
    });

    const workerLlm = new mockLlm.MockLlm([
      mockLlm.reply({ text: "Hi from Coder!" }),
    ]);
    let reviewerCalled = 0;
    const reviewerLlm = {
      stream: () => {
        reviewerCalled += 1;
        throw new Error("Reviewer must not be called when peerReview is off");
      },
    } as unknown as InstanceType<typeof mockLlm.MockLlm>;

    const resolveModel = (ref: ModelRef) =>
      ref.model === reviewerModel.model
        ? { ...ref, llm: reviewerLlm }
        : { ...ref, llm: workerLlm };

    const agent = createAgentLoop({
      storage,
      stream,
      logger,
      hubTools: [],
      tools: [],
      router: {
        call: async () => {
          throw new Error("Board run reached a device");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: (bot) => (bot.model ? resolveModel(bot.model) : null),
      authorize: () => {
        throw new Error("Board run exited CardContext");
      },
    });

    const projects = createProjects({
      storage,
      stream,
      logger,
      isOwner: (id) => id === user.id,
      resolveModel: (_uid, ref) => resolveModel(ref),
    });

    const project = projects.repo.createProject(user.id, {
      id: newId("project"),
      goal: "Say hi",
      status: "running",
      mode: "bots",
      botTeam: {
        workerBotIds: [worker.id, reviewer.id],
        autoMatch: true,
      },
      limits: { concurrency: 1, maxTurns: 10, maxAttempts: 4 },
      workspace: { kind: "board" },
      createdAt: 1,
    });
    const card = projects.repo.insertCard(user.id, {
      id: newId("card"),
      projectId: project.id,
      title: "Coder sound off",
      description: "Say hi",
      doneWhen: "Coder greeted",
      deps: [],
      tier: "low",
      tags: [],
      column: "ready",
      preferredBotId: worker.id,
      attempts: 0,
      createdAt: 1,
    });

    const runners = createBoardRunners(project, {
      projects,
      loop: agent,
      bots: storage.bots,
      tools: [],
      resolveModel,
    });

    await runners.dispatch(card).done;
    const submitted = projects.repo.getCard(user.id, card.id);
    if (!submitted) throw new Error("Missing submitted card");
    await runners.review(submitted);

    const finished = projects.repo.getCard(user.id, card.id);
    expect(finished).toMatchObject({
      column: "complete",
      authorBotId: worker.id,
      outputPreview: "Hi from Coder!",
      boardReview: { doneWhen: "Completed" },
    });
    expect(finished?.needsYou).toBeUndefined();
    expect(reviewerCalled).toBe(0);
    expect(projects.repo.getProject(user.id, project.id)?.status).toBe(
      "complete",
    );
    await agent.close();
  } finally {
    storage.close();
  }
});

test("harness board workers with projectWorkspaceDir receive nativeWorkspace and project_message_bot peer interop", async () => {
  const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fakeRuntime } = await import("../runtimes/fake.ts");
  const { projectWorkspace } = await import("../runtimes/folders.ts");
  const { runtimeRegistry } = await import("../runtimes/index.ts");
  const { resolveHarnessProjectBot } = await import("./harness-model.ts");

  const dataDir = mkdtempSync(join(tmpdir(), "boky-board-native-interop-"));
  const storage = memoryStorage();
  try {
    const { user } = seedTenant(storage, "native-interop-owner", "owner");
    const logger = captureLogs().logger;
    const stream = createEventStream({ storage, logger });

    const codexWorker = storage.bots.create(user.id, {
      id: newId("bot"),
      name: "Coder",
      avatar: "preset:coder",
      instructions: "Work naturally.",
      projectRole: "worker",
      tools: [],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      safetyPreset: "full_access",
      sandbox: { mode: "host" },
      brain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
        model: "gpt-5",
      },
      createdAt: 1,
      updatedAt: 1,
    });
    const claudePeer = storage.bots.create(user.id, {
      id: newId("bot"),
      name: "SysAdmin",
      avatar: "preset:default",
      instructions: "Respond crisply.",
      projectRole: "worker",
      tools: [],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      safetyPreset: "balanced",
      sandbox: { mode: "sandboxed" },
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "claude-sonnet-4",
      },
      createdAt: 2,
      updatedAt: 2,
    });

    const projectId = newId("project");
    const wsDir = projectWorkspace(dataDir, projectId);
    const wsReal = realpathSync(wsDir);

    const codexFake = fakeRuntime(
      [
        [
          {
            type: "ask",
            id: "native_write",
            approval: {
              tool: "write",
              args: { file_path: join(wsDir, "notes.txt"), content: "hi" },
              risk: "write",
            },
            output: "wrote notes.txt",
          },
          {
            type: "hub",
            name: "mcp_hub_project_message_bot",
            args: {
              botId: claudePeer.id,
              message: "Quick sanity check: say hi back?",
            },
          },
          {
            type: "text",
            text: "Coder finished and checked in with SysAdmin.",
          },
          { type: "done" },
        ],
      ],
      "codex",
    );
    const claudeFake = fakeRuntime(
      [[{ type: "text", text: "Hi from SysAdmin!" }, { type: "done" }]],
      "claude-code",
    );
    const registry = runtimeRegistry([codexFake.adapter, claudeFake.adapter]);
    const resolveHarnessBot = (bot: typeof codexWorker) =>
      resolveHarnessProjectBot(bot, {
        dataDir,
        registry,
        isOwner: (id) => id === user.id,
        isEnabled: () => true,
        logger,
      });

    const agent = createAgentLoop({
      storage,
      stream,
      logger,
      router: {
        call: async () => {
          throw new Error("Never touch device");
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
      hubTools: [thinkTool],
      authorize: () => {
        throw new Error(
          "Auto/yolo native workspace write must not hit authorize",
        );
      },
      runtimes: {
        registry,
        dataDir,
        folders: () => null,
      },
    });

    const projects = createProjects({
      storage,
      stream,
      logger,
      isOwner: (id) => id === user.id,
      resolveHarnessBot,
      leadLoop: () => agent,
      projectWorkspaceDir: (id) => projectWorkspace(dataDir, id),
    });

    const project = projects.repo.createProject(user.id, {
      id: projectId,
      goal: "Say hi together",
      status: "running",
      mode: "bots",
      botTeam: {
        workerBotIds: [codexWorker.id, claudePeer.id],
        autoMatch: true,
      },
      limits: { concurrency: 2, maxTurns: 10, maxAttempts: 4 },
      workspace: { kind: "board" },
      createdAt: 1,
    });
    const card = projects.repo.insertCard(user.id, {
      id: newId("card"),
      projectId: project.id,
      title: "Coder sound off",
      description: "Check workspace and coordinate with SysAdmin",
      doneWhen: "Done",
      deps: [],
      tier: "low",
      tags: [],
      column: "ready",
      preferredBotId: codexWorker.id,
      attempts: 0,
      createdAt: 1,
    });

    const runners = createBoardRunners(project, {
      projects,
      loop: agent,
      bots: storage.bots,
      tools: [thinkTool],
      resolveModel: () => null,
      resolveHarnessBot,
      projectWorkspaceDir: (id) => projectWorkspace(dataDir, id),
      messagePeerBot: projects.messagePeerBot,
    });

    await runners.dispatch(card).done;
    const submitted = projects.repo.getCard(user.id, card.id);
    if (!submitted) throw new Error("Missing submitted card");
    await runners.review(submitted);

    expect(codexFake.opened[0]?.roots).toEqual([wsDir]);
    expect(codexFake.opened[0]?.sandbox.writableRoots).toContain(wsReal);
    expect(codexFake.opened[0]?.approvals?.()).toBe("yolo");
    expect(codexFake.decisions).toEqual(["allow"]);
    expect(codexFake.hubResults[0]).toContain("Hi from SysAdmin!");

    const notes = projects.repo.listNotes(user.id, project.id);
    expect(
      notes.find(
        (n) => n.reason === "Bot message" && n.botId === codexWorker.id,
      )?.text,
    ).toBe("@SysAdmin: Quick sanity check: say hi back?");
    expect(
      notes.find((n) => n.reason === "Bot reply" && n.botId === claudePeer.id)
        ?.text,
    ).toBe("Hi from SysAdmin!");
    expect(projects.repo.getCard(user.id, card.id)?.column).toBe("complete");

    await agent.close();
  } finally {
    storage.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

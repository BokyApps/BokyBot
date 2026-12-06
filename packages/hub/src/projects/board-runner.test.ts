import { expect, test } from "bun:test";
import { type ModelRef, newId, Project } from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { createAgentLoop } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import { memoryStorage, seedTenant } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import { captureLogs } from "../testing.ts";
import { thinkTool } from "../tools/index.ts";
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

test("board outcomes preserve markdown, bind the body to a digest and reject empty work", () => {
  const output = "# Findings\n\n- A result\n- Another result";
  expect(parseBoardOutcome(`${output}\nDONE: Research finished`)).toEqual({
    kind: "done",
    output,
    summary: "Research finished",
    outputDigest: boardOutputDigest(output),
    outputPreview: "# Findings - A result - Another result",
  });
  expect(parseBoardOutcome("DONE: Nothing")).toEqual({ kind: "zero-result" });
  expect(parseBoardOutcome("Just prose")).toEqual({ kind: "malformed" });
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

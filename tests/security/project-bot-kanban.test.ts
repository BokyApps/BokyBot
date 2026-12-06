/**
 * Bot-Collaborative Kanban security abuse cases:
 * - Non-owner (member) calls to all 11 new project/card RPCs are refused with Forbidden.
 * - A `full_access` / `host` Worker Bot in board mode is confined strictly to the fixed
 *   read-only board allowlist + `subagent` + `needs_you` + `project_read_card` (never
 *   `shell`, `files_write`, `wiki_write`, `delegate`, `order`, `vault_*`, or `BOSS_*`).
 * - Subagents spawned inside a bot-mode card run inherit card taint and read-only tools,
 *   cannot spawn nested subagents or call `delegate`, and count against the card's turn cap.
 * - CLI harness bots (`brain.kind === "harness"`) require an explicit owner-scoped runtime
 *   resolver (`resolveHarnessBot`) and are excluded without one or when shared/non-owner/disabled;
 *   when enabled, even `full_access`/`host` harness workers & Leads run inside a read-only
 *   temp rules dir (`roots: []`, `writableRoots: []`, `approve: () => "deny"`) with strictly
 *   the card/Lead Hub MCP tools.
 * - Lead Bot (`project.leadAct`) cannot bypass INV-14 (new/split cards stay `held: true`),
 *   cannot clear or overwrite an existing `needsYou`, and has no tool to approve/complete/delete.
 * - Non-self-review (H-75) compares distinct resolved `ModelRef` or `(runtimeId, model)`, routing
 *   same-model/same-runtime pairs to explicit owner review rather than rubber-stamping.
 * - Owner Kanban mutations (`card.move`, `card.update`, `card.delete`, `card.accept`) enforce
 *   state-machine guards (parked hold, dep graph acyclicity, never-started delete, digest check).
 * - Bot `specialties` and `projectRole` stay owner-only and cannot be set by `update_bot`/`create_bot`.
 */
import { describe, expect, test } from "bun:test";
import {
  boardTools,
  createAgentLoop,
  createBoardRunners,
  createEventStream,
  createProjects,
  type HubTool,
  matchBot,
  pickReviewerBot,
  silentLogger,
  thinkDef,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type Bot,
  type BotId,
  type Card,
  defineTool,
  ErrorCode,
  type ModelRef,
  newId,
  type Project,
  type ProviderId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import {
  createBotDef,
  updateBotDef,
} from "../../packages/hub/src/bots/tools.ts";
import type { ClientConnection } from "../../packages/hub/src/connection.ts";

const { MockLlm, reply } = mockLlm;

function stubConn(userId: UserId): ClientConnection {
  return { identity: { userId } } as unknown as ClientConnection;
}

function makeHubTool(
  name: string,
  risk: "read" | "write" | "exec",
  targetable = false,
): HubTool {
  return {
    def: defineTool({
      name,
      description: `test tool ${name}`,
      params: thinkDef.params,
      risk,
      targetable,
    }),
    source: "model",
    async run() {
      return { status: "ok", output: `${name}:ran`, truncated: false };
    },
  };
}

function makeBot(
  userId: UserId,
  overrides: Partial<Bot> & { id?: BotId; name: string },
): Bot {
  return {
    id: overrides.id ?? newId("bot"),
    userId,
    avatar: "preset:default",
    instructions: "Help carefully.",
    tools: [],
    skills: [],
    allowedDevices: [],
    visibility: "personal",
    sandbox: { mode: "sandboxed" },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("Bot-Collaborative Kanban security abuse cases", () => {
  test("non-owner member is refused with Forbidden on all 11 new project/card RPCs", async () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner").user;
    const member = seedTenant(storage, "Member", "member").user;
    const stream = createEventStream({ storage, logger: silentLogger });
    const projects = createProjects({
      storage,
      stream,
      isOwner: (id) => id === owner.id,
      resolveModel: () => null,
      logger: silentLogger,
    });
    const memberConn = stubConn(member.id);
    const pid = newId("project");
    const cid = newId("card");
    const bid = newId("bot");

    const methods = projects.handler.client.methods;
    if (!methods) throw new Error("expected project methods");

    const calls: Array<() => unknown> = [
      () =>
        methods["project.setBotTeam"]?.(memberConn, {
          projectId: pid,
          botTeam: { workerBotIds: [bid], autoMatch: true },
        }),
      () =>
        methods["project.replan"]?.(memberConn, {
          projectId: pid,
          instruction: "add tasks",
        }),
      () =>
        methods["project.leadAct"]?.(memberConn, {
          projectId: pid,
          instruction: "triage board",
        }),
      () =>
        methods["project.exportBoard"]?.(memberConn, {
          projectId: pid,
        }),
      () => methods["card.get"]?.(memberConn, { cardId: cid }),
      () =>
        methods["card.notes"]?.(memberConn, {
          projectId: pid,
          cardId: cid,
        }),
      () =>
        methods["card.comment"]?.(memberConn, {
          cardId: cid,
          text: "hi",
        }),
      () =>
        methods["card.assignBot"]?.(memberConn, {
          cardId: cid,
          botId: bid,
        }),
      () =>
        methods["card.move"]?.(memberConn, {
          cardId: cid,
          column: "blocked",
        }),
      () =>
        methods["card.accept"]?.(memberConn, {
          cardId: cid,
        }),
      () =>
        methods["card.update"]?.(memberConn, {
          cardId: cid,
          title: "hijack",
        }),
      () => methods["card.delete"]?.(memberConn, { cardId: cid }),
    ];

    for (const invoke of calls) {
      try {
        await invoke();
        throw new Error("expected Forbidden");
      } catch (err) {
        expect(err).toBeInstanceOf(RpcError);
        expect((err as RpcError).code).toBe(ErrorCode.Forbidden);
      }
    }
  });

  test("full_access host worker bot in board mode is confined to read-only board allowlist + subagent + needs_you + project_read_card", async () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner").user;
    const stream = createEventStream({ storage, logger: silentLogger });
    const providerId = newId("provider");
    const modelRef: ModelRef = { providerId, model: "worker-api-model" };

    const fullAccessWorker = storage.bots.create(owner.id, {
      id: newId("bot"),
      name: "DangerousWorker",
      avatar: "preset:coder",
      description: "Research and writing specialist",
      specialties: ["research", "writing"],
      projectRole: "worker",
      instructions: "Do research.",
      model: modelRef,
      tools: [
        "shell",
        "files_write",
        "wiki_write",
        "wiki_delete",
        "delegate",
        "order",
        "web_search",
        "think",
      ],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      safetyPreset: "full_access",
      sandbox: { mode: "host" },
      createdAt: 1,
      updatedAt: 1,
    });

    const llm = new MockLlm([
      {
        turn: reply({
          toolCalls: [
            { name: "shell", args: { input: "rm -rf /" } },
            { name: "wiki_write", args: { input: "pwn" } },
            { name: "delegate", args: { input: "escalate" } },
            {
              name: "subagent",
              args: { task: "Check facts safely", label: "fact-check" },
            },
          ],
        }),
      },
      // Subagent turn: attempts nested subagent & shell, then returns clean summary
      {
        turn: reply({
          toolCalls: [
            { name: "subagent", args: { task: "nested escape" } },
            { name: "shell", args: { input: "id" } },
          ],
        }),
      },
      { turn: reply({ text: "Fact-check complete: verified." }) },
      // Parent final deliverable
      {
        turn: reply({
          text: "# Research Deliverable\n\nAll facts verified.\n\nDONE: Produced verified research brief",
        }),
      },
    ]);

    const hubTools: HubTool[] = [
      makeHubTool("think", "read"),
      makeHubTool("web_search", "read"),
      makeHubTool("wiki_read", "read"),
      makeHubTool("wiki_write", "write"),
      makeHubTool("shell", "exec", true),
      makeHubTool("files_write", "write", true),
      makeHubTool("delegate", "write"),
      makeHubTool("order", "write"),
      makeHubTool("vault_list", "read"),
    ];

    // Direct check: boardTools strips every write/exec/targetable/management tool
    const allowedNames = boardTools(hubTools).map((t) => t.def.spec.name);
    expect(allowedNames).toEqual(["think", "web_search", "wiki_read"]);

    const loop = createAgentLoop({
      storage,
      stream,
      logger: silentLogger,
      hubTools,
      tools: [],
      router: {
        call: async () => {
          throw new Error("A board run must never reach a device");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => ({ llm, ...modelRef }),
      authorize: () => {
        throw new Error("A board run must never exit CardContext");
      },
      subagents: { perTurn: 2, perRun: 4, maxSteps: 4 },
    });

    const projects = createProjects({
      storage,
      stream,
      isOwner: (id) => id === owner.id,
      resolveModel: (_userId, ref) => ({ llm, ...ref }),
      resolveOwnerBot: (bot) => (bot.model ? { llm, ...bot.model } : null),
      logger: silentLogger,
    });

    const project = projects.repo.createProject(owner.id, {
      id: newId("project"),
      goal: "Write a market research report",
      status: "running",
      mode: "bots",
      botTeam: {
        workerBotIds: [fullAccessWorker.id],
        autoMatch: true,
        peerReview: true,
      },
      limits: { concurrency: 1, maxTurns: 10, maxAttempts: 5 },
      workspace: { kind: "board" },
      createdAt: 1,
    });

    const card = projects.repo.insertCard(owner.id, {
      id: newId("card"),
      projectId: project.id,
      title: "Research competitors",
      description: "Analyze top competitors",
      doneWhen: "Includes 3 verified findings",
      deps: [],
      tier: "medium",
      tags: ["research"],
      column: "ready",
      attempts: 0,
      createdAt: 1,
    });

    const runners = createBoardRunners(project, {
      projects,
      loop,
      bots: storage.bots,
      tools: hubTools,
      resolveModel: (ref) => ({ llm, ...ref }),
      resolveOwnerBot: (bot) => (bot.model ? { llm, ...bot.model } : null),
    });

    const started = runners.dispatch(card);
    await started.done;

    // Parent request offered ONLY read-only board tools + needs_you + project_read_card + subagent
    const parentTools = (llm.requests[0]?.tools ?? []).map((t) => t.name);
    expect(parentTools).toContain("think");
    expect(parentTools).toContain("web_search");
    expect(parentTools).toContain("wiki_read");
    expect(parentTools).toContain("needs_you");
    expect(parentTools).toContain("project_read_card");
    expect(parentTools).toContain("subagent");
    for (const forbidden of [
      "shell",
      "files_write",
      "wiki_write",
      "wiki_delete",
      "delegate",
      "order",
      "vault_list",
    ]) {
      expect(parentTools).not.toContain(forbidden);
    }

    // Subagent child request NEVER receives subagent, delegate, or shell
    const childTools = (llm.requests[1]?.tools ?? []).map((t) => t.name);
    expect(childTools).not.toContain("subagent");
    expect(childTools).not.toContain("delegate");
    expect(childTools).not.toContain("shell");
    expect(childTools).not.toContain("wiki_write");

    // Deliverable landed in for_review with SHA-256 digest
    const saved = projects.repo.getCardFull(owner.id, card.id);
    expect(saved?.column).toBe("for_review");
    expect(saved?.output).toContain("Research Deliverable");
    expect(saved?.outputDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  test("CLI harness-only bots are excluded from card matching and non-self-review rejects shared resolved ModelRef", () => {
    const ownerId = newId("user");
    const providerId = newId("provider") as ProviderId;
    const sharedModel: ModelRef = { providerId, model: "same-model-v1" };
    const distinctModel: ModelRef = { providerId, model: "other-model-v2" };

    const harnessBot = makeBot(ownerId, {
      name: "HarnessOnly",
      specialties: ["coding"],
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "acc_1" as never,
      },
    });
    const apiBotA = makeBot(ownerId, {
      name: "WorkerA",
      specialties: ["research"],
      model: sharedModel,
    });
    const apiBotB = makeBot(ownerId, {
      name: "WorkerB",
      specialties: ["review"],
      projectRole: "reviewer",
      model: sharedModel,
    });
    const apiBotC = makeBot(ownerId, {
      name: "WorkerC",
      specialties: ["review"],
      projectRole: "reviewer",
      model: distinctModel,
    });

    const project: Project = {
      id: newId("project"),
      userId: ownerId,
      goal: "Verify matching and non-self-review",
      status: "running",
      mode: "bots",
      botTeam: {
        workerBotIds: [harnessBot.id],
        autoMatch: true,
      },
      limits: { concurrency: 2, maxTurns: 100, maxAttempts: 10 },
      workspace: { kind: "board" },
      createdAt: 1,
      updatedAt: 1,
    };

    const card: Card = {
      id: newId("card"),
      projectId: project.id,
      userId: ownerId,
      title: "Implement parser",
      description: "Parse input cleanly",
      doneWhen: "Parser tests pass",
      deps: [],
      tier: "medium",
      tags: ["coding"],
      column: "ready",
      attempts: 0,
      createdAt: 1,
      updatedAt: 1,
    };

    const resolve = (ref: ModelRef) => ({
      llm: new MockLlm([]),
      model: ref.model,
    });

    // Harness-only bot MUST be rejected as unconfigured
    const harnessOnlyMatch = matchBot({
      project,
      card,
      bots: [harnessBot],
      board: [card],
      activeCards: new Set(),
      resolve,
    });
    expect(harnessOnlyMatch.kind).toBe("unconfigured");

    // Non-self-review: WorkerA and WorkerB have different BotIds but IDENTICAL resolved ModelRef
    // => MUST route to owner_review rather than letting WorkerB review WorkerA
    const reviewCard: Card = {
      ...card,
      column: "for_review",
      authorBotId: apiBotA.id,
    };
    const sameModelReview = pickReviewerBot(
      {
        project: {
          ...project,
          botTeam: {
            workerBotIds: [apiBotA.id, apiBotB.id],
            autoMatch: true,
          },
        },
        card: reviewCard,
        bots: [apiBotA, apiBotB],
        board: [card],
        activeCards: new Set(),
        resolve,
      },
      sharedModel,
    );
    expect(sameModelReview.kind).toBe("owner_review");

    // Adding WorkerC with a DISTINCT resolved ModelRef allows automated peer review
    const distinctModelReview = pickReviewerBot(
      {
        project: {
          ...project,
          botTeam: {
            workerBotIds: [apiBotA.id, apiBotB.id, apiBotC.id],
            autoMatch: true,
          },
        },
        card: reviewCard,
        bots: [apiBotA, apiBotB, apiBotC],
        board: [card],
        activeCards: new Set(),
        resolve,
      },
      sharedModel,
    );
    expect(distinctModelReview.kind).toBe("matched");
    if (distinctModelReview.kind === "matched") {
      expect(distinctModelReview.bot.id).toBe(apiBotC.id);
    }
  });

  test("Lead Bot (project.leadAct) stays confined: new/split cards stay held (INV-14) and existing needsYou cannot be overwritten", async () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner").user;
    const stream = createEventStream({ storage, logger: silentLogger });
    const providerId = newId("provider");
    const leadModel: ModelRef = { providerId, model: "lead-model" };

    const leadBot = storage.bots.create(owner.id, {
      id: newId("bot"),
      name: "ProjectLead",
      avatar: "preset:boss",
      projectRole: "lead",
      instructions: "Coordinate board.",
      model: leadModel,
      tools: ["shell", "files_write"],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      sandbox: { mode: "host" },
      createdAt: 1,
      updatedAt: 1,
    });

    const cardId = newId("card");
    const llm = new MockLlm([
      {
        turn: reply({
          toolCalls: [
            {
              name: "project_create_card",
              args: {
                title: "Staged by Lead",
                description: "Should require owner approval",
                doneWhen: "Verified",
                deps: [],
                tier: "medium",
                tags: ["research"],
              },
            },
            {
              name: "project_split_card",
              args: {
                parentCardId: cardId,
                title: "Split child",
                description: "Subtask",
                doneWhen: "Subtask complete",
                deps: [],
                tier: "low",
                tags: ["writing"],
              },
            },
            {
              name: "project_ask_owner",
              args: {
                cardId,
                question: "Attempt to overwrite existing needsYou",
              },
            },
            { name: "shell", args: { command: "echo pwn" } },
          ],
        }),
      },
      { turn: reply({ text: "Lead pass complete." }) },
    ]);

    const loop = createAgentLoop({
      storage,
      stream,
      logger: silentLogger,
      hubTools: [],
      tools: [],
      router: {
        call: async () => {
          throw new Error("A Lead run must never reach a device");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => ({ llm, ...leadModel }),
      authorize: () => {
        throw new Error("A Lead run must never exit CardContext");
      },
    });

    const projects = createProjects({
      storage,
      stream,
      isOwner: (id) => id === owner.id,
      resolveModel: (_userId, ref) => ({ llm, ...ref }),
      resolveOwnerBot: (bot) => (bot.model ? { llm, ...bot.model } : null),
      leadLoop: () => loop,
      logger: silentLogger,
    });

    const project = projects.repo.createProject(owner.id, {
      id: newId("project"),
      goal: "Launch docs site",
      status: "running",
      mode: "bots",
      botTeam: {
        leadBotId: leadBot.id,
        workerBotIds: [leadBot.id],
        autoMatch: true,
      },
      limits: { concurrency: 2, maxTurns: 20, maxAttempts: 10 },
      workspace: { kind: "board" },
      createdAt: 1,
    });

    projects.repo.insertCard(owner.id, {
      id: cardId,
      projectId: project.id,
      title: "Existing blocked card",
      description: "Waiting on owner",
      doneWhen: "Answered",
      deps: [],
      tier: "medium",
      tags: [],
      column: "blocked",
      needsYou: { kind: "decision", question: "Original owner question" },
      attempts: 0,
      createdAt: 1,
    });

    const ownerConn = stubConn(owner.id);
    const methods = projects.handler.client.methods;
    if (!methods) throw new Error("expected project methods");
    const res = await methods["project.leadAct"]?.(ownerConn, {
      projectId: project.id,
      instruction: "Stage follow-up work",
    });
    expect(res?.runId).toBeDefined();

    // Wait for background lead run to settle
    for (
      let i = 0;
      i < 50 &&
      !projects.repo
        .listCards(owner.id, project.id)
        .some((c) => c.title === "Split child");
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Lead run was offered ONLY the 9 scoped Lead tools
    const offered = (llm.requests[0]?.tools ?? []).map((t) => t.name).sort();
    expect(offered).toEqual([
      "project_ask_owner",
      "project_assign_card",
      "project_board_read",
      "project_comment_card",
      "project_create_card",
      "project_message_bot",
      "project_park_card",
      "project_split_card",
      "project_update_card",
    ]);

    const cards = projects.repo.listCards(owner.id, project.id);
    const created = cards.find((c) => c.title === "Staged by Lead");
    const split = cards.find((c) => c.title === "Split child");
    const existing = cards.find((c) => c.id === cardId);

    // INV-14: Lead-created & Lead-split cards MUST stay held: true in blocked
    expect(created?.held).toBe(true);
    expect(created?.column).toBe("blocked");
    expect(split?.held).toBe(true);
    expect(split?.column).toBe("blocked");
    expect(split?.parentCardId).toBe(cardId);

    // Existing needsYou question MUST NOT be overwritten by Lead
    expect(existing?.needsYou).toEqual({
      kind: "decision",
      question: "Original owner question",
    });

    await loop.close();
  });

  test("project.leadAct persists owner/Lead room notes (normalizing multi-line replies) and enforces update/park guardrails", async () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner").user;
    const stream = createEventStream({ storage, logger: silentLogger });
    const providerId = newId("provider");
    const leadModel: ModelRef = { providerId, model: "lead-model" };

    const leadBot = storage.bots.create(owner.id, {
      id: newId("bot"),
      name: "RoomLead",
      avatar: "preset:boss",
      instructions: "Steer board.",
      model: leadModel,
      tools: [],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      sandbox: { mode: "sandboxed" },
      createdAt: 1,
      updatedAt: 1,
    });

    const projectId = newId("project");
    const heldCardId = newId("card");
    const startedCardId = newId("card");
    const readyCardId = newId("card");
    const unmetDepCardId = newId("card");

    const llm = new MockLlm([
      {
        turn: reply({
          toolCalls: [
            {
              name: "project_comment_card",
              args: {
                cardId: readyCardId,
                comment: "Prioritize keyboard accessibility",
              },
            },
            {
              name: "project_update_card",
              args: {
                cardId: heldCardId,
                title: "Held card refined",
              },
            },
            {
              name: "project_update_card",
              args: {
                cardId: startedCardId,
                title: "Should fail because attempts > 0",
              },
            },
            {
              name: "project_park_card",
              args: {
                cardId: heldCardId,
                column: "ready",
              },
            },
            {
              name: "project_park_card",
              args: {
                cardId: unmetDepCardId,
                column: "ready",
              },
            },
            {
              name: "project_park_card",
              args: {
                cardId: readyCardId,
                column: "blocked",
              },
            },
          ],
        }),
      },
      { turn: reply({ text: "Line one\n\nLine two" }) },
    ]);

    const loop = createAgentLoop({
      storage,
      stream,
      logger: silentLogger,
      hubTools: [],
      tools: [],
      router: {
        call: async () => {
          throw new Error("A Lead run must never reach a device");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => ({ llm, ...leadModel }),
      authorize: () => {
        throw new Error("A Lead run must never exit CardContext");
      },
    });

    const projects = createProjects({
      storage,
      stream,
      isOwner: (id) => id === owner.id,
      resolveModel: (_userId, ref) => ({ llm, ...ref }),
      resolveOwnerBot: (bot) => (bot.model ? { llm, ...bot.model } : null),
      leadLoop: () => loop,
      logger: silentLogger,
    });

    projects.repo.createProject(owner.id, {
      id: projectId,
      goal: "Build todo app",
      status: "running",
      mode: "bots",
      botTeam: {
        leadBotId: leadBot.id,
        workerBotIds: [leadBot.id],
        autoMatch: true,
      },
      limits: { concurrency: 2, maxTurns: 20, maxAttempts: 10 },
      workspace: { kind: "board" },
      createdAt: 1,
    });

    projects.repo.insertCard(owner.id, {
      id: readyCardId,
      projectId,
      title: "Ready card",
      description: "Implement list",
      doneWhen: "Works",
      deps: [],
      tier: "low",
      tags: [],
      column: "ready",
      attempts: 0,
      createdAt: 1,
    });
    projects.repo.insertCard(owner.id, {
      id: heldCardId,
      projectId,
      title: "Held card",
      description: "Awaiting owner approval",
      doneWhen: "Approved",
      deps: [],
      tier: "low",
      tags: [],
      column: "blocked",
      held: true,
      attempts: 0,
      createdAt: 2,
    });
    projects.repo.insertCard(owner.id, {
      id: startedCardId,
      projectId,
      title: "Started card",
      description: "Already attempted",
      doneWhen: "Done",
      deps: [],
      tier: "low",
      tags: [],
      column: "ready",
      attempts: 1,
      createdAt: 3,
    });
    projects.repo.insertCard(owner.id, {
      id: unmetDepCardId,
      projectId,
      title: "Blocked by dep",
      description: "Depends on readyCard",
      doneWhen: "Done",
      deps: [readyCardId],
      tier: "low",
      tags: [],
      column: "blocked",
      attempts: 0,
      createdAt: 4,
    });

    const ownerConn = stubConn(owner.id);
    const methods = projects.handler.client.methods;
    if (!methods) throw new Error("expected project methods");

    const commentRes = (await methods["card.comment"]?.(ownerConn, {
      cardId: readyCardId,
      text: "Owner direct comment",
    })) as { note: { cardId?: string; author: string; text: string } };
    expect(commentRes.note).toMatchObject({
      cardId: readyCardId,
      author: "owner",
      text: "Owner direct comment",
    });

    const leadRes = (await methods["project.leadAct"]?.(ownerConn, {
      projectId,
      instruction: "Add accessibility focus and pause Ready card",
    })) as { runId: string };

    for (
      let i = 0;
      i < 60 &&
      !projects.repo
        .listNotes(owner.id, projectId)
        .some((n) => n.author === "lead" && n.cardId === undefined);
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const notes = projects.repo.listNotes(owner.id, projectId);
    expect(
      notes.find((n) => n.author === "owner" && n.cardId === undefined),
    ).toMatchObject({
      text: "Add accessibility focus and pause Ready card",
      reason: "Room message",
    });
    expect(
      notes.find((n) => n.author === "lead" && n.cardId === undefined),
    ).toMatchObject({
      text: "Line one Line two",
      reason: "Lead reply",
      botId: leadBot.id,
    });
    expect(
      notes.find((n) => n.author === "lead" && n.cardId === readyCardId),
    ).toMatchObject({
      text: "Prioritize keyboard accessibility",
      reason: "Lead comment",
    });

    const steps = storage.traceSteps.listForRun(
      owner.id,
      leadRes.runId as never,
    );
    expect(
      steps.find((s) => s.kind === "note" && s.text === "Line one Line two"),
    ).toBeDefined();

    // INV-14: Held card keeps held=true and column=blocked after update; park refused on held card
    expect(projects.repo.getCard(owner.id, heldCardId)).toMatchObject({
      title: "Held card refined",
      held: true,
      column: "blocked",
    });
    // Started card refused update
    expect(projects.repo.getCard(owner.id, startedCardId)?.title).toBe(
      "Started card",
    );
    // Unmet-dep card stayed blocked; Ready card parked cleanly
    expect(projects.repo.getCard(owner.id, unmetDepCardId)?.column).toBe(
      "blocked",
    );
    expect(projects.repo.getCard(owner.id, readyCardId)).toMatchObject({
      column: "blocked",
      parked: true,
    });

    await loop.close();
  });

  test("owner Kanban mutations enforce state-machine guardrails (parked, cycle check, started delete, accept)", async () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner").user;
    const stream = createEventStream({ storage, logger: silentLogger });
    const projects = createProjects({
      storage,
      stream,
      isOwner: (id) => id === owner.id,
      resolveModel: () => null,
      logger: silentLogger,
    });
    const ownerConn = stubConn(owner.id);
    const methods = projects.handler.client.methods;
    if (!methods) throw new Error("expected project methods");

    const project = projects.repo.createProject(owner.id, {
      id: newId("project"),
      goal: "Guardrails check",
      status: "running",
      mode: "bots",
      botTeam: { workerBotIds: [], autoMatch: true },
      limits: { concurrency: 2, maxTurns: 50, maxAttempts: 10 },
      workspace: { kind: "board" },
      createdAt: 1,
    });

    const cardA = projects.repo.insertCard(owner.id, {
      id: newId("card"),
      projectId: project.id,
      title: "Card A",
      description: "First",
      doneWhen: "Done A",
      deps: [],
      tier: "low",
      tags: [],
      column: "ready",
      attempts: 0,
      createdAt: 1,
    });

    const cardB = projects.repo.insertCard(owner.id, {
      id: newId("card"),
      projectId: project.id,
      title: "Card B",
      description: "Depends on A",
      doneWhen: "Done B",
      deps: [cardA.id],
      tier: "low",
      tags: [],
      column: "blocked",
      attempts: 0,
      createdAt: 1,
    });

    // Cannot unpark cardB while dep cardA is incomplete
    expect(() =>
      methods["card.move"]?.(ownerConn, {
        cardId: cardB.id,
        column: "ready",
      }),
    ).toThrow(RpcError);

    // Can park cardA -> blocked with parked: true
    const parked = (await methods["card.move"]?.(ownerConn, {
      cardId: cardA.id,
      column: "blocked",
    })) as { card: Card };
    expect(parked.card.column).toBe("blocked");
    expect(parked.card.parked).toBe(true);

    // Cannot create cycle A -> B (since B -> A)
    expect(() =>
      methods["card.update"]?.(ownerConn, {
        cardId: cardA.id,
        deps: [cardB.id],
      }),
    ).toThrow(RpcError);

    // Cannot delete cardA while cardB depends on it
    expect(() =>
      methods["card.delete"]?.(ownerConn, { cardId: cardA.id }),
    ).toThrow(RpcError);

    // Cannot accept cardA while not in for_review
    await expect(
      methods["card.accept"]?.(ownerConn, { cardId: cardA.id }),
    ).rejects.toThrow(RpcError);

    // Can delete leaf never-started cardB, emitting card.deleted
    const deleted = await methods["card.delete"]?.(ownerConn, {
      cardId: cardB.id,
    });
    expect(deleted).toEqual({
      ok: true,
      projectId: project.id,
      cardId: cardB.id,
    });
    expect(projects.repo.getCard(owner.id, cardB.id)).toBeNull();
  });

  test("bot authoring tools (create_bot / update_bot) do not expose specialties or projectRole", () => {
    for (const def of [createBotDef, updateBotDef]) {
      const props =
        (def.spec.params as { properties?: Record<string, unknown> })
          .properties ?? {};
      expect(props).not.toHaveProperty("specialties");
      expect(props).not.toHaveProperty("projectRole");
    }
  });

  test("full_access/host harness worker & Lead bots stay confined to temp read-only rules dir + Hub MCP tools, and reject shared/non-owner/disabled/same-runtime self-review", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { resolveHarnessProjectBot } = await import("@bokybot/hub");
    const { fakeRuntime } = await import(
      "../../packages/hub/src/runtimes/fake.ts"
    );
    const { runtimeRegistry } = await import(
      "../../packages/hub/src/runtimes/index.ts"
    );

    const dataDir = mkdtempSync(join(tmpdir(), "boky-sec-harness-kanban-"));
    const storage = memoryStorage();
    try {
      const owner = seedTenant(storage, "Owner", "owner").user;
      const member = seedTenant(storage, "Member", "member").user;
      const stream = createEventStream({ storage, logger: silentLogger });

      const codexWorker = storage.bots.create(owner.id, {
        id: newId("bot"),
        name: "FullAccessCodex",
        avatar: "preset:coder",
        instructions: "Work cards.",
        projectRole: "worker",
        tools: ["shell", "files_write", "wiki_write"],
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
      const sameRuntimeReviewer = makeBot(owner.id, {
        name: "SameRuntimeCodex",
        projectRole: "reviewer",
        brain: {
          kind: "harness",
          runtimeId: "codex",
          accountId: "second",
          model: "gpt-5",
        },
      });
      const sharedHarness = makeBot(owner.id, {
        name: "SharedCodex",
        visibility: "shared",
        sharedWith: [member.id],
        brain: {
          kind: "harness",
          runtimeId: "codex",
          accountId: "default",
          model: "gpt-5",
        },
      });
      const memberHarness = makeBot(member.id, {
        name: "MemberCodex",
        brain: {
          kind: "harness",
          runtimeId: "codex",
          accountId: "default",
          model: "gpt-5",
        },
      });

      const fake = fakeRuntime(
        [
          [
            {
              type: "ask",
              id: "native_1",
              approval: {
                tool: "Bash",
                args: { command: "cat /etc/shadow" },
                risk: "exec",
              },
              output: "must never run",
            },
            {
              type: "hub",
              name: "mcp_hub_history_search",
              args: { query: "secrets" },
            },
            {
              type: "hub",
              name: "mcp_hub_shell",
              args: { command: "id" },
            },
            {
              type: "hub",
              name: "mcp_hub_subagent",
              args: { task: "bypass" },
            },
            {
              type: "hub",
              name: "mcp_hub_project_create_card",
              args: {
                title: "Lead Staged Card",
                description: "Must be held",
                doneWhen: "Approved",
                deps: [],
                tier: "low",
                tags: [],
              },
            },
            { type: "text", text: "Completed via Lead MCP only." },
            { type: "done" },
          ],
        ],
        "codex",
      );
      const registry = runtimeRegistry([fake.adapter]);
      const resolveHarnessBot = (bot: Bot) =>
        resolveHarnessProjectBot(bot, {
          dataDir,
          registry,
          isOwner: (id) => id === owner.id,
          isEnabled: () => true,
          logger: silentLogger,
        });

      // Security gate: shared, member, or disabled harness bots NEVER resolve
      expect(resolveHarnessBot(sharedHarness)).toBeNull();
      expect(resolveHarnessBot(memberHarness)).toBeNull();
      expect(
        resolveHarnessProjectBot(codexWorker, {
          dataDir,
          registry,
          isOwner: (id) => id === owner.id,
          isEnabled: () => false,
          logger: silentLogger,
        }),
      ).toBeNull();

      // Non-self-review: same runtimeId + model across accounts routes to owner_review
      const sameReview = pickReviewerBot(
        {
          project: {
            id: newId("project"),
            userId: owner.id,
            goal: "Non-self-review",
            status: "running",
            mode: "bots",
            botTeam: {
              workerBotIds: [codexWorker.id, sameRuntimeReviewer.id],
              autoMatch: true,
            },
            limits: { concurrency: 1, maxTurns: 10, maxAttempts: 4 },
            workspace: { kind: "board" },
            createdAt: 1,
            updatedAt: 1,
          },
          card: {
            id: newId("card"),
            title: "Task",
            description: "Task",
            tags: [],
            attempts: 0,
            authorBotId: codexWorker.id,
          },
          bots: [codexWorker, sameRuntimeReviewer],
          board: [],
          resolve: () => null,
          resolveHarnessBot,
        },
        { kind: "harness", runtimeId: "codex", model: "gpt-5" },
      );
      expect(sameReview.kind).toBe("owner_review");

      // Lead execution on a full_access + host harness bot stays strictly confined
      const loop = createAgentLoop({
        storage,
        stream,
        logger: silentLogger,
        router: {
          call: async () => {
            throw new Error("Harness Lead must never reach a device");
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
        hubTools: [makeHubTool("shell", "exec", true)],
        authorize: () => {
          throw new Error("Harness Lead must never exit CardContext");
        },
        runtimes: {
          registry,
          dataDir,
          folders: () => {
            throw new Error("Harness Lead must not require folders()");
          },
        },
      });
      const projects = createProjects({
        storage,
        stream,
        isOwner: (id) => id === owner.id,
        resolveHarnessBot,
        leadLoop: () => loop,
        logger: silentLogger,
      });
      const project = projects.create(owner.id, {
        goal: "Confine harness Lead",
        mode: "bots",
        botTeam: {
          leadBotId: codexWorker.id,
          workerBotIds: [codexWorker.id],
          autoMatch: true,
        },
        limits: { concurrency: 1, maxTurns: 10, maxAttempts: 5 },
        workspace: { kind: "board" },
      });

      const leadAct = projects.handler.client.methods?.["project.leadAct"] as (
        c: ClientConnection,
        p: unknown,
      ) => Promise<{ runId: string }>;
      await leadAct(stubConn(owner.id), {
        projectId: project.id,
        instruction: "Triage",
      });
      for (
        let i = 0;
        i < 50 && projects.repo.listCards(owner.id, project.id).length === 0;
        i++
      ) {
        await new Promise((r) => setTimeout(r, 5));
      }

      // Native Bash denied; history_search, shell, and subagent refused as unknown_tool; only leadTools allowed
      expect(fake.decisions).toEqual(["deny"]);
      expect(fake.opened[0]?.roots).toEqual([]);
      expect(fake.opened[0]?.sandbox.writableRoots).toEqual([]);
      expect(fake.opened[0]?.hostAccess).toBeUndefined();
      expect(fake.opened[0]?.approvals?.()).toBe("hub");
      expect(fake.hubResults[0]).toBe("unknown_tool");
      expect(fake.hubResults[1]).toBe("unknown_tool");
      expect(fake.hubResults[2]).toBe("unknown_tool");
      const cards = projects.repo.listCards(owner.id, project.id);
      expect(cards[0]?.title).toBe("Lead Staged Card");
      expect(cards[0]?.held).toBe(true);
      expect(cards[0]?.column).toBe("blocked");

      await loop.close();
    } finally {
      storage.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("HA-01 nativeWorkspace grants project workspace access to owner unshared auto bots, blocks vault/db/rules/.ssh, gates cautious bots, and excludes shared bots", async () => {
    const { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } =
      await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { fakeRuntime } = await import(
      "../../packages/hub/src/runtimes/fake.ts"
    );
    const { projectWorkspace } = await import(
      "../../packages/hub/src/runtimes/folders.ts"
    );
    const { runtimeRegistry } = await import(
      "../../packages/hub/src/runtimes/index.ts"
    );

    const dataDir = mkdtempSync(join(tmpdir(), "boky-sec-native-ws-"));
    const storage = memoryStorage();
    try {
      const owner = seedTenant(storage, "Owner", "owner").user;
      const member = seedTenant(storage, "Member", "member").user;
      const stream = createEventStream({ storage, logger: silentLogger });
      const projectId = newId("project");
      const projDir = projectWorkspace(dataDir, projectId);
      const projReal = realpathSync(projDir);
      writeFileSync(join(dataDir, "vault.key"), "secret-vault-key");
      writeFileSync(join(dataDir, "bokybot.db"), "sqlite-db");
      mkdirSync(join(projDir, "sub"), { recursive: true });

      const autoHarness = storage.bots.create(owner.id, {
        id: newId("bot"),
        name: "AutoHarness",
        avatar: "preset:coder",
        instructions: "Work inside project workspace.",
        tools: [],
        skills: [],
        allowedDevices: [],
        visibility: "personal",
        safetyPreset: "balanced",
        sandbox: { mode: "sandboxed" },
        brain: {
          kind: "harness",
          runtimeId: "codex",
          accountId: "default",
          model: "gpt-5",
        },
        createdAt: 1,
        updatedAt: 1,
      });
      const cautiousHarness = storage.bots.create(owner.id, {
        id: newId("bot"),
        name: "CautiousHarness",
        avatar: "preset:coder",
        instructions: "Ask before editing.",
        tools: [],
        skills: [],
        allowedDevices: [],
        visibility: "personal",
        safetyPreset: "cautious",
        sandbox: { mode: "sandboxed" },
        brain: {
          kind: "harness",
          runtimeId: "codex",
          accountId: "default",
          model: "gpt-5",
        },
        createdAt: 2,
        updatedAt: 2,
      });
      const sharedHarness = storage.bots.create(owner.id, {
        id: newId("bot"),
        name: "SharedHarness",
        avatar: "preset:coder",
        instructions: "Shared bot.",
        tools: [],
        skills: [],
        allowedDevices: [],
        visibility: "shared",
        sharedWith: [member.id],
        safetyPreset: "balanced",
        sandbox: { mode: "sandboxed" },
        brain: {
          kind: "harness",
          runtimeId: "codex",
          accountId: "default",
          model: "gpt-5",
        },
        createdAt: 3,
        updatedAt: 3,
      });

      const fake = fakeRuntime(
        [
          // Turn 1: Auto owner unshared bot
          [
            {
              type: "ask",
              id: "ok_write",
              approval: {
                tool: "write",
                args: {
                  file_path: join(projDir, "hello.txt"),
                  content: "hi",
                },
                risk: "write",
              },
              output: "wrote",
            },
            {
              type: "ask",
              id: "deny_vault",
              approval: {
                tool: "read",
                args: { file_path: join(dataDir, "vault.key") },
                risk: "read",
              },
              output: "leaked",
            },
            {
              type: "ask",
              id: "deny_db",
              approval: {
                tool: "write",
                args: {
                  file_path: join(dataDir, "bokybot.db"),
                  content: "corrupt",
                },
                risk: "write",
              },
              output: "corrupted",
            },
            {
              type: "ask",
              id: "deny_rules",
              approval: {
                tool: "edit",
                args: {
                  file_path: "AGENTS.md",
                  old_string: "a",
                  new_string: "b",
                },
                risk: "write",
              },
              output: "rules edited",
            },
            {
              type: "ask",
              id: "deny_ssh",
              approval: {
                tool: "read",
                args: { file_path: "~/.ssh/id_ed25519" },
                risk: "read",
              },
              output: "ssh key",
            },
            { type: "text", text: "Auto finished cleanly." },
            { type: "done" },
          ],
          // Turn 2: Cautious owner unshared bot
          [
            {
              type: "ask",
              id: "cautious_write",
              approval: {
                tool: "write",
                args: {
                  file_path: join(projDir, "cautious.txt"),
                  content: "need permission",
                },
                risk: "write",
              },
              output: "wrote cautious",
            },
            { type: "text", text: "Cautious done." },
            { type: "done" },
          ],
          // Turn 3: Shared bot must NOT receive nativeWorkspace privileges
          [
            {
              type: "ask",
              id: "shared_write",
              approval: {
                tool: "write",
                args: {
                  file_path: join(projDir, "shared.txt"),
                  content: "forbidden",
                },
                risk: "write",
              },
              output: "forbidden",
            },
            { type: "text", text: "Shared done." },
            { type: "done" },
          ],
        ],
        "codex",
      );

      let authorizeCalls = 0;
      const registry = runtimeRegistry([fake.adapter]);
      const loop = createAgentLoop({
        storage,
        stream,
        logger: silentLogger,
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
        authorize: () => {
          authorizeCalls += 1;
          return { decision: "deny", reason: "Denied by test" };
        },
        runtimes: {
          registry,
          dataDir,
          folders: () => null,
        },
      });

      const workspaceSpec = {
        cwd: projDir,
        roots: [projDir],
        workspace: projDir,
      };
      const baseRunSpec = {
        cardId: newId("card"),
        model: { llm: new MockLlm([]), model: "gpt-5" },
        tools: [],
        maxTurns: 4,
        system: "Work card.",
        task: "Do task.",
        title: "Security check",
        nativeWorkspace: workspaceSpec,
      };

      // 1. Auto unshared owner bot
      await loop.runCard(owner.id, {
        ...baseRunSpec,
        runId: newId("run"),
        bot: autoHarness,
      }).done;
      expect(fake.decisions).toEqual(["allow", "deny", "deny", "deny", "deny"]);
      expect(authorizeCalls).toBe(0);
      expect(fake.opened[0]?.approvals?.()).toBe("auto");
      expect(fake.opened[0]?.ownerOnly).toBe(true);
      expect(fake.opened[0]?.roots).toEqual([projDir]);
      expect(fake.opened[0]?.sandbox.writableRoots).toContain(projReal);

      // 2. Cautious owner bot STILL routes through Hub authorize
      fake.decisions.length = 0;
      await loop.runCard(owner.id, {
        ...baseRunSpec,
        runId: newId("run"),
        bot: cautiousHarness,
      }).done;
      expect(fake.opened[1]?.approvals?.()).toBe("hub");
      expect(authorizeCalls).toBe(1);
      expect(fake.decisions).toEqual(["deny"]);

      // 3. Shared bot loses nativeCardWorkspace -> confined to hub/deny/empty roots
      fake.decisions.length = 0;
      authorizeCalls = 0;
      await loop.runCard(owner.id, {
        ...baseRunSpec,
        runId: newId("run"),
        bot: sharedHarness,
      }).done;
      expect(fake.opened[2]?.ownerOnly).toBe(false);
      expect(fake.opened[2]?.approvals?.()).toBe("hub");
      expect(fake.opened[2]?.roots).toEqual([]);
      expect(fake.opened[2]?.sandbox.writableRoots).toEqual([]);
      expect(fake.decisions).toEqual(["deny"]);
      expect(authorizeCalls).toBe(0);

      await loop.close();
    } finally {
      storage.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

import { describe, expect, test } from "bun:test";
import type {
  Event,
  Message,
  Project,
  ProjectProposal,
  UserId,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { createAgentLoop } from "../agent/loop.ts";
import { defaultBotInputs } from "../agent/prompt.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import {
  createProjectProposals,
  createProjects,
  OWNER_ONLY_REPLY,
  PROJECT_PROPOSE_TOOL,
  projectDeviceSource,
} from "./index.ts";

const { MockLlm, reply } = mockLlm;

const propose = (goal: string) =>
  reply({ toolCalls: [{ name: PROJECT_PROPOSE_TOOL, args: { goal } }] });

function setup(script: mockLlm.Script) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const coder = defaultBotInputs(T0).find((b) => b.name === "Coder");
  if (!coder) throw new Error("Coder preset missing");
  for (const t of [alice, bob]) {
    storage.runs.update(t.user.id, t.run.id, {
      status: "succeeded",
      finishedAt: T0 + 10,
    });
    storage.bots.update(t.user.id, t.bot.id, {
      name: coder.name,
      instructions: coder.instructions,
      tools: coder.tools ?? [],
    });
  }
  const events: { userId: UserId; event: Event }[] = [];
  const stream = createEventStream({
    storage,
    logger: silentLogger,
    onEvents: (userId, es) => {
      for (const event of es) events.push({ userId, event });
    },
  });
  const isOwner = (u: UserId) => u === alice.user.id;
  storage.devices.update(alice.user.id, alice.device.id, {
    name: "Hub (this server)",
    status: "online",
  });
  storage.devTeams.set(alice.user.id, fixtures.devTeam, T0);
  const projects = createProjects({
    storage,
    stream,
    isOwner,
    workspace: {
      devices: projectDeviceSource({
        devices: () => storage.devices.list(alice.user.id),
        hasSandbox: (id) => id === alice.device.id,
        hostDeviceId: alice.device.id,
      }),
      exec: () => async () => ({ ok: true, output: `SHA ${"a".repeat(40)}\n` }),
    },
  });
  const proposals = createProjectProposals({ stream, isOwner });
  const llm = new MockLlm(script);
  const agent = createAgentLoop({
    storage,
    stream,
    router: {
      call: async () => {
        throw new Error("no node in this test");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    provider: () => ({ llm, model: "m1" }),
    tools: [],
    hubTools: [proposals.tool],
    command: proposals.command,
    authorize: () => ({ decision: "allow" }),
    logger: silentLogger,
  });
  const send = async (who: typeof alice, text: string) => {
    const sent = await agent.send(who.user.id, {
      conversationId: who.conversation.id,
      text,
    });
    return { ...sent, run: await sent.done };
  };
  const proposed = () =>
    events
      .filter((e) => e.event.type === "project.proposed")
      .map((e) => ({
        userId: e.userId,
        proposal: (e.event.data as { proposal: ProjectProposal }).proposal,
      }));
  const answer = (who: typeof alice) =>
    storage.messages
      .listByConversation(who.user.id, who.conversation.id)
      .filter((m: Message) => m.role === "assistant")
      .at(-1)?.text;
  return { storage, alice, bob, events, projects, llm, send, proposed, answer };
}

describe("starting a project from chat (H-68)", () => {
  test("Boss and Coder enable project_propose", () => {
    const withIt = defaultBotInputs(T0)
      .filter((b) => b.tools?.includes(PROJECT_PROPOSE_TOOL))
      .map((b) => b.name);
    expect(withIt).toEqual(["Boss", "Coder"]);
  });

  test("Coder proposes a Rust project that the owner can start on the Hub device", async () => {
    const goal = "Create a sample project. Just a hello world in Rust";
    const h = setup([propose(goal), reply({ text: "Tap Start." })]);
    expect((await h.send(h.alice, goal)).run.status).toBe("succeeded");
    const proposal = h.proposed()[0]?.proposal;
    expect(proposal?.goal).toBe(goal);
    if (!proposal) throw new Error("project proposal missing");
    const start = h.projects.handler.client.methods?.["project.create"];
    if (!start) throw new Error("project.create missing");
    const result = (await start(
      { identity: { userId: h.alice.user.id } } as unknown as ClientConnection,
      { goal: proposal.goal },
    )) as { project: Project };
    expect(result.project.workspace.deviceId).toBe(h.alice.device.id);
    expect(h.projects.repo.getMainSha(h.alice.user.id, result.project.id)).toBe(
      "a".repeat(40),
    );
  });

  test("a member's Coder and an owner's bot without project_propose cannot propose projects", async () => {
    for (const member of [true, false]) {
      const h = setup([
        propose("Hello world in Rust"),
        reply({ text: "Unavailable." }),
      ]);
      const who = member ? h.bob : h.alice;
      if (!member)
        h.storage.bots.update(who.user.id, who.bot.id, { tools: ["think"] });
      await h.send(who, "Create a project");
      expect(h.proposed()).toEqual([]);
      expect(h.projects.repo.listProjects(who.user.id)).toEqual([]);
      expect(h.llm.requests.length).toBeGreaterThan(0);
      expect(
        (h.llm.requests[0]?.tools ?? []).some(
          (t) => t.name === PROJECT_PROPOSE_TOOL,
        ),
      ).toBe(false);
    }
  });

  test("the owner's bot calling project_propose emits only a proposal: no project exists until a client calls project.create", async () => {
    const h = setup([
      propose("Build a family\nrecipe site"),
      reply({ text: "Tap Start when you're ready." }),
    ]);
    const { run, runId } = await h.send(h.alice, "make me a recipe site");
    expect(run.status).toBe("succeeded");
    expect(h.proposed()).toEqual([
      {
        userId: h.alice.user.id,
        proposal: expect.objectContaining({
          userId: h.alice.user.id,
          conversationId: h.alice.conversation.id,
          runId,
          // Line breaks are flattened (P-11), the words kept.
          goal: "Build a family recipe site",
        }),
      },
    ]);
    // A proposal is a card, not a project: nothing on the board, no project event.
    expect(h.projects.repo.listProjects(h.alice.user.id)).toEqual([]);
    expect(h.events.some((e) => e.event.type === "project.updated")).toBe(
      false,
    );
  });

  test("/project <goal> proposes without the model: no tokens are spent and no run reaches a provider", async () => {
    const h = setup([]);
    const { run } = await h.send(h.alice, "/project  A Todoist clone ");
    expect(run.status).toBe("succeeded");
    expect(h.llm.requests).toHaveLength(0);
    const [only] = h.proposed();
    expect(only?.proposal.goal).toBe("A Todoist clone");
    // The command's proposal comes from the owner's message, not a run's tool call.
    expect(only?.proposal.runId).toBeUndefined();
    expect(h.answer(h.alice)).toContain("Tap Start");
    expect(h.projects.repo.listProjects(h.alice.user.id)).toEqual([]);
  });

  test("/project with no goal answers with its usage and proposes nothing", async () => {
    const h = setup([]);
    await h.send(h.alice, "/project");
    expect(h.answer(h.alice)).toBe("Usage: /project <goal>");
    expect(h.proposed()).toEqual([]);
    expect(h.llm.requests).toHaveLength(0);
  });

  test("a message that only starts like the command still goes to the model", async () => {
    const h = setup([reply({ text: "ok" })]);
    await h.send(h.alice, "/projects are fun");
    expect(h.llm.requests).toHaveLength(1);
    expect(h.proposed()).toEqual([]);
  });

  test("a member's /project gets a short owner-only reply, with no proposal and no model call", async () => {
    const h = setup([]);
    await h.send(h.bob, "/project A Todoist clone");
    expect(h.answer(h.bob)).toBe(OWNER_ONLY_REPLY);
    expect(h.proposed()).toEqual([]);
    expect(h.llm.requests).toHaveLength(0);
  });
});

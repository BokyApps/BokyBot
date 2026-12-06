/**
 * Bot-collaborative Kanban: the client's typed wrappers reach the Hub under their protocol
 * names with exactly the params the caller gave (`exactOptionalPropertyTypes`: an absent
 * option is never sent as `undefined`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeHub, fixtures } from "@bokybot/protocol/testing";
import { waitFor } from "../testing/wait.ts";
import { HubClient } from "./client.ts";

const { ids } = fixtures;

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

async function connected() {
  const hub = await FakeHub.start();
  hubs.push(hub);
  // The fake hub does not model Bot Kanban, so each call runs to its timeout; what is
  // checked is what reached the hub, not the answer.
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 50,
    reconnect: {
      initialDelayMs: 10,
      maxDelayMs: 40,
      jitter: 0,
      stableAfterMs: 60_000,
    },
    persistDelayMs: 10,
    heartbeat: { minMs: 10 },
  });
  clients.push(client);
  await client.connect();
  await waitFor(() => client.state === "live", { label: "live" });
  return { hub, client };
}

describe("Bot Kanban calls (project.* and card.*)", () => {
  test("each reaches the Hub under its protocol name with only what was sent", async () => {
    const { hub, client } = await connected();
    const projectId = ids.project;
    const cardId = ids.card2;
    const botTeam = { leadBotId: ids.boss, workerBotIds: [], autoMatch: true };
    const calls = [
      () =>
        client.projectCreate({
          goal: "Write a launch plan",
          mode: "bots",
          workspace: { kind: "board" },
          botTeam,
        }),
      () => client.projectSetBotTeam(projectId, botTeam),
      () => client.projectReplan(projectId),
      () => client.projectReplan(projectId, "add a testing card"),
      () => client.projectLeadAct(projectId, "split the research card"),
      () => client.projectLeadAct(projectId, "check the css", ids.boss),
      () => client.projectExportBoard(projectId),
      () => client.cardGet(cardId),
      () => client.cardNotes({ projectId, cardId, limit: 20 }),
      () => client.cardComment(cardId, "Use local storage for persistence"),
      () => client.cardAssignBot({ cardId, botId: ids.boss, pin: true }),
      () => client.cardAssignBot({ cardId, botId: null }),
      () => client.cardMove(cardId, "blocked"),
      () => client.cardAccept(cardId),
      () => client.cardAccept(cardId, "looks right"),
      () => client.cardUpdate({ cardId, title: "New title", tags: ["api"] }),
      () => client.cardDelete(cardId),
    ];
    for (const call of calls) await call().catch(() => {});

    const sent = hub.received.filter(
      (c) =>
        c.method.startsWith("card.") ||
        (c.method.startsWith("project.") && c.method !== "project.list"),
    );
    expect(sent.map((c) => [c.method, c.params])).toEqual([
      [
        "project.create",
        {
          goal: "Write a launch plan",
          mode: "bots",
          workspace: { kind: "board" },
          botTeam,
        },
      ],
      ["project.setBotTeam", { projectId, botTeam }],
      ["project.replan", { projectId }],
      ["project.replan", { projectId, instruction: "add a testing card" }],
      [
        "project.leadAct",
        { projectId, instruction: "split the research card" },
      ],
      [
        "project.leadAct",
        { projectId, instruction: "check the css", botId: ids.boss },
      ],
      ["project.exportBoard", { projectId }],
      ["card.get", { cardId }],
      ["card.notes", { projectId, cardId, limit: 20 }],
      ["card.comment", { cardId, text: "Use local storage for persistence" }],
      ["card.assignBot", { cardId, botId: ids.boss, pin: true }],
      ["card.assignBot", { cardId, botId: null }],
      ["card.move", { cardId, column: "blocked" }],
      ["card.accept", { cardId }],
      ["card.accept", { cardId, notes: "looks right" }],
      ["card.update", { cardId, title: "New title", tags: ["api"] }],
      ["card.delete", { cardId }],
    ]);
  });
});

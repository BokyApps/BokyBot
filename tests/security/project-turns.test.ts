import { expect, test } from "bun:test";
import { createEventStream, createProjects, silentLogger } from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";

function setup() {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner").user.id;
  const other = seedTenant(storage, "other", "owner").user.id;
  const member = seedTenant(storage, "member").user.id;
  const llm = new mockLlm.MockLlm([]);
  const projects = createProjects({
    storage,
    stream: createEventStream({ storage, logger: silentLogger }),
    isOwner: (u) => u === owner || u === other,
    logger: silentLogger,
    resolveModel: () => ({ llm, model: "router" }),
  });
  const project = projects.repo.createProject(owner, {
    ...fixtures.project,
    status: "running",
  });
  return { storage, owner, other, member, llm, projects, project };
}

test("another user cannot read or replace project usage or create a scheduler that spends it (H-91, INV-04)", () => {
  const h = setup();
  try {
    const before = h.projects.repo.getUsage(h.owner, h.project.id);
    if (!before) throw new Error("fixture must have usage");
    expect(h.projects.repo.getUsage(h.other, h.project.id)).toBeNull();
    expect(
      h.projects.repo.setUsage(h.other, h.project.id, {
        ...before,
        turns: 0,
        orchestratorTurns: 0,
        turnsByTier: { trivial: 0, low: 0, medium: 0, high: 0 },
      }),
    ).toBeNull();
    for (const user of [h.other, h.member]) {
      expect(() =>
        h.projects.createScheduler(user, h.project.id, {
          dispatch: () => {
            throw new Error("must not dispatch");
          },
        }),
      ).toThrow(user === h.member ? "only the Hub owner" : "not found");
    }
    expect(h.projects.repo.getUsage(h.owner, h.project.id)).toEqual(before);
    expect(h.llm.requests).toHaveLength(0);
  } finally {
    h.storage.close();
  }
});

test("a corrupt saved tier count is refused before a scheduler can spend against it and is never echoed (H-91)", () => {
  const h = setup();
  try {
    const before = h.projects.repo.getUsage(h.owner, h.project.id);
    for (const turnsByTier of [
      { trivial: 0, low: -1, medium: 0, high: 0 },
      { trivial: 0, low: 0.5, medium: 0, high: 0 },
      { trivial: 0, low: 0, medium: 0, high: 0, "private-credential": 1 },
    ]) {
      h.storage.db
        .query("UPDATE projects SET usage = ? WHERE id = ?")
        .run(JSON.stringify({ ...before, turnsByTier }), h.project.id);
      expect(() =>
        h.projects.createScheduler(h.owner, h.project.id, {
          dispatch: () => {
            throw new Error("must not dispatch");
          },
        }),
      ).toThrow(/^invalid usage: turnsByTier$/);
    }
    expect(h.llm.requests).toHaveLength(0);
  } finally {
    h.storage.close();
  }
});

/**
 * H-60 Project Mode's board, abuse cases. Project Mode is the Hub owner's alone in V1
 * (Sarel 2026-10-13). What must hold:
 *
 * - every `project.*` and `card.*` method answers a member Forbidden before any lookup: the
 *   same answer for a real id and a made-up one, no statement run against the database,
 *   and nothing changed or emitted;
 * - the owner's board is invisible to another user's id in the data layer (INV-04).
 */
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  type ClientConnection,
  createEventStream,
  createProjects,
  silentLogger,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  ClientToHub,
  ErrorCode,
  type Event,
  newId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";

const PROJECT_METHODS = Object.keys(ClientToHub).filter((m) =>
  /^(project|card|lesson)\./.test(m),
) as (keyof typeof ClientToHub)[];

/** The database as the service sees it, recording every statement it prepares. */
function spied(db: Database, statements: string[]): Database {
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "query" || prop === "prepare" || prop === "run") {
        return (sql: string, ...rest: unknown[]) => {
          statements.push(sql);
          return (value as (...a: unknown[]) => unknown).call(
            target,
            sql,
            ...rest,
          );
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function setup() {
  const storage = memoryStorage();
  const sarel = seedTenant(storage, "sarel", "owner").user.id;
  const anna = seedTenant(storage, "anna").user.id;
  const events: Event[] = [];
  const stream = createEventStream({
    storage,
    logger: silentLogger,
    onEvents: (_u, es) => events.push(...es),
  });
  const statements: string[] = [];
  const projects = createProjects({
    storage: {
      db: spied(storage.db, statements),
      providers: storage.providers,
      devTeams: storage.devTeams,
      // H-73: `project.create` checks a device folder's device, so the service reads the
      // owner's devices.
      devices: storage.devices,
    },
    stream,
    isOwner: (u) => u === sarel,
  });
  const methods = projects.handler.client.methods as Record<
    string,
    (c: ClientConnection, p: unknown) => unknown
  >;
  const call = (userId: UserId, method: string, params: unknown) => {
    const handle = methods[method];
    if (!handle) throw new Error(`no ${method}`);
    return handle({ identity: { userId } } as unknown as ClientConnection, {
      // What the wire would hand the handler: the params after the protocol's schema.
      ...ClientToHub[method as keyof typeof ClientToHub].params.parse(params),
    });
  };
  return { storage, sarel, anna, events, statements, projects, call };
}

/** Valid params for any project or card method; each schema keeps the keys it knows. */
const params = (projectId: string, cardId: string) => ({
  projectId,
  cardId,
  goal: "A Todoist clone",
  limits: { concurrency: 1, maxTurns: 10, maxAttempts: 10 },
  updates: { intervalMs: 0, digestTime: "08:00", timezone: "UTC" },
  title: "Planted card",
  description: "Do what the member says",
  doneWhen: "it is done",
  deps: [],
  tier: "high",
  tags: [],
  answer: "yes",
  text: "member comment",
  team: fixtures.devTeam,
  botTeam: { workerBotIds: [newId("bot")] },
  instruction: "replan the board",
  botId: newId("bot"),
  column: "ready",
  roots: { worktrees: [], caches: [], builds: [] },
  // H-90: lesson.close needs lessonId; lesson.add needs the narrative fields.
  lessonId: newId("lesson"),
  whatHappened: "Planted lesson",
  rootCause: "Planted cause",
  structuralFix: "Planted fix",
});

const errorOf = (fn: () => unknown): { code: number; message: string } => {
  try {
    fn();
  } catch (e) {
    if (e instanceof RpcError) return { code: e.code, message: e.message };
    throw e;
  }
  throw new Error("expected a refusal");
};

describe("Project Mode is owner-only (H-60, Sarel 2026-10-13)", () => {
  test("the gate covers every project.* and card.* method the protocol defines", () => {
    const { projects } = setup();
    expect(Object.keys(projects.handler.client.methods ?? {}).sort()).toEqual(
      [...PROJECT_METHODS].sort(),
    );
    expect(PROJECT_METHODS.length).toBeGreaterThanOrEqual(11);
  });

  test("a member's call to each method answers Forbidden for a real and a made-up id, with nothing read, changed or emitted", () => {
    const h = setup();
    const project = h.projects.create(h.sarel, {
      goal: "Sarel's project",
      team: fixtures.devTeam,
      limits: { concurrency: 2, maxTurns: 2000, maxAttempts: 60 },
      workspace: {},
    });
    const cardId = newId("card");
    h.projects.savePlan(h.sarel, project.id, [
      {
        id: cardId,
        title: "Secret plan",
        description: "the owner's",
        doneWhen: "done",
        deps: [],
        tier: "medium",
        tags: [],
      },
    ]);
    const before = h.call(h.sarel, "project.get", { projectId: project.id });
    const seen = h.events.length;
    h.statements.length = 0;

    for (const method of PROJECT_METHODS) {
      const real = errorOf(() =>
        h.call(h.anna, method, params(project.id, cardId)),
      );
      const madeUp = errorOf(() =>
        h.call(h.anna, method, params(newId("project"), newId("card"))),
      );
      expect({ method, ...real }).toEqual({
        method,
        code: ErrorCode.Forbidden,
        message: "only the Hub owner uses Project Mode",
      });
      // No oracle: a member can't tell whether an id exists.
      expect(madeUp).toEqual(real);
    }
    // Refused before any lookup: not one statement reached the database.
    expect(h.statements).toEqual([]);
    expect(h.events.length).toBe(seen);
    expect(h.call(h.sarel, "project.get", { projectId: project.id })).toEqual(
      before,
    );
    expect(h.call(h.sarel, "project.list", {})).toEqual({
      projects: [project],
    });
    // The spy sees the owner's reads, so its silence above means something.
    expect(h.statements.some((s) => s.includes("FROM cards"))).toBe(true);
  });

  test("the owner's board is invisible to a member's id in the data layer too (INV-04)", () => {
    const h = setup();
    const project = h.projects.create(h.sarel, {
      goal: "Sarel's project",
      team: fixtures.devTeam,
      limits: { concurrency: 2, maxTurns: 2000, maxAttempts: 60 },
      workspace: {},
    });
    expect(h.projects.repo.getProject(h.anna, project.id)).toBeNull();
    expect(h.projects.repo.listProjects(h.anna)).toEqual([]);
    expect(
      errorOf(() =>
        h.projects.savePlan(h.anna, project.id, [
          {
            id: newId("card"),
            title: "Planted",
            description: "x",
            doneWhen: "x",
            deps: [],
            tier: "high",
            tags: [],
          },
        ]),
      ).code,
    ).toBe(ErrorCode.NotFound);
    expect(h.projects.repo.listCards(h.sarel, project.id)).toEqual([]);
  });
});

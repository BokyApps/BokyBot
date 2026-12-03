import { describe, expect, test } from "bun:test";
import {
  type CardId,
  ErrorCode,
  type Lesson,
  type RpcError,
  type UserId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import type { ClientConnection } from "../connection.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import { captureLogs } from "../testing.ts";
import { createProjects } from "./service.ts";
import { createWatchdog, type WatchdogFacts } from "./watchdog.ts";

const LIMITS = { concurrency: 2, maxTurns: 2000, maxAttempts: 60 };

function setup() {
  const storage = memoryStorage(() => T0);
  const owner = seedTenant(storage, "sarel", "owner").user.id;
  const stream = createEventStream({
    storage,
    logger: captureLogs().logger,
  });
  const projects = createProjects({
    storage,
    stream,
    isOwner: (u) => u === owner,
    now: () => T0,
    logger: captureLogs().logger,
  });
  const methods = projects.handler.client.methods as Record<
    string,
    (c: ClientConnection, p: unknown) => unknown
  >;
  const call = (userId: UserId, method: string, params: unknown) =>
    methods[method]?.(
      { identity: { userId } } as unknown as ClientConnection,
      params,
    );
  const project = projects.create(owner, {
    goal: "A parser",
    team: fixtures.devTeam,
    limits: LIMITS,
    workspace: {},
  });
  return { owner, projects, call, project };
}

const rpcCode = (fn: () => unknown): number | undefined => {
  try {
    fn();
  } catch (error) {
    return (error as RpcError).code;
  }
  return undefined;
};

describe("H-90: incident lessons are tied to a guard", () => {
  test("the L1-L9 seed is listed once, owner-wide", () => {
    const { call, owner } = setup();
    const first = call(owner, "lesson.list", {}) as { lessons: Lesson[] };
    expect(first.lessons).toHaveLength(9);
    expect(
      first.lessons.every((lesson) =>
        lesson.guardRule?.startsWith("orchestrator:L"),
      ),
    ).toBe(true);
    const again = call(owner, "lesson.list", {}) as { lessons: Lesson[] };
    expect(again.lessons).toHaveLength(9);
  });

  test("closing a lesson with neither a rule nor a card is refused", () => {
    const { call, owner } = setup();
    const added = call(owner, "lesson.add", {
      whatHappened: "The Hub restarted.",
      rootCause: "Nothing recorded the run.",
      structuralFix: "Record the run before it starts.",
    }) as { lesson: Lesson };
    expect(added.lesson.guardRule).toBeUndefined();
    expect(
      rpcCode(() => call(owner, "lesson.close", { lessonId: added.lesson.id })),
    ).toBe(ErrorCode.Conflict);
  });

  test("a guarded lesson closes, and a watchdog incident's lesson carries its rule", () => {
    const { call, owner, projects, project } = setup();
    const added = call(owner, "lesson.add", {
      projectId: project.id,
      whatHappened: "A card sat idle.",
      rootCause: "No run started.",
      structuralFix: "The tick schedules a ready card.",
      guardRule: "H-79",
    }) as { lesson: Lesson };
    const closed = call(owner, "lesson.close", {
      lessonId: added.lesson.id,
    }) as {
      lesson: Lesson;
    };
    expect(closed.lesson.status).toBe("closed");

    let at = T0;
    const dog = createWatchdog({ now: () => at });
    const facts: WatchdogFacts = {
      projectId: project.id,
      status: "running",
      cards: [
        {
          id: "crd_1" as CardId,
          column: "ready",
          tier: "medium",
          deps: [],
          needsYou: false,
          running: false,
        },
      ],
      complete: new Set(),
      concurrency: 1,
      running: 0,
    };
    dog.check(facts);
    at += 11 * 60_000;
    dog.check(facts);
    const later = { ...facts, cards: [] as WatchdogFacts["cards"] };
    dog.check(later);
    const [resolved] = dog.takeResolved();
    expect(resolved?.condition).toBe("idle");
    if (!resolved) throw new Error("the idle incident did not resolve");
    const lesson = projects.recordLesson(owner, resolved, project.id);
    expect(lesson.guardRule).toBe("H-76/H-79");
    expect(lesson.projectId).toBe(project.id);
  });
});

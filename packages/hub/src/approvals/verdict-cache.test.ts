import { describe, expect, test } from "bun:test";
import type { BotId, RunId, UserId } from "@bokybot/protocol";
import {
  canonicalJson,
  createJudgeVerdictCache,
  type JudgeCacheKeyInput,
  judgeVerdictCacheKey,
} from "./verdict-cache.ts";

const base = (over: Partial<JudgeCacheKeyInput> = {}): JudgeCacheKeyInput => ({
  userId: "usr_a" as UserId,
  botId: "bot_a" as BotId,
  runId: "run_1" as RunId,
  tool: "shell",
  risk: "exec",
  deviceName: "devbox",
  args: { command: "make build", cwd: "/workspace/app" },
  taintSources: ["web", "file"],
  request: "build the project",
  ...over,
});

describe("judge verdict cache", () => {
  test("canonicalizes arg key order and taintSources ordering", () => {
    const k1 = judgeVerdictCacheKey(
      base({
        args: { b: 2, a: { y: 1, x: 0 } },
        taintSources: ["web", "file", "web"],
      }),
    );
    const k2 = judgeVerdictCacheKey(
      base({
        args: { a: { x: 0, y: 1 }, b: 2 },
        taintSources: ["file", "web"],
      }),
    );
    expect(k1).toBe(k2);
    expect(canonicalJson({ z: 1, a: [3, { c: 2, b: 1 }] })).toBe(
      '{"a":[3,{"b":1,"c":2}],"z":1}',
    );
  });

  test("misses on any security-relevant key change (runId, taintSources, secretPlaceAt, privileged, args, request)", () => {
    let clock = 1_000;
    const cache = createJudgeVerdictCache({ now: () => clock });
    cache.recordAllow(base());
    expect(cache.hasAllow(base())).toBe(true);
    expect(cache.hasAllow(base({ runId: "run_2" as RunId }))).toBe(false);
    expect(cache.hasAllow(base({ userId: "usr_b" as UserId }))).toBe(false);
    expect(cache.hasAllow(base({ botId: "bot_b" as BotId }))).toBe(false);
    expect(
      cache.hasAllow(base({ taintSources: ["web", "file", "email"] })),
    ).toBe(false);
    expect(cache.hasAllow(base({ secretPlaceAt: 12345 }))).toBe(false);
    expect(cache.hasAllow(base({ privileged: true }))).toBe(false);
    expect(
      cache.hasAllow(
        base({ args: { command: "make deploy", cwd: "/workspace/app" } }),
      ),
    ).toBe(false);
    expect(cache.hasAllow(base({ request: "different request" }))).toBe(false);
    expect(cache.hasAllow(base({ risk: "destructive" }))).toBe(false);
    expect(cache.hasAllow(base({ declaredRisk: "write" }))).toBe(false);
    expect(cache.hasAllow(base({ judgeModel: "api:prov_1:model-b:" }))).toBe(
      false,
    );
    expect(
      cache.hasAllow(
        base({ shownArgs: { command: "make build", line: "sudo make build" } }),
      ),
    ).toBe(false);
    expect(cache.hasAllow(base({ deviceName: "other" }))).toBe(false);

    // Expires after TTL (60s).
    clock += 60_001;
    expect(cache.hasAllow(base())).toBe(false);
  });

  test("enforces maxEntries bound and clearRun isolation", () => {
    const cache = createJudgeVerdictCache({ maxEntries: 3, now: () => 1_000 });
    cache.recordAllow(base({ runId: "run_1" as RunId, args: { i: 1 } }));
    cache.recordAllow(base({ runId: "run_1" as RunId, args: { i: 2 } }));
    cache.recordAllow(base({ runId: "run_2" as RunId, args: { i: 3 } }));
    expect(cache.size).toBe(3);

    // 4th entry evicts the oldest (i: 1).
    cache.recordAllow(base({ runId: "run_2" as RunId, args: { i: 4 } }));
    expect(cache.size).toBe(3);
    expect(
      cache.hasAllow(base({ runId: "run_1" as RunId, args: { i: 1 } })),
    ).toBe(false);
    expect(
      cache.hasAllow(base({ runId: "run_1" as RunId, args: { i: 2 } })),
    ).toBe(true);

    // clearRun only removes entries for that run.
    cache.clearRun("run_1" as RunId);
    expect(
      cache.hasAllow(base({ runId: "run_1" as RunId, args: { i: 2 } })),
    ).toBe(false);
    expect(
      cache.hasAllow(base({ runId: "run_2" as RunId, args: { i: 4 } })),
    ).toBe(true);
  });

  test("canonicalizes shownArgs key order and isolates judgeModel and declaredRisk", () => {
    const k1 = judgeVerdictCacheKey(
      base({
        declaredRisk: "write",
        judgeModel: "api:prov_1:claude-sonnet:",
        shownArgs: { b: 2, a: 1 },
      }),
    );
    const k2 = judgeVerdictCacheKey(
      base({
        declaredRisk: "write",
        judgeModel: "api:prov_1:claude-sonnet:",
        shownArgs: { a: 1, b: 2 },
      }),
    );
    const kDifferentModel = judgeVerdictCacheKey(
      base({
        declaredRisk: "write",
        judgeModel: "api:prov_1:gpt-5:",
        shownArgs: { a: 1, b: 2 },
      }),
    );
    const kDifferentDeclared = judgeVerdictCacheKey(
      base({
        declaredRisk: "destructive",
        judgeModel: "api:prov_1:claude-sonnet:",
        shownArgs: { a: 1, b: 2 },
      }),
    );
    expect(k1).toBe(k2);
    expect(k1).not.toBe(kDifferentModel);
    expect(k1).not.toBe(kDifferentDeclared);
  });

  test("clearUser evicts only that user's cached verdicts", () => {
    const cache = createJudgeVerdictCache({ now: () => 1000 });
    const alice = base({ userId: "usr_alice" as UserId });
    const bob = base({ userId: "usr_bob" as UserId });
    cache.recordAllow(alice);
    cache.recordAllow(bob);
    expect(cache.hasAllow(alice)).toBe(true);
    expect(cache.hasAllow(bob)).toBe(true);
    cache.clearUser("usr_alice" as UserId);
    expect(cache.hasAllow(alice)).toBe(false);
    expect(cache.hasAllow(bob)).toBe(true);
  });
});

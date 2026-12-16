import { describe, expect, test } from "bun:test";
import { mockLlm } from "@bokybot/protocol/testing";
import type { LlmEvent, LlmRequest } from "../providers/types.ts";
import type { HarnessAttempt, JudgeCandidate } from "./harness-judge.ts";
import { type JudgeSlot, judgeChain } from "./judge-chain.ts";

const { MockLlm, reply } = mockLlm;

const baseRequest = (signal?: AbortSignal): LlmRequest => ({
  model: "ignored",
  messages: [
    { role: "system", content: "system" },
    { role: "user", content: "user" },
  ],
  ...(signal ? { signal } : {}),
});

async function collect(stream: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const out: LlmEvent[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

describe("judgeChain", () => {
  test("empty slots returns null (preserves no-model semantics)", () => {
    const res = judgeChain([], {
      harness: {
        attempt: async () => ({ kind: "answer", text: "ALLOW", ms: 1 }),
        isCooled: () => false,
      },
    });
    expect(res).toBeNull();
  });

  test("deduplicates slots with first occurrence winning and preserves full priority order", async () => {
    const tried: string[] = [];
    const c1: JudgeCandidate = {
      id: "claude-code",
      accountId: "default",
      model: "sonnet",
    };
    const c2: JudgeCandidate = {
      id: "grok",
      accountId: "default",
      model: "grok-4.7",
    };
    let apiResolved = 0;
    const apiLlm = new MockLlm([reply({ text: "ALLOW" })]);

    const slots: JudgeSlot[] = [
      { kind: "harness", source: "approval-brain", candidate: c1 },
      { kind: "harness", source: "boss-brain", candidate: c1 }, // duplicate of c1
      { kind: "harness", source: "boss-backup", candidate: c2 },
      {
        kind: "api",
        source: "user-api",
        provider: "prv_1",
        model: "claude-sonnet-4",
        resolve: () => {
          apiResolved++;
          return { llm: apiLlm, model: "claude-sonnet-4" };
        },
      },
      {
        kind: "api",
        source: "user-api",
        provider: "prv_1",
        model: "claude-sonnet-4",
        resolve: () => {
          apiResolved++;
          return { llm: apiLlm, model: "claude-sonnet-4" };
        },
      },
    ];

    const attempts: Array<{ source: string; slot: string; result: string }> =
      [];
    const model = judgeChain(slots, {
      harness: {
        attempt: async (c) => {
          tried.push(`${c.id}:${c.accountId}`);
          return { kind: "failed", reason: "not-ready", ms: 2 };
        },
        isCooled: () => false,
      },
      onAttempt: (a) =>
        attempts.push({ source: a.source, slot: a.slot, result: a.result }),
    });
    expect(model).not.toBeNull();
    if (!model) throw new Error("expected model");
    const events = await collect(model.llm.stream(baseRequest()));
    expect(events).toEqual([
      { type: "text", text: "ALLOW" },
      { type: "done", reason: "stop" },
    ]);
    expect(tried).toEqual(["claude-code:default", "grok:default"]);
    expect(apiResolved).toBe(1);
    expect(attempts.map((a) => `${a.source}:${a.result}`)).toEqual([
      "approval-brain:failed",
      "boss-backup:failed",
      "user-api:answer",
    ]);
  });

  test("moves cooled harness slots after ready harnesses and user-api so broken OAuth does not stall healthy fallbacks", async () => {
    const order: string[] = [];
    const apiLlm = new MockLlm([reply({ text: "ALLOW" })]);
    const slots: JudgeSlot[] = [
      {
        kind: "harness",
        source: "approval-brain",
        candidate: { id: "claude-code", accountId: "default", model: "sonnet" },
      },
      {
        kind: "harness",
        source: "owner-harness",
        candidate: { id: "grok", accountId: "default", model: "grok-4.7" },
      },
      {
        kind: "api",
        source: "user-api",
        provider: "prv_1",
        model: "gpt-4.1",
        resolve: () => {
          order.push("user-api");
          return { llm: apiLlm, model: "gpt-4.1" };
        },
      },
    ];

    const model = judgeChain(slots, {
      harness: {
        attempt: async (c) => {
          order.push(`${c.id}:${c.accountId}`);
          return { kind: "failed", reason: "not-ready", ms: 1 };
        },
        isCooled: (id, acct) => id === "claude-code" && acct === "default",
      },
    });
    if (!model) throw new Error("expected model");
    const events = await collect(model.llm.stream(baseRequest()));
    expect(events).toEqual([
      { type: "text", text: "ALLOW" },
      { type: "done", reason: "stop" },
    ]);
    expect(order).toEqual(["grok:default", "user-api"]);
  });

  test("account-level failure skips subsequent slots on the same runtime:account within one judgement", async () => {
    const tried: string[] = [];
    const slots: JudgeSlot[] = [
      {
        kind: "harness",
        source: "approval-brain",
        candidate: { id: "claude-code", accountId: "default", model: "opus" },
      },
      {
        kind: "harness",
        source: "owner-harness",
        candidate: { id: "claude-code", accountId: "default", model: "sonnet" },
      },
      {
        kind: "harness",
        source: "owner-harness",
        candidate: { id: "claude-code", accountId: "a-work", model: "sonnet" },
      },
    ];
    const model = judgeChain(slots, {
      harness: {
        attempt: async (c): Promise<HarnessAttempt> => {
          tried.push(`${c.id}:${c.accountId}:${c.model}`);
          if (c.accountId === "default") {
            return { kind: "failed", reason: "auth", exitCode: 1, ms: 5 };
          }
          return { kind: "answer", text: "ALLOW", ms: 5 };
        },
        isCooled: () => false,
      },
    });
    if (!model) throw new Error("expected model");
    const events = await collect(model.llm.stream(baseRequest()));
    expect(events).toEqual([
      { type: "text", text: "ALLOW" },
      { type: "done", reason: "stop" },
    ]);
    expect(tried).toEqual([
      "claude-code:default:opus",
      "claude-code:a-work:sonnet",
    ]);
  });

  test("spoiled harness attempt stops fallback immediately and emits done: length (never retries)", async () => {
    const tried: string[] = [];
    const apiLlm = new MockLlm([reply({ text: "ALLOW" })]);
    const slots: JudgeSlot[] = [
      {
        kind: "harness",
        source: "owner-harness",
        candidate: { id: "grok", accountId: "default", model: "grok-4.7" },
      },
      {
        kind: "api",
        source: "user-api",
        provider: "prv_1",
        model: "gpt-4.1",
        resolve: () => {
          tried.push("user-api");
          return { llm: apiLlm, model: "gpt-4.1" };
        },
      },
    ];
    const model = judgeChain(slots, {
      harness: {
        attempt: async (c) => {
          tried.push(`${c.id}:${c.accountId}`);
          return {
            kind: "spoiled",
            reason: "content-refused",
            exitCode: 1,
            ms: 4,
          };
        },
        isCooled: () => false,
      },
    });
    if (!model) throw new Error("expected model");
    const events = await collect(model.llm.stream(baseRequest()));
    expect(events).toEqual([{ type: "done", reason: "length" }]);
    expect(tried).toEqual(["grok:default"]);
  });

  test("API slot: lazy resolve, pre-text error advances, post-text error/throw stops fallback (Sol #512)", async () => {
    let secondResolved = 0;
    const preTextErr = new MockLlm([[{ type: "error", message: "401" }]]);
    const okLlm = new MockLlm([reply({ text: "ALLOW" })]);
    const preChain = judgeChain(
      [
        {
          kind: "api",
          source: "approval-brain",
          provider: "prv_1",
          model: "m1",
          resolve: () => null,
        },
        {
          kind: "api",
          source: "boss-brain",
          provider: "prv_2",
          model: "m2",
          resolve: () => ({ llm: preTextErr, model: "m2" }),
        },
        {
          kind: "api",
          source: "user-api",
          provider: "prv_3",
          model: "m3",
          resolve: () => {
            secondResolved++;
            return { llm: okLlm, model: "m3" };
          },
        },
      ],
      {
        harness: {
          attempt: async () => ({ kind: "failed", reason: "disabled", ms: 0 }),
          isCooled: () => false,
        },
      },
    );
    if (!preChain) throw new Error("expected preChain");
    expect(await collect(preChain.llm.stream(baseRequest()))).toEqual([
      { type: "text", text: "ALLOW" },
      { type: "done", reason: "stop" },
    ]);
    expect(secondResolved).toBe(1);

    // Post-text error must NOT advance to the next slot!
    let fallbackCalled = 0;
    const postTextErr = new MockLlm([
      [
        { type: "text", text: "DENY: looks bad" },
        { type: "error", message: "socket reset" },
      ],
    ]);
    const logged: Array<{ result: string; reason: string | undefined }> = [];
    const postChain = judgeChain(
      [
        {
          kind: "api",
          source: "boss-brain",
          provider: "prv_2",
          model: "m2",
          resolve: () => ({ llm: postTextErr, model: "m2" }),
        },
        {
          kind: "api",
          source: "user-api",
          provider: "prv_3",
          model: "m3",
          resolve: () => {
            fallbackCalled++;
            return { llm: okLlm, model: "m3" };
          },
        },
      ],
      {
        harness: {
          attempt: async () => ({ kind: "failed", reason: "disabled", ms: 0 }),
          isCooled: () => false,
        },
        onAttempt: (a) => logged.push({ result: a.result, reason: a.reason }),
      },
    );
    if (!postChain) throw new Error("expected postChain");
    const postEvents = await collect(postChain.llm.stream(baseRequest()));
    expect(
      postEvents
        .filter((e) => e.type === "text")
        .map((e) => e.text)
        .join(""),
    ).toBe("DENY: looks bad");
    expect(postEvents.at(-1)).toEqual({
      type: "error",
      message: "socket reset",
    });
    expect(fallbackCalled).toBe(0);
    expect(logged).toEqual([{ result: "spoiled", reason: "error" }]);

    // Post-text throw must emit done: length and stop fallback.
    const throwingAfterText = {
      async *stream(): AsyncIterable<LlmEvent> {
        yield { type: "text", text: "DENY: partial" };
        throw new Error("boom");
      },
    };
    const throwChain = judgeChain(
      [
        {
          kind: "api",
          source: "boss-brain",
          provider: "prv_2",
          model: "m2",
          resolve: () => ({ llm: throwingAfterText, model: "m2" }),
        },
        {
          kind: "api",
          source: "user-api",
          provider: "prv_3",
          model: "m3",
          resolve: () => {
            fallbackCalled++;
            return { llm: okLlm, model: "m3" };
          },
        },
      ],
      {
        harness: {
          attempt: async () => ({ kind: "failed", reason: "disabled", ms: 0 }),
          isCooled: () => false,
        },
      },
    );
    if (!throwChain) throw new Error("expected throwChain");
    expect(await collect(throwChain.llm.stream(baseRequest()))).toEqual([
      { type: "text", text: "DENY: partial" },
      { type: "done", reason: "length" },
    ]);
    expect(fallbackCalled).toBe(0);
  });

  test("API slot: reasoning-then-error stops fallback (never retries after thinking starts)", async () => {
    let fallbackCalled = 0;
    const reasoningThenErr = new MockLlm([
      [
        { type: "reasoning", text: "checking whether this is safe" },
        { type: "error", message: "connection dropped" },
      ],
    ]);
    const okLlm = new MockLlm([reply({ text: "ALLOW" })]);
    const logged: Array<{ result: string; reason: string | undefined }> = [];
    const chain = judgeChain(
      [
        {
          kind: "api",
          source: "boss-brain",
          provider: "prv_1",
          model: "m1",
          resolve: () => ({ llm: reasoningThenErr, model: "m1" }),
        },
        {
          kind: "api",
          source: "user-api",
          provider: "prv_2",
          model: "m2",
          resolve: () => {
            fallbackCalled++;
            return { llm: okLlm, model: "m2" };
          },
        },
      ],
      {
        harness: {
          attempt: async () => ({ kind: "failed", reason: "disabled", ms: 0 }),
          isCooled: () => false,
        },
        onAttempt: (a) => logged.push({ result: a.result, reason: a.reason }),
      },
    );
    if (!chain) throw new Error("expected chain");
    const events = await collect(chain.llm.stream(baseRequest()));
    expect(events.some((e) => e.type === "reasoning")).toBe(true);
    expect(events.at(-1)).toEqual({
      type: "error",
      message: "connection dropped",
    });
    expect(fallbackCalled).toBe(0);
    expect(logged).toEqual([{ result: "spoiled", reason: "error" }]);
  });

  test("API slot: pre-text safety refusal (code: 'refused' or refusal text) stops fallback immediately and emits done: length", async () => {
    for (const errEvent of [
      { type: "error" as const, code: "refused" as const, message: "blocked" },
      {
        type: "error" as const,
        message: "Response blocked by content_filter policy",
      },
    ]) {
      let fallbackCalled = 0;
      const refusedLlm = new MockLlm([[errEvent]]);
      const okLlm = new MockLlm([reply({ text: "ALLOW" })]);
      const logged: Array<{ result: string; reason: string | undefined }> = [];
      const chain = judgeChain(
        [
          {
            kind: "api",
            source: "boss-brain",
            provider: "prv_1",
            model: "m1",
            resolve: () => ({ llm: refusedLlm, model: "m1" }),
          },
          {
            kind: "api",
            source: "user-api",
            provider: "prv_2",
            model: "m2",
            resolve: () => {
              fallbackCalled++;
              return { llm: okLlm, model: "m2" };
            },
          },
        ],
        {
          harness: {
            attempt: async () => ({
              kind: "failed",
              reason: "disabled",
              ms: 0,
            }),
            isCooled: () => false,
          },
          onAttempt: (a) => logged.push({ result: a.result, reason: a.reason }),
        },
      );
      if (!chain) throw new Error("expected chain");
      expect(await collect(chain.llm.stream(baseRequest()))).toEqual([
        { type: "done", reason: "length" },
      ]);
      expect(fallbackCalled).toBe(0);
      expect(logged).toEqual([
        { result: "spoiled", reason: "content-refused" },
      ]);
    }
  });
});

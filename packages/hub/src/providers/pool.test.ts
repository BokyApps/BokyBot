import { describe, expect, test } from "bun:test";
import { mockLlm } from "@bokybot/protocol/testing";
import { createPool, PoolingProvider } from "./pool.ts";
import type {
  LlmErrorCode,
  LlmEvent,
  LlmProvider,
  LlmRequest,
} from "./types.ts";

const { collect } = mockLlm;

const ask: LlmRequest = {
  model: "pool-model",
  messages: [{ role: "user", content: "hi" }],
};

function mock(
  script: mockLlm.Script,
  model: string,
): { llm: LlmProvider; mock: mockLlm.MockLlm; model: string } {
  const llm = new mockLlm.MockLlm(script);
  return { llm, mock: llm, model };
}

function answer(text: string): mockLlm.Script {
  return mockLlm.scripts.simpleAnswer(text);
}

/** An answer that never runs out, for providers hit by several calls. */
function answerRepeat(text: string): mockLlm.Script {
  return [
    {
      repeat: true,
      turn: mockLlm.reply({
        text,
        usage: { inputTokens: 10, outputTokens: 2 },
      }),
    },
  ];
}

function failure(message: string, code?: LlmErrorCode): mockLlm.Script {
  return [
    [code ? { type: "error", message, code } : { type: "error", message }],
  ];
}

function textOf(events: readonly LlmEvent[]): string {
  return events
    .filter((e) => e.type === "text")
    .map((e) => (e as { text: string }).text)
    .join("");
}

/** Every serialized error message, to assert that a value never leaks into one. */
function errors(events: readonly LlmEvent[]): string[] {
  return events.flatMap((e) => (e.type === "error" ? [e.message] : []));
}

/** The `LlmProvider` contract (mock-llm.ts) that every provider keeps. */
function expectContract(events: readonly LlmEvent[]): void {
  const terminal = events.findIndex(
    (e) => e.type === "done" || e.type === "error",
  );
  expect(terminal).toBe(events.length - 1);
  const usage = events.filter((e) => e.type === "usage");
  expect(usage.length).toBeLessThanOrEqual(1);
  if (usage.length === 1) {
    expect(events.indexOf(usage[0] as LlmEvent)).toBeLessThan(terminal);
  }
}

describe("H-43 pool: the healthy path", () => {
  test("the first healthy member answers under its own model name", async () => {
    const a = mock(answer("from A"), "model-a");
    const b = mock(answer("from B"), "model-b");
    const pool = createPool([a, b]);
    const events = await collect(pool.stream(ask));
    expect(textOf(events)).toBe("from A");
    expect(a.mock.requests[0]?.model).toBe("model-a");
    expect(b.mock.requests).toHaveLength(0);
    expectContract(events);
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
  });

  test("creating a pool with no members is a setup bug and throws", () => {
    expect(() => createPool([])).toThrow();
  });
});

describe("H-43 pool: fallback before content", () => {
  test("a pre-content error fails over to the next member", async () => {
    const a = mock(failure("primary is down", "http_error"), "model-a");
    const b = mock(answer("from B"), "model-b");
    const pool = createPool([a, b]);
    const events = await collect(pool.stream(ask));
    expect(textOf(events)).toBe("from B");
    expect(errors(events)).toHaveLength(0);
    expect(a.mock.requests).toHaveLength(1);
    expect(b.mock.requests).toHaveLength(1);
    expectContract(events);
  });

  test("when every member fails, the last error is forwarded", async () => {
    const a = mock(failure("first is down", "http_error"), "model-a");
    const b = mock(failure("second is down", "unreachable"), "model-b");
    const pool = createPool([a, b]);
    const events = await collect(pool.stream(ask));
    expect(events).toEqual([
      { type: "error", code: "unreachable", message: "second is down" },
    ]);
  });

  test("an uncoded error falls back without rotating the preference", async () => {
    const a = mock(failure("mystery failure"), "model-a");
    const b = mock(answer("from B"), "model-b");
    const pool = createPool([a, b]);
    await collect(pool.stream(ask));
    expect(pool.startIndex).toBe(0);
    await collect(pool.stream(ask));
    // Still starts at the primary: the failure was not a rate limit.
    expect(a.mock.requests).toHaveLength(2);
    expect(b.mock.requests).toHaveLength(2);
  });
});

describe("H-43 pool: rotation on rate limits", () => {
  test("a rate limit advances the preferred start past the limited member", async () => {
    const a = mock(failure("slow down", "rate_limited"), "model-a");
    const b = mock(answerRepeat("from B"), "model-b");
    const pool = createPool([a, b]);
    expect(pool.startIndex).toBe(0);
    const first = await collect(pool.stream(ask));
    expect(textOf(first)).toBe("from B");
    expect(pool.startIndex).toBe(1);
    // The next call starts at the rotated member: no further hammering.
    const second = await collect(pool.stream(ask));
    expect(textOf(second)).toBe("from B");
    expect(a.mock.requests).toHaveLength(1);
    expect(b.mock.requests).toHaveLength(2);
  });

  test("rotation wraps around the pool", async () => {
    const a = mock(failure("slow down", "rate_limited"), "model-a");
    const b = mock(failure("also limited", "rate_limited"), "model-b");
    const pool = new PoolingProvider([a, b], { startAt: 1 });
    const events = await collect(pool.stream(ask));
    // Starts at B (limited), falls to A (limited): reports the last error.
    expect(events).toEqual([
      { type: "error", code: "rate_limited", message: "slow down" },
    ]);
    expect(a.mock.requests).toHaveLength(1);
    expect(b.mock.requests).toHaveLength(1);
  });
});

describe("H-43 pool: after content, no failover", () => {
  test("an error after text passes through with the text", async () => {
    const a = mock(
      [
        [
          { type: "text", text: "half an answer" },
          { type: "error", message: "died mid-answer", code: "http_error" },
        ],
      ],
      "model-a",
    );
    const b = mock(answer("from B"), "model-b");
    const pool = createPool([a, b]);
    const events = await collect(pool.stream(ask));
    expect(textOf(events)).toBe("half an answer");
    expect(errors(events)).toEqual(["died mid-answer"]);
    expect(b.mock.requests).toHaveLength(0);
    expectContract(events);
  });

  test("usage arrives at most once across a failover", async () => {
    const a = mock(failure("down", "http_error"), "model-a");
    const b = mock(answer("from B"), "model-b");
    const pool = createPool([a, b]);
    const events = await collect(pool.stream(ask));
    expect(events.filter((e) => e.type === "usage")).toHaveLength(1);
    expectContract(events);
  });
});

describe("H-43 pool: cancellation", () => {
  test("an aborted signal ends cancelled without trying the next member", async () => {
    const controller = new AbortController();
    controller.abort();
    const a = mock(answer("from A"), "model-a");
    const b = mock(answer("from B"), "model-b");
    const pool = createPool([a, b]);
    const events = await collect(
      pool.stream({ ...ask, signal: controller.signal }),
    );
    expect(events).toEqual([{ type: "done", reason: "cancelled" }]);
    expect(a.mock.requests).toHaveLength(0);
    expect(b.mock.requests).toHaveLength(0);
  });

  test("a reasoning/thinking event counts as committed output and prevents failover splice", async () => {
    const a: { llm: LlmProvider; calls: number; model: string } = {
      calls: 0,
      model: "model-a",
      llm: {
        async *stream() {
          a.calls++;
          yield { type: "reasoning", text: "analyzing..." };
          yield {
            type: "error",
            message: "died during reasoning",
            code: "http_error",
          };
        },
      },
    };
    const b = mock(answer("from B"), "model-b");
    const pool = createPool([a, b]);
    const events = await collect(pool.stream(ask));
    expect(events).toEqual([
      { type: "reasoning", text: "analyzing..." },
      { type: "error", message: "died during reasoning", code: "http_error" },
    ]);
    expect(a.calls).toBe(1);
    expect(b.mock.requests).toHaveLength(0);
    expectContract(events);
  });

  test("deterministic request/policy errors stop immediately without rotating credentials", async () => {
    const deterministicCases: Array<{
      code: LlmErrorCode;
      message: string;
    }> = [
      {
        code: "context_length_exceeded" as LlmErrorCode,
        message: "context_length_exceeded",
      },
      {
        code: "content_policy" as LlmErrorCode,
        message: "content_policy violation",
      },
      {
        code: "invalid_request" as LlmErrorCode,
        message: "invalid_request parameter",
      },
      { code: "refused", message: "refused by safety filter" },
      { code: "too_large", message: "request payload too large" },
      { code: "http_error", message: "the provider answered HTTP 400" },
      { code: "http_error", message: "the provider answered HTTP 413" },
      { code: "http_error", message: "the provider answered HTTP 422" },
      {
        code: undefined as unknown as LlmErrorCode,
        message: "an audio clip is over the size limit",
      },
      {
        code: undefined as unknown as LlmErrorCode,
        message: "this provider does not support native audio input",
      },
    ];
    for (const errCase of deterministicCases) {
      const a = mock(failure(errCase.message, errCase.code), "model-a");
      const b = mock(answer("from B"), "model-b");
      const pool = createPool([a, b]);
      const events = await collect(pool.stream(ask));
      expect(events).toEqual([
        errCase.code
          ? { type: "error", code: errCase.code, message: errCase.message }
          : { type: "error", message: errCase.message },
      ]);
      expect(a.mock.requests).toHaveLength(1);
      expect(b.mock.requests).toHaveLength(0);
      expect(pool.startIndex).toBe(0);
    }
  });

  test("Anthropic HTTP 400 billing exhaustion still fails over to the next credential", async () => {
    const a = mock(
      failure(
        "the provider answered HTTP 400 (insufficient_credits)",
        "http_error",
      ),
      "model-a",
    );
    const b = mock(answer("from B"), "model-b");
    const pool = createPool([a, b]);
    const events = await collect(pool.stream(ask));
    expect(textOf(events)).toBe("from B");
    expect(a.mock.requests).toHaveLength(1);
    expect(b.mock.requests).toHaveLength(1);
    expectContract(events);
  });

  test("aborting between attempts halts immediately without trying the next member", async () => {
    const controller = new AbortController();
    const a: { llm: LlmProvider; calls: number; model: string } = {
      calls: 0,
      model: "model-a",
      llm: {
        async *stream() {
          a.calls++;
          controller.abort();
          yield {
            type: "error",
            code: "http_error",
            message: "aborted during first attempt",
          };
        },
      },
    };
    const b = mock(answer("from B"), "model-b");
    const pool = createPool([a, b]);
    const events = await collect(
      pool.stream({ ...ask, signal: controller.signal }),
    );
    expect(events).toEqual([{ type: "done", reason: "cancelled" }]);
    expect(a.calls).toBe(1);
    expect(b.mock.requests).toHaveLength(0);
  });
});

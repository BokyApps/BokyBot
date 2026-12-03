import { describe, expect, test } from "bun:test";
import { type DevTeam, type ModelRef, newId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import type { LlmEvent, LlmProvider } from "../providers/index.ts";
import {
  failureKind,
  fallbackChain,
  LIMIT_DEFAULT_MS,
  ModelLimits,
  RETRY_BACKOFF_MS,
  streamWithFallbacks,
} from "./fallback.ts";

const { MockLlm, collect, reply } = mockLlm;

const providerId = newId("provider");
const ref = (model: string): ModelRef => ({ providerId, model });

/** A four-tier team with nothing configured beyond its tiers. */
const team: DevTeam = {
  tiers: {
    high: ref("high"),
    medium: ref("medium"),
    low: ref("low"),
    trivial: ref("trivial"),
  },
  orchestrator: ref("orchestrator"),
};

describe("the fallback chain (H-83)", () => {
  test("a tier with no list of its own falls back to the next tier down's model", () => {
    expect(fallbackChain(team, "high")).toEqual([ref("high"), ref("medium")]);
    expect(fallbackChain(team, "medium")).toEqual([ref("medium"), ref("low")]);
    expect(fallbackChain(team, "low")).toEqual([ref("low"), ref("trivial")]);
    expect(fallbackChain(team, "trivial")).toEqual([ref("trivial")]);
    // A team without the optional `trivial` tier leaves `low` with no fallback at all.
    const { trivial: _t, ...withoutTrivial } = team.tiers;
    expect(fallbackChain({ ...team, tiers: withoutTrivial }, "low")).toEqual([
      ref("low"),
    ]);
  });

  test("the owner's fallback list for the tier replaces the next tier down, in its own order", () => {
    const lists = {
      high: [ref("fallback-1"), ref("fallback-2"), ref("fallback-3")],
    };
    expect(fallbackChain({ ...team, fallbacks: lists }, "high")).toEqual([
      ref("high"),
      ref("fallback-1"),
      ref("fallback-2"),
      ref("fallback-3"),
    ]);
  });

  test("an empty list is the owner's 'no fallback for this tier', not the default", () => {
    const lists = { medium: [] };
    expect(fallbackChain({ ...team, fallbacks: lists }, "medium")).toEqual([
      ref("medium"),
    ]);
    // A tier with no list of its own still falls to the next tier down.
    expect(fallbackChain({ ...team, fallbacks: lists }, "high")).toEqual([
      ref("high"),
      ref("medium"),
    ]);
  });

  test("a 🛡 card's chain is its planned tier alone: it never falls to a lower tier", () => {
    const shielded = {
      ...team,
      fallbacks: { high: [ref("fallback-1")], low: [ref("fallback-2")] },
    };
    for (const tier of ["high", "medium", "low", "trivial"] as const) {
      const planned = team.tiers[tier];
      if (!planned) throw new Error(`the fixture is missing ${tier}`);
      expect(fallbackChain(shielded, tier, { shield: true })).toEqual([
        planned,
      ]);
    }
  });
});

describe("the limit tracker (H-83)", () => {
  const limited = ref("rate-limited-model");
  const other = ref("unaffected-model");

  test("a 429 marks the model limited until its reset, and it is playable again after", () => {
    let now = 1_000_000;
    const limits = new ModelLimits({ now: () => now });
    const until = now + 10 * 60_000;
    expect(limits.markLimited(limited, until)).toBe(true);
    expect(limits.isLimited(limited)).toBe(true);
    expect(limits.isLimited(other)).toBe(false);
    expect(limits.untilMs(limited)).toBe(until);
    now = until;
    expect(limits.isLimited(limited)).toBe(false);
    expect(limits.untilMs(limited)).toBeUndefined();
  });

  test("without a provider reset time the mark holds for 30 minutes", () => {
    let now = 0;
    const limits = new ModelLimits({ now: () => now });
    expect(limits.markLimited(ref("no-reset-model"))).toBe(true);
    now = LIMIT_DEFAULT_MS - 1;
    expect(limits.isLimited(ref("no-reset-model"))).toBe(true);
    now = LIMIT_DEFAULT_MS;
    expect(limits.isLimited(ref("no-reset-model"))).toBe(false);
  });

  test("a mark inside one limited episode returns false, so the owner hears of it once", () => {
    let now = 0;
    const limits = new ModelLimits({ now: () => now });
    expect(limits.markLimited(limited)).toBe(true);
    expect(limits.markLimited(limited)).toBe(false);
    // A longer reset still wins the mark, but says nothing new.
    expect(limits.markLimited(limited, LIMIT_DEFAULT_MS * 2)).toBe(false);
    now = LIMIT_DEFAULT_MS * 2;
    // An expired mark is a new episode: a new limit item is due.
    expect(limits.markLimited(limited)).toBe(true);
  });
});

describe("running a chain (H-83, with the mock provider)", () => {
  const request = { messages: [{ role: "user" as const, content: "hi" }] };

  const timeoutError = (): LlmEvent => ({
    type: "error",
    code: "timeout",
    message: "timed out",
  });
  const rateLimitedError = (): LlmEvent => ({
    type: "error",
    code: "rate_limited",
    message: "rate limited",
  });
  const okScript = (): mockLlm.Script => [reply({ text: "ok" })];

  /** One scripted mock per model name, resolved like the wiring resolves a team. */
  function providers(byModel: Record<string, mockLlm.Script>) {
    const mocks: Record<string, mockLlm.MockLlm> = {};
    for (const [model, script] of Object.entries(byModel)) {
      mocks[model] = new MockLlm(script) as mockLlm.MockLlm;
    }
    const providerFor = (model: ModelRef): LlmProvider | null =>
      mocks[model.model] ?? null;
    return { providerFor, mocks };
  }

  test("a timeout is retried once on the same model, then falls to the next and answers", async () => {
    const { providerFor, mocks } = providers({
      first: [[timeoutError()], [timeoutError()]],
      second: okScript(),
    });
    const sleeps: number[] = [];
    const run = streamWithFallbacks([ref("first"), ref("second")], {
      providerFor,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    const events = await collect(run.stream(request));
    expect(events).toEqual([
      { type: "text", text: "ok" },
      { type: "done", reason: "stop" },
    ]);
    expect(run.model?.model).toBe("second");
    // One retry with back-off, on the failing model only.
    expect(mocks.first?.requests).toHaveLength(2);
    expect(mocks.second?.requests).toHaveLength(1);
    expect(sleeps).toEqual([RETRY_BACKOFF_MS]);
  });

  test("a 5xx behaves like a timeout: one retry, then the fallback answers", async () => {
    const { providerFor, mocks } = providers({
      first: [
        [
          {
            type: "error",
            code: "provider_error",
            message: "HTTP 503",
          } satisfies LlmEvent,
        ],
        [
          {
            type: "error",
            code: "http_error",
            message: "HTTP 502 upstream",
          } satisfies LlmEvent,
        ],
      ],
      second: okScript(),
    });
    const run = streamWithFallbacks([ref("first"), ref("second")], {
      providerFor,
      sleep: () => Promise.resolve(),
    });
    const events = await collect(run.stream(request));
    expect(events.map((event) => event.type)).toEqual(["text", "done"]);
    expect(mocks.first?.requests).toHaveLength(2);
    expect(mocks.second?.requests).toHaveLength(1);
  });

  test("a 429 is never retried: the model is marked limited and the fallback answers", async () => {
    const { providerFor, mocks } = providers({
      first: [[rateLimitedError()]],
      second: okScript(),
    });
    const limits = new ModelLimits({ now: () => 0 });
    const run = streamWithFallbacks([ref("first"), ref("second")], {
      providerFor,
      limits,
    });
    const events = await collect(run.stream(request));
    expect(events.map((event) => event.type)).toEqual(["text", "done"]);
    expect(run.model?.model).toBe("second");
    // Retrying the rate-limited model is exactly what H-83 forbids.
    expect(mocks.first?.requests).toHaveLength(1);
    expect(limits.isLimited(ref("first"))).toBe(true);
  });

  test("nothing runs on a model already limited until its reset: its provider is silent", async () => {
    const { providerFor, mocks } = providers({
      first: okScript(),
      second: okScript(),
    });
    const limits = new ModelLimits({ now: () => 0 });
    expect(limits.markLimited(ref("first"), 60_000)).toBe(true);
    const run = streamWithFallbacks([ref("first"), ref("second")], {
      providerFor,
      limits,
    });
    const events = await collect(run.stream(request));
    expect(events.map((event) => event.type)).toEqual(["text", "done"]);
    expect(mocks.first?.requests).toHaveLength(0);
    expect(run.model?.model).toBe("second");
  });

  test("a 🛡 card whose planned model is limited waits: it never asks the tier below", async () => {
    const { providerFor, mocks } = providers({
      high: okScript(),
      medium: okScript(),
    });
    const limits = new ModelLimits({ now: () => 0 });
    expect(limits.markLimited(ref("high"), 60_000)).toBe(true);
    // A 🛡 card's chain is its planned tier alone, so a limited model leaves it waiting.
    const run = streamWithFallbacks(
      fallbackChain(team, "high", { shield: true }),
      {
        providerFor,
        limits,
      },
    );
    const events = await collect(run.stream(request));
    expect(events).toEqual([
      {
        type: "error",
        code: "rate_limited",
        message: "every model this card may use is limited until its reset",
      },
    ]);
    expect(mocks.high?.requests).toHaveLength(0);
    expect(mocks.medium?.requests).toHaveLength(0);
  });

  test("a card whose every model is limited waits instead of failing", async () => {
    const { providerFor, mocks } = providers({ first: okScript() });
    const limits = new ModelLimits({ now: () => 0 });
    expect(limits.markLimited(ref("first"), 60_000)).toBe(true);
    const run = streamWithFallbacks([ref("first")], { providerFor, limits });
    const events = await collect(run.stream(request));
    expect(events).toEqual([
      {
        type: "error",
        code: "rate_limited",
        message: "every model this card may use is limited until its reset",
      },
    ]);
    expect(mocks.first?.requests).toHaveLength(0);
    expect(run.model).toBeNull();
  });

  test("a 429 that limits the first model, with the second already limited, still waits", async () => {
    const { providerFor, mocks } = providers({
      first: [[rateLimitedError()]],
      second: okScript(),
    });
    const limits = new ModelLimits({ now: () => 0 });
    expect(limits.markLimited(ref("second"), 60_000)).toBe(true);
    const run = streamWithFallbacks([ref("first"), ref("second")], {
      providerFor,
      limits,
    });
    const events = await collect(run.stream(request));
    // Nothing can run now: the card waits for a reset, it does not fail.
    expect(events).toEqual([
      {
        type: "error",
        code: "rate_limited",
        message: "every model this card may use is limited until its reset",
      },
    ]);
    expect(mocks.first?.requests).toHaveLength(1);
    expect(mocks.second?.requests).toHaveLength(0);
  });

  test("a hard failure is reported and no fallback hides it", async () => {
    const { providerFor, mocks } = providers({
      first: [
        [
          {
            type: "error",
            code: "bad_key",
            message: "the key is wrong",
          } satisfies LlmEvent,
        ],
      ],
      second: okScript(),
    });
    const run = streamWithFallbacks([ref("first"), ref("second")], {
      providerFor,
    });
    const events = await collect(run.stream(request));
    expect(events).toEqual([
      { type: "error", code: "bad_key", message: "the key is wrong" },
    ]);
    expect(run.model).toBeNull();
    expect(mocks.second?.requests).toHaveLength(0);
  });

  test("a failure after output is already the run's answer, so no hop follows it", async () => {
    const { providerFor, mocks } = providers({
      first: [[{ type: "text", text: "partial" }, timeoutError()]],
      second: okScript(),
    });
    const run = streamWithFallbacks([ref("first"), ref("second")], {
      providerFor,
    });
    const events = await collect(run.stream(request));
    expect(events.map((event) => event.type)).toEqual(["text", "error"]);
    expect(mocks.second?.requests).toHaveLength(0);
  });

  test("a provider that breaks its contract fails the run, with no hop behind it", async () => {
    const { providerFor, mocks } = providers({ second: okScript() });
    const broken: LlmProvider = {
      async *stream() {
        yield { type: "text", text: "half" };
      },
    };
    const run = streamWithFallbacks([ref("broken"), ref("second")], {
      providerFor: (model) =>
        model.model === "broken" ? broken : providerFor(model),
    });
    const events = await collect(run.stream(request));
    expect(events).toEqual([
      { type: "text", text: "half" },
      {
        type: "error",
        code: "provider_error",
        message: "the model's stream ended early",
      },
    ]);
    expect(mocks.second?.requests).toHaveLength(0);
    expect(run.model).toBeNull();
  });

  test("a chain spent without an answer fails out with its last model's error, attributed", async () => {
    const { providerFor } = providers({
      first: [[timeoutError()], [timeoutError()]],
      second: [[timeoutError()], [timeoutError()]],
    });
    const run = streamWithFallbacks([ref("first"), ref("second")], {
      providerFor,
      sleep: () => Promise.resolve(),
    });
    const events = await collect(run.stream(request));
    const [last] = events;
    if (last?.type !== "error") throw new Error("expected the final error");
    expect(last.message).toStartWith("second: ");
    expect(run.model).toBeNull();
  });

  test("an unknown chain model is skipped, and an empty chain reports that it has none", async () => {
    const { providerFor, mocks } = providers({ second: okScript() });
    const run = streamWithFallbacks([ref("first"), ref("second")], {
      providerFor,
    });
    const events = await collect(run.stream(request));
    expect(events.map((event) => event.type)).toEqual(["text", "done"]);
    // `first` has no mock at all: `providerFor` answers null and it is skipped.
    expect(mocks.first).toBeUndefined();

    const empty = streamWithFallbacks([], { providerFor });
    const nothing = await collect(empty.stream(request));
    expect(nothing).toEqual([
      {
        type: "error",
        code: "provider_error",
        message: "the card has no model to run on",
      },
    ]);
    expect(empty.model).toBeNull();
  });
});

describe("failure classification (H-83) — pins what a retry may follow", () => {
  test.each([
    ["timeout", "timed out", "retry"],
    ["provider_error", "5xx from the provider", "retry"],
    ["http_error", "HTTP 504 gateway", "retry"],
    ["http_error", "HTTP 400 bad request", "final"],
    ["rate_limited", "rate limited (429)", "limited"],
    ["bad_key", "the key is wrong", "final"],
    [undefined, "something unnamed", "final"],
  ] as const)("%s with %s is %s", (code, message, kind) => {
    expect(failureKind(code, message)).toBe(kind);
  });
});

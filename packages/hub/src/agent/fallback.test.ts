import { describe, expect, test } from "bun:test";
import { mockLlm } from "@bokybot/protocol/testing";
import { fallbackReason, withFallback } from "./fallback.ts";

describe("F2 fallbackReason: which pre-output failures may move to another model", () => {
  const error = (code: string | undefined, message = "failed") =>
    ({ type: "error", message, ...(code ? { code } : {}) }) as Parameters<
      typeof fallbackReason
    >[0];

  test("a rate limit, a timeout and a provider error move on, each with a readable reason", () => {
    expect(fallbackReason(error("rate_limited"))).toBe("rate limited (429)");
    expect(fallbackReason(error("timeout"))).toBe("timed out");
    expect(fallbackReason(error("provider_error"))).toBe(
      "unavailable (provider error)",
    );
  });

  test("an http_error moves on only for a 5xx status in the message", () => {
    expect(
      fallbackReason(error("http_error", "the provider answered HTTP 502")),
    ).toBe("unavailable (502)");
    expect(
      fallbackReason(error("http_error", "the provider answered HTTP 404")),
    ).toBeNull();
    expect(
      fallbackReason(error("http_error", "the provider answered HTTP 5000")),
    ).toBeNull();
    expect(fallbackReason(error("http_error", "no status here"))).toBeNull();
  });

  test("a bad key, a refusal, an oversized request and an uncoded error never move on", () => {
    for (const code of ["bad_key", "refused", "too_large", undefined]) {
      expect(fallbackReason(error(code))).toBeNull();
    }
  });

  test("an aborted approval does not continue to another fallback", async () => {
    const { MockLlm } = mockLlm;
    const primary = new MockLlm([
      [{ type: "error", code: "rate_limited", message: "429" }],
    ]);
    const replacement = new MockLlm([]);
    const controller = new AbortController();
    let release: ((allowed: boolean) => void) | undefined;
    const llm = withFallback(
      { llm: primary, model: "first" },
      () => [{ llm: replacement, model: "replacement", untrusted: "free" }],
      () => {},
      () => new Promise<boolean>((resolve) => (release = resolve)),
    );
    const reading = (async () => {
      for await (const _event of llm.stream({
        model: "first",
        messages: [],
        signal: controller.signal,
      })) {
        // The aborted run should produce no further model events.
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    release?.(false);
    await reading;
    expect(replacement.requests).toHaveLength(0);
  });

  test("a tool call is attributed to the model that emitted it, even after another request moved the shared model (OB-92)", async () => {
    const { MockLlm } = mockLlm;
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const primary = new MockLlm([
      {
        when: "parent",
        turn: async () => {
          // Waits until the other request has moved the wrapper to the fallback.
          await held;
          return [{ type: "tool_call", name: "secret_request", args: {} }];
        },
      },
      {
        when: "child",
        turn: [{ type: "error", code: "rate_limited", message: "429" }],
      },
    ]);
    const fallback = new MockLlm([[{ type: "text", text: "ok" }]]);
    const llm = withFallback(
      { llm: primary, model: "first" },
      () => [{ llm: fallback, model: "second" }],
      () => {},
    );
    const read = async (text: string) => {
      const events = [];
      for await (const event of llm.stream({
        model: llm.model,
        messages: [{ role: "user", content: text }],
      })) {
        events.push(event);
      }
      return events;
    };
    const parent = read("parent");
    await read("child");
    expect(llm.model).toBe("second");
    release?.();
    const call = (await parent).find((e) => e.type === "tool_call");
    expect(call).toBeDefined();
    if (call) expect(llm.modelOf(call)).toBe("first");
    expect(llm.model).toBe("second");
  });
});

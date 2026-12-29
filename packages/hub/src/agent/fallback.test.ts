import { describe, expect, test } from "bun:test";
import type { ProviderId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { FULL_AUDIO_INPUT, NO_AUDIO_INPUT } from "../providers/audio.ts";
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

  test("cross-provider same-model fallback is allowed while same-provider duplicates are skipped", async () => {
    const { MockLlm } = mockLlm;
    const primaryLlm = new MockLlm([
      [{ type: "error", code: "rate_limited", message: "429" }],
    ]);
    const sameProviderDup = new MockLlm([
      [{ type: "text", text: "should-not-run" }],
    ]);
    const otherProviderLlm = new MockLlm([
      [{ type: "text", text: "from-other-provider" }],
    ]);
    const switches: Array<{ from: string; to: string; answered: boolean }> = [];
    const llm = withFallback(
      {
        llm: primaryLlm,
        providerId: "prv_openai" as ProviderId,
        model: "gpt-5",
      },
      () => [
        {
          llm: sameProviderDup,
          providerId: "prv_openai" as ProviderId,
          model: "gpt-5",
        },
        {
          llm: otherProviderLlm,
          providerId: "prv_openrouter" as ProviderId,
          model: "gpt-5",
        },
      ],
      (from, _reason, to, answered) => switches.push({ from, to, answered }),
    );
    const events = await mockLlm.collect(
      llm.stream({
        model: "gpt-5",
        messages: [{ role: "user", content: "hello" }],
      }),
    );
    const textOf = (evts: readonly { type: string; text?: string }[]) =>
      evts
        .filter((e) => e.type === "text")
        .map((e) => e.text ?? "")
        .join("");
    expect(sameProviderDup.requests).toHaveLength(0);
    expect(otherProviderLlm.requests).toHaveLength(1);
    expect(textOf(events)).toBe("from-other-provider");
    expect(switches).toEqual([{ from: "gpt-5", to: "gpt-5", answered: true }]);
  });

  test("re-sorts remaining unused candidates when hasAudio changes between turns", async () => {
    const { MockLlm } = mockLlm;
    const textOf = (evts: readonly { type: string; text?: string }[]) =>
      evts
        .filter((e) => e.type === "text")
        .map((e) => e.text ?? "")
        .join("");
    const primaryLlm = new MockLlm([
      [{ type: "error", code: "rate_limited", message: "429" }],
    ]);
    const textFallback1 = new MockLlm([
      [{ type: "text", text: "turn1-text-ok" }],
      [{ type: "error", code: "rate_limited", message: "429" }],
    ]);
    const textFallback2 = new MockLlm([
      [{ type: "text", text: "turn2-no-audio" }],
    ]);
    const audioFallback = new MockLlm([
      [{ type: "text", text: "turn2-audio-ok" }],
    ]);
    const llm = withFallback(
      {
        llm: primaryLlm,
        providerId: "prv_a" as ProviderId,
        model: "primary",
        audioInput: NO_AUDIO_INPUT,
      },
      () => [
        {
          llm: textFallback1,
          providerId: "prv_a" as ProviderId,
          model: "text-1",
          audioInput: NO_AUDIO_INPUT,
        },
        {
          llm: textFallback2,
          providerId: "prv_a" as ProviderId,
          model: "text-2",
          audioInput: NO_AUDIO_INPUT,
        },
        {
          llm: audioFallback,
          providerId: "prv_a" as ProviderId,
          model: "audio-1",
          audioInput: FULL_AUDIO_INPUT,
        },
      ],
      () => {},
    );

    // Turn 1 (no audio): picks text-1 in original order, leaving [text-2, audio-1].
    const turn1 = await mockLlm.collect(
      llm.stream({
        model: llm.model,
        messages: [{ role: "user", content: "plain text" }],
      }),
    );
    expect(textOf(turn1)).toBe("turn1-text-ok");
    expect(llm.model).toBe("text-1");

    // Turn 2 (with audio): text-1 fails -> remaining candidates re-sort so audio-1 beats text-2.
    const turn2 = await mockLlm.collect(
      llm.stream({
        model: llm.model,
        messages: [
          {
            role: "user",
            content: "listen",
            audio: [
              { mediaType: "audio/mpeg", data: new Uint8Array([1, 2, 3]) },
            ],
          },
        ],
      }),
    );
    expect(textOf(turn2)).toBe("turn2-audio-ok");
    expect(llm.model).toBe("audio-1");
    expect(textFallback2.requests).toHaveLength(0);
    expect(audioFallback.requests).toHaveLength(1);
  });
});

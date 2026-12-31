import { describe, expect, test } from "bun:test";
import type { ReasoningEffort } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { AnthropicProvider } from "./anthropic.ts";
import { OpenAiCompatibleProvider } from "./openai-compatible.ts";
import {
  catalogReasoning,
  clampEffort,
  codexReasoning,
  fallbackReasoning,
  openRouterReasoning,
  publishesReasoning,
} from "./reasoning.ts";
import { ResponsesProvider } from "./responses.ts";
import type { FetchLike, LlmProvider } from "./types.ts";

const sse = (...events: unknown[]) =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const completed = {
  responses: sse({
    type: "response.completed",
    response: { status: "completed" },
  }),
  chat: [
    sse({
      choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
    }),
    "data: [DONE]\n\n",
  ].join(""),
  anthropic: sse(
    { type: "message_start", message: { usage: { input_tokens: 1 } } },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ),
};

/** Every request body the provider sent, and a call that runs one turn at `effort`. */
function capture(build: (fetch: FetchLike) => LlmProvider, reply: string) {
  const bodies: Record<string, unknown>[] = [];
  const provider = build(async (_url, init) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(reply, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const run = async (
    model: string,
    effort?: ReasoningEffort,
    temperature?: number,
    thinkingBudget?: number,
  ) => {
    const events = await mockLlm.collect(
      provider.stream({
        model,
        messages: [{ role: "user", content: "hello" }],
        ...(effort ? { reasoningEffort: effort } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        ...(thinkingBudget !== undefined ? { thinkingBudget } : {}),
      }),
    );
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    return bodies.at(-1) ?? {};
  };
  return run;
}

describe("DF-21 each provider gets the effort in its own parameter", () => {
  test("Responses (the Codex backend) sends reasoning.effort, none included, and nothing without one", async () => {
    const run = capture(
      (fetch) =>
        new ResponsesProvider({
          baseUrl: "https://chatgpt.com/backend-api/codex",
          token: async () => ({ access: "fixture-token" }),
          fetch,
        }),
      completed.responses,
    );
    expect((await run("gpt-6-luna", "xhigh")).reasoning).toEqual({
      effort: "xhigh",
    });
    expect((await run("gpt-5.6", "none")).reasoning).toEqual({
      effort: "none",
    });
    expect(await run("gpt-6-luna")).not.toHaveProperty("reasoning");
  });

  test("Chat Completions sends reasoning_effort, and OpenRouter reasoning.effort instead", async () => {
    const chat = capture(
      (fetch) =>
        new OpenAiCompatibleProvider({
          baseUrl: "https://api.openai.com/v1",
          fetch,
        }),
      completed.chat,
    );
    const sent = await chat("gpt-5", "minimal");
    expect(sent.reasoning_effort).toBe("minimal");
    expect(sent).not.toHaveProperty("reasoning");
    expect(await chat("gpt-5")).not.toHaveProperty("reasoning_effort");

    const openRouter = capture(
      (fetch) =>
        new OpenAiCompatibleProvider({
          baseUrl: "https://openrouter.ai/api/v1",
          fetch,
        }),
      completed.chat,
    );
    const routed = await openRouter("openai/gpt-5.2", "xhigh");
    expect(routed.reasoning).toEqual({ effort: "xhigh" });
    expect(routed).not.toHaveProperty("reasoning_effort");

    const nanoGpt = capture(
      (fetch) =>
        new OpenAiCompatibleProvider({
          baseUrl: "https://nano-gpt.com/api/v1",
          fetch,
        }),
      completed.chat,
    );
    const nanoSent = await nanoGpt(
      "lyber/deepseek-v4.1-flash-1214-abliterated",
      "xhigh",
    );
    expect(nanoSent.reasoning_effort).toBe("xhigh");
    expect(nanoSent).not.toHaveProperty("reasoning");

    const vercel = capture(
      (fetch) =>
        new OpenAiCompatibleProvider({
          baseUrl: "https://ai-gateway.vercel.sh/v1",
          fetch,
        }),
      completed.chat,
    );
    const vercelSent = await vercel("deepseek/deepseek-v3.2", "high");
    expect(vercelSent.reasoning).toEqual({ effort: "high" });
    expect(vercelSent).not.toHaveProperty("reasoning_effort");
  });

  test("Anthropic sends output_config.effort with adaptive thinking and drops the temperature, but not adaptive on Opus 4.5", async () => {
    const run = capture(
      (fetch) => new AnthropicProvider({ apiKey: "fixture-key", fetch }),
      completed.anthropic,
    );
    const sent = await run("claude-opus-5-5", "max", 0.3);
    expect(sent.output_config).toEqual({ effort: "max" });
    expect(sent.thinking).toEqual({ type: "adaptive" });
    expect(sent).not.toHaveProperty("temperature");
    const sent56 = await run("claude-sonnet-5-6", "xhigh", 0.5);
    expect(sent56.output_config).toEqual({ effort: "xhigh" });
    expect(sent56.thinking).toEqual({ type: "adaptive" });
    expect(sent56).not.toHaveProperty("temperature");
    const old = await run("claude-opus-4-5", "high");
    expect(old.output_config).toEqual({ effort: "high" });
    expect(old).not.toHaveProperty("thinking");
    const none = await run("claude-opus-5-5", undefined, 0.3);
    expect(none).not.toHaveProperty("output_config");
    expect(none).not.toHaveProperty("thinking");
    expect(none.temperature).toBe(0.3);
  });

  test("adaptive-only Claude models ignore a saved token budget instead of sending a rejected budget_tokens", async () => {
    const run = capture(
      (fetch) => new AnthropicProvider({ apiKey: "fixture-key", fetch }),
      completed.anthropic,
    );
    for (const model of [
      "claude-opus-4-7",
      "claude-opus-5-5",
      "claude-sonnet-5",
    ]) {
      const sent = await run(model, "high", 0.3, 2048);
      expect(sent.thinking).toEqual({ type: "adaptive" });
      expect(sent.output_config).toEqual({ effort: "high" });
      expect(sent).not.toHaveProperty("temperature");
      expect((await run(model, undefined, undefined, 2048)).thinking).toEqual({
        type: "adaptive",
      });
    }
    expect(
      (await run("claude-opus-4-6", "high", undefined, 2048)).thinking,
    ).toEqual({ type: "enabled", budget_tokens: 2048 });
  });

  test("DF-11 a newer reasoning GPT with effort drops a named model's temperature, and none keeps it", async () => {
    const run = capture(
      (fetch) =>
        new OpenAiCompatibleProvider({
          baseUrl: "https://api.openai.com/v1",
          fetch,
        }),
      completed.chat,
    );
    const high = await run("gpt-6-luna", "high", 0.2);
    expect(high).toMatchObject({ reasoning_effort: "high" });
    expect(high).not.toHaveProperty("temperature");
    expect(await run("gpt-5.6", "none", 0.2)).toMatchObject({
      temperature: 0.2,
    });
  });
});

describe("DF-21 the live model lists", () => {
  test("the Codex /models list gives each slug its levels, lowest first, and its default; an unknown level or a broken entry is dropped", () => {
    const parsed = codexReasoning([
      {
        slug: "gpt-6-luna",
        default_reasoning_level: "medium",
        supported_reasoning_levels: [
          { effort: "xhigh", description: "Extra high" },
          { effort: "none" },
          { effort: "minimal" },
          { effort: "low" },
          { effort: "medium" },
          { effort: "high" },
          { effort: "turbo" },
        ],
      },
      // A default it doesn't list is not claimed.
      {
        slug: "gpt-6-mini",
        default_reasoning_level: "max",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
      },
      { slug: "gpt-6-plain" },
      { slug: "gpt-6-unknown", supported_reasoning_levels: [{ effort: "x" }] },
      null,
      { supported_reasoning_levels: [{ effort: "low" }] },
    ]);
    expect(Object.fromEntries(parsed)).toEqual({
      "gpt-6-luna": {
        levels: ["none", "minimal", "low", "medium", "high", "xhigh"],
        default: "medium",
      },
      "gpt-6-mini": { levels: ["low", "high"] },
    });
    expect(codexReasoning("not a list").size).toBe(0);
  });

  test("OpenRouter's /models list gives each id its supported efforts and default", () => {
    const parsed = openRouterReasoning([
      {
        id: "x-ai/grok-4.7",
        reasoning: {
          supported_efforts: ["low", "medium", "high", "xhigh"],
          default_effort: "high",
          mandatory: true,
        },
      },
      { id: "openai/gpt-4o", supported_parameters: ["tools"] },
      { id: "broken", reasoning: { supported_efforts: "high" } },
    ]);
    expect(Object.fromEntries(parsed)).toEqual({
      "x-ai/grok-4.7": {
        levels: ["low", "medium", "high", "xhigh"],
        default: "high",
      },
    });
  });

  test("catalogReasoning parses NanoGPT, Vercel AI Gateway, and OpenCode Zen effort metadata while omitting toggle-only models", () => {
    const parsed = catalogReasoning([
      // NanoGPT detailed model with effort levels
      {
        id: "lyber/deepseek-v4.1-flash-1214-abliterated",
        reasoning: {
          supported_efforts: ["none", "low", "high", "xhigh", "max"],
          default_enabled: false,
          toggleable: true,
        },
        reasoning_efforts: ["none", "low", "high", "xhigh", "max"],
      },
      // NanoGPT top-level reasoning_efforts only
      {
        id: "custom/top-level-efforts",
        reasoning_efforts: ["high", "none"],
      },
      // NanoGPT toggle-only model (no effort knob — must NOT fabricate effort levels)
      {
        id: "deepseek/deepseek-v4.1-flash-1214-abliterated",
        capabilities: { reasoning: true },
        reasoning: {
          default_enabled: true,
          toggleable: true,
          supports_budget: false,
        },
      },
      // Vercel AI Gateway reasoning_options
      {
        id: "alibaba/qwen3.5-plus",
        reasoning_options: [
          { type: "toggle" },
          {
            type: "effort",
            values: [
              "none",
              "minimal",
              "low",
              "medium",
              "high",
              "xhigh",
              "max",
            ],
          },
          { type: "budget_tokens", min: 1, max: 81920 },
        ],
      },
      // Vercel AI Gateway toggle-only model
      {
        id: "alibaba/qwen-3-14b",
        reasoning_options: [{ type: "toggle" }],
      },
      // OpenCode Zen capabilities.reasoning.effort with default
      {
        id: "claude-haiku-5-5",
        capabilities: {
          reasoning: {
            supported: true,
            default: { type: "effort", value: "medium" },
            toggle: true,
            effort: ["low", "medium", "high", "xhigh", "max"],
          },
        },
      },
      // OpenCode Zen toggle-only / no effort array
      {
        id: "mimo-v2.6-flash-free",
        capabilities: {
          reasoning: { supported: true },
        },
      },
    ]);
    expect(Object.fromEntries(parsed)).toEqual({
      "lyber/deepseek-v4.1-flash-1214-abliterated": {
        levels: ["none", "low", "high", "xhigh", "max"],
      },
      "custom/top-level-efforts": {
        levels: ["none", "high"],
      },
      "alibaba/qwen3.5-plus": {
        levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
      },
      "claude-haiku-5-5": {
        levels: ["low", "medium", "high", "xhigh", "max"],
        default: "medium",
      },
    });
  });

  test("publishesReasoning recognizes Codex, OpenRouter, NanoGPT, Vercel AI Gateway, and OpenCode Zen", () => {
    for (const baseUrl of [
      "https://chatgpt.com/backend-api/codex",
      "https://openrouter.ai/api/v1",
      "https://proxy.example/openrouter/v1",
      "https://nano-gpt.com/api/v1",
      "https://ai-gateway.vercel.sh/v1",
      "https://opencode.ai/zen/v1",
    ]) {
      expect(publishesReasoning({ kind: "openai-compatible", baseUrl })).toBe(
        true,
      );
    }
    for (const baseUrl of [
      "https://api.openai.com/v1",
      "https://api.x.ai/v1",
      "https://opencode.ai/zen/go/v1",
      "https://custom.example/v1",
    ]) {
      expect(publishesReasoning({ kind: "openai-compatible", baseUrl })).toBe(
        false,
      );
    }
    expect(
      publishesReasoning({
        kind: "anthropic",
        baseUrl: "https://api.anthropic.com",
      }),
    ).toBe(false);
  });
});

describe("DF-21 the vendored fallback", () => {
  const openai = {
    kind: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
  };
  test("an exact id comes from the vendored table with its default; a family member gets the family's levels", () => {
    expect(fallbackReasoning({ kind: "anthropic" }, "claude-opus-5-5")).toEqual(
      { levels: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
    );
    expect(fallbackReasoning({ kind: "anthropic" }, "claude-opus-5-6")).toEqual(
      {
        levels: ["low", "medium", "high", "xhigh", "max"],
        default: "medium",
      },
    );
    expect(
      fallbackReasoning({ kind: "anthropic" }, "claude-sonnet-5-6"),
    ).toEqual({
      levels: ["low", "medium", "high", "xhigh", "max"],
      default: "medium",
    });
    expect(
      fallbackReasoning({ kind: "anthropic" }, "claude-fable-5-2"),
    ).toEqual({
      levels: ["low", "medium", "high", "xhigh", "max"],
      default: "high",
    });
    expect(fallbackReasoning({ kind: "anthropic" }, "claude-opus-6-0")).toEqual(
      {
        levels: ["low", "medium", "high", "xhigh", "max"],
      },
    );
    expect(
      fallbackReasoning(
        { kind: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1" },
        "anthropic/claude-opus-5.6",
      ),
    ).toEqual({
      levels: ["low", "medium", "high", "xhigh", "max"],
      default: "medium",
    });
    expect(
      fallbackReasoning(
        { kind: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1" },
        "anthropic/claude-sonnet-5.6",
      ),
    ).toEqual({
      levels: ["low", "medium", "high", "xhigh", "max"],
      default: "medium",
    });
    expect(fallbackReasoning({ kind: "anthropic" }, "claude-opus-4-6")).toEqual(
      { levels: ["low", "medium", "high", "max"], default: "high" },
    );
    expect(
      fallbackReasoning({ kind: "anthropic" }, "claude-opus-4-5-20251101"),
    ).toEqual({ levels: ["low", "medium", "high"] });
    expect(fallbackReasoning(openai, "gpt-5")).toEqual({
      levels: ["minimal", "low", "medium", "high"],
      default: "medium",
    });
    expect(fallbackReasoning(openai, "gpt-5.2")).toEqual({
      levels: ["none", "low", "medium", "high", "xhigh"],
    });
    expect(fallbackReasoning(openai, "gpt-5.2-pro")).toEqual({
      levels: ["medium", "high", "xhigh"],
    });
    expect(
      fallbackReasoning(
        { kind: "openai-compatible", baseUrl: "https://api.x.ai/v1" },
        "grok-4.7",
      ),
    ).toEqual({ levels: ["low", "medium", "high", "xhigh"], default: "high" });
    expect(
      fallbackReasoning(
        { kind: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1" },
        "x-ai/grok-3-mini",
      ),
    ).toEqual({ levels: ["low", "high"] });
  });

  test("the published GPT-6 fallback matches the Codex catalog: gpt-6-luna has no none (codex models list 2026-10-25)", () => {
    expect(fallbackReasoning(openai, "gpt-6-luna")).toEqual({
      levels: ["low", "medium", "high", "xhigh", "max"],
      default: "medium",
    });
    expect(fallbackReasoning(openai, "gpt-6-astra")).toEqual({
      levels: ["low", "medium", "high", "xhigh", "max"],
      default: "medium",
    });
  });

  test("an unknown model, an unknown endpoint or a familiar name on a custom endpoint has no knob", () => {
    expect(fallbackReasoning(openai, "gpt-4o")).toBeUndefined();
    expect(
      fallbackReasoning({ kind: "anthropic" }, "claude-sonnet-4-5"),
    ).toBeUndefined();
    expect(
      fallbackReasoning(
        { kind: "openai-compatible", baseUrl: "https://custom.example/v1" },
        "gpt-5.2",
      ),
    ).toBeUndefined();
    expect(
      fallbackReasoning({ kind: "openai-compatible" }, "gpt-5.2"),
    ).toBeUndefined();
    expect(
      fallbackReasoning(
        { kind: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1" },
        "meta/llama-4",
      ),
    ).toBeUndefined();
  });
});

describe("DF-21 the clamp", () => {
  const levels = { levels: ["low", "medium", "high"] as ReasoningEffort[] };
  test("a supported level is kept; an unsupported one goes to the nearest by rank, the lower on a tie", () => {
    expect(clampEffort("medium", levels)).toBe("medium");
    expect(clampEffort("max", levels)).toBe("high");
    expect(clampEffort("xhigh", levels)).toBe("high");
    expect(clampEffort("none", levels)).toBe("low");
    expect(clampEffort("medium", { levels: ["low", "high"] })).toBe("low");
  });
  test("nothing saved uses the published default when known; a model with no knob sends nothing", () => {
    expect(clampEffort(null, { ...levels, default: "medium" })).toBe("medium");
    expect(clampEffort(null, levels)).toBeUndefined();
    expect(clampEffort(undefined, levels)).toBeUndefined();
    expect(clampEffort("high", undefined)).toBeUndefined();
  });
  test("invalid effort strings safely return default, and allowUpgrade: false never clamps upward", () => {
    expect(
      clampEffort("turbo" as ReasoningEffort, { ...levels, default: "medium" }),
    ).toBe("medium");
    expect(clampEffort("turbo" as ReasoningEffort, levels)).toBeUndefined();
    expect(
      clampEffort("none", levels, { allowUpgrade: false }),
    ).toBeUndefined();
    expect(
      clampEffort(
        "medium",
        { levels: ["low", "high"] },
        { allowUpgrade: false },
      ),
    ).toBe("low");
    expect(clampEffort("max", levels, { allowUpgrade: false })).toBe("high");
  });
});

test("DF-12 the effort a Codex response reports comes back on usage, and an unknown value is dropped", async () => {
  const reported = async (effort: unknown) => {
    const provider = new ResponsesProvider({
      baseUrl: "https://chatgpt.com/backend-api/codex",
      token: async () => ({ access: "fixture-token" }),
      fetch: async () =>
        new Response(
          sse({
            type: "response.completed",
            response: {
              status: "completed",
              reasoning: { effort },
              usage: { input_tokens: 3, output_tokens: 2 },
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    const events = await mockLlm.collect(
      provider.stream({
        model: "gpt-6-luna",
        reasoningEffort: "low",
        messages: [{ role: "user", content: "hello" }],
      }),
    );
    return events.find((e) => e.type === "usage");
  };
  expect(await reported("medium")).toEqual({
    type: "usage",
    inputTokens: 3,
    outputTokens: 2,
    reasoningEffort: "medium",
  });
  expect(await reported("none")).toMatchObject({ reasoningEffort: "none" });
  expect(await reported("minimal")).toMatchObject({
    reasoningEffort: "minimal",
  });
  expect(await reported("turbo")).not.toHaveProperty("reasoningEffort");
});

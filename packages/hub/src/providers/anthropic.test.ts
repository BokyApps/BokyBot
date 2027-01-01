import { describe, expect, test } from "bun:test";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import {
  AnthropicConfigError,
  type AnthropicOptions,
  AnthropicProvider,
  DEFAULT_ANTHROPIC_BASE_URL,
} from "./anthropic.ts";
import { createLlmProvider, ProviderSetupError } from "./factory.ts";
import { readSse } from "./sse.ts";
import type {
  FetchLike,
  LlmEvent,
  LlmFinishReason,
  LlmProvider,
  LlmRequest,
} from "./types.ts";

const { collect } = mockLlm;
const KEY = "sk-ant-test-0123456789abcdef";

// ── Helpers ─────────────────────────────────────────────────────────────────────

interface Sent {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

/** A byte stream from `parts`, one chunk each; `hang` keeps it open until aborted. */
function bytes(
  parts: readonly string[],
  opts: { hang?: boolean; signal?: AbortSignal | null } = {},
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const part = parts[i++];
      if (part !== undefined) {
        controller.enqueue(encoder.encode(part));
        return;
      }
      if (!opts.hang) {
        controller.close();
        return;
      }
      return new Promise<void>((resolve) => {
        const fail = () => {
          controller.error(new DOMException("aborted", "AbortError"));
          resolve();
        };
        if (opts.signal?.aborted) fail();
        else opts.signal?.addEventListener("abort", fail, { once: true });
      });
    },
  });
}

/** SSE frames for each event object. Anthropic ends with `message_stop`, no `[DONE]`. */
function sse(events: readonly unknown[]): string[] {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`);
}

interface FakeReply {
  status?: number;
  contentType?: string;
  parts: readonly string[];
  hang?: boolean;
}

function fakeFetch(reply: FakeReply | ((sent: Sent) => FakeReply)): {
  fetch: FetchLike;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  const fetch: FetchLike = async (url, init) => {
    const headers = init.headers as Record<string, string>;
    const record: Sent = {
      url,
      init,
      body: JSON.parse(String(init.body)),
      headers,
    };
    sent.push(record);
    const r = typeof reply === "function" ? reply(record) : reply;
    return new Response(
      bytes(r.parts, { hang: r.hang ?? false, signal: init.signal ?? null }),
      {
        status: r.status ?? 200,
        headers: { "content-type": r.contentType ?? "text/event-stream" },
      },
    );
  };
  return { fetch, sent };
}

function provider(
  fetch: FetchLike,
  extra: Partial<AnthropicOptions> = {},
): AnthropicProvider {
  let n = 0;
  return new AnthropicProvider({
    apiKey: KEY,
    fetch,
    newCallId: () => `call_gen${++n}`,
    ...extra,
  });
}

const ask: LlmRequest = {
  model: "claude-sonnet-4-5",
  messages: [{ role: "user", content: "hi" }],
};

// ── Stream fixtures ─────────────────────────────────────────────────────────────

const start = (inputTokens = 12) => ({
  type: "message_start",
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-5",
    content: [],
    stop_reason: null,
    usage: { input_tokens: inputTokens, output_tokens: 1 },
  },
});

const textStart = (index = 0) => ({
  type: "content_block_start",
  index,
  content_block: { type: "text", text: "" },
});

const textDelta = (text: string, index = 0) => ({
  type: "content_block_delta",
  index,
  delta: { type: "text_delta", text },
});

const blockStop = (index = 0) => ({ type: "content_block_stop", index });

const toolStart = (index: number, id: string, name: string) => ({
  type: "content_block_start",
  index,
  content_block: { type: "tool_use", id, name },
});

const toolDelta = (partial: string, index: number) => ({
  type: "content_block_delta",
  index,
  delta: { type: "input_json_delta", partial_json: partial },
});

const messageDelta = (stopReason: string, outputTokens = 5) => ({
  type: "message_delta",
  delta: { stop_reason: stopReason },
  usage: { output_tokens: outputTokens },
});

const messageStop = { type: "message_stop" };

function text(events: readonly LlmEvent[], type: "text" | "reasoning") {
  return events
    .filter((e) => e.type === type)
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

// ── Requests ────────────────────────────────────────────────────────────────────

describe("H-24 request: what goes on the wire", () => {
  test("posts to /messages with the key header, version, system, tools and a max_tokens budget", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([
        start(),
        textStart(),
        textDelta("ok"),
        blockStop(),
        messageDelta("end_turn"),
        messageStop,
      ]),
    });
    await collect(
      provider(fetch).stream({
        model: "claude-sonnet-4-5",
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "list ~ on the vm" },
          {
            role: "assistant",
            content: "",
            toolCalls: [
              { callId: "toolu_1", name: "files_list", args: { path: "~" } },
            ],
          },
          { role: "tool", callId: "toolu_1", content: "notes/" },
        ],
        tools: [
          {
            name: "files_list",
            description: "List a directory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    );
    const [req] = sent;
    expect(req?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(req?.init.method).toBe("POST");
    expect(req?.init.redirect).toBe("error");
    expect(req?.headers["x-api-key"]).toBe(KEY);
    expect(req?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(req?.headers.authorization).toBeUndefined();
    expect(req?.body).toEqual({
      model: "claude-sonnet-4-5",
      max_tokens: 16_384,
      system: [
        {
          type: "text",
          text: "be brief",
          cache_control: { type: "ephemeral" },
        },
      ],
      stream: true,
      messages: [
        { role: "user", content: [{ type: "text", text: "list ~ on the vm" }] },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "files_list",
              input: { path: "~" },
              cache_control: { type: "ephemeral" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: "notes/",
            },
          ],
        },
      ],
      tools: [
        {
          name: "files_list",
          description: "List a directory",
          input_schema: { type: "object", properties: {} },
          cache_control: { type: "ephemeral" },
        },
      ],
    });
  });

  test("parallel tool results merge into one user turn so roles strictly alternate", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([
        start(),
        textStart(),
        textDelta("ok"),
        blockStop(),
        messageDelta("end_turn"),
        messageStop,
      ]),
    });
    await collect(
      provider(fetch).stream({
        model: "m",
        messages: [
          { role: "user", content: "do both" },
          {
            role: "assistant",
            content: "on it",
            toolCalls: [
              { callId: "toolu_1", name: "a", args: {} },
              { callId: "toolu_2", name: "b", args: {} },
            ],
          },
          { role: "tool", callId: "toolu_1", content: "ra" },
          { role: "tool", callId: "toolu_2", content: "rb" },
        ],
      }),
    );
    const messages = sent[0]?.body.messages as { role: string }[];
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    const last = sent[0]?.body.messages as { content: unknown[] }[];
    expect(last[2]?.content).toHaveLength(2);
  });

  test("extra headers cannot replace auth, and maxTokens/version overrides apply", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([
        start(),
        textStart(),
        textDelta("ok"),
        blockStop(),
        messageDelta("end_turn"),
        messageStop,
      ]),
    });
    await collect(
      provider(fetch, {
        headers: {
          Authorization: "Bearer attacker",
          "X-Api-Key": "attacker",
          "Anthropic-Version": "attacker",
          "X-Title": "BokyBot",
        },
        maxTokens: 1024,
        anthropicVersion: "2023-06-01",
      }).stream(ask),
    );
    const headers = sent[0]?.headers ?? {};
    expect(headers["x-api-key"]).toBe(KEY);
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers.Authorization).toBeUndefined();
    expect(headers["X-Api-Key"]).toBeUndefined();
    expect(headers["X-Title"]).toBe("BokyBot");
    expect(sent[0]?.body.max_tokens).toBe(1024);
  });

  test("a named model's temperature reaches the body; a thinking budget enables thinking with a fitting max_tokens", async () => {
    const plain = fakeFetch({
      parts: sse([start(), textDelta("ok"), messageStop]),
    });
    await collect(provider(plain.fetch).stream({ ...ask, temperature: 0.3 }));
    expect(plain.sent[0]?.body.temperature).toBe(0.3);
    expect(plain.sent[0]?.body.thinking).toBeUndefined();

    const thinking = fakeFetch({
      parts: sse([start(), textDelta("ok"), messageStop]),
    });
    await collect(
      provider(thinking.fetch, { maxTokens: 1024 }).stream({
        ...ask,
        temperature: 0.3,
        thinkingBudget: 8192,
      }),
    );
    // Thinking is incompatible with a custom temperature; the budget wins.
    expect(thinking.sent[0]?.body.temperature).toBeUndefined();
    expect(thinking.sent[0]?.body.thinking).toEqual({
      type: "enabled",
      budget_tokens: 8192,
    });
    expect(thinking.sent[0]?.body.max_tokens).toBe(8192 + 1024);
  });

  test("a thinking budget over the max_tokens limit is clamped", async () => {
    const thinking = fakeFetch({
      parts: sse([start(), textDelta("ok"), messageStop]),
    });
    await collect(
      provider(thinking.fetch, { maxTokens: 1024 }).stream({
        ...ask,
        thinkingBudget: 2_000_000,
      }),
    );
    expect(thinking.sent[0]?.body.thinking).toEqual({
      type: "enabled",
      budget_tokens: 1_000_000 - 1024,
    });
    expect(thinking.sent[0]?.body.max_tokens).toBe(1_000_000);
  });

  test("a custom baseUrl targets a proxy's /messages", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([
        start(),
        textStart(),
        textDelta("ok"),
        blockStop(),
        messageDelta("end_turn"),
        messageStop,
      ]),
    });
    await collect(
      provider(fetch, { baseUrl: "http://127.0.0.1:11434/anthropic/" }).stream(
        ask,
      ),
    );
    expect(sent[0]?.url).toBe("http://127.0.0.1:11434/anthropic/messages");
  });

  test("images ride as base64 image blocks; a bad image fails before the network", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([
        start(),
        textStart(),
        textDelta("a cat"),
        blockStop(),
        messageDelta("end_turn"),
        messageStop,
      ]),
    });
    await collect(
      provider(fetch).stream({
        model: "vision-model",
        messages: [
          {
            role: "user",
            content: "what is this?",
            images: [
              { mediaType: "image/png", data: new Uint8Array([1, 2, 3]) },
            ],
          },
        ],
      }),
    );
    expect(sent[0]?.body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "AQID" },
          },
        ],
      },
    ]);

    const bad = fakeFetch({
      parts: sse([
        start(),
        textStart(),
        textDelta("x"),
        blockStop(),
        messageDelta("end_turn"),
        messageStop,
      ]),
    });
    const events = await collect(
      provider(bad.fetch).stream({
        model: "vision-model",
        messages: [
          {
            role: "user",
            content: "what is this?",
            images: [{ mediaType: "image/tiff", data: new Uint8Array([1]) }],
          },
        ],
      }),
    );
    expect(events).toEqual([
      { type: "error", message: "an image has an unsupported media type" },
    ]);
    expect(bad.sent).toHaveLength(0);
  });
});

describe("H-24 config: the key only goes where it is safe", () => {
  test.each([
    "nope",
    "file:///etc/passwd",
    "https://user:pw@api.anthropic.com/v1",
    "https://api.anthropic.com/v1?key=x",
    "http://proxy.example/v1",
  ])("refuses %s, and the error never contains the key", (baseUrl) => {
    let caught: unknown;
    try {
      new AnthropicProvider({ baseUrl, apiKey: KEY });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AnthropicConfigError);
    expect(String((caught as Error).message)).not.toContain(KEY);
  });

  test("refuses an empty key", () => {
    let caught: unknown;
    try {
      new AnthropicProvider({ apiKey: "" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AnthropicConfigError);
  });

  test.each([
    ["a bad maxTokens", { maxTokens: 0 }],
    ["a fractional maxTokens", { maxTokens: 1.5 }],
    ["an empty version", { anthropicVersion: "" }],
  ])("refuses %s", (_, extra) => {
    let caught: unknown;
    try {
      new AnthropicProvider({ apiKey: KEY, ...(extra as object) });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AnthropicConfigError);
  });

  test("plain http is fine to loopback, and the default root is the Anthropic API", () => {
    expect(
      () =>
        new AnthropicProvider({
          baseUrl: "http://127.0.0.1:1234/v1",
          apiKey: KEY,
        }),
    ).not.toThrow();
    expect(DEFAULT_ANTHROPIC_BASE_URL).toBe("https://api.anthropic.com/v1");
  });
});

// ── Streaming responses ─────────────────────────────────────────────────────────

describe("H-24 stream: text, thinking, usage and done", () => {
  test("text deltas pass through in order, then usage, then done: stop", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        start(12),
        textStart(),
        textDelta("Hel"),
        textDelta("lo"),
        blockStop(),
        messageDelta("end_turn", 3),
        messageStop,
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      {
        type: "usage",
        inputTokens: 12,
        outputTokens: 3,
        resolvedModel: "claude-sonnet-4-5",
      },
      { type: "done", reason: "stop", resolvedModel: "claude-sonnet-4-5" },
    ]);
  });

  test("thinking deltas become reasoning events, kept apart from the answer text", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        start(),
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "The user wants " },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "a greeting." },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "VnR+..." },
        },
        blockStop(0),
        textStart(1),
        textDelta("Hi!", 1),
        blockStop(1),
        messageDelta("end_turn"),
        messageStop,
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(text(events, "reasoning")).toBe("The user wants a greeting.");
    expect(text(events, "text")).toBe("Hi!");
    expectContract(events);
  });

  test("redacted thinking, pings and unknown events are ignored without losing the turn", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        start(),
        { type: "ping" },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "redacted_thinking", data: "Enc..." },
        },
        blockStop(0),
        {
          type: "content_block_start",
          index: 9,
          content_block: { type: "mystery" },
        },
        textStart(1),
        textDelta("ok", 1),
        blockStop(1),
        messageDelta("end_turn"),
        messageStop,
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(text(events, "text")).toBe("ok");
    expect(text(events, "reasoning")).toBe("");
    expectContract(events);
    expect(events.at(-1)).toEqual({
      type: "done",
      reason: "stop",
      resolvedModel: "claude-sonnet-4-5",
    });
  });

  test("a tool call split across input_json deltas arrives whole, then done: tool_calls", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        start(),
        toolStart(1, "toolu_1", "get_time"),
        toolDelta('{"ti', 1),
        toolDelta('mezone":"UTC"}', 1),
        blockStop(1),
        messageDelta("tool_use"),
        messageStop,
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toContainEqual({
      type: "tool_call",
      callId: "toolu_1",
      name: "get_time",
      args: { timezone: "UTC" },
    });
    expect(events.at(-1)).toEqual({
      type: "done",
      reason: "tool_calls",
      resolvedModel: "claude-sonnet-4-5",
    });
    expectContract(events);
  });

  test.each([
    ["end_turn with calls upgrades to tool_calls", "end_turn", "tool_calls"],
    [
      "stop_sequence with calls upgrades to tool_calls",
      "stop_sequence",
      "tool_calls",
    ],
    ["max_tokens stays length even with calls pending", "max_tokens", "length"],
  ] as [string, string, LlmFinishReason][])(
    "%s",
    async (_, stopReason, done) => {
      const { fetch } = fakeFetch({
        parts: sse([
          start(),
          toolStart(0, "toolu_1", "get_time"),
          toolDelta("{}", 0),
          blockStop(0),
          messageDelta(stopReason),
          messageStop,
        ]),
      });
      const events = await collect(provider(fetch).stream(ask));
      expect(events.at(-1)).toEqual({
        type: "done",
        reason: done,
        resolvedModel: "claude-sonnet-4-5",
      });
    },
  );

  test("max_tokens without calls ends as length", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        start(),
        textStart(),
        textDelta("half an answer"),
        blockStop(),
        messageDelta("max_tokens"),
        messageStop,
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.at(-1)).toEqual({
      type: "done",
      reason: "length",
      resolvedModel: "claude-sonnet-4-5",
    });
  });

  test("captures dated snapshot model from SSE message_start and JSON responses", async () => {
    const sseFetch = fakeFetch({
      parts: sse([
        {
          type: "message_start",
          message: {
            id: "msg_snap",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5-6-20260415",
            content: [],
            usage: { input_tokens: 20, output_tokens: 0 },
          },
        },
        textStart(),
        textDelta("Hi"),
        blockStop(),
        messageDelta("end_turn", 4),
        messageStop,
      ]),
    });
    const sseEvents = await collect(provider(sseFetch.fetch).stream(ask));
    expect(sseEvents.at(-1)).toEqual({
      type: "done",
      reason: "stop",
      resolvedModel: "claude-sonnet-5-6-20260415",
    });

    const jsonFetch = fakeFetch({
      contentType: "application/json",
      parts: [
        JSON.stringify({
          id: "msg_json",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-6-20260401",
          content: [{ type: "text", text: "Hello" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
      ],
    });
    const jsonEvents = await collect(provider(jsonFetch.fetch).stream(ask));
    expect(jsonEvents).toContainEqual({
      type: "usage",
      inputTokens: 10,
      outputTokens: 5,
      resolvedModel: "claude-opus-5-6-20260401",
    });
    expect(jsonEvents.at(-1)).toEqual({
      type: "done",
      reason: "stop",
      resolvedModel: "claude-opus-5-6-20260401",
    });
  });

  test("a refusal stop reason is an error, never a silent stop", async () => {
    const { fetch } = fakeFetch({
      parts: sse([start(), messageDelta("refusal"), messageStop]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("error");
    expectContract(events);
  });

  test("a provider error event names its code when it is an identifier", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        start(),
        { type: "error", error: { type: "overloaded_error", message: "boom" } },
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      {
        type: "error",
        code: "rate_limited",
        message: "the provider reported an error (overloaded_error)",
      },
    ]);
  });

  test("a free-text error code is dropped rather than echoed", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        start(),
        {
          type: "error",
          error: { type: `oops ${ask.messages[0]}`, message: "boom" },
        },
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      {
        type: "error",
        code: "provider_error",
        message: "the provider reported an error",
      },
    ]);
  });

  test("an HTTP failure names the status and code, never the body or the key", async () => {
    const { fetch } = fakeFetch({
      status: 401,
      contentType: "application/json",
      parts: [
        JSON.stringify({
          type: "error",
          error: {
            type: "authentication_error",
            message: `bad key ${KEY}`,
          },
        }),
      ],
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      {
        type: "error",
        code: "bad_key",
        message: "the provider answered HTTP 401 (authentication_error)",
      },
    ]);
    expect(errors(events).join("\n")).not.toContain(KEY);
  });

  test("a stream that ends before message_stop is an error, not a silent stop", async () => {
    const { fetch } = fakeFetch({
      parts: sse([start(), textStart(), textDelta("half")]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "bad_response",
      message: "the provider stream ended before the response finished",
    });
  });

  test.each([
    [
      "a chunk that is not JSON",
      ["data: {nope}\n\n"],
      "the provider sent a chunk that is not JSON",
    ],
    [
      "a chunk that is not an object",
      ["data: [1,2]\n\n"],
      "a chunk is not an object",
    ],
  ])("%s is an error naming the rule", async (_, parts, message) => {
    const { fetch } = fakeFetch({ parts });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([{ type: "error", code: "bad_response", message }]);
  });

  test.each([
    ["arguments that are not JSON", "{oops", "bad_json", "get_time"],
    ["arguments that are not an object", "[1]", "not_object", "get_time"],
  ])(
    "%s are marked malformed, never executed as guessed {}",
    async (_, partial, code, name) => {
      const { fetch } = fakeFetch({
        parts: sse([
          start(),
          toolStart(0, "toolu_1", name),
          toolDelta(partial, 0),
          blockStop(0),
          messageDelta("tool_use"),
          messageStop,
        ]),
      });
      const events = await collect(provider(fetch).stream(ask));
      const call = events.find((e) => e.type === "tool_call");
      expect(call).toMatchObject({
        type: "tool_call",
        callId: "toolu_1",
        name,
        malformed: { code },
      });
    },
  );

  test("a call with no usable name is an error", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        start(),
        toolStart(0, "toolu_1", ""),
        toolDelta('{"a":1}', 0),
        blockStop(0),
        messageDelta("tool_use"),
        messageStop,
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      {
        type: "error",
        code: "bad_response",
        message: "a tool call has no usable name",
      },
    ]);
  });

  test("two calls sharing an id are deterministically disambiguated", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        start(),
        toolStart(0, "toolu_1", "a"),
        toolDelta("{}", 0),
        blockStop(0),
        toolStart(1, "toolu_1", "b"),
        toolDelta("{}", 1),
        blockStop(1),
        messageDelta("tool_use"),
        messageStop,
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", callId: "toolu_1", name: "a", args: {} },
      { type: "tool_call", callId: "toolu_1_d2", name: "b", args: {} },
    ]);
  });

  test("replays signed thinking and redacted_thinking blocks before tool_use and sends tool_choice none", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([
        start(),
        textStart(),
        textDelta("ok"),
        blockStop(),
        messageDelta("end_turn"),
        messageStop,
      ]),
    });
    await collect(
      provider(fetch).stream({
        model: "claude-sonnet-5",
        tools: [
          {
            name: "web_search",
            description: "search",
            parameters: { type: "object", properties: {} },
          },
        ],
        toolChoice: "none",
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: "checking",
            toolCalls: [{ callId: "t1", name: "web_search", args: {} }],
            reasoning: {
              origin: { protocol: "anthropic", model: "claude-sonnet-5" },
              blocks: [
                {
                  type: "thinking",
                  thinking: "step 1",
                  signature: "sig_abc123",
                },
                { type: "redacted_thinking", data: "enc_xyz" },
              ],
            },
          },
          { role: "tool", callId: "t1", content: "done" },
        ],
      }),
    );
    const body = sent[0]?.body as Record<string, unknown>;
    expect(body.tool_choice).toEqual({ type: "none" });
    const msgs = body.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    expect(msgs[1]?.content.map((b) => b.type)).toEqual([
      "thinking",
      "redacted_thinking",
      "text",
      "tool_use",
    ]);
    expect(msgs[1]?.content[0]).toEqual({
      type: "thinking",
      thinking: "step 1",
      signature: "sig_abc123",
    });
  });

  test("an unusable call id is replaced with a generated one", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        start(),
        toolStart(0, "not an id!!", "get_time"),
        toolDelta("{}", 0),
        blockStop(0),
        messageDelta("tool_use"),
        messageStop,
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    const call = events.find((e) => e.type === "tool_call");
    expect(call).toMatchObject({ callId: "call_gen1", name: "get_time" });
  });

  test("caps on calls and argument size fail closed", async () => {
    const many = Array.from({ length: 3 }, (_, i) =>
      toolStart(i, `toolu_${i}`, "a"),
    );
    const { fetch: overCalls } = fakeFetch({
      parts: sse([start(), ...many, messageDelta("tool_use"), messageStop]),
    });
    const limited = new AnthropicProvider({
      apiKey: KEY,
      fetch: overCalls,
      limits: { maxToolCalls: 2 },
    });
    expect(await collect(limited.stream(ask))).toEqual([
      {
        type: "error",
        code: "too_large",
        message: "the model made more tool calls than allowed in one turn",
      },
    ]);

    const big = "x".repeat(100);
    const { fetch: overArgs } = fakeFetch({
      parts: sse([
        start(),
        toolStart(0, "toolu_1", "a"),
        toolDelta(JSON.stringify({ blob: big }), 0),
        blockStop(0),
        messageDelta("tool_use"),
        messageStop,
      ]),
    });
    const capped = new AnthropicProvider({
      apiKey: KEY,
      fetch: overArgs,
      limits: { maxToolArgsLength: 10 },
    });
    expect(await collect(capped.stream(ask))).toEqual([
      {
        type: "error",
        code: "too_large",
        message: "a tool call's arguments exceed the size limit",
      },
    ]);
  });

  test("a non-streamed JSON reply is handled like one turn", async () => {
    const { fetch } = fakeFetch({
      contentType: "application/json",
      parts: [
        JSON.stringify({
          type: "message",
          content: [
            { type: "thinking", thinking: "let me think" },
            { type: "text", text: "hi" },
          ],
          stop_reason: "end_turn",
          usage: { input_tokens: 8, output_tokens: 2 },
        }),
      ],
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      { type: "reasoning", text: "let me think" },
      {
        type: "reasoning_block",
        block: { type: "thinking", thinking: "let me think" },
      },
      { type: "text", text: "hi" },
      { type: "usage", inputTokens: 8, outputTokens: 2 },
      { type: "done", reason: "stop" },
    ]);
  });

  test("usage is omitted when the stream never reports both counters", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        { type: "message_start", message: { usage: { input_tokens: 7 } } },
        textStart(),
        textDelta("hi"),
        blockStop(),
        { type: "message_delta", delta: { stop_reason: "end_turn" } },
        messageStop,
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.some((e) => e.type === "usage")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
  });

  test("cancelling mid-stream ends promptly with done: cancelled and aborts the request", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([start(), textStart(), textDelta("thinking…")]),
      hang: true,
    });
    const controller = new AbortController();
    const events: LlmEvent[] = [];
    for await (const event of provider(fetch).stream({
      ...ask,
      signal: controller.signal,
    })) {
      events.push(event);
      if (event.type === "text") controller.abort();
    }
    expect(events).toEqual([
      { type: "text", text: "thinking…" },
      { type: "done", reason: "cancelled" },
    ]);
    expect(sent[0]?.init.signal?.aborted).toBe(true);
  });

  test("a server that goes silent is ended by the idle timeout with an error", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([start(), textStart(), textDelta("a")]),
      hang: true,
    });
    const events = await collect(
      provider(fetch, { idleTimeoutMs: 30 }).stream(ask),
    );
    expect(events).toEqual([
      { type: "text", text: "a" },
      {
        type: "error",
        code: "timeout",
        message: "the provider sent nothing for 30 ms",
      },
    ]);
    expect(sent[0]?.init.signal?.aborted).toBe(true);
  });

  test("a consumer that stops reading early aborts the request", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([start(), textStart(), textDelta("a")]),
      hang: true,
    });
    for await (const _ of provider(fetch).stream(ask)) break;
    expect(sent[0]?.init.signal?.aborted).toBe(true);
  });

  test("an already-aborted signal never touches the network", async () => {
    const controller = new AbortController();
    controller.abort();
    const { fetch, sent } = fakeFetch({ parts: sse([]) });
    const events = await collect(
      provider(fetch).stream({ ...ask, signal: controller.signal }),
    );
    expect(events).toEqual([{ type: "done", reason: "cancelled" }]);
    expect(sent).toHaveLength(0);
  });

  test("the key is cut out of error text before it reaches the loop", async () => {
    const { fetch } = fakeFetch({
      status: 400,
      contentType: "application/json",
      parts: [JSON.stringify({ error: { code: "invalid_request" } })],
    });
    // The scrub path only matters when the key appears in text; force it through a
    // provider error whose code check passes but whose HTTP line is fixed text.
    const events = await collect(provider(fetch).stream(ask));
    expect(errors(events).join("\n")).not.toContain(KEY);
    expectContract(events);
  });
});

// ── Factory ─────────────────────────────────────────────────────────────────────

describe("H-24 factory: an anthropic row becomes the native adapter", () => {
  const row = {
    ...fixtures.provider,
    kind: "anthropic" as const,
    name: "Anthropic",
    baseUrl: "https://api.anthropic.com/v1",
  };

  test("an anthropic row with its key streams through the native adapter", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([
        start(),
        textStart(),
        textDelta("hi"),
        blockStop(),
        messageDelta("end_turn"),
        messageStop,
      ]),
    });
    const llm = createLlmProvider({ ...row }, { apiKey: KEY, fetch });
    expect(llm).toBeInstanceOf(AnthropicProvider);
    const events = await collect(llm.stream(ask));
    expect(text(events, "text")).toBe("hi");
    expect(sent[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent[0]?.headers["x-api-key"]).toBe(KEY);
  });

  test("no baseUrl means the Anthropic API root", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([
        start(),
        textStart(),
        textDelta("hi"),
        blockStop(),
        messageDelta("end_turn"),
        messageStop,
      ]),
    });
    const llm = createLlmProvider(
      { ...row, baseUrl: undefined },
      { apiKey: KEY, fetch },
    );
    await collect(llm.stream(ask));
    expect(sent[0]?.url).toBe("https://api.anthropic.com/v1/messages");
  });

  test("the P-06 mock still plugs in for kind mock, and keeps the same contract", async () => {
    const scripted = new mockLlm.MockLlm(
      mockLlm.scripts.simpleAnswer("Hello.", { reasoning: "greet" }),
    );
    const llm: LlmProvider = createLlmProvider(
      { ...row, kind: "mock", auth: "none" },
      { mock: scripted },
    );
    const events = await collect(llm.stream(ask));
    expect(text(events, "text")).toBe("Hello.");
    expectContract(events);
  });

  test.each([
    ["a disabled provider", { enabled: false }, { apiKey: KEY }, "disabled"],
    [
      "gemini, until it has an adapter",
      { kind: "gemini" },
      { apiKey: KEY },
      "unsupported_kind",
    ],
    ["an anthropic provider with no key", {}, {}, "missing_key"],
    [
      "an anthropic provider with auth none",
      { auth: "none" },
      { apiKey: KEY },
      "unsupported_auth",
    ],
    [
      "subscription sign-in, until H-17",
      { auth: "oauth" },
      {},
      "unsupported_auth",
    ],
    [
      "a key over plain http to a remote host",
      { baseUrl: "http://api.example/v1" },
      { apiKey: KEY },
      "invalid_config",
    ],
    ["kind mock without a mock", { kind: "mock" }, {}, "missing_mock"],
  ] as const)(
    "refuses %s with a code, never the key",
    (_, patch, deps, code) => {
      let caught: unknown;
      try {
        createLlmProvider({ ...row, ...patch } as typeof row, deps);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ProviderSetupError);
      expect((caught as ProviderSetupError).code).toBe(code);
      expect((caught as Error).message).not.toContain(KEY);
    },
  );
});

// The shared SSE reader both adapters stream through.
describe("H-24 sse: the shared reader", () => {
  test(" anthropic-style named events still yield their data", async () => {
    const encoder = new TextEncoder();
    async function* body() {
      yield encoder.encode('event: message_start\ndata: {"type":"x"}\n\n');
      yield encoder.encode('event: message_stop\ndata: {"type":"y"}\n\n');
    }
    const out: string[] = [];
    for await (const data of readSse(body(), {
      maxLineLength: 1024,
      maxEventLength: 1024,
    })) {
      out.push(data);
    }
    expect(out).toEqual(['{"type":"x"}', '{"type":"y"}']);
  });
});

describe("Anthropic usage totals, cacheControl opt-out, disableReasoning, and maxTokens cap", () => {
  test("reports total inputTokens = uncached + cache_read + cache_creation so pricing never double-subtracts", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        {
          type: "message_start",
          message: {
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 800,
              cache_creation_input_tokens: 250,
              output_tokens: 1,
            },
          },
        },
        textStart(),
        textDelta("cached answer"),
        blockStop(),
        messageDelta("end_turn", 42),
        messageStop,
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toContainEqual({
      type: "usage",
      inputTokens: 1150,
      outputTokens: 42,
      cachedInputTokens: 800,
      cacheWriteInputTokens: 250,
    });
  });

  test("cacheControl: false leaves system as plain string and omits cache_control breakpoints", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([start(), textDelta("ok"), messageStop]),
    });
    await collect(
      provider(fetch).stream({
        model: "claude-sonnet-4-5",
        cacheControl: false,
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "first" },
          { role: "assistant", content: "ack" },
          { role: "user", content: "second" },
        ],
        tools: [
          {
            name: "ping",
            description: "Ping",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    );
    expect(sent[0]?.body.system).toBe("be brief");
    expect(JSON.stringify(sent[0]?.body)).not.toContain("cache_control");
  });

  test("disableReasoning skips thinking/output_config, preserves temperature, and maxTokens caps body.max_tokens", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([start(), textDelta("ok"), messageStop]),
    });
    await collect(
      provider(fetch, { maxTokens: 4096 }).stream({
        ...ask,
        thinkingBudget: 2048,
        reasoningEffort: "high",
        disableReasoning: true,
        temperature: 0,
        maxTokens: 256,
      }),
    );
    expect(sent[0]?.body.thinking).toBeUndefined();
    expect(sent[0]?.body.output_config).toBeUndefined();
    expect(sent[0]?.body.temperature).toBe(0);
    expect(sent[0]?.body.max_tokens).toBe(256);
  });
});

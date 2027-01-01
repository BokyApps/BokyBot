import { describe, expect, test } from "bun:test";
import { mockLlm } from "@bokybot/protocol/testing";
import { ProviderConfigError } from "./openai-compatible.ts";
import { type ResponsesOptions, ResponsesProvider } from "./responses.ts";
import type { FetchLike, LlmEvent, LlmRequest } from "./types.ts";

const { collect } = mockLlm;
const TOKEN = "xai-access-0123456789abcdef";
const BASE = "https://api.x.example/v1";

interface Sent {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

interface Reply {
  status?: number;
  /** `null` sends no content type at all. */
  contentType?: string | null;
  headers?: Record<string, string>;
  frames: readonly string[];
}

function stream(parts: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const part = parts[i++];
      if (part === undefined) controller.close();
      else controller.enqueue(encoder.encode(part));
    },
  });
}

/** SSE frames for each event object, typed the way the Responses API types them. */
function sse(events: readonly Record<string, unknown>[]): string[] {
  return events.map(
    (e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`,
  );
}

function fake(replies: Reply | readonly Reply[]): {
  fetch: FetchLike;
  sent: Sent[];
} {
  const list = Array.isArray(replies) ? replies : [replies];
  const sent: Sent[] = [];
  const fetch: FetchLike = async (url, init) => {
    sent.push({
      url,
      init,
      body: JSON.parse(String(init.body)),
      headers: init.headers as Record<string, string>,
    });
    const reply = list[Math.min(sent.length - 1, list.length - 1)] as Reply;
    const type =
      reply.contentType === undefined ? "text/event-stream" : reply.contentType;
    return new Response(stream(reply.frames), {
      status: reply.status ?? 200,
      headers: {
        ...(type === null ? {} : { "content-type": type }),
        ...reply.headers,
      },
    });
  };
  return { fetch, sent };
}

function provider(
  fetch: FetchLike,
  token: ResponsesOptions["token"] = async () => ({ access: TOKEN }),
  more: Partial<ResponsesOptions> = {},
) {
  return new ResponsesProvider({ baseUrl: BASE, token, fetch, ...more });
}

/** A provider whose `bad_response` warnings are kept, fields and all. */
function logged(fetch: FetchLike) {
  const warnings: { msg: string; fields: unknown }[] = [];
  const p = provider(fetch, undefined, {
    logger: { warn: (msg, fields) => warnings.push({ msg, fields }) },
  });
  return { provider: p, warnings };
}

const hello: LlmRequest = {
  model: "grok-4",
  messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: "hi" },
  ],
};

const completed = (usage = { input_tokens: 7, output_tokens: 3 }) => ({
  type: "response.completed",
  response: { status: "completed", usage },
});

describe("ResponsesProvider: request", () => {
  test("posts to /responses with the token as a bearer, stream on and store off", async () => {
    const { fetch, sent } = fake({ frames: sse([completed()]) });
    await collect(provider(fetch).stream(hello));
    expect(sent[0]?.url).toBe(`${BASE}/responses`);
    expect(sent[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent[0]?.init.redirect).toBe("error");
    expect(sent[0]?.body).toMatchObject({
      model: "grok-4",
      stream: true,
      store: false,
      instructions: "Be brief.",
      input: [{ type: "message", role: "user", content: "hi" }],
    });
  });

  test("tool calls and their results round-trip as function_call items matched by call_id", async () => {
    const { fetch, sent } = fake({ frames: sse([completed()]) });
    await collect(
      provider(fetch).stream({
        model: "m",
        messages: [
          { role: "user", content: "list files" },
          {
            role: "assistant",
            content: "",
            toolCalls: [
              { callId: "call_1", name: "files_list", args: { path: "." } },
            ],
          },
          { role: "tool", callId: "call_1", content: "a.txt" },
        ],
        tools: [
          {
            name: "files_list",
            description: "List files",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    );
    expect(sent[0]?.body.input).toEqual([
      { type: "message", role: "user", content: "list files" },
      {
        type: "function_call",
        call_id: "call_1",
        name: "files_list",
        arguments: '{"path":"."}',
      },
      { type: "function_call_output", call_id: "call_1", output: "a.txt" },
    ]);
    expect(sent[0]?.body.tools).toEqual([
      {
        type: "function",
        name: "files_list",
        description: "List files",
        parameters: { type: "object", properties: {} },
      },
    ]);
  });

  test("a plain-http or credentialed base URL is refused: the token only travels over https", () => {
    for (const baseUrl of [
      "http://api.x.example/v1",
      "http://127.0.0.1:8080/v1",
      "https://u:p@api.x.example/v1",
      "https://api.x.example/v1?x=1",
    ]) {
      expect(
        () =>
          new ResponsesProvider({
            baseUrl,
            token: async () => ({ access: TOKEN }),
          }),
      ).toThrow(ProviderConfigError);
    }
  });
});

describe("ResponsesProvider: streaming", () => {
  test("text and reasoning deltas stream, then usage, then done", async () => {
    const { fetch } = fake({
      frames: sse([
        { type: "response.created", response: {} },
        { type: "response.reasoning_summary_text.delta", delta: "thinking" },
        { type: "response.output_text.delta", delta: "Hel" },
        { type: "response.output_text.delta", delta: "lo" },
        completed(),
      ]),
    });
    expect(await collect(provider(fetch).stream(hello))).toEqual([
      { type: "reasoning", text: "thinking" },
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "usage", inputTokens: 7, outputTokens: 3 },
      { type: "done", reason: "stop" },
    ]);
  });

  test("a function call is emitted whole, with parsed arguments, and the turn ends in tool_calls", async () => {
    const { fetch } = fake({
      frames: sse([
        {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            type: "function_call",
            call_id: "call_a",
            name: "shell",
            arguments: "",
          },
        },
        {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: '{"command":',
        },
        {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: '"ls"}',
        },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "function_call",
            call_id: "call_a",
            name: "shell",
            arguments: '{"command":"ls"}',
          },
        },
        completed(),
      ]),
    });
    const events = await collect(provider(fetch).stream(hello));
    expect(events).toContainEqual({
      type: "tool_call",
      callId: "call_a",
      name: "shell",
      args: { command: "ls" },
    });
    expect(events.at(-1)).toEqual({ type: "done", reason: "tool_calls" });
  });

  test("arguments that are not a JSON object are marked malformed, never executed as guessed {}", async () => {
    const { fetch } = fake({
      frames: sse([
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "function_call",
            call_id: "c",
            name: "shell",
            arguments: "[1]",
          },
        },
        completed(),
      ]),
    });
    const events = await collect(provider(fetch).stream(hello));
    const call = events.find((e) => e.type === "tool_call");
    expect(call).toMatchObject({
      type: "tool_call",
      callId: "c",
      name: "shell",
      malformed: { code: "not_object" },
    });
  });

  test("an incomplete response is `length`; a content filter is `refused`", async () => {
    const length = fake({
      frames: sse([
        { type: "response.output_text.delta", delta: "a" },
        {
          type: "response.incomplete",
          response: { incomplete_details: { reason: "max_output_tokens" } },
        },
      ]),
    });
    expect(
      (await collect(provider(length.fetch).stream(hello))).at(-1),
    ).toEqual({
      type: "done",
      reason: "length",
    });
    const filtered = fake({
      frames: sse([
        {
          type: "response.incomplete",
          response: { incomplete_details: { reason: "content_filter" } },
        },
      ]),
    });
    expect(
      (await collect(provider(filtered.fetch).stream(hello))).at(-1),
    ).toMatchObject({
      type: "error",
      code: "refused",
    });
  });

  test("a stream that ends without a completion event is an error, not a silent stop", async () => {
    const { fetch } = fake({
      frames: sse([{ type: "response.output_text.delta", delta: "half" }]),
    });
    expect((await collect(provider(fetch).stream(hello))).at(-1)).toMatchObject(
      {
        type: "error",
        code: "bad_response",
      },
    );
  });

  test("a failed response names only an identifier code, never free text from the body", async () => {
    const { fetch } = fake({
      frames: sse([
        {
          type: "response.failed",
          response: {
            error: {
              code: "rate_limit_exceeded",
              message: `echo ${TOKEN} and more`,
            },
          },
        },
      ]),
    });
    const last = (await collect(provider(fetch).stream(hello))).at(
      -1,
    ) as LlmEvent;
    expect(last).toMatchObject({ type: "error", code: "rate_limited" });
    expect(JSON.stringify(last)).not.toContain(TOKEN);
  });
});

describe("ResponsesProvider: the token", () => {
  test("a 401 asks once for a fresh token and retries; the second token is used", async () => {
    const asked: boolean[] = [];
    const { fetch, sent } = fake([
      { status: 401, contentType: "application/json", frames: ["{}"] },
      { frames: sse([completed()]) },
    ]);
    const events = await collect(
      provider(fetch, async ({ fresh }: { fresh: boolean }) => {
        asked.push(fresh);
        return { access: fresh ? `${TOKEN}-new` : TOKEN };
      }).stream(hello),
    );
    expect(asked).toEqual([false, true]);
    expect(sent.map((s) => s.headers.authorization)).toEqual([
      `Bearer ${TOKEN}`,
      `Bearer ${TOKEN}-new`,
    ]);
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
  });

  test("a second 401 ends the call as bad_key without a third request", async () => {
    const { fetch, sent } = fake({
      status: 401,
      contentType: "application/json",
      frames: ["{}"],
    });
    const events = await collect(provider(fetch).stream(hello));
    expect(sent).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "bad_key" });
  });

  test("a 403 says the subscription was refused and points at an API key (S-02 tier gating)", async () => {
    const { fetch, sent } = fake({
      status: 403,
      contentType: "application/json",
      frames: [JSON.stringify({ error: { code: "tier_not_entitled" } })],
    });
    const last = (await collect(provider(fetch).stream(hello))).at(-1);
    expect(sent).toHaveLength(1);
    expect(last).toMatchObject({ type: "error", code: "bad_key" });
    expect(JSON.stringify(last)).toContain("API key");
    expect(JSON.stringify(last)).toContain("tier_not_entitled");
  });

  test("a 402 says the same: the plan isn't entitled to the API", async () => {
    const { fetch } = fake({
      status: 402,
      contentType: "application/json",
      frames: [JSON.stringify({ error: { code: "spending_limit" } })],
    });
    const last = (await collect(provider(fetch).stream(hello))).at(-1);
    expect(JSON.stringify(last)).toContain("API key");
    expect(JSON.stringify(last)).toContain("402");
  });

  test("a token that can't be had ends the call before any request, without saying why", async () => {
    const { fetch, sent } = fake({ frames: sse([completed()]) });
    const events = await collect(
      provider(fetch, async () => {
        throw new Error(`refresh failed for ${TOKEN}`);
      }).stream(hello),
    );
    expect(sent).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "bad_key" });
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });

  test("a provider error that echoes the token has it cut out", async () => {
    const { fetch } = fake({
      status: 500,
      contentType: "application/json",
      frames: [JSON.stringify({ error: { code: TOKEN } })],
    });
    const events = await collect(provider(fetch).stream(hello));
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });
});

describe("ResponsesProvider: what the body is (D-01)", () => {
  /** The ChatGPT Codex backend's stream, as it sends it. */
  const codexStream = sse([
    { type: "response.created", response: { id: "resp_1" } },
    { type: "response.in_progress", response: { id: "resp_1" } },
    { type: "response.output_text.delta", delta: "Hi" },
    completed(),
  ]);

  test("a Codex stream with a charset parameter streams: created, text deltas, completed", async () => {
    const { fetch } = fake({
      contentType: "Text/Event-Stream; charset=utf-8",
      frames: codexStream,
    });
    expect(await collect(provider(fetch).stream(hello))).toEqual([
      { type: "text", text: "Hi" },
      { type: "usage", inputTokens: 7, outputTokens: 3 },
      { type: "done", reason: "stop" },
    ]);
  });

  test("a body that is clearly SSE streams even with no content type or the wrong one", async () => {
    for (const contentType of [null, "application/json", "text/plain"]) {
      const { fetch } = fake({
        contentType,
        frames: ["\n", ...codexStream],
      });
      const events = await collect(provider(fetch).stream(hello));
      expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    }
    // A stream that opens with a keep-alive comment, split mid-word across chunks.
    const { fetch } = fake({
      contentType: null,
      frames: [": keep", "-alive\n\n", ...codexStream],
    });
    expect((await collect(provider(fetch).stream(hello))).at(-1)).toEqual({
      type: "done",
      reason: "stop",
    });
  });

  test("a 200 JSON body is read as one whole Response: text, a tool call, usage, done", async () => {
    const whole = {
      id: "resp_1",
      object: "response",
      status: "completed",
      output: [
        { type: "reasoning", summary: [] },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Listing." }],
        },
        {
          type: "function_call",
          call_id: "call_a",
          name: "shell",
          arguments: '{"command":"ls"}',
        },
      ],
      usage: { input_tokens: 5, output_tokens: 2 },
    };
    const { fetch } = fake({
      contentType: "application/json",
      // Split, so the sniffer has to put the head back.
      frames: [
        JSON.stringify(whole).slice(0, 3),
        JSON.stringify(whole).slice(3),
      ],
    });
    expect(await collect(provider(fetch).stream(hello))).toEqual([
      { type: "text", text: "Listing." },
      {
        type: "tool_call",
        callId: "call_a",
        name: "shell",
        args: { command: "ls" },
      },
      { type: "usage", inputTokens: 5, outputTokens: 2 },
      { type: "done", reason: "tool_calls" },
    ]);
  });

  test("a 200 JSON error shows the provider's error code, never its message", async () => {
    for (const body of [
      { error: { code: "usage_limit_reached", message: `echo ${TOKEN}` } },
      {
        object: "response",
        status: "failed",
        error: { code: "usage_limit_reached", message: `echo ${TOKEN}` },
      },
    ]) {
      const { fetch } = fake({
        contentType: "application/json",
        frames: [JSON.stringify(body)],
      });
      const last = (await collect(provider(fetch).stream(hello))).at(-1);
      expect(last).toMatchObject({ type: "error", code: "provider_error" });
      expect(JSON.stringify(last)).toContain("usage_limit_reached");
      expect(JSON.stringify(last)).not.toContain(TOKEN);
    }
  });

  test("a JSON body of no known shape is a bad_response, not a silent empty answer", async () => {
    const { fetch } = fake({
      contentType: "application/json",
      frames: [JSON.stringify({ detail: "nope" })],
    });
    expect((await collect(provider(fetch).stream(hello))).at(-1)).toMatchObject(
      { type: "error", code: "bad_response" },
    );
  });

  test("an HTML page is refused, and the log says status, type, request id and nothing of the body or token", async () => {
    const { fetch } = fake({
      contentType: "text/html; charset=utf-8",
      headers: { "x-request-id": "req_abc123" },
      frames: [`<!doctype html><p>secret page ${TOKEN}</p>`],
    });
    const { provider: p, warnings } = logged(fetch);
    const events = await collect(p.stream(hello));
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "bad_response",
      message: "the provider answered with an unexpected content type",
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.fields).toEqual({
      status: 200,
      contentType: "text/html",
      requestId: "req_abc123",
    });
    const line = JSON.stringify(warnings);
    for (const leak of [TOKEN, "secret page", "authorization", "Bearer"]) {
      expect(line).not.toContain(leak);
    }
  });

  test("a stream cut short logs the first event's type, and a hostile request id is left out", async () => {
    const { fetch } = fake({
      headers: { "x-request-id": 'req 1 "forged": <b>' },
      frames: sse([
        { type: "response.created", response: {} },
        { type: "response.output_text.delta", delta: TOKEN },
      ]),
    });
    const { provider: p, warnings } = logged(fetch);
    const last = (await collect(p.stream(hello))).at(-1);
    expect(last).toMatchObject({ type: "error", code: "bad_response" });
    expect(warnings[0]?.fields).toEqual({
      status: 200,
      contentType: "text/event-stream",
      firstEvent: "response.created",
    });
    expect(JSON.stringify(warnings)).not.toContain(TOKEN);
  });

  test("a working stream logs nothing", async () => {
    const { fetch } = fake({ frames: codexStream });
    const { provider: p, warnings } = logged(fetch);
    await collect(p.stream(hello));
    expect(warnings).toEqual([]);
  });

  test("the extra headers get one session id per call, kept across the 401 retry, and can't replace the bearer", async () => {
    const seen: string[] = [];
    const { fetch, sent } = fake([
      { status: 401, contentType: "application/json", frames: ["{}"] },
      { frames: codexStream },
      { frames: codexStream },
    ]);
    const p = provider(fetch, undefined, {
      headers: (_token, sessionId) => {
        seen.push(sessionId);
        return { session_id: sessionId, authorization: "Bearer forged" };
      },
    });
    await collect(p.stream(hello));
    await collect(p.stream(hello));
    expect(seen[0]).toBe(seen[1] as string);
    expect(seen[2]).not.toBe(seen[0] as string);
    expect(sent.map((s) => s.headers.authorization)).toEqual([
      `Bearer ${TOKEN}`,
      `Bearer ${TOKEN}`,
      `Bearer ${TOKEN}`,
    ]);
    expect(sent.every((s) => s.headers.accept === "text/event-stream")).toBe(
      true,
    );
  });

  test("parses cached_tokens, reasoning_tokens, and cost from usage and honors maxTokens and disableReasoning", async () => {
    const { fetch, sent } = fake({
      frames: sse([
        {
          type: "response.completed",
          response: {
            status: "completed",
            usage: {
              input_tokens: 800,
              output_tokens: 150,
              input_tokens_details: { cached_tokens: 500 },
              output_tokens_details: { reasoning_tokens: 60 },
              cost: 0.0021,
            },
          },
        },
      ]),
    });
    const events = await collect(
      provider(fetch).stream({
        ...hello,
        reasoningEffort: "high",
        disableReasoning: true,
        maxTokens: 200,
      }),
    );
    expect(sent[0]?.body.reasoning).toBeUndefined();
    expect(sent[0]?.body.max_output_tokens).toBe(200);
    expect(events).toContainEqual({
      type: "usage",
      inputTokens: 800,
      outputTokens: 150,
      cachedInputTokens: 500,
      reasoningTokens: 60,
      costUsd: 0.0021,
    });
  });

  test("captures upstream resolved model from response.created, response.completed, and JSON payloads", async () => {
    const sseFetch = fake({
      frames: sse([
        {
          type: "response.created",
          response: { id: "resp_1", model: "gpt-5.4-2026-03-01" },
        },
        { type: "response.output_text.delta", delta: "ok" },
        {
          type: "response.completed",
          response: {
            id: "resp_1",
            model: "gpt-5.4-2026-03-01",
            usage: { input_tokens: 10, output_tokens: 2 },
          },
        },
      ]),
    });
    const sseEvents = await collect(provider(sseFetch.fetch).stream(hello));
    expect(sseEvents).toContainEqual({
      type: "usage",
      inputTokens: 10,
      outputTokens: 2,
      resolvedModel: "gpt-5.4-2026-03-01",
    });
    expect(sseEvents.at(-1)).toEqual({
      type: "done",
      reason: "stop",
      resolvedModel: "gpt-5.4-2026-03-01",
    });

    const jsonFetch = fake({
      contentType: "application/json",
      frames: [
        JSON.stringify({
          object: "response",
          status: "completed",
          model: "grok-4-0709",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "done" }],
            },
          ],
          usage: { input_tokens: 4, output_tokens: 1 },
        }),
      ],
    });
    const jsonEvents = await collect(provider(jsonFetch.fetch).stream(hello));
    expect(jsonEvents.at(-1)).toEqual({
      type: "done",
      reason: "stop",
      resolvedModel: "grok-4-0709",
    });
  });
});

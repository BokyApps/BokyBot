import { describe, expect, test } from "bun:test";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { createLlmProvider, ProviderSetupError } from "./factory.ts";
import {
  type OpenAiCompatibleOptions,
  OpenAiCompatibleProvider,
  ProviderConfigError,
} from "./openai-compatible.ts";
import { readSse, StreamLimitError } from "./sse.ts";
import type { FetchLike, LlmEvent, LlmProvider, LlmRequest } from "./types.ts";

const { collect } = mockLlm;
const KEY = "sk-test-0123456789abcdef";
const BASE = "https://llm.example/v1";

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

/** SSE frames for each chunk object, then `[DONE]` unless `done: false`. */
function sse(chunks: readonly unknown[], done = true): string[] {
  const frames = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`);
  if (done) frames.push("data: [DONE]\n\n");
  return frames;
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
  extra: Partial<OpenAiCompatibleOptions> = {},
): OpenAiCompatibleProvider {
  let n = 0;
  return new OpenAiCompatibleProvider({
    baseUrl: BASE,
    apiKey: KEY,
    fetch,
    newCallId: () => `call_gen${++n}`,
    ...extra,
  });
}

const ask: LlmRequest = {
  model: "test-model",
  messages: [{ role: "user", content: "hi" }],
};

function delta(d: Record<string, unknown>, finish: string | null = null) {
  return { choices: [{ index: 0, delta: d, finish_reason: finish }] };
}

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

describe("H-04 request: what goes on the wire", () => {
  test("posts the conversation, tools and usage request to /chat/completions with a bearer key", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([delta({ content: "ok" }, "stop")]),
    });
    await collect(
      provider(fetch).stream({
        model: "deepseek-chat",
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "list ~ on the vm" },
          {
            role: "assistant",
            content: "",
            toolCalls: [
              { callId: "call_1", name: "files_list", args: { path: "~" } },
            ],
          },
          { role: "tool", callId: "call_1", content: "notes/" },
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
    expect(req?.url).toBe("https://llm.example/v1/chat/completions");
    expect(req?.init.method).toBe("POST");
    expect(req?.init.redirect).toBe("error");
    expect(req?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(req?.body).toEqual({
      model: "deepseek-chat",
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "list ~ on the vm" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "files_list", arguments: '{"path":"~"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "notes/" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "files_list",
            description: "List a directory",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    });
  });

  test("images ride as image_url parts; a bad image fails before the network", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([delta({ content: "a cat" }, "stop")]),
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
            type: "image_url",
            image_url: { url: "data:image/png;base64,AQID" },
          },
        ],
      },
    ]);

    const bad = fakeFetch({ parts: sse([delta({ content: "x" }, "stop")]) });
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

  test("a keyless server gets no authorization header, and extra headers cannot replace the key", async () => {
    const keyless = fakeFetch({ parts: sse([delta({}, "stop")]) });
    await collect(
      provider(keyless.fetch, {
        apiKey: undefined,
        baseUrl: "http://192.168.1.20:11434/v1/",
      }).stream(ask),
    );
    expect(keyless.sent[0]?.url).toBe(
      "http://192.168.1.20:11434/v1/chat/completions",
    );
    expect(keyless.sent[0]?.headers.authorization).toBeUndefined();

    const keyed = fakeFetch({ parts: sse([delta({}, "stop")]) });
    await collect(
      provider(keyed.fetch, {
        headers: { Authorization: "Bearer attacker", "X-Title": "BokyBot" },
      }).stream(ask),
    );
    const headers = keyed.sent[0]?.headers ?? {};
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    expect(headers.Authorization).toBeUndefined();
    expect(headers["x-title"]).toBe("BokyBot");
  });

  test("exactly one User-Agent goes out, the owner's when set, so the provider never sees two", async () => {
    // A lowercase default beside the owner's `User-Agent` reached the wire as two
    // headers, joined into one comma list (BUG-10).
    const userAgents = (sent: Sent | undefined) => {
      const names = Object.keys(sent?.headers ?? {}).filter(
        (n) => n.toLowerCase() === "user-agent",
      );
      return {
        names,
        wire: new Headers(sent?.init.headers).get("user-agent"),
      };
    };
    const owned = fakeFetch({ parts: sse([delta({}, "stop")]) });
    await collect(
      provider(owned.fetch, {
        headers: { "User-Agent": "MyAgent/1.0" },
      }).stream(ask),
    );
    expect(userAgents(owned.sent[0])).toEqual({
      names: ["user-agent"],
      wire: "MyAgent/1.0",
    });

    const plain = fakeFetch({ parts: sse([delta({}, "stop")]) });
    await collect(provider(plain.fetch).stream(ask));
    expect(userAgents(plain.sent[0])).toEqual({
      names: ["user-agent"],
      wire: "BokyBot",
    });
  });

  test("only OpenCode's host gets a session id, one per adapter, so no other provider sees it", async () => {
    const other = fakeFetch({ parts: sse([delta({}, "stop")]) });
    await collect(provider(other.fetch).stream(ask));
    expect(other.sent[0]?.headers["x-opencode-session"]).toBeUndefined();
    expect(other.sent[0]?.headers["user-agent"]).toBe("BokyBot");

    const go = fakeFetch(() => ({ parts: sse([delta({}, "stop")]) }));
    const llm = provider(go.fetch, {
      baseUrl: "https://opencode.ai/inference/go/v1",
    });
    await collect(llm.stream(ask));
    await collect(llm.stream(ask));
    const [first, second] = go.sent.map((s) => s.headers["x-opencode-session"]);
    expect(first).toMatch(/^ses_[0-9a-f]{32}$/);
    // Stable for the adapter's life (one run), as OpenCode asks, for prompt caching.
    expect(second).toBe(first);
  });

  test("streamUsage: false leaves stream_options out for servers that reject it", async () => {
    const { fetch, sent } = fakeFetch({ parts: sse([delta({}, "stop")]) });
    await collect(provider(fetch, { streamUsage: false }).stream(ask));
    expect(sent[0]?.body.stream_options).toBeUndefined();
  });

  test("a named model's temperature reaches the request body; otherwise it is absent", async () => {
    const withTemp = fakeFetch({ parts: sse([delta({}, "stop")]) });
    await collect(
      provider(withTemp.fetch).stream({ ...ask, temperature: 0.2 }),
    );
    expect(withTemp.sent[0]?.body.temperature).toBe(0.2);

    const without = fakeFetch({ parts: sse([delta({}, "stop")]) });
    await collect(provider(without.fetch).stream(ask));
    expect(without.sent[0]?.body.temperature).toBeUndefined();
  });
});

describe("H-04 config: the key only goes where it is safe", () => {
  test.each([
    ["not a URL", "nope"],
    ["a non-http scheme", "file:///etc/passwd"],
    ["credentials in the URL", "https://user:pw@llm.example/v1"],
    ["a query string", "https://llm.example/v1?key=x"],
    ["plain http to a remote host with a key", "http://llm.example/v1"],
    ["plain http to a LAN host with a key", "http://192.168.1.20:11434/v1"],
  ])("refuses %s, and the error never contains the key", (_, baseUrl) => {
    let caught: unknown;
    try {
      new OpenAiCompatibleProvider({ baseUrl, apiKey: KEY });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ProviderConfigError);
    expect(String((caught as Error).message)).not.toContain(KEY);
  });

  test("plain http is fine to loopback with a key, and to any host without one", () => {
    expect(
      () =>
        new OpenAiCompatibleProvider({
          baseUrl: "http://127.0.0.1:1234/v1",
          apiKey: KEY,
        }),
    ).not.toThrow();
    expect(
      () =>
        new OpenAiCompatibleProvider({
          baseUrl: "http://ollama.lan:11434/v1",
        }),
    ).not.toThrow();
  });
});

// ── Streaming responses ─────────────────────────────────────────────────────────

describe("H-04 stream: text, reasoning, usage and done", () => {
  test("text deltas pass through in order, then usage, then done: stop", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        delta({ role: "assistant", content: "" }),
        delta({ content: "Hel" }),
        delta({ content: "lo" }),
        delta({}, "stop"),
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 } },
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "usage", inputTokens: 12, outputTokens: 3 },
      { type: "done", reason: "stop" },
    ]);
  });

  test.each([
    ["reasoning_content (DeepSeek, xAI)", "reasoning_content"],
    ["reasoning (OpenRouter, Ollama)", "reasoning"],
  ])(
    "%s becomes reasoning events, kept apart from the answer text",
    async (_, field) => {
      const { fetch } = fakeFetch({
        parts: sse([
          delta({ [field]: "The user wants " }),
          delta({ [field]: "a greeting." }),
          delta({ content: "Hi!" }),
          delta({}, "stop"),
        ]),
      });
      const events = await collect(provider(fetch).stream(ask));
      expect(text(events, "reasoning")).toBe("The user wants a greeting.");
      expect(text(events, "text")).toBe("Hi!");
      expectContract(events);
    },
  );

  test("an SSE frame split across network chunks, CRLF line ends and keep-alive comments still parse", async () => {
    const frame = `data: ${JSON.stringify(delta({ content: "split ✓" }))}\r\n\r\n`;
    const cut = frame.length - 9;
    const { fetch } = fakeFetch({
      parts: [
        ": keep-alive\n\n",
        frame.slice(0, cut),
        frame.slice(cut),
        "event: ignored\nid: 7\n",
        `data: ${JSON.stringify(delta({}, "stop"))}\n\n`,
        "data: [DONE]",
      ],
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      { type: "text", text: "split ✓" },
      { type: "done", reason: "stop" },
    ]);
  });

  test("a stream that closes after finish_reason without [DONE] still ends with done", async () => {
    const { fetch } = fakeFetch({
      parts: sse([delta({ content: "x" }, "length")], false),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.at(-1)).toEqual({ type: "done", reason: "length" });
  });

  test("a stream cut off before the response finished is an error, not a silent done", async () => {
    const { fetch } = fakeFetch({
      parts: sse([delta({ content: "half an ans" })], false),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.at(-1)?.type).toBe("error");
    expectContract(events);
  });
});

describe("H-04 stream: tool calls", () => {
  test("fragments keyed by index are reassembled into whole calls with parsed arguments", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        delta({
          tool_calls: [
            {
              index: 0,
              id: "call_a",
              type: "function",
              function: { name: "files_list", arguments: "" },
            },
          ],
        }),
        delta({
          tool_calls: [{ index: 0, function: { arguments: '{"path":' } }],
        }),
        delta({
          tool_calls: [
            {
              index: 1,
              id: "call_b",
              type: "function",
              function: { name: "shell", arguments: '{"cmd":"ls",' },
            },
          ],
        }),
        delta({ tool_calls: [{ index: 0, function: { arguments: '"~"}' } }] }),
        delta({
          tool_calls: [{ index: 1, function: { arguments: '"device":"vm"}' } }],
        }),
        delta({}, "tool_calls"),
        { choices: [], usage: { prompt_tokens: 5, completion_tokens: 9 } },
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      {
        type: "tool_call",
        callId: "call_a",
        name: "files_list",
        args: { path: "~" },
      },
      {
        type: "tool_call",
        callId: "call_b",
        name: "shell",
        args: { cmd: "ls", device: "vm" },
      },
      { type: "usage", inputTokens: 5, outputTokens: 9 },
      { type: "done", reason: "tool_calls" },
    ]);
  });

  test("calls without an index (Gemini's layer) are told apart by id, and a repeated name is not doubled", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        delta({
          tool_calls: [
            { id: "c1", function: { name: "shell", arguments: '{"cmd":"a"}' } },
          ],
        }),
        delta({
          tool_calls: [
            { id: "c2", function: { name: "shell", arguments: '{"cmd":' } },
          ],
        }),
        delta({
          tool_calls: [
            { id: "c2", function: { name: "shell", arguments: '"b"}' } },
          ],
        }),
        delta({}, "tool_calls"),
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", callId: "c1", name: "shell", args: { cmd: "a" } },
      { type: "tool_call", callId: "c2", name: "shell", args: { cmd: "b" } },
    ]);
  });

  test("finish_reason stop with tool calls (some Ollama versions) still reports tool_calls", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        delta({
          tool_calls: [
            {
              index: 0,
              id: "c1",
              function: { name: "shell", arguments: "{}" },
            },
          ],
        }),
        delta({}, "stop"),
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.at(-1)).toEqual({ type: "done", reason: "tool_calls" });
  });

  test("empty arguments mean no arguments; a missing or unusable id gets a fresh one", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        delta({
          tool_calls: [
            { index: 0, function: { name: "device_list", arguments: "" } },
            {
              index: 1,
              id: "bad id\n<script>",
              function: { name: "ping", arguments: " " },
            },
          ],
        }),
        delta({}, "tool_calls"),
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", callId: "call_gen1", name: "device_list", args: {} },
      { type: "tool_call", callId: "call_gen2", name: "ping", args: {} },
    ]);
  });

  test.each([
    ["not JSON", '{"cmd": "rm -rf /', "bad_json"],
    ["a JSON array", '["rm","-rf","/"]', "not_object"],
    ["a JSON string", '"rm -rf /"', "not_object"],
  ])(
    "arguments that are %s are marked malformed for loop feedback, never executed with guessed arguments",
    async (_, args, code) => {
      const { fetch } = fakeFetch({
        parts: sse([
          delta({
            tool_calls: [
              {
                index: 0,
                id: "c1",
                function: { name: "shell", arguments: args },
              },
            ],
          }),
          delta({}, "tool_calls"),
        ]),
      });
      const events = await collect(provider(fetch).stream(ask));
      const call = events.find((e) => e.type === "tool_call");
      expect(call).toMatchObject({
        type: "tool_call",
        callId: "c1",
        name: "shell",
        malformed: { code },
      });
      expectContract(events);
    },
  );

  test("safely repairs fenced, trailing-comma, and double-encoded JSON tool arguments", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        delta({
          tool_calls: [
            {
              index: 0,
              id: "c1",
              function: {
                name: "web_search",
                arguments: '```json\n{"query": "bokybot",}\n```',
              },
            },
            {
              index: 1,
              id: "c2",
              function: {
                name: "web_fetch",
                arguments: '"{\\"url\\":\\"https://example.com\\"}"',
              },
            },
          ],
        }),
        delta({}, "tool_calls"),
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      {
        type: "tool_call",
        callId: "c1",
        name: "web_search",
        args: { query: "bokybot" },
      },
      {
        type: "tool_call",
        callId: "c2",
        name: "web_fetch",
        args: { url: "https://example.com" },
      },
    ]);
  });

  test("a call with no name is an error", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        delta({
          tool_calls: [{ index: 0, id: "c1", function: { arguments: "{}" } }],
        }),
        delta({}, "tool_calls"),
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.at(-1)?.type).toBe("error");
  });

  test("two calls sharing one id are deterministically disambiguated instead of aborting the turn", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        delta({
          tool_calls: [
            { index: 0, id: "dup", function: { name: "a", arguments: "{}" } },
            { index: 1, id: "dup", function: { name: "b", arguments: "{}" } },
          ],
        }),
        delta({}, "tool_calls"),
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", callId: "dup", name: "a", args: {} },
      { type: "tool_call", callId: "dup_d2", name: "b", args: {} },
    ]);
  });

  test("more tool calls than the cap is an error", async () => {
    const calls = Array.from({ length: 4 }, (_, i) => ({
      index: i,
      id: `c${i}`,
      function: { name: "ping", arguments: "{}" },
    }));
    const { fetch } = fakeFetch({
      parts: sse([delta({ tool_calls: calls }), delta({}, "tool_calls")]),
    });
    const events = await collect(
      provider(fetch, { limits: { maxToolCalls: 3 } }).stream(ask),
    );
    expect(events.some((e) => e.type === "tool_call")).toBe(false);
    expect(events.at(-1)?.type).toBe("error");
  });

  test("arguments longer than the cap are an error", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        delta({
          tool_calls: [
            {
              index: 0,
              id: "c1",
              function: {
                name: "files_write",
                arguments: `{"data":"${"x".repeat(200)}"}`,
              },
            },
          ],
        }),
        delta({}, "tool_calls"),
      ]),
    });
    const events = await collect(
      provider(fetch, { limits: { maxToolArgsLength: 100 } }).stream(ask),
    );
    expect(events.at(-1)?.type).toBe("error");
  });
});

describe("H-04 stream: failures are events, and never echo the response or the key", () => {
  test("an HTTP error names the status and a clean provider code, not the body", async () => {
    const { fetch } = fakeFetch({
      status: 401,
      contentType: "application/json",
      parts: [
        JSON.stringify({
          error: {
            message: `Incorrect API key provided: ${KEY}`,
            type: "invalid_request_error",
            code: "invalid_api_key",
          },
        }),
      ],
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      {
        type: "error",
        code: "bad_key",
        message: "the provider answered HTTP 401 (invalid_api_key)",
      },
    ]);
  });

  test("a provider code that is free text is dropped rather than shown", async () => {
    const { fetch } = fakeFetch({
      status: 400,
      contentType: "application/json",
      parts: [
        JSON.stringify({
          error: { code: `bad key ${KEY}`, type: `<img src=x>` },
        }),
      ],
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      {
        type: "error",
        code: "http_error",
        message: "the provider answered HTTP 400",
      },
    ]);
  });

  test("an error chunk after the 200 (OpenRouter) ends the stream with an error", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        delta({ content: "partial" }),
        {
          error: { code: "server_error", message: `upstream said ${KEY}` },
          choices: [{ index: 0, delta: {}, finish_reason: "error" }],
        },
        delta({ content: "never seen" }, "stop"),
      ]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      { type: "text", text: "partial" },
      {
        type: "error",
        code: "provider_error",
        message: "the provider reported an error (server_error)",
      },
    ]);
  });

  test("HTTP 429 is rate_limited, so pools rotate past it", async () => {
    const { fetch } = fakeFetch({
      status: 429,
      contentType: "application/json",
      parts: [
        JSON.stringify({
          error: { code: "rate_limit_exceeded", message: "slow down" },
        }),
      ],
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      {
        type: "error",
        code: "rate_limited",
        message: "the provider answered HTTP 429 (rate_limit_exceeded)",
      },
    ]);
  });

  test("a rate-limit-shaped error chunk is rate_limited", async () => {
    const { fetch } = fakeFetch({
      parts: sse([
        {
          error: { type: "overloaded_error", message: "busy" },
        },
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

  test("a content filter stop is a refused error, not a normal end", async () => {
    const { fetch } = fakeFetch({
      parts: sse([delta({ content: "I" }, "content_filter")]),
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "refused",
      message: "the provider's content filter stopped the response",
    });
    expectContract(events);
  });

  test("a chunk that is not JSON is an error that does not quote it", async () => {
    const { fetch } = fakeFetch({ parts: [`data: {oops ${KEY}\n\n`] });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("error");
    expect(errors(events).join()).not.toContain(KEY);
    expect(errors(events).join()).not.toContain("oops");
  });

  test("a network failure is an error event; stream() itself never throws", async () => {
    const fetch: FetchLike = async () => {
      throw new TypeError(`connect ECONNREFUSED with ${KEY}`);
    };
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      {
        type: "error",
        code: "unreachable",
        message: "the request to the provider failed",
      },
    ]);
  });

  test("an unexpected content type is an error", async () => {
    const { fetch } = fakeFetch({
      contentType: "text/html",
      parts: ["<html>"],
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events.at(-1)?.type).toBe("error");
  });

  test("an endless line with no newline is cut off at the line cap", async () => {
    const { fetch } = fakeFetch({
      parts: [`data: ${"a".repeat(64)}`, "a".repeat(64), "a".repeat(64)],
      hang: true,
    });
    const events = await collect(
      provider(fetch, { limits: { maxLineLength: 100 } }).stream(ask),
    );
    expect(events).toEqual([
      {
        type: "error",
        code: "too_large",
        message: "the provider response exceeded the line size limit",
      },
    ]);
  });

  test("a body over the byte cap is cut off", async () => {
    const { fetch } = fakeFetch({
      parts: sse(
        Array.from({ length: 50 }, () => delta({ content: "xxxxxxxx" })),
      ),
    });
    const events = await collect(
      provider(fetch, { limits: { maxBodyBytes: 1000 } }).stream(ask),
    );
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "too_large",
      message: "the provider response exceeded the body size limit",
    });
  });
});

describe("H-04 stream: cancel and idle timeout", () => {
  test("an already-aborted signal ends with done: cancelled and sends nothing", async () => {
    const { fetch, sent } = fakeFetch({ parts: [] });
    const controller = new AbortController();
    controller.abort();
    const events = await collect(
      provider(fetch).stream({ ...ask, signal: controller.signal }),
    );
    expect(events).toEqual([{ type: "done", reason: "cancelled" }]);
    expect(sent).toHaveLength(0);
  });

  test("cancelling mid-stream ends promptly with done: cancelled and aborts the request", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([delta({ content: "thinking…" })], false),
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
      parts: sse([delta({ content: "a" })], false),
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
      parts: sse([delta({ content: "a" })], false),
      hang: true,
    });
    for await (const _ of provider(fetch).stream(ask)) break;
    expect(sent[0]?.init.signal?.aborted).toBe(true);
  });
});

describe("H-04 stream: a server that ignores stream: true", () => {
  test("a whole JSON completion is turned into the same events", async () => {
    const { fetch } = fakeFetch({
      contentType: "application/json; charset=utf-8",
      parts: [
        JSON.stringify({
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                reasoning_content: "need ls",
                tool_calls: [
                  {
                    id: "c1",
                    type: "function",
                    function: { name: "shell", arguments: '{"cmd":"ls"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 7, completion_tokens: 2 },
        }),
      ],
    });
    const events = await collect(provider(fetch).stream(ask));
    expect(events).toEqual([
      { type: "reasoning", text: "need ls" },
      { type: "tool_call", callId: "c1", name: "shell", args: { cmd: "ls" } },
      { type: "usage", inputTokens: 7, outputTokens: 2 },
      { type: "done", reason: "tool_calls" },
    ]);
  });
});

// ── The SSE reader on its own ───────────────────────────────────────────────────

describe("H-04 SSE reader", () => {
  const limits = { maxLineLength: 1000, maxEventLength: 1000 };
  async function* encoded(parts: readonly string[]) {
    const encoder = new TextEncoder();
    for (const part of parts) yield encoder.encode(part);
  }

  test("multi-line data joins with a newline, and a trailing event without a blank line is kept", async () => {
    const out: string[] = [];
    for await (const data of readSse(
      encoded(["data: a\ndata: b\n\ndata:c"]),
      limits,
    )) {
      out.push(data);
    }
    expect(out).toEqual(["a\nb", "c"]);
  });

  test("an event whose data lines add up past the cap is refused", async () => {
    const many = `${"data: xxxxxxxxxx\n".repeat(20)}\n`;
    const read = async () => {
      for await (const _ of readSse(encoded([many]), {
        maxLineLength: 1000,
        maxEventLength: 100,
      })) {
        // drain
      }
    };
    await expect(read()).rejects.toBeInstanceOf(StreamLimitError);
  });
});

// ── The factory, and the mock through the same door ─────────────────────────────

describe("H-04 factory: a stored Provider row becomes an LlmProvider", () => {
  const row = fixtures.provider;

  test("an openai-compatible row with its key streams through the adapter", async () => {
    const { fetch, sent } = fakeFetch({
      parts: sse([delta({ content: "hi" }, "stop")]),
    });
    const llm = createLlmProvider(row, { apiKey: KEY, fetch });
    const events = await collect(llm.stream(ask));
    expect(text(events, "text")).toBe("hi");
    expect(sent[0]?.url).toBe("https://api.deepseek.com/v1/chat/completions");
  });

  test("the P-06 mock plugs in for kind mock, and keeps the same contract", async () => {
    const mock = new mockLlm.MockLlm(
      mockLlm.scripts.simpleAnswer("Hello.", { reasoning: "greet" }),
    );
    const llm: LlmProvider = createLlmProvider(
      { ...row, kind: "mock", auth: "none" },
      { mock },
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
    ["an api_key provider with no key", {}, {}, "missing_key"],
    [
      "a keyless provider handed a key",
      { auth: "none" },
      { apiKey: KEY },
      "unexpected_key",
    ],
    [
      "subscription sign-in, until H-17",
      { auth: "oauth" },
      {},
      "unsupported_auth",
    ],
    ["no baseUrl", { baseUrl: undefined }, { apiKey: KEY }, "missing_base_url"],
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

  test("parses Google Gemini OpenAI-compatible SSE stream and array error payloads without leaking the key", async () => {
    const geminiRow = {
      ...row,
      name: "Google Gemini API",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    };
    const sseBody = [
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { role: "assistant", content: "ALLOW" } }],
        usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 },
      })}`,
      "",
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              extra_content: { google: { thought_signature: "sig-123" } },
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 },
      })}`,
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    const llm = createLlmProvider(geminiRow, {
      apiKey: KEY,
      fetch: async () =>
        new Response(sseBody, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const events = await collect(
      llm.stream({ ...ask, model: "models/gemini-3.5-flash-lite" }),
    );
    expect(text(events, "text")).toBe("ALLOW");
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    expectContract(events);

    const quotaLlm = createLlmProvider(geminiRow, {
      apiKey: KEY,
      fetch: async () =>
        new Response(
          JSON.stringify([
            {
              error: {
                code: 429,
                status: "RESOURCE_EXHAUSTED",
                message: `Quota exceeded for ${KEY}`,
              },
            },
          ]),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
    });
    const errEvents = await collect(
      quotaLlm.stream({ ...ask, model: "models/gemini-3.5-flash-lite" }),
    );
    expect(errEvents).toEqual([
      {
        type: "error",
        code: "rate_limited",
        message: "the provider answered HTTP 429 (RESOURCE_EXHAUSTED)",
      },
    ]);
    expect(JSON.stringify(errEvents)).not.toContain(KEY);
  });
});

describe("OpenRouter detection, reasoning disable, maxTokens, cache breakpoints, and rich usage", () => {
  test("parses cached_tokens, cache_write_tokens, cache_creation_input_tokens, reasoning_tokens, and exact cost", async () => {
    const { fetch: f1 } = fakeFetch({
      parts: sse([
        delta({ content: "ok" }, "stop"),
        {
          choices: [],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            prompt_tokens_details: {
              cached_tokens: 600,
              cache_write_tokens: 150,
            },
            completion_tokens_details: { reasoning_tokens: 80 },
            cost: 0.00425,
          },
        },
      ]),
    });
    const events1 = await collect(provider(f1).stream(ask));
    expect(events1).toContainEqual({
      type: "usage",
      inputTokens: 1000,
      outputTokens: 200,
      cachedInputTokens: 600,
      cacheWriteInputTokens: 150,
      reasoningTokens: 80,
      costUsd: 0.00425,
    });

    const { fetch: f2 } = fakeFetch({
      parts: sse([
        delta({ content: "free" }, "stop"),
        {
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            cache_creation_input_tokens: 40,
            cost: 0,
          },
        },
      ]),
    });
    const events2 = await collect(provider(f2).stream(ask));
    expect(events2).toContainEqual({
      type: "usage",
      inputTokens: 100,
      outputTokens: 20,
      cacheWriteInputTokens: 40,
      costUsd: 0,
    });
  });

  test("proxy-safe OpenRouter detection works via subdomain, option, key prefix, or provider name", async () => {
    for (const opts of [
      { baseUrl: "https://openrouter.ai/api/v1" },
      { baseUrl: "https://api.openrouter.ai/api/v1" },
      { baseUrl: "http://127.0.0.1:8787/v1", isOpenRouter: true },
      { baseUrl: "http://127.0.0.1:8787/openrouter/v1" },
      {
        baseUrl: "http://127.0.0.1:8787/v1",
        apiKey: "sk-or-v1-testkey0123456789",
      },
    ] as Partial<OpenAiCompatibleOptions>[]) {
      const { fetch, sent } = fakeFetch({
        parts: sse([delta({ content: "ok" }, "stop")]),
      });
      await collect(
        provider(fetch, opts).stream({
          model: "openai/gpt-5.2",
          messages: [{ role: "user", content: "hi" }],
          reasoningEffort: "high",
          disableReasoning: true,
          temperature: 0,
          maxTokens: 256,
        }),
      );
      expect(sent[0]?.body.reasoning).toEqual({ enabled: false });
      expect(sent[0]?.body.reasoning_effort).toBeUndefined();
      expect(sent[0]?.body.temperature).toBe(0);
      expect(sent[0]?.body.max_tokens).toBe(256);
    }

    // Via createLlmProvider with a local proxy URL and name "OpenRouter".
    const { fetch, sent } = fakeFetch({
      parts: sse([delta({ content: "ok" }, "stop")]),
    });
    const llm = createLlmProvider(
      {
        ...fixtures.provider,
        name: "Local Proxy",
        baseUrl: "http://127.0.0.1:8787/openrouter/v1",
      },
      { apiKey: KEY, fetch },
    );
    await collect(
      llm.stream({
        model: "anthropic/claude-sonnet-4-5",
        messages: [{ role: "user", content: "hi" }],
        disableReasoning: true,
      }),
    );
    expect(sent[0]?.body.reasoning).toEqual({ enabled: false });
  });

  test("disableReasoning and maxTokens follow endpoint conventions on OpenAI and generic servers", async () => {
    const openaiNone = fakeFetch({
      parts: sse([delta({ content: "ok" }, "stop")]),
    });
    await collect(
      provider(openaiNone.fetch, {
        baseUrl: "https://api.openai.com/v1",
      }).stream({
        model: "gpt-5.2",
        messages: [{ role: "user", content: "hi" }],
        reasoningEffort: "high",
        disableReasoning: true,
        temperature: 0,
        maxTokens: 128,
      }),
    );
    expect(openaiNone.sent[0]?.body.reasoning_effort).toBe("none");
    expect(openaiNone.sent[0]?.body.reasoning).toBeUndefined();
    expect(openaiNone.sent[0]?.body.temperature).toBe(0);
    expect(openaiNone.sent[0]?.body.max_completion_tokens).toBe(128);
    expect(openaiNone.sent[0]?.body.max_tokens).toBeUndefined();

    // Non-reasoning OpenAI model must NOT receive reasoning_effort.
    const openaiPlain = fakeFetch({
      parts: sse([delta({ content: "ok" }, "stop")]),
    });
    await collect(
      provider(openaiPlain.fetch, {
        baseUrl: "https://api.openai.com/v1",
      }).stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hi" }],
        disableReasoning: true,
        temperature: 0,
        maxTokens: 64,
      }),
    );
    expect(openaiPlain.sent[0]?.body.reasoning_effort).toBeUndefined();
    expect(openaiPlain.sent[0]?.body.reasoning).toBeUndefined();
    expect(openaiPlain.sent[0]?.body.temperature).toBe(0);
    expect(openaiPlain.sent[0]?.body.max_tokens).toBe(64);

    // NanoGPT and Vercel AI Gateway disable reasoning via reasoning: { enabled: false }.
    for (const baseUrl of [
      "https://nano-gpt.com/api/v1",
      "https://ai-gateway.vercel.sh/v1",
    ]) {
      const gatewayOff = fakeFetch({
        parts: sse([delta({ content: "ok" }, "stop")]),
      });
      await collect(
        provider(gatewayOff.fetch, { baseUrl }).stream({
          model: "deepseek/deepseek-v4.1-flash-1214-abliterated",
          messages: [{ role: "user", content: "hi" }],
          reasoningEffort: "high",
          disableReasoning: true,
        }),
      );
      expect(gatewayOff.sent[0]?.body.reasoning).toEqual({ enabled: false });
      expect(gatewayOff.sent[0]?.body.reasoning_effort).toBeUndefined();
    }
  });

  test("OpenRouter emits ephemeral cache_control breakpoints for Anthropic and Google routes only, without mutating input", async () => {
    const messages: LlmRequest["messages"] = [
      { role: "system", content: "You are a helpful assistant." },
      { role: "user", content: "First question" },
      { role: "assistant", content: "First answer" },
      { role: "user", content: "Follow-up question" },
    ];
    for (const model of [
      "anthropic/claude-sonnet-4-5",
      "google/gemini-2.5-pro",
    ]) {
      const { fetch, sent } = fakeFetch({
        parts: sse([delta({ content: "ok" }, "stop")]),
      });
      await collect(
        provider(fetch, {
          baseUrl: "http://127.0.0.1:8787/v1",
          isOpenRouter: true,
        }).stream({ model, messages }),
      );
      expect(sent[0]?.body.messages).toEqual([
        {
          role: "system",
          content: [
            {
              type: "text",
              text: "You are a helpful assistant.",
              cache_control: { type: "ephemeral" },
            },
          ],
        },
        { role: "user", content: "First question" },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "First answer",
              cache_control: { type: "ephemeral" },
            },
          ],
        },
        { role: "user", content: "Follow-up question" },
      ]);
    }
    // Caller messages are untouched.
    expect(messages[0]?.content).toBe("You are a helpful assistant.");

    // Opt-out via cacheControl: false.
    const optedOut = fakeFetch({
      parts: sse([delta({ content: "ok" }, "stop")]),
    });
    await collect(
      provider(optedOut.fetch, {
        baseUrl: "https://openrouter.ai/api/v1",
      }).stream({
        model: "anthropic/claude-sonnet-4-5",
        messages,
        cacheControl: false,
      }),
    );
    expect(optedOut.sent[0]?.body.messages).toEqual([
      { role: "system", content: "You are a helpful assistant." },
      { role: "user", content: "First question" },
      { role: "assistant", content: "First answer" },
      { role: "user", content: "Follow-up question" },
    ]);

    // Non-Anthropic/Google route on OpenRouter stays plain strings.
    const openaiRoute = fakeFetch({
      parts: sse([delta({ content: "ok" }, "stop")]),
    });
    await collect(
      provider(openaiRoute.fetch, {
        baseUrl: "https://openrouter.ai/api/v1",
      }).stream({
        model: "openai/gpt-5.2",
        messages,
      }),
    );
    const openaiRouteMsgs = openaiRoute.sent[0]?.body.messages as
      | { content: unknown }[]
      | undefined;
    expect(openaiRouteMsgs?.[0]?.content).toBe("You are a helpful assistant.");
  });

  test("captures upstream resolved model from SSE chunks and JSON payloads (including openrouter/auto)", async () => {
    const sseRoute = fakeFetch({
      parts: sse([
        {
          model: "anthropic/claude-sonnet-5-6",
          choices: [{ index: 0, delta: { content: "Routed" } }],
        },
        {
          model: "anthropic/claude-sonnet-5-6",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 15, completion_tokens: 4 },
        },
      ]),
    });
    const sseEvents = await collect(
      provider(sseRoute.fetch, {
        baseUrl: "https://openrouter.ai/api/v1",
      }).stream({
        model: "openrouter/auto",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(sseEvents).toContainEqual({
      type: "usage",
      inputTokens: 15,
      outputTokens: 4,
      resolvedModel: "anthropic/claude-sonnet-5-6",
    });
    expect(sseEvents.at(-1)).toEqual({
      type: "done",
      reason: "stop",
      resolvedModel: "anthropic/claude-sonnet-5-6",
    });

    const jsonRoute = fakeFetch({
      contentType: "application/json",
      parts: [
        JSON.stringify({
          model: "gpt-5.4-2026-03-01",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Hi" },
              finish_reason: "stop",
            },
          ],
        }),
      ],
    });
    const jsonEvents = await collect(
      provider(jsonRoute.fetch).stream({
        model: "gpt-5.4",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(jsonEvents.at(-1)).toEqual({
      type: "done",
      reason: "stop",
      resolvedModel: "gpt-5.4-2026-03-01",
    });
  });
});

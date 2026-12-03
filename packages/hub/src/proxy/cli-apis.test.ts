/**
 * H-18b: the H-18 LLM proxy also serves the OpenAI Responses API (Codex) and the Anthropic
 * Messages API (Claude Code), with the same per-device tokens, metering and caps. These run
 * the real proxy over HTTP against the mock provider, the way the security suite does.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createLlmProxy,
  createLogger,
  type FetchLike,
  type HubServer,
  type Logger,
  OpenAiCompatibleProvider,
  ResponsesProvider,
  silentLogger,
  usageRepo,
} from "@bokybot/hub";
import { memoryStorage, seedTenant, startTestHub } from "@bokybot/hub/testing";
import { mintProxyToken } from "@bokybot/node";
import {
  type DeviceId,
  exportPublicKey,
  generateSigningKeyPair,
  type ModelRef,
  newId,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { responsesDialect } from "./responses.ts";

const HUB_KEY_ID = `sha256:${"a".repeat(64)}`;

const hubs: HubServer[] = [];
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop();
});

async function setup(
  script: mockLlm.Script = [mockLlm.reply({ text: "hi" })],
  options: {
    timeoutMs?: number;
    llm?: mockLlm.LlmProvider;
    logger?: Logger;
  } = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const keys = await generateSigningKeyPair();
  const device = storage.devices.create(alice.user.id, {
    id: newId("device"),
    name: "laptop",
    kind: "desktop",
    status: "online",
    createdAt: 1,
    publicKey: await exportPublicKey(keys.publicKey),
    certSerial: crypto.randomUUID().replaceAll("-", ""),
  });
  const usage = usageRepo(storage.db);
  const llm = new mockLlm.MockLlm(script);
  const provider = options.llm ?? llm;
  const resolved: { userId: UserId; ref: ModelRef }[] = [];
  const proxy = createLlmProxy({
    storage,
    usage,
    resolve: (userId, ref) => {
      resolved.push({ userId, ref });
      return { llm: provider, model: ref.model };
    },
    hubKeyId: HUB_KEY_ID,
    isOwner: (u) => u === alice.user.id,
    logger: options.logger ?? silentLogger,
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  });
  const hub = await startTestHub({}, { routes: proxy.routes });
  hubs.push(hub);
  const token = await mintProxyToken({
    deviceId: device.id as DeviceId,
    hubKeyId: HUB_KEY_ID,
    privateKey: keys.privateKey,
  });
  const post = (path: string, body: unknown) =>
    fetch(`${hub.url}/api/llm/v1/${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  return { storage, alice, llm, resolved, post, token, url: hub.url };
}

const model = (h: Awaited<ReturnType<typeof setup>>) =>
  `${h.alice.provider.id}/m1`;

type Sse = { event: string | undefined; data: unknown };

/** The SSE frames in a streamed answer, in order. */
function sse(text: string): Sse[] {
  return text
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((l) => l.startsWith("event: "))?.slice(7);
      const raw = lines.find((l) => l.startsWith("data: "))?.slice(6);
      return { event, data: raw === undefined ? undefined : JSON.parse(raw) };
    });
}

/** The payload of the named frame, or `undefined` if it never came. */
function dataOf<T>(events: Sse[], name: string): T | undefined {
  return events.find((e) => e.event === name)?.data as T | undefined;
}

describe("H-18b: the Responses API (Codex)", () => {
  test("input items and instructions map to LlmMessages, and the answer is a response object", async () => {
    const h = await setup([
      mockLlm.reply({
        text: "the answer",
        usage: { inputTokens: 9, outputTokens: 4 },
      }),
    ]);
    const r = await h.post("responses", {
      model: model(h),
      instructions: "be brief",
      input: [
        { type: "message", role: "user", content: "hello" },
        {
          type: "function_call",
          call_id: "c0",
          name: "ls",
          arguments: '{"dir":"."}',
        },
        { type: "function_call_output", call_id: "c0", output: "a.ts" },
      ],
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      object: string;
      output_text: string;
      usage: {
        input_tokens: number;
        output_tokens: number;
        total_tokens: number;
      };
    };
    expect(body.object).toBe("response");
    expect(body.output_text).toBe("the answer");
    expect(body.usage).toEqual({
      input_tokens: 9,
      output_tokens: 4,
      total_tokens: 13,
    });
    const sent = h.llm.requests[0];
    expect(sent?.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
    ]);
  });

  test("streaming emits response.created, a text delta and response.completed", async () => {
    const h = await setup([mockLlm.reply({ text: "hello" })]);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    const text = await r.text();
    expect(text).toContain("event: response.created");
    expect(text).toContain("event: response.output_text.delta");
    expect(text).toContain('"delta":"hello"');
    expect(text).toContain("event: response.completed");
  });

  test("a replayed turn — assistant output_text, reasoning and unknown items — still maps", async () => {
    const h = await setup();
    const r = await h.post("responses", {
      model: model(h),
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hi" }],
        },
        { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "x" },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "sure" }],
        },
        { type: "compaction", encrypted_content: "y" },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "more" }],
        },
      ],
    });
    expect(r.status).toBe(200);
    expect(h.llm.requests[0]?.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
  });

  test("a malformed function_call is refused, never forwarded", async () => {
    const h = await setup();
    const r = await h.post("responses", {
      model: model(h),
      input: [
        { type: "function_call", call_id: "", name: "ls", arguments: "{}" },
      ],
    });
    expect(r.status).toBe(400);
    expect(h.llm.requests).toHaveLength(0);
  });

  test("a streamed function call is announced the way Codex reads it", async () => {
    const h = await setup([
      [
        { type: "tool_call", callId: "call_1", name: "ls", args: { dir: "." } },
        { type: "done", reason: "tool_calls" },
      ],
    ]);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).toContain("event: response.output_item.added");
    expect(text).toContain('"type":"function_call"');
    expect(text).toContain("event: response.function_call_arguments.delta");
    expect(text).toContain('"delta":"{\\"dir\\":\\".\\"}"');
  });

  test("a turn cut off after a call completes no call, so the client can't run it twice", async () => {
    // Codex retries an incomplete turn, so a call completed before the cut-off would run
    // once on this turn and again on the retry (BUG-10).
    const h = await setup([
      [
        { type: "tool_call", callId: "call_1", name: "ls", args: { dir: "." } },
        { type: "done", reason: "length" },
      ],
    ]);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    const names = events.map((e) => e.event);
    expect(names).toContain("response.incomplete");
    expect(names).not.toContain("response.completed");
    // The call was announced, but never completed: nothing runs it.
    expect(names).toContain("response.output_item.added");
    const done = events
      .filter((e) => e.event === "response.output_item.done")
      .map((e) => e.data as { item?: { type?: string } });
    expect(done.filter((d) => d.item?.type === "function_call")).toHaveLength(
      0,
    );
    const incomplete = dataOf<{ response?: { output?: { type?: string }[] } }>(
      events,
      "response.incomplete",
    );
    expect(incomplete?.response?.output?.map((i) => i.type)).not.toContain(
      "function_call",
    );
    // The cut-off turn completed nothing, so it carries no item at all — the same as the
    // buffered answer.
    expect(incomplete?.response?.output).toEqual([]);
  });

  test("a complete turn still completes its call", async () => {
    const h = await setup([
      [
        { type: "tool_call", callId: "call_1", name: "ls", args: { dir: "." } },
        { type: "done", reason: "tool_calls" },
      ],
    ]);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    expect(events.map((e) => e.event)).toContain("response.completed");
    const done = events
      .filter((e) => e.event === "response.output_item.done")
      .map((e) => e.data as { item?: { type?: string; call_id?: string } });
    expect(done.filter((d) => d.item?.type === "function_call")).toHaveLength(
      1,
    );
    expect(done[0]?.item?.call_id).toBe("call_1");
  });

  test("a failed turn completes no call either", async () => {
    // The call never finished: the provider died mid-turn, so there is nothing to run
    // (BUG-10).
    const h = await setup([
      [
        { type: "tool_call", callId: "call_1", name: "ls", args: { dir: "." } },
        { type: "error", message: "upstream failed", code: "provider_error" },
      ],
    ]);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    const names = events.map((e) => e.event);
    expect(names).toContain("response.failed");
    expect(names).not.toContain("response.completed");
    const done = events
      .filter((e) => e.event === "response.output_item.done")
      .map((e) => e.data as { item?: { type?: string } });
    expect(done.filter((d) => d.item?.type === "function_call")).toHaveLength(
      0,
    );
    const failed = dataOf<{ response?: { output?: { type?: string }[] } }>(
      events,
      "response.failed",
    );
    expect(failed?.response?.output?.map((i) => i.type)).not.toContain(
      "function_call",
    );
  });

  test("a buffered turn cut off after a call carries no completed call", async () => {
    const h = await setup([
      [
        { type: "tool_call", callId: "call_1", name: "ls", args: { dir: "." } },
        { type: "done", reason: "length" },
      ],
    ]);
    const r = await h.post("responses", { model: model(h), input: "hi" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      status: string;
      output: { type: string }[];
    };
    expect(body.status).toBe("incomplete");
    expect(body.output.map((i) => i.type)).not.toContain("function_call");
    // The same items as the streamed answer: the cut-off turn completed nothing.
    expect(body.output).toEqual([]);
  });

  test("a turn cut off after a call still delivers the text it produced", async () => {
    // The text is final — the provider sends no more of it — so the client keeps it. Only
    // the call is dropped: it never finished (BUG-10).
    const h = await setup([
      [
        { type: "text", text: "looking now" },
        { type: "tool_call", callId: "call_1", name: "ls", args: { dir: "." } },
        { type: "done", reason: "length" },
      ],
    ]);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    const done = events
      .filter((e) => e.event === "response.output_item.done")
      .map(
        (e) =>
          e.data as {
            item?: { type?: string; content?: { text?: string }[] };
          },
      );
    const message = done.find((d) => d.item?.type === "message");
    expect(message?.item?.content?.[0]?.text).toBe("looking now");
    expect(done.filter((d) => d.item?.type === "function_call")).toHaveLength(
      0,
    );
    const incomplete = dataOf<{ response?: { output?: { type?: string }[] } }>(
      events,
      "response.incomplete",
    );
    expect(incomplete?.response?.output?.map((i) => i.type)).toEqual([
      "message",
    ]);
  });

  test("a turn the provider cancelled after a call completes no call", async () => {
    // A cancel is a cut-off like any other: the call never finished (BUG-10).
    const h = await setup([
      [
        { type: "tool_call", callId: "call_1", name: "ls", args: { dir: "." } },
        { type: "done", reason: "cancelled" },
      ],
    ]);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    const names = events.map((e) => e.event);
    expect(names).toContain("response.incomplete");
    expect(names).not.toContain("response.completed");
    const done = events
      .filter((e) => e.event === "response.output_item.done")
      .map((e) => e.data as { item?: { type?: string } });
    expect(done.filter((d) => d.item?.type === "function_call")).toHaveLength(
      0,
    );
  });

  test("a turn stopped by the budget after a call completes no call", async () => {
    // The budget is the Hub's own cut-off: the call was announced, but the turn never
    // finished, so nothing runs it (BUG-10).
    const h = await setup([
      [
        { type: "tool_call", callId: "call_1", name: "ls", args: { dir: "." } },
        { type: "text", text: "x".repeat(1_000_000) },
      ],
    ]);
    usageRepo(h.storage.db).setBudget(h.alice.user.id, 100);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    const names = events.map((e) => e.event);
    expect(names).toContain("response.incomplete");
    expect(names).not.toContain("response.completed");
    const done = events
      .filter((e) => e.event === "response.output_item.done")
      .map((e) => e.data as { item?: { type?: string } });
    expect(done.filter((d) => d.item?.type === "function_call")).toHaveLength(
      0,
    );
    const incomplete = dataOf<{ response?: { output?: { type?: string }[] } }>(
      events,
      "response.incomplete",
    );
    expect(incomplete?.response?.output?.map((i) => i.type)).not.toContain(
      "function_call",
    );
  });

  test("a buffered turn stopped by the budget after a call carries no completed call", async () => {
    const h = await setup([
      [
        { type: "tool_call", callId: "call_1", name: "ls", args: { dir: "." } },
        { type: "text", text: "x".repeat(1_000_000) },
      ],
    ]);
    usageRepo(h.storage.db).setBudget(h.alice.user.id, 100);
    const r = await h.post("responses", { model: model(h), input: "hi" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      status: string;
      output: { type: string }[];
    };
    expect(body.status).toBe("incomplete");
    expect(body.output.map((i) => i.type)).not.toContain("function_call");
  });

  test("a custom (non-function) tool is skipped, never mapped as a function", async () => {
    // Codex's `apply_patch` is `type:"custom"` with no JSON parameters. Mapping it as a
    // function would make the model answer with a `function_call` Codex can't route
    // (H-18b review).
    const h = await setup();
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      tools: [
        { type: "custom", name: "apply_patch", format: { type: "grammar" } },
        { type: "function", name: "ls", parameters: { type: "object" } },
      ],
    });
    expect(r.status).toBe(200);
    expect(h.llm.requests[0]?.tools?.map((t) => t.name)).toEqual(["ls"]);
  });

  test("streamed function calls carry an item id that the delta repeats", async () => {
    const h = await setup([
      [
        { type: "tool_call", callId: "call_1", name: "ls", args: { dir: "." } },
        { type: "done", reason: "tool_calls" },
      ],
    ]);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    const events = sse(await r.text());
    const added = events
      .filter((e) => e.event === "response.output_item.added")
      .map((e) => e.data as { item?: { type?: string; id?: string } })
      .find((d) => d.item?.type === "function_call");
    expect(added?.item?.id).toMatch(/^fc_/);
    const delta = dataOf<{ item_id?: string }>(
      events,
      "response.function_call_arguments.delta",
    );
    expect(delta?.item_id).toBe(added?.item?.id);
  });

  test("streamed reasoning gets a reasoning item with an id and a summary delta", async () => {
    const h = await setup([
      [
        { type: "reasoning", text: "thinking" },
        { type: "text", text: "the answer" },
      ],
    ]);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    const events = sse(await r.text());
    const added = events
      .filter((e) => e.event === "response.output_item.added")
      .map((e) => e.data as { item?: { type?: string; id?: string } })
      .find((d) => d.item?.type === "reasoning");
    expect(added?.item?.id).toMatch(/^rs_/);
    const delta = dataOf<{ item_id?: string; summary_index?: number }>(
      events,
      "response.reasoning_summary_text.delta",
    );
    expect(delta?.item_id).toBe(added?.item?.id);
    expect(delta?.summary_index).toBe(0);
    const done = events
      .filter((e) => e.event === "response.output_item.done")
      .map((e) => e.data as { item?: { type?: string; id?: string } })
      .find((d) => d.item?.type === "reasoning");
    expect(done?.item?.id).toBe(added?.item?.id);
  });

  test("response.completed.output is ordered by output_index, matching the stream", async () => {
    // Text, then reasoning, then a call: arrival order differs from the reasoning-first
    // shape of the buffered answer, so the completed output must follow output_index
    // (H-18b review).
    const h = await setup([
      [
        { type: "text", text: "m" },
        { type: "reasoning", text: "r" },
        { type: "tool_call", callId: "call_1", name: "ls", args: {} },
        { type: "done", reason: "tool_calls" },
      ],
    ]);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    const events = sse(await r.text());
    const added = events
      .filter((e) => e.event === "response.output_item.added")
      .map((e) => e.data as { output_index: number; item?: { type?: string } });
    const completed = dataOf<{ response?: { output?: { type?: string }[] } }>(
      events,
      "response.completed",
    );
    const expected = [...added]
      .sort((a, b) => a.output_index - b.output_index)
      .map((d) => d.item?.type);
    expect(completed?.response?.output?.map((i) => i.type)).toEqual(expected);
  });

  test("an image input is refused: the proxy is text only", async () => {
    const h = await setup();
    const r = await h.post("responses", {
      model: model(h),
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_image", image_url: "http://x/" }],
        },
      ],
    });
    expect(r.status).toBe(400);
    expect(h.llm.requests).toHaveLength(0);
  });

  test("a real codex exec 0.162 request is accepted (developer messages, namespaced tools)", async () => {
    // Captured from `codex exec` 0.162.1 through a gateway. Codex puts its system prompt in
    // `input` as `developer` messages (no top-level `instructions`), sends flat `function`
    // tools alongside `namespace` and `web_search` ones, and adds fields the proxy ignores
    // (`reasoning`, `include`, `store`, `prompt_cache_key`, `tool_choice`,
    // `parallel_tool_calls`) (H-18b e2e). The whole turn must map; Codex reads the answer
    // from the same `response.created`…`response.completed` sequence the writer emits.
    const h = await setup([mockLlm.reply({ text: "hi there friend" })]);
    const r = await h.post("responses", {
      model: model(h),
      stream: true,
      input: [
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "You are a coding agent." }],
        },
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "<skills_instructions>…" }],
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<environment_context>…" }],
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "say hi in 3 words" }],
        },
      ],
      tools: [
        {
          type: "function",
          name: "exec_command",
          description: "Run a command",
          parameters: { type: "object", properties: {} },
        },
        {
          type: "namespace",
          name: "multi_agent_v1",
          tools: [
            {
              type: "function",
              name: "close_agent",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
        { type: "web_search", external_web_access: false },
      ],
      tool_choice: "auto",
      parallel_tool_calls: true,
      reasoning: { summary: "auto" },
      store: false,
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: "x",
    });
    expect(r.status).toBe(200);
    const sent = h.llm.requests[0];
    expect(sent?.messages.map((m) => m.role)).toEqual([
      "system",
      "system",
      "user",
      "user",
    ]);
    // A `namespace`/`web_search` tool has no JSON parameters: only the function is mapped.
    expect(sent?.tools?.map((t) => t.name)).toEqual(["exec_command"]);
    const events = sse(await r.text()).filter((e) => e.event !== undefined);
    const order = events.map((e) => e.event as string);
    const at = (name: string) => order.indexOf(name);
    expect(at("response.created")).toBe(0);
    expect(at("response.output_item.added")).toBeGreaterThan(
      at("response.created"),
    );
    expect(at("response.output_text.delta")).toBeGreaterThan(
      at("response.output_item.added"),
    );
    expect(at("response.completed")).toBeGreaterThan(
      at("response.output_text.delta"),
    );
    const completed = dataOf<{ response?: { usage?: unknown } }>(
      events,
      "response.completed",
    );
    expect(completed?.response?.usage).toBeDefined();
  });
});

describe("H-18b: the Anthropic Messages API (Claude Code)", () => {
  test("system, blocks and tool calls map both ways", async () => {
    const h = await setup([
      [
        {
          type: "tool_call",
          callId: "toolu_1",
          name: "read_file",
          args: { path: "a.ts" },
        },
        { type: "done", reason: "tool_calls" },
      ],
    ]);
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      system: "be brief",
      messages: [
        { role: "user", content: [{ type: "text", text: "fix a.ts" }] },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_0",
              name: "ls",
              input: { dir: "." },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_0", content: "a.ts" },
          ],
        },
      ],
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      type: string;
      stop_reason: string;
      content: {
        type: string;
        id: string;
        name: string;
        input: { path: string };
      }[];
    };
    expect(body.type).toBe("message");
    expect(body.stop_reason).toBe("tool_use");
    expect(body.content[0]).toEqual({
      type: "tool_use",
      id: "toolu_1",
      name: "read_file",
      input: { path: "a.ts" },
    });
    const sent = h.llm.requests[0];
    expect(sent?.messages[0]).toEqual({ role: "system", content: "be brief" });
    expect(sent?.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
    ]);
  });

  test("streaming emits message_start, a text delta and message_stop", async () => {
    const h = await setup([mockLlm.reply({ text: "bonjour" })]);
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    });
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("event: content_block_delta");
    expect(text).toContain('"text":"bonjour"');
    expect(text).toContain("event: message_stop");
  });

  test("a malformed tool_use (empty id/name, non-object input) is refused", async () => {
    const h = await setup();
    const bad = [
      { type: "tool_use", id: "", name: "ls", input: {} },
      { type: "tool_use", id: "toolu_0", name: "", input: {} },
      { type: "tool_use", id: "toolu_0", name: "ls", input: "not-an-object" },
    ];
    for (const block of bad) {
      const r = await h.post("messages", {
        model: model(h),
        max_tokens: 1024,
        messages: [{ role: "assistant", content: [block] }],
      });
      expect(r.status).toBe(400);
    }
    expect(h.llm.requests).toHaveLength(0);
  });

  test("a user turn mixing text and tool results keeps the tool messages right after their call", async () => {
    // Text before the `tool` messages would split them from the assistant call, which a
    // chat-completions upstream refuses (#111 review).
    const h = await setup();
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_0", name: "ls", input: {} }],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "and then" },
            { type: "tool_result", tool_use_id: "toolu_0", content: "a.ts" },
          ],
        },
      ],
    });
    expect(r.status).toBe(200);
    expect(h.llm.requests[0]?.messages.map((m) => m.role)).toEqual([
      "assistant",
      "tool",
      "user",
    ]);
  });

  test("a nameless tool is dropped from the tool list, the named ones kept", async () => {
    const h = await setup();
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
      tools: [
        { name: "", input_schema: { type: "object" } },
        { description: "no name" },
        "not-an-object",
        { name: "ls", input_schema: { type: "object", properties: {} } },
      ],
    });
    expect(r.status).toBe(200);
    expect(h.llm.requests[0]?.tools?.map((t) => t.name)).toEqual(["ls"]);
  });

  test("a built-in tool never reaches the model, a custom tool still does", async () => {
    // A built-in tool has no JSON parameters: mapped to a function, the model would call
    // it with arguments nobody can fill in (BUG-10).
    const h = await setup();
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
      tools: [
        { type: "web_search_20250305", name: "web_search", max_uses: 5 },
        { type: "bash_20250124", name: "bash" },
        { type: "text_editor_20250728", name: "str_replace_based_edit_tool" },
        { name: "ls", input_schema: { type: "object", properties: {} } },
        {
          type: "custom",
          name: "grep",
          input_schema: { type: "object", properties: {} },
        },
      ],
    });
    expect(r.status).toBe(200);
    expect(h.llm.requests[0]?.tools?.map((t) => t.name)).toEqual([
      "ls",
      "grep",
    ]);
  });

  test("a real Claude Code 2.1.x request is accepted (role:system inside messages)", async () => {
    // Captured from `claude -p` 2.1.287 through a gateway. Claude Code puts its environment
    // preamble in a `role:"system"` message inside `messages` (index 1), which the Anthropic
    // API itself does not define; the old schema refused the whole turn at `messages.1`
    // (H-18b e2e). It also sends fields the proxy ignores (`thinking`, `output_config`,
    // `cache_control`), so the schema must stay permissive about them.
    const h = await setup();
    const claudeCode = {
      model: model(h),
      max_tokens: 32_000,
      stream: true,
      system: [
        {
          type: "text",
          text: "x-anthropic-billing-header: cc_version=2.1.287.a0a;",
        },
        {
          type: "text",
          text: "You are a Claude agent.",
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "<system-reminder>\nBe brief.\n</system-reminder>",
            },
            { type: "text", text: "say hi in 3 words" },
          ],
        },
        {
          role: "system",
          content: [
            {
              type: "text",
              text: "# Environment\nWorking directory: /tmp\nShell: bash",
            },
          ],
        },
      ],
      tools: [
        {
          name: "Bash",
          description: "run a command",
          input_schema: {
            type: "object",
            properties: { command: { type: "string" } },
            required: ["command"],
          },
        },
      ],
      thinking: { type: "adaptive", display: "omitted" },
      output_config: { effort: "high" },
      metadata: { user_id: "device:session" },
    };
    const r = await h.post("messages", claudeCode);
    expect(r.status).toBe(200);
    const sent = h.llm.requests[0];
    expect(sent?.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "system",
    ]);
    expect(sent?.messages[2]).toEqual({
      role: "system",
      content: "# Environment\nWorking directory: /tmp\nShell: bash",
    });
    expect(sent?.tools?.map((t) => t.name)).toEqual(["Bash"]);
  });

  test("an image, document or unknown block is refused, never silently dropped", async () => {
    // Text only means refuse (H-18b review): a dropped `document` would leave the model
    // answering a question about a file it never saw.
    const h = await setup();
    for (const block of [
      { type: "image", source: { type: "url", url: "http://x/" } },
      { type: "document", source: { type: "text", data: "secret plan" } },
      { type: "search_result", source: "x", title: "t", content: [] },
      { type: "something_new" },
    ]) {
      const r = await h.post("messages", {
        model: model(h),
        max_tokens: 1024,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "what's in it?" }, block],
          },
        ],
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({
        error: { message: "content: text only" },
      });
    }
    expect(h.llm.requests).toHaveLength(0);
  });

  test("replayed thinking and redacted_thinking blocks are still accepted", async () => {
    const h = await setup();
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm", signature: "s" },
            { type: "redacted_thinking", data: "opaque" },
            { type: "text", text: "hello" },
          ],
        },
        { role: "user", content: "again" },
      ],
    });
    expect(r.status).toBe(200);
    expect(h.llm.requests[0]?.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
  });

  test("the old doubled path (/v1/messages) is no longer served", async () => {
    const h = await setup();
    const r = await h.post("v1/messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(r.status).toBe(404);
  });
});

describe("H-18b: the same auth, budget and caps as chat-completions", () => {
  test("a bad token is the same 401 on every client API", async () => {
    const h = await setup();
    for (const path of ["responses", "messages"]) {
      const r = await fetch(`${h.url}/api/llm/v1/${path}`, {
        method: "POST",
        headers: { authorization: "Bearer sk-nope" },
        body: JSON.stringify({ model: "x/y", input: "hi" }),
      });
      expect(r.status).toBe(401);
    }
    expect(h.llm.requests).toHaveLength(0);
  });

  test("/messages refusals use Anthropic's error shape and types, /responses keeps OpenAI's", async () => {
    const h = await setup();
    const unauthorized = await fetch(`${h.url}/api/llm/v1/messages`, {
      method: "POST",
      headers: { authorization: "Bearer sk-nope" },
      body: "{}",
    });
    expect(await unauthorized.json()).toEqual({
      type: "error",
      error: { type: "authentication_error", message: "invalid token" },
    });
    const invalid = await h.post("messages", { model: model(h) });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });
    usageRepo(h.storage.db).setBudget(h.alice.user.id, 1);
    const budget = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(budget.status).toBe(429);
    expect(await budget.json()).toMatchObject({
      type: "error",
      error: { type: "rate_limit_error" },
    });
    const responses = await h.post("responses", { model: model(h) });
    expect(await responses.json()).toMatchObject({
      error: { type: "invalid_request_error", code: "invalid_request" },
    });
  });

  test("a spent budget refuses the new APIs before a model is called", async () => {
    const h = await setup();
    const usage = usageRepo(h.storage.db);
    usage.setBudget(h.alice.user.id, 1);
    const refused = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(refused.status).toBe(429);
    expect(h.llm.requests).toHaveLength(0);
  });

  test("a budget stop is incomplete, not a 504, even if the timeout fires first", async () => {
    // A provider that ignores the caller's signal, so the budget — not the timeout — is
    // what stops it: the H-18b review's race (service.ts's timeout check).
    const ignoresAbort: mockLlm.LlmProvider = {
      async *stream() {
        yield { type: "text", text: "hi" };
        await new Promise((r) => setTimeout(r, 150));
        yield { type: "text", text: "x".repeat(1_000_000) };
        yield { type: "done", reason: "stop" };
      },
    };
    const h = await setup([], { timeoutMs: 30, llm: ignoresAbort });
    usageRepo(h.storage.db).setBudget(h.alice.user.id, 100);
    const r = await h.post("responses", { model: model(h), input: "hi" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { status: string };
    expect(body.status).toBe("incomplete");
  });
});

describe("H-18b: a cut-off stream must not look complete", () => {
  const partialThenError: mockLlm.Script = [
    [
      { type: "text", text: "partial" },
      { type: "error", message: "upstream failed", code: "provider_error" },
    ],
  ];

  test("Responses: an error mid-stream sends response.failed, never response.completed", async () => {
    const h = await setup(partialThenError);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    const names = events.map((e) => e.event);
    expect(names).toContain("error");
    expect(names).toContain("response.failed");
    expect(names).not.toContain("response.completed");
    const failed = dataOf<{ response?: { status?: string } }>(
      events,
      "response.failed",
    );
    expect(failed?.response?.status).toBe("failed");
  });

  test("Anthropic: an error mid-stream sends no message_stop", async () => {
    const h = await setup(partialThenError);
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    });
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    const names = events.map((e) => e.event);
    expect(names).toContain("error");
    expect(names).not.toContain("message_stop");
    // Anthropic's error shape, with an Anthropic type rather than the Hub's code.
    expect(dataOf<object>(events, "error")).toEqual({
      type: "error",
      error: { type: "api_error", message: "the provider failed" },
    });
  });

  // A provider that ends the stream (as the real ones do) only when its signal aborts, so
  // the Hub's own timeout is what cuts the answer off mid-stream (H-18b review).
  const stallsUntilAborted: mockLlm.LlmProvider = {
    async *stream(request) {
      yield { type: "text", text: "partial" };
      await new Promise<void>((resolve) => {
        if (request.signal?.aborted) return resolve();
        request.signal?.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
      yield { type: "done", reason: "cancelled" };
    },
  };

  test("Responses: a Hub timeout mid-stream sends response.failed, never response.completed", async () => {
    const h = await setup([], { timeoutMs: 30, llm: stallsUntilAborted });
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    const names = events.map((e) => e.event);
    expect(events.some((e) => JSON.stringify(e.data).includes("partial"))).toBe(
      true,
    );
    expect(names).toContain("response.failed");
    expect(names).not.toContain("response.completed");
    // The failure names the timeout, not a generic provider error (H-18b review).
    const failed = dataOf<{
      response?: { error?: { code?: string; message?: string } };
    }>(events, "response.failed");
    expect(failed?.response?.error?.code).toBe("timeout");
    expect(failed?.response?.error?.message).toBe("the provider took too long");
  });

  test("Anthropic: a Hub timeout mid-stream sends an error and no message_stop", async () => {
    const h = await setup([], { timeoutMs: 30, llm: stallsUntilAborted });
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    });
    expect(r.status).toBe(200);
    const names = sse(await r.text()).map((e) => e.event);
    expect(names).toContain("error");
    expect(names).not.toContain("message_stop");
  });

  test("Responses: a provider error keeps its code when the timeout fires too — 502, not 504", async () => {
    // The provider ignores the signal, so both the error and the timeout happen; the
    // provider's own code must not be overwritten by `timeout` (H-18b review).
    const errorsLate: mockLlm.LlmProvider = {
      async *stream() {
        yield { type: "text", text: "partial" };
        await new Promise((r) => setTimeout(r, 120));
        yield { type: "error", message: "boom", code: "provider_error" };
      },
    };
    const h = await setup([], { timeoutMs: 30, llm: errorsLate });
    const r = await h.post("responses", { model: model(h), input: "hi" });
    expect(r.status).toBe(502);
    const body = (await r.json()) as { error: { code: string } };
    expect(body.error.code).toBe("provider_error");
  });

  test("Responses: the done items carry the full message with a real item id", async () => {
    const h = await setup([mockLlm.reply({ text: "the answer" })]);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    const events = sse(await r.text());
    const item = dataOf<{
      item?: {
        type?: string;
        id?: string;
        role?: string;
        content?: { type: string; text: string }[];
      };
    }>(events, "response.output_item.done");
    expect(item?.item?.type).toBe("message");
    expect(item?.item?.role).toBe("assistant");
    expect(item?.item?.id).toMatch(/^msg_/);
    expect(item?.item?.content?.[0]).toMatchObject({
      type: "output_text",
      text: "the answer",
    });
    const textDone = dataOf<{ text?: string }>(
      events,
      "response.output_text.done",
    );
    expect(textDone?.text).toBe("the answer");
    const delta = dataOf<{ item_id?: string }>(
      events,
      "response.output_text.delta",
    );
    expect(delta?.item_id).toBe(item?.item?.id);
  });

  // A provider that reports `cancelled` on its own (no Hub abort): the answer must not be
  // written as a clean turn in either dialect (H-18b review).
  const cancelsItself: mockLlm.LlmProvider = {
    async *stream() {
      yield { type: "text", text: "partial" };
      yield { type: "done", reason: "cancelled" };
    },
  };

  test("Responses: a provider that cancels its own turn is incomplete, not completed", async () => {
    const h = await setup([], { llm: cancelsItself });
    const r = await h.post("responses", { model: model(h), input: "hi" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { status: string };
    expect(body.status).toBe("incomplete");
  });

  test("Responses: a self-cancelled turn in a stream ends incomplete, never completed", async () => {
    const h = await setup([], { llm: cancelsItself });
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    const names = events.map((e) => e.event);
    expect(names).toContain("response.incomplete");
    expect(names).not.toContain("response.completed");
    const incomplete = dataOf<{
      response?: { status?: string; incomplete_details?: { reason?: string } };
    }>(events, "response.incomplete");
    expect(incomplete?.response?.status).toBe("incomplete");
    expect(incomplete?.response?.incomplete_details?.reason).toBe(
      "max_output_tokens",
    );
  });

  test("Responses: a streamed budget stop ends incomplete, never completed", async () => {
    // A provider that ignores the caller's signal, so the budget stops it (service.ts).
    const ignoresAbort: mockLlm.LlmProvider = {
      async *stream() {
        yield { type: "text", text: "hi" };
        yield { type: "text", text: "x".repeat(1_000_000) };
        yield { type: "done", reason: "stop" };
      },
    };
    const h = await setup([], { llm: ignoresAbort });
    usageRepo(h.storage.db).setBudget(h.alice.user.id, 100);
    const r = await h.post("responses", {
      model: model(h),
      input: "hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    const names = events.map((e) => e.event);
    expect(names).toContain("response.incomplete");
    expect(names).not.toContain("response.completed");
    const incomplete = dataOf<{ response?: { status?: string } }>(
      events,
      "response.incomplete",
    );
    expect(incomplete?.response?.status).toBe("incomplete");
  });

  test("Responses: the writer's cut-off frames parse back as finish:length, not stop", async () => {
    // The round trip that matters: Codex's own parser (ResponsesProvider) decides the
    // finish reason by the event name, so an incomplete stream must not be `stop` (H-18b).
    const writer = responsesDialect().writer({
      id: "resp_x",
      created: 1,
      model: "m",
    });
    const frames = [
      ...writer.open(),
      ...writer.event({ type: "text", text: "partial" }),
      ...writer.budgeted(),
      ...writer.end(
        { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        "budget",
      ),
    ];
    const body = frames
      .map(
        (f) =>
          `${f.event ? `event: ${f.event}\n` : ""}data: ${JSON.stringify(f.data)}\n\n`,
      )
      .join("");
    const provider = new ResponsesProvider({
      baseUrl: "https://api.example/v1",
      token: async () => ({ access: "t" }),
      fetch: async () =>
        new Response(body, {
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const events = await mockLlm.collect(
      provider.stream({
        model: "m",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    const done = events.find((e) => e.type === "done");
    expect(done).toEqual({ type: "done", reason: "length" });
  });

  test("Anthropic: a self-cancelled turn reports max_tokens, not a null stop_reason", async () => {
    const h = await setup([], { llm: cancelsItself });
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { stop_reason: string | null };
    expect(body.stop_reason).toBe("max_tokens");
  });

  test("Anthropic: a self-cancelled stream sends no message_stop", async () => {
    const h = await setup([], { llm: cancelsItself });
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    });
    expect(r.status).toBe(200);
    const names = sse(await r.text()).map((e) => e.event);
    expect(names).toContain("content_block_delta");
    expect(names).not.toContain("message_stop");
  });
});

describe("H-18b: what the Hub sends an OpenCode Go upstream (review #111 e2e)", () => {
  const BASE = "https://opencode.ai/inference/go/v1";
  const KEY = "sk-opencode-go-0123456789abcdef";

  /** A real openai-compatible adapter whose upstream is a recording fake. */
  function upstream(status = 200) {
    const sent: { url: string; headers: Headers; body: unknown }[] = [];
    const fetch: FetchLike = async (url, init) => {
      sent.push({
        url,
        headers: new Headers(init.headers),
        body: JSON.parse(String(init.body)),
      });
      if (status !== 200) {
        return Response.json(
          { error: { type: "server_error", message: `bad key ${KEY}` } },
          { status },
        );
      }
      const chunks = [
        { choices: [{ index: 0, delta: { content: "hi" } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ];
      return new Response(
        `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    };
    return {
      sent,
      llm: new OpenAiCompatibleProvider({ baseUrl: BASE, apiKey: KEY, fetch }),
    };
  }

  /** The request every client API must turn into: chat completions, prefix stripped. */
  function expectChatRequest(sent: {
    url: string;
    headers: Headers;
    body: unknown;
  }) {
    expect(sent.url).toBe(`${BASE}/chat/completions`);
    expect(sent.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(sent.headers.get("content-type")).toBe("application/json");
    // OpenCode Go refuses a request without a session id (400 MissingSessionID) and asks
    // for a client's own user agent rather than an HTTP library's.
    expect(sent.headers.get("x-opencode-session")).toMatch(
      /^ses_[0-9a-f]{32}$/,
    );
    expect(sent.headers.get("user-agent")).toBe("BokyBot");
    expect(sent.body).toEqual({
      model: "m1",
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "say hi" },
      ],
      stream: true,
      stream_options: { include_usage: true },
    });
  }

  test("codex's Responses request reaches /chat/completions with the session header and the bare model", async () => {
    const up = upstream();
    const h = await setup(undefined, { llm: up.llm });
    const r = await h.post("responses", {
      model: model(h),
      instructions: "be brief",
      input: "say hi",
      stream: true,
    });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("response.completed");
    expect(up.sent).toHaveLength(1);
    expectChatRequest(
      up.sent[0] ?? { url: "", headers: new Headers(), body: null },
    );
  });

  test("claude's Messages request reaches /chat/completions with the session header and the bare model", async () => {
    const up = upstream();
    const h = await setup(undefined, { llm: up.llm });
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 100,
      system: "be brief",
      messages: [{ role: "user", content: "say hi" }],
      stream: true,
    });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("message_stop");
    expect(up.sent).toHaveLength(1);
    expectChatRequest(
      up.sent[0] ?? { url: "", headers: new Headers(), body: null },
    );
  });

  test("an upstream failure is logged with its status and code for the owner, never the key", async () => {
    const up = upstream(401);
    const lines: string[] = [];
    const logger = createLogger({ level: "warn", sink: (l) => lines.push(l) });
    const h = await setup(undefined, { llm: up.llm, logger });
    const r = await h.post("messages", {
      model: model(h),
      max_tokens: 100,
      messages: [{ role: "user", content: "say hi" }],
    });
    // The client still hears only the generic failure.
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain("401");
    const line = lines.find((l) =>
      l.includes("a proxied provider request failed"),
    );
    expect(line).toBeDefined();
    expect(line).toContain("HTTP 401");
    expect(line).toContain('"code":"bad_key"');
    expect(line).toContain(h.alice.provider.id);
    expect(lines.join("\n")).not.toContain(KEY);
  });
});

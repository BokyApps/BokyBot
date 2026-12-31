/**
 * Regression tests for the upgraded BokyBot built-in API-brain harness:
 * - Provider-native reasoning & pre-tool text replay + safe stripping on model switch
 * - Malformed tool-call graceful error feedback (never executing guessed `{}` or subsequent writes)
 * - Graceful `toolChoice: "none"` wrap-up turn on step exhaustion & doom-loop stop
 * - Empty-answer single re-ask recovery
 * - Failed/cancelled run rehydration in history with strict taint-first invariant
 */
import { describe, expect, test } from "bun:test";
import { defineTool, newId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { z } from "zod";
import { memoryStorage, seedTenant } from "../../../testing/storage/testing.ts";
import { silentLogger } from "../../log.ts";
import {
  OpenAiCompatibleProvider,
  ResponsesProvider,
} from "../../providers/index.ts";
import { createEventStream } from "../../stream/index.ts";
import { stripIncompatibleReasoning } from "../fallback.ts";
import { createAgentLoop } from "../loop.ts";
import { createHistoryLoader } from "./history.ts";

const { MockLlm, reply } = mockLlm;

function createApiHarness(
  turns: mockLlm.Script,
  opts?: {
    maxSteps?: number;
    execTool?: (args: Record<string, unknown>) => Promise<string>;
    readTool?: (args: Record<string, unknown>) => Promise<string>;
  },
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const logger = silentLogger;
  const stream = createEventStream({ storage, logger });
  const llm = new MockLlm(turns);
  const readCalls: Record<string, unknown>[] = [];
  const writeCalls: Record<string, unknown>[] = [];

  const readTool = {
    source: "hub" as const,
    def: defineTool({
      name: "demo_read",
      description: "Read demo data",
      params: z.object({ q: z.string() }),
      targetable: false,
      risk: "read",
    }),
    async run(args: Record<string, unknown>) {
      readCalls.push(args);
      const output = opts?.readTool
        ? await opts.readTool(args)
        : `read:${String(args.q)}`;
      return { status: "ok" as const, output, truncated: false };
    },
  };

  const writeTool = {
    source: "hub" as const,
    def: defineTool({
      name: "demo_write",
      description: "Write demo data",
      params: z.object({ val: z.string() }),
      targetable: false,
      risk: "write",
    }),
    async run(args: Record<string, unknown>) {
      writeCalls.push(args);
      const output = opts?.execTool
        ? await opts.execTool(args)
        : `wrote:${String(args.val)}`;
      return { status: "ok" as const, output, truncated: false };
    },
  };

  storage.bots.update(alice.user.id, alice.bot.id, {
    tools: ["demo_read", "demo_write"],
    updatedAt: Date.now(),
  });
  const bot = storage.bots.get(alice.user.id, alice.bot.id);
  if (!bot) throw new Error("bot vanished");

  const loop = createAgentLoop({
    storage,
    stream,
    logger,
    router: {
      call: async (req) => ({
        callId: req.callId ?? newId("toolCall"),
        deviceId: req.deviceId ?? newId("device"),
        status: "ok",
        output: "",
        truncated: false,
        durationMs: 0,
      }),
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => {
        throw new Error("no devices");
      },
    }),
    provider: () => ({
      llm,
      model: "deepseek/deepseek-v4.1-flash-1214-uncensored",
      providerId: alice.provider.id,
      providerName: "NanoGPT",
      protocol: "chat",
      limits: {
        contextTokens: 128_000,
        maxOutputTokens: 16_384,
        source: "catalog",
      },
    }),
    tools: [],
    hubTools: [readTool, writeTool],
    authorize: async () => ({ decision: "allow" }),
    ...(opts?.maxSteps !== undefined ? { maxSteps: opts.maxSteps } : {}),
  });

  return { storage, alice, bot, llm, loop, readCalls, writeCalls };
}

describe("API-brain harness upgrades", () => {
  test("preserves reasoning text, reasoning blocks, and pre-tool text across multi-turn tool calls", async () => {
    const h = createApiHarness([
      [
        { type: "reasoning", text: "Let me look up the record first." },
        {
          type: "reasoning_block",
          block: {
            type: "reasoning_details",
            items: [{ type: "reasoning.text", text: "opaque" }],
          },
        },
        { type: "text", text: "Checking now..." },
        {
          type: "tool_call",
          callId: "c_reason_1",
          name: "demo_read",
          args: { q: "alpha" },
        },
        { type: "usage", inputTokens: 100, outputTokens: 20 },
        { type: "done", reason: "tool_calls" },
      ],
      reply({ text: "Found alpha." }),
    ]);

    const sent = await h.loop.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "Check alpha",
    });
    const run = await sent.done;
    expect(run.status).toBe("succeeded");

    const secondReq = h.llm.requests[1];
    expect(secondReq).toBeDefined();
    const assistantMsg = secondReq?.messages.find(
      (m) => m.role === "assistant" && (m.toolCalls?.length ?? 0) > 0,
    );
    expect(assistantMsg?.role).toBe("assistant");
    if (assistantMsg?.role === "assistant") {
      expect(assistantMsg.content).toBe("Checking now...");
      expect(assistantMsg.reasoning?.text).toBe(
        "Let me look up the record first.",
      );
      expect(assistantMsg.reasoning?.blocks).toEqual([
        {
          type: "reasoning_details",
          items: [{ type: "reasoning.text", text: "opaque" }],
        },
      ]);
      expect(assistantMsg.reasoning?.origin?.protocol).toBe("chat");
    }
    // Dynamic maxTokens sized from catalog limits rather than unset/4096.
    expect(secondReq?.maxTokens).toBe(16_384);
  });

  test("strips incompatible provider reasoning and Gemini extraContent on model/protocol switch", () => {
    const msgs = [
      {
        role: "assistant" as const,
        content: "thinking",
        toolCalls: [
          {
            callId: "c1",
            name: "demo_read",
            args: { q: "x" },
            extraContent: { google: { thought_signature: "sig_gemini" } },
          },
        ],
        reasoning: {
          origin: {
            protocol: "anthropic" as const,
            model: "claude-sonnet-5",
          },
          blocks: [
            { type: "thinking" as const, thinking: "hi", signature: "sig" },
          ],
        },
      },
    ];
    const switched = stripIncompatibleReasoning(msgs, {
      model: "deepseek-v4",
      protocol: "chat",
    });
    const first = switched[0];
    expect(first?.role).toBe("assistant");
    if (first?.role === "assistant") {
      expect(first.reasoning).toBeUndefined();
      expect(first.toolCalls?.[0]?.extraContent).toBeUndefined();
    }
  });

  test("malformed tool-call JSON returns structured feedback, skips subsequent write calls, and lets model recover", async () => {
    const h = createApiHarness([
      [
        {
          type: "tool_call",
          callId: "c_bad",
          name: "demo_read",
          args: {},
          malformed: {
            code: "bad_json",
            detail: "tool call arguments are not valid JSON",
            rawPreview: '{"q": "oops',
          },
        },
        {
          type: "tool_call",
          callId: "c_write",
          name: "demo_write",
          args: { val: "should-not-run" },
        },
        { type: "done", reason: "tool_calls" },
      ],
      [
        {
          type: "tool_call",
          callId: "c_fixed",
          name: "demo_read",
          args: { q: "fixed" },
        },
        { type: "done", reason: "tool_calls" },
      ],
      reply({ text: "Recovered and read fixed." }),
    ]);

    const sent = await h.loop.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "Run demo",
    });
    const run = await sent.done;
    expect(run.status).toBe("succeeded");
    expect(h.writeCalls).toHaveLength(0);
    expect(h.readCalls).toEqual([{ q: "fixed" }]);
    const secondMsgs = h.llm.requests[1]?.messages ?? [];
    const badResult = secondMsgs.find(
      (m) => m.role === "tool" && m.callId === "c_bad",
    );
    expect(badResult?.content).toContain("bad_json");
    const skippedWrite = secondMsgs.find(
      (m) => m.role === "tool" && m.callId === "c_write",
    );
    expect(skippedWrite?.content).toContain("skipped_after_malformed");
  });

  test("graceful wrap-up turn uses toolChoice none on step exhaustion and saves final answer", async () => {
    const h = createApiHarness(
      [
        reply({
          toolCalls: [{ name: "demo_read", args: { q: "step-1" } }],
        }),
        reply({
          toolCalls: [{ name: "demo_read", args: { q: "step-2" } }],
        }),
        reply({ text: "Summary of what I checked before the step limit." }),
      ],
      { maxSteps: 2 },
    );

    const sent = await h.loop.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "Keep checking",
    });
    const run = await sent.done;
    expect(run.status).toBe("succeeded");
    expect(h.llm.requests[2]?.toolChoice).toBe("none");
    expect((h.llm.requests[2]?.tools?.length ?? 0) > 0).toBe(true);
    const messages = h.storage.messages.listByConversation(
      h.alice.user.id,
      h.alice.conversation.id,
    );
    expect(messages.at(-1)?.text).toBe(
      "Summary of what I checked before the step limit.",
    );
  });

  test("empty answer triggers a single re-ask before succeeding", async () => {
    const h = createApiHarness([
      [
        { type: "reasoning", text: "Finished thinking." },
        { type: "done", reason: "stop" },
      ],
      reply({ text: "Here is the direct answer." }),
    ]);

    const sent = await h.loop.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "Answer me",
    });
    const run = await sent.done;
    expect(run.status).toBe("succeeded");
    expect(h.llm.requests).toHaveLength(2);
    expect(h.llm.requests[1]?.toolChoice).toBe("none");
    const messages = h.storage.messages.listByConversation(
      h.alice.user.id,
      h.alice.conversation.id,
    );
    expect(messages.at(-1)?.text).toBe("Here is the direct answer.");
  });

  test("failed run rehydrates tool calls and merges taint BEFORE content on the next user turn", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const uid = alice.user.id;
    const cid = alice.conversation.id;
    const u1 = storage.messages.create(uid, {
      id: newId("message"),
      conversationId: cid,
      role: "user",
      text: "Check TorBox",
      final: true,
      createdAt: 1000,
    });
    const failedRun = storage.runs.create(uid, {
      id: newId("run"),
      conversationId: cid,
      botId: alice.bot.id,
      triggerMessageId: u1.id,
      status: "failed",
      trigger: "user",
      tainted: true,
      taintSources: ["web"],
      error: { code: "max_steps", message: "no answer after 12 steps" },
      startedAt: 1001,
      finishedAt: 1010,
    });
    storage.traceSteps.put(uid, {
      id: newId("traceStep"),
      runId: failedRun.id,
      conversationId: cid,
      index: 0,
      kind: "tool_call",
      callId: "call_torbox",
      tool: "secret_http_request",
      args: { host: "api.torbox.app", path: "/v1/api/user/me" },
      risk: "write",
      startedAt: 1002,
      endedAt: 1003,
    });
    storage.traceSteps.put(uid, {
      id: newId("traceStep"),
      runId: failedRun.id,
      conversationId: cid,
      index: 1,
      kind: "tool_result",
      callId: "call_torbox",
      status: "ok",
      output: "HTTP 200 user ok",
      truncated: false,
      trust: "untrusted",
      source: "web",
      startedAt: 1003,
      endedAt: 1004,
    });
    // Also an unfinished tool call whose result never persisted.
    storage.traceSteps.put(uid, {
      id: newId("traceStep"),
      runId: failedRun.id,
      conversationId: cid,
      index: 2,
      kind: "tool_call",
      callId: "call_unfinished",
      tool: "web_fetch",
      args: { url: "https://example.com" },
      risk: "read",
      startedAt: 1005,
      endedAt: 1006,
    });

    const u2 = storage.messages.create(uid, {
      id: newId("message"),
      conversationId: cid,
      role: "user",
      text: "What did you just call?",
      final: true,
      createdAt: 2000,
    });

    const loader = createHistoryLoader({
      storage,
      attachments: undefined,
      historyLimit: 50,
      held: (t) => t,
    });
    const loaded = await loader.loadHistory(uid, cid, u2.id);
    expect(loaded.taint).toContain("web");
    expect(
      loaded.messages.some(
        (m) => m.role === "tool" && m.content.includes("HTTP 200 user ok"),
      ),
    ).toBe(true);
    expect(
      loaded.messages.some(
        (m) => m.role === "tool" && m.content.includes("unknown_outcome"),
      ),
    ).toBe(true);
    expect(
      loaded.messages.some(
        (m) =>
          m.role === "assistant" &&
          m.content.includes("Previous attempt stopped (max_steps)"),
      ),
    ).toBe(true);
  });

  test("OpenAI-compatible and Responses providers serialize reasoning replay and tool_choice cleanly", async () => {
    const seenBodies: Record<string, unknown>[] = [];
    const okFetch = async (_url: string, init: RequestInit) => {
      seenBodies.push(JSON.parse(String(init.body)));
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const compat = new OpenAiCompatibleProvider({
      baseUrl: "https://nano-gpt.com/api/v1",
      apiKey: "test-key",
      fetch: okFetch,
    });
    for await (const _ev of compat.stream({
      model: "deepseek/deepseek-v4",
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
          content: "step",
          toolCalls: [
            {
              callId: "c1",
              name: "web_search",
              args: {},
              extraContent: { google: { thought_signature: "sig_g" } },
            },
          ],
          reasoning: {
            origin: { protocol: "chat", model: "deepseek/deepseek-v4" },
            text: "chain of thought",
            blocks: [
              {
                type: "reasoning_details",
                items: [{ type: "reasoning.text", text: "r1" }],
              },
            ],
          },
        },
        { role: "tool", callId: "c1", content: "res" },
      ],
    })) {
      // drain
    }
    const compatBody = seenBodies[0] as {
      tool_choice?: unknown;
      messages?: Array<Record<string, unknown>>;
    };
    expect(compatBody.tool_choice).toBe("none");
    expect(compatBody.messages?.[1]?.reasoning_content).toBe(
      "chain of thought",
    );
    expect(compatBody.messages?.[1]?.reasoning_details).toEqual([
      { type: "reasoning.text", text: "r1" },
    ]);
    const wireToolCalls = compatBody.messages?.[1]?.tool_calls as Array<
      Record<string, unknown>
    >;
    expect(wireToolCalls?.[0]?.extra_content).toEqual({
      google: { thought_signature: "sig_g" },
    });

    const respBodies: Record<string, unknown>[] = [];
    const resp = new ResponsesProvider({
      baseUrl: "https://api.openai.com/v1",
      token: async () => ({ access: "tok" }),
      fetch: async (_url, init) => {
        respBodies.push(JSON.parse(String(init.body)));
        return new Response(
          'data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    for await (const _ev of resp.stream({
      model: "gpt-5.4",
      reasoningEffort: "high",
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
          content: "",
          toolCalls: [{ callId: "c1", name: "web_search", args: {} }],
          reasoning: {
            origin: { protocol: "responses", model: "gpt-5.4" },
            blocks: [
              {
                type: "responses_item",
                item: {
                  type: "reasoning",
                  id: "rs_1",
                  encrypted_content: "enc_blob",
                },
              },
            ],
          },
        },
        { role: "tool", callId: "c1", content: "res" },
      ],
    })) {
      // drain
    }
    const respBody = respBodies[0] as {
      include?: unknown;
      tool_choice?: unknown;
      input?: Array<Record<string, unknown>>;
    };
    expect(respBody.include).toEqual(["reasoning.encrypted_content"]);
    expect(respBody.tool_choice).toBe("none");
    expect(respBody.input?.[1]).toEqual({
      type: "reasoning",
      id: "rs_1",
      encrypted_content: "enc_blob",
    });
  });

  test("preserves Gemini extra_content (thought_signature) on Turn 2 of the same primary model even without reasoning_content", async () => {
    const h = createApiHarness([
      [
        {
          type: "tool_call",
          callId: "c_gem_1",
          name: "demo_read",
          args: { q: "sig" },
          extraContent: { google: { thought_signature: "sig_gem_ok" } },
        },
        { type: "done", reason: "tool_calls" },
      ],
      reply({ text: "Gemini Turn 2 ok." }),
    ]);

    const sent = await h.loop.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "Run Gemini read",
    });
    const run = await sent.done;
    expect(run.status).toBe("succeeded");
    const secondReq = h.llm.requests[1];
    const asst = secondReq?.messages.find(
      (m) => m.role === "assistant" && (m.toolCalls?.length ?? 0) > 0,
    );
    expect(asst?.role).toBe("assistant");
    if (asst?.role === "assistant") {
      expect(asst.toolCalls?.[0]?.extraContent).toEqual({
        google: { thought_signature: "sig_gem_ok" },
      });
    }
  });

  test("OpenAiCompatibleProvider merges streamed reasoning_details chunks and classifies provider overflow messages", async () => {
    const encoder = new TextEncoder();
    const sseBody =
      [
        'data: {"choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.text","index":0,"text":"step "}]}}]}',
        'data: {"choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.text","index":0,"text":"one","signature":"sig_final"}]}}]}',
        'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}',
        "data: [DONE]",
      ].join("\n\n") + "\n\n";
    const provider = new OpenAiCompatibleProvider({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test",
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode(sseBody));
              c.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    const blocks: unknown[] = [];
    for await (const ev of provider.stream({
      model: "anthropic/claude-sonnet-5",
      messages: [{ role: "user", content: "hi" }],
    })) {
      if (ev.type === "reasoning_block") blocks.push(ev.block);
    }
    expect(blocks).toEqual([
      {
        type: "reasoning_details",
        items: [
          {
            type: "reasoning.text",
            index: 0,
            text: "step one",
            signature: "sig_final",
          },
        ],
      },
    ]);

    const overflowProvider = new OpenAiCompatibleProvider({
      baseUrl: "https://nano-gpt.com/api/v1",
      apiKey: "sk-ng-test",
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              message: "This model's maximum context length is 128000 tokens.",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    });
    const errs: string[] = [];
    for await (const ev of overflowProvider.stream({
      model: "deepseek/deepseek-v4",
      messages: [{ role: "user", content: "hi" }],
    })) {
      if (ev.type === "error") errs.push(ev.message);
    }
    expect(errs[0]).toContain("context_length_exceeded");
  });

  test("ResponsesProvider skips unencrypted rs_* reasoning items when replaying under store: false", async () => {
    let captured: Record<string, unknown> | undefined;
    const provider = new ResponsesProvider({
      baseUrl: "https://api.openai.com/v1",
      token: async () => ({ access: "tok" }),
      fetch: async (_url, init) => {
        captured = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    for await (const _ev of provider.stream({
      model: "gpt-5",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "ok",
          reasoning: {
            origin: { protocol: "responses", model: "gpt-5" },
            blocks: [
              {
                type: "responses_item",
                item: { type: "reasoning", id: "rs_unencrypted" },
              },
              {
                type: "responses_item",
                item: {
                  type: "reasoning",
                  id: "rs_encrypted",
                  encrypted_content: "enc_blob_123",
                },
              },
            ],
          },
        },
        { role: "user", content: "next" },
      ],
    })) {
      // drain
    }
    expect(captured?.include).toEqual(["reasoning.encrypted_content"]);
    const input = (captured?.input ?? []) as Array<Record<string, unknown>>;
    expect(input.some((i) => i.id === "rs_unencrypted")).toBe(false);
    expect(input.some((i) => i.id === "rs_encrypted")).toBe(true);
  });
});

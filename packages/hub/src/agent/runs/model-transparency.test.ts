import { describe, expect, test } from "bun:test";
import { newId } from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../../testing/storage/testing.ts";
import { silentLogger } from "../../log.ts";
import type { LlmEvent, LlmProvider } from "../../providers/index.ts";
import { createEventStream } from "../../stream/index.ts";
import { createAgentLoop } from "../loop.ts";

function makeStreamingProvider(events: readonly LlmEvent[]): LlmProvider {
  return {
    async *stream() {
      for (const ev of events) yield ev;
    },
  };
}

function emptyDevices() {
  return {
    handles: [],
    online: [],
    prompt: () => "",
    resolve: () => {
      throw new Error("no devices");
    },
  };
}

const noopRouter = {
  call: async (req: {
    callId?: ReturnType<typeof newId>;
    deviceId?: ReturnType<typeof newId>;
  }) => ({
    callId: (req.callId ?? newId("toolCall")) as ReturnType<
      typeof newId<"toolCall">
    >,
    deviceId: (req.deviceId ?? newId("device")) as ReturnType<
      typeof newId<"device">
    >,
    status: "ok" as const,
    output: "",
    truncated: false,
    durationMs: 0,
  }),
};

describe("API-brain upstream model transparency end-to-end", () => {
  test("resolves openrouter/auto cleanly without false mismatch and records run_telemetry", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });
    const llm = makeStreamingProvider([
      { type: "text", text: "Routed answer" },
      {
        type: "usage",
        inputTokens: 40,
        outputTokens: 12,
        resolvedModel: "anthropic/claude-sonnet-5-6",
      },
      {
        type: "done",
        reason: "stop",
        resolvedModel: "anthropic/claude-sonnet-5-6",
      },
    ]);

    const loop = createAgentLoop({
      storage,
      stream,
      logger: silentLogger,
      router: noopRouter,
      devices: emptyDevices,
      tools: [],
      authorize: async () => ({ decision: "allow" }),
      provider: () => ({
        llm,
        model: "openrouter/auto",
        providerId: alice.provider.id,
        reasoningEffort: "high",
      }),
    });

    const { runId, done } = await loop.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "hello",
    });
    const finalRun = await done;

    expect(finalRun.status).toBe("succeeded");
    expect(finalRun.brain).toEqual({
      kind: "api",
      providerId: alice.provider.id,
      model: "openrouter/auto",
      reasoning: "high",
    });
    expect(finalRun.resolvedModel).toBe("anthropic/claude-sonnet-5-6");
    expect(finalRun.modelMismatch).toBeUndefined();

    const steps = storage.traceSteps.listForRun(alice.user.id, runId);
    expect(
      steps.some(
        (s) => s.kind === "note" && s.text.includes("Upstream model mismatch"),
      ),
    ).toBe(false);

    const tele = storage.db
      .query<
        {
          brain_id: string | null;
          requested_model: string | null;
          resolved_model: string | null;
          model_mismatch: number | null;
        },
        [string]
      >(
        "SELECT brain_id, requested_model, resolved_model, model_mismatch FROM run_telemetry WHERE run_id = ?",
      )
      .get(runId);
    expect(tele).toEqual({
      brain_id: `api:${alice.provider.id}`,
      requested_model: "openrouter/auto",
      resolved_model: "anthropic/claude-sonnet-5-6",
      model_mismatch: 0,
    });
    await loop.close();
  });

  test("flags unexpected upstream substitution (claude-opus-5-6 -> claude-haiku-5-5) with trace warning and modelMismatch=true", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });
    const llm = makeStreamingProvider([
      { type: "text", text: "Downgraded answer" },
      {
        type: "usage",
        inputTokens: 30,
        outputTokens: 8,
        resolvedModel: "claude-haiku-5-5",
      },
      { type: "done", reason: "stop", resolvedModel: "claude-haiku-5-5" },
    ]);

    const loop = createAgentLoop({
      storage,
      stream,
      logger: silentLogger,
      router: noopRouter,
      devices: emptyDevices,
      tools: [],
      authorize: async () => ({ decision: "allow" }),
      provider: () => ({
        llm,
        model: "claude-opus-5-6",
        providerId: alice.provider.id,
      }),
    });

    const { runId, done } = await loop.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "hello",
    });
    const finalRun = await done;

    expect(finalRun.status).toBe("succeeded");
    expect(finalRun.resolvedModel).toBe("claude-haiku-5-5");
    expect(finalRun.modelMismatch).toBe(true);

    const steps = storage.traceSteps.listForRun(alice.user.id, runId);
    expect(
      steps.some(
        (s) =>
          s.kind === "note" &&
          s.level === "warn" &&
          s.text.includes("Upstream model mismatch") &&
          s.text.includes("claude-opus-5-6") &&
          s.text.includes("claude-haiku-5-5"),
      ),
    ).toBe(true);

    const tele = storage.db
      .query<{ model_mismatch: number | null }, [string]>(
        "SELECT model_mismatch FROM run_telemetry WHERE run_id = ?",
      )
      .get(runId);
    expect(tele?.model_mismatch).toBe(1);
    await loop.close();
  });
});

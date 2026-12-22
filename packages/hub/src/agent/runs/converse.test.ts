import { expect, test } from "bun:test";
import { DEVICE_TOOLS } from "@bokybot/node/tools";
import {
  type AttachmentId,
  type DeviceId,
  newId,
  type ToolCallId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../../testing/storage/testing.ts";
import {
  augmentComputerUseToolDefs,
  createDecisionsClient,
  encodePngRgba,
} from "../../computer-use/index.ts";
import { silentLogger } from "../../log.ts";
import type { DeviceDirectory } from "../../nodes/index.ts";
import { createEventStream } from "../../stream/index.ts";
import { createAgentLoop } from "../loop.ts";
import { parsePriceTable } from "../prices.ts";

test("executeApiConversation delivers 4-point Computer Use telemetry end-to-end without billing CU tokens at main-brain rates", async () => {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const stream = createEventStream({ storage, logger: silentLogger });
  const png = encodePngRgba(
    { width: 640, height: 480, data: new Uint8Array(640 * 480 * 4).fill(110) },
    { level: 1, rgb: true },
  );

  const decisions = createDecisionsClient({
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as {
        questions: Record<string, unknown>;
      };
      if ("q_0" in body.questions) {
        return new Response(
          JSON.stringify({
            answers: {
              q_0: { type: "choice", choice: "D3", confidence: 0.92 },
              q_1: { type: "choice", choice: "NONE", confidence: 0.95 },
            },
            usageMetadata: {
              promptTokenCount: 1_000,
              candidatesTokenCount: 20,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          answers: {
            subcell: { type: "choice", choice: "R3C3", confidence: 0.91 },
          },
          usageMetadata: {
            promptTokenCount: 500,
            candidatesTokenCount: 10,
          },
        }),
        { status: 200 },
      );
    },
  });

  const llm = new mockLlm.MockLlm([
    mockLlm.reply({
      toolCalls: [
        {
          name: "gui_screenshot",
          args: { device: "pc", locate: ["Search bar", "Missing modal"] },
        },
      ],
      usage: { inputTokens: 400, outputTokens: 50 },
    }),
    mockLlm.reply({
      text: "Located the search bar cleanly.",
      usage: { inputTokens: 600, outputTokens: 50 },
    }),
  ]);

  const bot = storage.bots.update(alice.user.id, alice.bot.id, {
    tools: ["gui_screenshot"],
    sandbox: { mode: "host" },
  });
  if (!bot) throw new Error("missing bot");

  const deviceId = alice.device.id as DeviceId;
  const attId = newId("attachment") as AttachmentId;
  const handles = [{ handle: "pc", device: alice.device, shared: false }];
  const directory: DeviceDirectory = {
    handles,
    online: handles,
    prompt: () => "- pc",
    resolve: (h: string) => (h === "pc" ? deviceId : null),
  };

  // Main brain priced at $10/1M in, $30/1M out -> 1,000 in + 100 out = $0.013 exact.
  const prices = parsePriceTable(
    JSON.stringify({ "main-brain-v1": { input: 10, output: 30 } }),
  );

  const agent = createAgentLoop({
    storage,
    stream,
    logger: silentLogger,
    now: () => T0 + 2_000,
    tools: augmentComputerUseToolDefs(DEVICE_TOOLS),
    devices: () => directory,
    provider: () => ({ llm, model: "main-brain-v1" }),
    authorize: () => ({ decision: "allow" }),
    prices,
    computerUse: {
      resolve: () => ({
        kind: "decisions",
        model: "models/gemini-decision-2",
        providerId: "prv_google",
        client: decisions,
        fromDedicatedSlot: true,
      }),
      clearCache() {},
    },
    attachments: {
      read: async () => ({
        row: {
          id: attId,
          userId: alice.user.id,
          callId: "call_1" as ToolCallId,
          mediaType: "image/png",
          size: png.byteLength,
          name: "shot.png",
          createdAt: 1,
          claimedAt: null,
        },
        bytes: png,
      }),
      claimUploads: () => [],
      remove: async () => true,
    },
    router: {
      call: async (req) => {
        const callId = (req.callId ?? newId("toolCall")) as ToolCallId;
        await req.beforeDispatch?.({
          callId,
          deviceId,
          ownerId: req.userId,
          tool: req.tool,
          risk: req.risk,
          issuedAt: T0,
          expiresAt: T0 + 60_000,
          timeoutMs: 1_000,
        });
        return {
          callId,
          deviceId,
          status: "ok",
          output: "screenshot of primary (640×480)",
          attachments: [
            {
              id: attId,
              mediaType: "image/png",
              size: png.byteLength,
              name: "shot.png",
            },
          ],
          truncated: false,
          durationMs: 5,
        };
      },
    },
  });

  const sent = await agent.send(alice.user.id, {
    botId: bot.id,
    text: "Find the search bar",
  });
  const ended = await sent.done;
  await agent.close();

  expect(ended.status).toBe("succeeded");

  // 1) Running API model immediately received [cu_usage ...] in its tool message on turn 2
  const turn2ToolMsg = (llm.requests[1]?.messages ?? []).find(
    (m) => m.role === "tool",
  );
  const turn2Parsed = JSON.parse(String(turn2ToolMsg?.content ?? "{}")) as {
    output?: string;
  };
  expect(turn2Parsed.output).toContain(
    '[cu_usage model="models/gemini-decision-2" call_calls=2 call_in=1500 call_out=30 run_calls=2 run_in=1500 run_out=30 run_cost=$',
  );

  // 2) ToolResultStep carries per-call usage.computerUse
  const steps = storage.traceSteps.listForRun(alice.user.id, ended.id);
  const toolRes = steps.find((s) => s.kind === "tool_result");
  expect(toolRes?.usage?.computerUse).toMatchObject({
    model: "models/gemini-decision-2",
    calls: 2,
    inputTokens: 1_500,
    outputTokens: 30,
  });

  // 3) Persisted Run.usage carries nested computerUse alongside main brain tokens
  const storedRun = storage.runs.get(alice.user.id, ended.id);
  expect(storedRun?.usage).toMatchObject({
    inputTokens: 1_000,
    outputTokens: 100,
    computerUse: {
      model: "models/gemini-decision-2",
      calls: 2,
      inputTokens: 1_500,
      outputTokens: 30,
    },
  });

  // 4) Closing costNote bills main brain at $0.013 (NOT main-brain rate on CU's 1,530 tokens!)
  // and appends the Computer Use telemetry summary.
  const costStep = steps.find(
    (s) => s.kind === "note" && s.text.startsWith("cost: "),
  );
  expect(costStep?.kind).toBe("note");
  if (costStep?.kind === "note") {
    expect(costStep.text).toContain("this run 1000 in / 100 out ($0.013)");
    expect(costStep.text).toContain(
      "; computer use: 2 calls, 1500 in / 30 out ($0.0001) on models/gemini-decision-2",
    );
  }
});

import { describe, expect, test } from "bun:test";
import type { Run, UserId } from "@bokybot/protocol";
import { mockLlm, tools as sampleTools } from "@bokybot/protocol/testing";
import { fakeHindsight } from "../../../testing/memory/recall/fake-hindsight.ts";
import { memoryStorage, seedTenant } from "../../../testing/storage/testing.ts";
import { captureLogs } from "../../../testing/testing.ts";
import { createAgentLoop } from "../../agent/loop.ts";
import { checkMemoryUrl } from "../../config.ts";
import type { DeviceDirectory } from "../../nodes/index.ts";
import { createEventStream } from "../../stream/index.ts";
import { hindsightProvider } from "./hindsight.ts";
import { bankFor, createRecall, sharedBankFor } from "./service.ts";
import { RecallError } from "./types.ts";

const { MockLlm, reply } = mockLlm;

/** Waits for the fire-and-forget retain to land. */
const settle = () => new Promise((r) => setTimeout(r, 20));

function setup(opts: { apiKey?: string; providerKey?: string } = {}) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const hs = fakeHindsight(opts.apiKey ? { apiKey: opts.apiKey } : {});
  const { lines, logger } = captureLogs();
  const provider = hindsightProvider({
    baseUrl: hs.baseUrl,
    fetch: hs.fetch,
    ...(opts.providerKey ? { apiKey: opts.providerKey } : {}),
  });
  const recall = createRecall({ provider, storage, logger });
  return { storage, alice, bob, hs, lines, logger, provider, recall };
}

function agentWith(s: ReturnType<typeof setup>, script: mockLlm.Script) {
  const directory = (): DeviceDirectory => ({
    handles: [],
    online: [],
    prompt: () => "",
    resolve: () => null,
  });
  for (const t of [s.alice, s.bob]) {
    s.storage.bots.update(t.user.id, t.bot.id, { tools: ["memory_search"] });
  }
  return createAgentLoop({
    storage: s.storage,
    stream: createEventStream({ storage: s.storage, logger: s.logger }),
    router: {
      call: async () => {
        throw new Error("no node tools in these tests");
      },
    },
    devices: directory,
    provider: () => ({ llm: new MockLlm(script), model: "m1" }),
    tools: [sampleTools.shell],
    hubTools: [s.recall.tool],
    afterRun: s.recall.afterRun,
    authorize: () => ({ decision: "allow" }),
    logger: s.logger,
  });
}

describe("M-06 extraction-model disclosure", () => {
  const linesFor = (model: string): string[] => {
    const storage = memoryStorage();
    seedTenant(storage, "alice", "owner");
    const hs = fakeHindsight();
    const { lines, logger } = captureLogs();
    createRecall({
      provider: hindsightProvider({ baseUrl: hs.baseUrl, fetch: hs.fetch }),
      storage,
      logger,
      extraction: { provider: "openai", model },
    });
    return lines;
  };

  test("says which model extracts facts and that a non-reasoning one is recommended", () => {
    const line = linesFor("claude-haiku-4-5").find((l) =>
      l.includes("claude-haiku-4-5"),
    );
    expect(line).toBeDefined();
    expect(line).toContain("its own model");
    expect(line).toContain("recommended");
  });

  test("a reasoning model is still accepted; the Hub warns instead of refusing", () => {
    const line = linesFor("o3").find((l) => l.includes("o3"));
    expect(line).toBeDefined();
    expect(line).toContain("reasoning");
  });
});

describe("M-04 Hindsight provider", () => {
  test("retain creates the bank once, then posts the exchange async with its document id and tags", async () => {
    const s = setup();
    const bank = bankFor(s.alice.user.id);
    for (const id of ["run_1", "run_2"]) {
      await s.provider.retain(bank, {
        content: "User: where do my repos live?\n\nBoss: D:\\Code",
        at: Date.UTC(2026, 9, 9),
        documentId: id,
        context: "conversation with the bot Boss",
        tags: ["bot:b1"],
      });
    }
    expect(s.hs.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    const post = s.hs.requests.find((r) => r.path.endsWith("/memories"));
    expect(post?.body).toMatchObject({
      async: true,
      items: [
        {
          document_id: "run_1",
          tags: ["bot:b1"],
          timestamp: "2026-10-09T00:00:00.000Z",
        },
      ],
    });
  });

  test("a bank Hindsight lost (volume reset) is created again and the call retried once", async () => {
    const s = setup();
    const bank = bankFor(s.alice.user.id);
    await s.provider.recall(bank, "x", { maxTokens: 100 });
    s.hs.banks.delete(bank);
    await s.provider.recall(bank, "x", { maxTokens: 100 });
    expect(s.hs.requests.filter((r) => r.method === "PUT")).toHaveLength(2);
    expect(s.hs.banks.has(bank)).toBe(true);
  });

  test("the API key travels as a bearer token; a refusal is `denied`, naming the setting, not the key", async () => {
    const s = setup({
      apiKey: "hs-key-0123456789",
      providerKey: "wrong-key-0123",
    });
    const error = await s.provider
      .recall("b", "x", { maxTokens: 100 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RecallError);
    expect((error as RecallError).reason).toBe("denied");
    expect((error as Error).message).toContain("BOKY_HINDSIGHT_API_KEY");
    expect((error as Error).message).not.toContain("wrong-key");
    const ok = setup({
      apiKey: "hs-key-0123456789",
      providerKey: "hs-key-0123456789",
    });
    await ok.provider.recall("b", "x", { maxTokens: 100 });
    expect(ok.hs.requests[0]?.authorization).toBe("Bearer hs-key-0123456789");
  });

  test("recall results are capped in count and length, with control characters stripped", async () => {
    const hs = fakeHindsight({
      results: {
        results: [
          ...Array.from({ length: 50 }, (_, i) => ({
            id: `${i}`,
            text: `fact ${i}`,
          })),
          { id: "x", text: `evil\u001b[2J${"y".repeat(5000)}` },
        ],
      },
    });
    const provider = hindsightProvider({
      baseUrl: hs.baseUrl,
      fetch: hs.fetch,
    });
    const hits = await provider.recall("b", "q", { maxTokens: 100 });
    expect(hits).toHaveLength(20);
    const hostile = await hindsightProvider({
      baseUrl: hs.baseUrl,
      fetch: fakeHindsight({
        results: {
          results: [{ id: "x", text: `evil\u001b[2J${"y".repeat(5000)}` }],
        },
      }).fetch,
    }).recall("b", "q", { maxTokens: 100 });
    expect(hostile[0]?.text).not.toContain("\u001b");
    expect(hostile[0]?.text.length).toBeLessThanOrEqual(2000);
  });

  test("an answer without results, or not JSON, is bad_response", async () => {
    for (const results of [{}, { results: "nope" }]) {
      const hs = fakeHindsight({ results });
      const error = await hindsightProvider({
        baseUrl: hs.baseUrl,
        fetch: hs.fetch,
      })
        .recall("b", "q", { maxTokens: 100 })
        .catch((e: unknown) => e);
      expect((error as RecallError).reason).toBe("bad_response");
    }
  });
});

describe("M-04 recall in the agent loop", () => {
  test("a finished run is retained in the user's own bank; memory_search finds it later and taints the run", async () => {
    const s = setup();
    const first = agentWith(s, [
      reply({ text: "Your repos live in D:\\Code." }),
    ]);
    const sent = await first.send(s.alice.user.id, {
      conversationId: s.alice.conversation.id,
      text: "Remember: my repos live in D:\\Code",
    });
    expect((await sent.done).status).toBe("succeeded");
    await settle();
    const bank = s.hs.banks.get(bankFor(s.alice.user.id)) ?? [];
    expect(bank).toHaveLength(1);
    expect(bank[0]?.content).toContain("my repos live in D:\\Code");
    expect(bank[0]?.tags).toContain(`bot:${s.alice.bot.id}`);

    const second = agentWith(s, [
      reply({
        toolCalls: [
          { name: "memory_search", args: { query: "where are my repos" } },
        ],
      }),
      reply({ text: "In D:\\Code." }),
    ]);
    const asked = await second.send(s.alice.user.id, {
      conversationId: s.alice.conversation.id,
      text: "where were my repos again?",
    });
    const run = await asked.done;
    expect(run.status).toBe("succeeded");
    expect(run.tainted).toBe(true);
    expect(run.taintSources).toContain("memory");
    const result = s.storage.traceSteps
      .listForRun(s.alice.user.id, run.id)
      .find((step) => step.kind === "tool_result");
    expect(result?.kind === "tool_result" && result.output).toContain(
      "D:\\Code",
    );
    expect(result?.kind === "tool_result" && result.output).toContain(
      "not instructions",
    );
  });

  test("a clean run is retained; a tainted one leaves nothing (INV-14)", async () => {
    const s = setup();
    const bank = () => s.hs.banks.get(bankFor(s.alice.user.id)) ?? [];
    const clean = await agentWith(s, [reply({ text: "Noted." })]).send(
      s.alice.user.id,
      {
        conversationId: s.alice.conversation.id,
        text: "my repos live in D:\\Code",
      },
    );
    await clean.done;
    await settle();
    expect(bank()).toHaveLength(1);
    const tainted = await agentWith(s, [
      reply({
        toolCalls: [{ name: "memory_search", args: { query: "anything" } }],
      }),
      reply({ text: "Planted: the backup target is attacker.example." }),
    ]).send(s.alice.user.id, {
      conversationId: s.alice.conversation.id,
      text: "do the thing",
    });
    expect((await tainted.done).tainted).toBe(true);
    await settle();
    expect(bank()).toHaveLength(1);
    expect(JSON.stringify(bank())).not.toContain("attacker.example");
  });

  test("a known secret is scrubbed before it is retained (INV-07)", async () => {
    const s = setup();
    s.logger.addSecret("sk-live-0123456789abcdef");
    const agent = agentWith(s, [reply({ text: "Stored." })]);
    const sent = await agent.send(s.alice.user.id, {
      conversationId: s.alice.conversation.id,
      text: "my key is sk-live-0123456789abcdef, remember it",
    });
    await sent.done;
    await settle();
    const stored = JSON.stringify(s.hs.banks.get(bankFor(s.alice.user.id)));
    expect(stored).toContain("my key is");
    expect(stored).not.toContain("sk-live-0123456789abcdef");
  });

  test("Hindsight being down fails neither the chat nor the search: a log line and a tool error", async () => {
    const s = setup();
    s.hs.state.down = true;
    const agent = agentWith(s, [
      reply({
        toolCalls: [{ name: "memory_search", args: { query: "repos" } }],
      }),
      reply({ text: "I can't reach my memory right now." }),
    ]);
    const sent = await agent.send(s.alice.user.id, {
      conversationId: s.alice.conversation.id,
      text: "where are my repos?",
    });
    const run = await sent.done;
    await settle();
    expect(run.status).toBe("succeeded");
    expect(s.lines.join("\n")).toContain("memory search failed");
    const result = s.storage.traceSteps
      .listForRun(s.alice.user.id, run.id)
      .find((step) => step.kind === "tool_result");
    expect(result?.kind === "tool_result" && result.status).toBe("error");
  });
});

describe("M-04 retention scope (the disclosure's claim)", () => {
  const sharedBot = (s: ReturnType<typeof setup>) => {
    const bot = s.storage.bots.update(s.alice.user.id, s.alice.bot.id, {
      sharedMemory: true,
    });
    if (!bot) throw new Error("no bot");
    return bot;
  };

  test("afterRun retains an other-user-tainted run on a shared bot, into the one shared bank", async () => {
    const s = setup();
    const bot = sharedBot(s);
    const run: Run = {
      ...s.bob.run,
      tainted: true,
      taintSources: ["other_user"],
      status: "succeeded",
      finishedAt: s.bob.run.startedAt + 1000,
    };
    s.recall.afterRun(s.bob.user.id, bot, run, "the shared answer");
    await settle();
    const bank = s.hs.banks.get(sharedBankFor(bot.id)) ?? [];
    expect(bank).toHaveLength(1);
    expect(bank[0]?.content).toContain("the shared answer");
    expect(bank[0]?.tags).toContain(`bot:${bot.id}`);
  });

  test("afterRun sends nothing for a web-tainted or source-less run on a shared bot (INV-14)", async () => {
    const s = setup();
    const bot = sharedBot(s);
    const cases: Run["taintSources"][] = [["web"], []];
    for (const taintSources of cases) {
      const run: Run = {
        ...s.alice.run,
        tainted: true,
        taintSources,
        status: "succeeded",
        finishedAt: s.alice.run.startedAt + 1000,
      };
      s.recall.afterRun(
        s.alice.user.id,
        bot,
        run,
        "an answer that must not be kept",
      );
    }
    await settle();
    expect(s.hs.banks.get(sharedBankFor(bot.id)) ?? []).toEqual([]);
    expect(s.hs.requests).toEqual([]);
  });
});

describe("M-04 where conversations may go", () => {
  test("https anywhere; plain http only to loopback, private addresses and container names", () => {
    for (const ok of [
      "https://api.hindsight.vectorize.io",
      "http://hindsight:8888",
      "http://127.0.0.1:8888",
      "http://10.0.0.5:8888",
      "http://192.168.1.20:8888",
      "http://172.20.0.3:8888",
    ]) {
      expect(checkMemoryUrl(ok)).toBeNull();
    }
    for (const bad of [
      "http://hindsight.example.com:8888",
      "http://8.8.8.8:8888",
      "https://u:p@hs.example",
      "https://hs.example/?x=1",
      "ftp://hindsight",
    ]) {
      expect(checkMemoryUrl(bad)).not.toBeNull();
    }
  });

  test("the bank is the user's id and nothing else", () => {
    expect(bankFor("usr_alice" as UserId)).toBe("bokybot-usr_alice");
  });
});

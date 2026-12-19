import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { newId, type Run } from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../../testing/storage/testing.ts";
import { captureLogs } from "../../../testing/testing.ts";
import { recallProvider } from "./select.ts";
import { bankFor, createRecall } from "./service.ts";
import { sqliteProvider } from "./sqlite.ts";

const settle = () => new Promise((r) => setTimeout(r, 20));

function provider() {
  return sqliteProvider({ db: new Database(":memory:") });
}

describe("M-05 local SQLite provider", () => {
  test("a retained exchange is recalled by keyword, and an unrelated query finds nothing", async () => {
    const p = provider();
    await p.retain("bokybot-u1", {
      content: "User: where do my repos live?\n\nBoss: D:\\Code",
      at: Date.UTC(2026, 9, 9),
      documentId: "run_1",
      context: "conversation with the bot Boss",
      tags: ["bot:b1"],
    });
    await p.retain("bokybot-u1", {
      content: "User: what is my backup target?\n\nBoss: nas.local",
      at: Date.UTC(2026, 9, 10),
      documentId: "run_2",
      context: "conversation with the bot Boss",
      tags: [],
    });
    const hits = await p.recall("bokybot-u1", "where repos", {
      maxTokens: 100,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.text).toContain("D:\\Code");
    expect(hits[0]?.when).toBe("2026-10-09");
    expect(
      await p.recall("bokybot-u1", "unrelated words", { maxTokens: 100 }),
    ).toEqual([]);
  });

  test("retaining the same document twice replaces it, so a retried run doesn't duplicate", async () => {
    const p = provider();
    await p.retain("b", {
      content: "prompt one",
      at: 1,
      documentId: "run_1",
      context: "",
      tags: [],
    });
    await p.retain("b", {
      content: "prompt two",
      at: 2,
      documentId: "run_1",
      context: "",
      tags: ["bot:b1"],
    });
    const hits = await p.recall("b", "prompt", { maxTokens: 100 });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.text).toBe("prompt two");
  });

  test("another bank never answers: the bank is the only scope (INV-04)", async () => {
    const p = provider();
    await p.retain("bokybot-alice", {
      content: "User: the safe word is cobalt",
      at: 1,
      documentId: "r",
      context: "",
      tags: [],
    });
    expect(await p.recall("bokybot-bob", "cobalt", { maxTokens: 100 })).toEqual(
      [],
    );
    expect(
      await p.recall("bokybot-alice", "cobalt", { maxTokens: 100 }),
    ).toHaveLength(1);
  });

  test("results are capped in count and length, with control characters stripped", async () => {
    const p = provider();
    for (let i = 0; i < 50; i++) {
      await p.retain("b", {
        content: `fact ${i} keyword`,
        at: i,
        documentId: `d${i}`,
        context: "",
        tags: [],
      });
    }
    await p.retain("b", {
      content: `evil\u001b[2J${"y".repeat(5000)}`,
      at: 999,
      documentId: "hostile",
      context: "",
      tags: [],
    });
    const hits = await p.recall("b", "keyword", { maxTokens: 100_000 });
    expect(hits).toHaveLength(20);
    const hostile = await p.recall("b", "evil", { maxTokens: 100_000 });
    expect(hostile[0]?.text).not.toContain("\u001b");
    expect(hostile[0]?.text.length).toBeLessThanOrEqual(2000);
  });

  test("the token budget bounds the total recalled text", async () => {
    const p = provider();
    for (let i = 0; i < 10; i++) {
      await p.retain("b", {
        content: `keyword ${"x".repeat(1500)}`,
        at: i,
        documentId: `d${i}`,
        context: "",
        tags: [],
      });
    }
    const hits = await p.recall("b", "keyword", { maxTokens: 100 });
    // 100 tokens is ~400 chars; one 1500-char hit is still returned, then the budget stops it.
    expect(hits).toHaveLength(1);
  });
});

describe("M-05 recall rules hold with the local provider", () => {
  test("afterRun keeps a clean run's exchange and drops a tainted one (INV-14)", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const { logger } = captureLogs();
    const provider = sqliteProvider({ db: storage.db });
    const recall = createRecall({ provider, storage, logger });
    // The source taints whatever run calls it, whichever provider is behind it (INV-10).
    expect(recall.tool.source).toBe("memory");

    const clean: Run = {
      ...alice.run,
      status: "succeeded",
      finishedAt: alice.run.startedAt + 1000,
    };
    recall.afterRun(alice.user.id, alice.bot, clean, "the answer");
    await settle();
    const found = await provider.recall(bankFor(alice.user.id), "hello alice", {
      maxTokens: 100,
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.text).toContain("the answer");

    const tainted: Run = {
      ...clean,
      id: newId("run"),
      tainted: true,
      taintSources: ["web"],
    };
    recall.afterRun(alice.user.id, alice.bot, tainted, "must not be kept");
    await settle();
    expect(
      await provider.recall(bankFor(alice.user.id), "must not be kept", {
        maxTokens: 100,
      }),
    ).toEqual([]);
  });

  test("the factory builds the configured provider", () => {
    const db = new Database(":memory:");
    expect(recallProvider({ provider: "sqlite" }, db).name).toBe("sqlite");
    expect(
      recallProvider(
        {
          provider: "hindsight",
          url: "http://hindsight:8888",
          llmProvider: "openai",
          llmModel: "gpt-5-mini",
        },
        db,
      ).name,
    ).toBe("hindsight");
  });
});

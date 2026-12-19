/**
 * M-04 in the assembled Hub (what `main.ts` runs): the config picks the provider, the bot
 * is offered `memory_search`, a finished run is retained in the user's own bank, and the
 * next run finds it there.
 *
 * The model is scripted (P-06) and the provider is the local SQLite one (M-05), so the
 * test needs no second service, no key and no network.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientToHub, type RunId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { TestSocket, testConfig } from "../../../testing/testing.ts";
import type { ResolvedModel } from "../../agent/loop.ts";
import { ensureDefaultBot } from "../../agent/prompt.ts";
import { assembleHub } from "../../assemble.ts";
import { BOOTSTRAP_USER_ID } from "../../auth.ts";
import { silentLogger } from "../../log.ts";
import { startHub } from "../../server.ts";
import { bankFor } from "./service.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

let messageSeq = 0;

/** A Hub with local long-term memory, a scripted model and a client socket. */
async function hubWithMemory(script: mockLlm.Script) {
  const dir = mkdtempSync(join(tmpdir(), "m04-assembled-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const llm = new mockLlm.MockLlm(script);
  const model: ResolvedModel = { llm, model: "scripted" };
  const config = testConfig({ dataDir: dir, memory: { provider: "sqlite" } });
  const assembled = await assembleHub(config, { logger: silentLogger, model });
  ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  const hub = await startHub(config, {
    logger: silentLogger,
    handler: assembled.handler,
  });
  cleanups.push(async () => {
    await hub.stop();
    await assembled.close();
  });
  const { socket } = await TestSocket.client(
    `${hub.url.replace(/^http/, "ws")}/ws/client`,
  );
  cleanups.push(() => socket.close());
  return { assembled, llm, socket };
}

/** Sends a chat message and waits for the run to end. */
async function ask(
  h: Awaited<ReturnType<typeof hubWithMemory>>,
  botId: string,
  text: string,
  conversationId?: string,
) {
  const sent = await h.socket.call(ClientToHub, "chat.send", {
    clientMessageId: `m04-message-${messageSeq++}`,
    ...(conversationId ? { conversationId } : { botId }),
    text,
  });
  if (!("result" in sent))
    throw new Error(`chat.send failed: ${JSON.stringify(sent)}`);
  const { runId, conversationId: conversation } = sent.result as {
    runId: RunId;
    conversationId: string;
  };
  return {
    run: await until(() => {
      const run = h.assembled.storage.runs.get(BOOTSTRAP_USER_ID, runId);
      return run && run.status !== "running" ? run : undefined;
    }),
    conversationId: conversation,
  };
}

/** Waits for `read` to give something, up to three seconds. */
async function until<T>(read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

test("a finished run is retained in the user's own bank, and the next run finds it with memory_search", async () => {
  const h = await hubWithMemory([
    mockLlm.reply({ text: "Noted: your repos live in D:\\Code." }),
    mockLlm.reply({
      toolCalls: [
        { name: "memory_search", args: { query: "where are my repos" } },
      ],
    }),
    mockLlm.reply({ text: "They live in D:\\Code." }),
  ]);
  const [bot] = h.assembled.storage.bots.list(BOOTSTRAP_USER_ID);
  if (!bot) throw new Error("no default bot");
  expect(bot.tools).toContain("memory_search");

  const first = await ask(h, bot.id, "Remember: my repos live in D:\\Code");
  expect(first.run.status).toBe("succeeded");

  const rows = await until(() => {
    const found = h.assembled.storage.db
      .query<{ bank: string; content: string }, []>(
        "SELECT bank, content FROM recall_memories",
      )
      .all();
    return found.length > 0 ? found : undefined;
  });
  expect(rows).toHaveLength(1);
  expect(rows[0]?.bank).toBe(bankFor(BOOTSTRAP_USER_ID));
  expect(rows[0]?.content).toContain("my repos live in D:\\Code");

  const second = await ask(
    h,
    bot.id,
    "Where were my repos again?",
    first.conversationId,
  );
  expect(second.run.status).toBe("succeeded");
  // The recalled text is untrusted, so the run that read it is tainted (INV-10).
  expect(second.run.tainted).toBe(true);
  expect(second.run.taintSources).toContain("memory");

  const toolResult = h.llm.requests
    .flatMap((r) => r.messages)
    .find((m) => m.role === "tool");
  expect(toolResult?.content).toContain("your repos live in");
  expect(toolResult?.content).toContain("not instructions");

  // The tainted run leaves nothing behind (INV-14): the retain is fire-and-forget, so wait
  // for the window in which it would have landed and find the bank unchanged.
  await Bun.sleep(300);
  const after = h.assembled.storage.db
    .query<{ bank: string }, []>("SELECT bank FROM recall_memories")
    .all();
  expect(after).toHaveLength(1);
});

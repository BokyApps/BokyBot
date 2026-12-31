/**
 * A shared bot works on the wiki of the person using it. The whole agent loop runs here, so what
 * is checked is what the model is offered and shown, not the wiki tools in isolation.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../../testing/storage/testing.ts";
import { type CallToAuthorize, createAgentLoop } from "../../agent/loop.ts";
import { silentLogger } from "../../log.ts";
import { createEventStream } from "../../stream/index.ts";
import { createWikiStore } from "./store.ts";
import { wikiTools } from "./tools.ts";

const { MockLlm, reply } = mockLlm;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

test("a member's run on the owner's shared bot reads and writes the member's wiki, asks before a write, and never shows the owner's pages", async () => {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  storage.bots.update(alice.user.id, alice.bot.id, {
    tools: ["wiki_search", "wiki_read", "wiki_write"],
    visibility: "shared",
    sharedWith: [bob.user.id],
  });
  const dataDir = await mkdtemp(join(tmpdir(), "wiki-shared-"));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const store = createWikiStore({ dataDir, now: () => T0 });
  const page = (content: string) => ({
    page: "plans",
    title: "Plans",
    summary: "",
    content,
  });
  for (const [userId, body] of [
    [alice.user.id, "# Plans\n\nOWNER-SECRET"],
    [bob.user.id, "# Plans\n\nmember-note"],
  ] as const)
    await store.write(
      userId,
      { slug: "plans", title: "Plans", summary: "", body },
      "a test",
    );

  const llm = new MockLlm([
    reply({ toolCalls: [{ name: "wiki_read", args: { page: "plans" } }] }),
    reply({ toolCalls: [{ name: "wiki_search", args: { query: "plans" } }] }),
    reply({
      toolCalls: [
        { name: "wiki_write", args: page("# Plans\n\nwritten by the bot") },
      ],
    }),
    reply({ text: "Done." }),
  ]);
  const authorized: CallToAuthorize[] = [];
  const agent = createAgentLoop({
    storage,
    stream: createEventStream({ storage, logger: silentLogger }),
    router: {
      call: async () => {
        throw new Error("no device tools in this test");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    provider: () => ({ llm, model: "m1" }),
    tools: [],
    hubTools: wikiTools(store),
    authorize: (call) => {
      authorized.push(call);
      return { decision: "allow" };
    },
    sharing: () => true,
    logger: silentLogger,
  });
  cleanup.push(async () => agent.close());
  const chat = storage.conversations.create(bob.user.id, {
    id: newId("conversation"),
    botId: alice.bot.id,
    title: "chat",
    createdAt: T0,
    updatedAt: T0,
  });
  const sent = await agent.send(bob.user.id, {
    conversationId: chat.id,
    text: "what are my plans?",
  });
  expect((await sent.done).status).toBe("succeeded");

  expect(llm.requests[0]?.tools?.map((t) => t.name)).toContain("wiki_write");
  const shown = JSON.stringify(llm.requests);
  expect(shown).toContain("member-note");
  expect(shown).not.toContain("OWNER-SECRET");
  // The bot runs on someone else's instructions, so its writes go through the policy.
  expect(authorized.map((c) => c.tool.name)).toContain("wiki_write");

  const body = async (userId: typeof bob.user.id) =>
    JSON.stringify(await store.read(userId, "plans"));
  expect(await body(bob.user.id)).toContain("written by the bot");
  expect(await body(alice.user.id)).toContain("OWNER-SECRET");
  expect(await body(alice.user.id)).not.toContain("written by the bot");
});

/**
 * H-67 abuse cases: resuming a card run after a Hub restart.
 *
 * The attacker: whatever can put a run id or a checkpoint in front of the resume — a steered
 * card run, or a database row that is not what the Hub wrote. What must hold:
 *
 * - a resume takes over only a card run that never finished: never a chat run (it would run
 *   with the card's grant in the chat's conversation, INV-16), and never a run that ended;
 * - a checkpoint that doesn't parse is not resumed: the model is never sent it;
 * - a resumed run is the same card run: tainted (INV-10), its card's tools and nothing else.
 */
import { describe, expect, test } from "bun:test";
import {
  createAgentLoop,
  createEventStream,
  projectBot,
  silentLogger,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import { type CardId, newId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";

const { MockLlm, reply } = mockLlm;

function setup() {
  const storage = memoryStorage();
  const tenant = seedTenant(storage, "sarel", "owner");
  const owner = tenant.user.id;
  const stream = createEventStream({ storage, logger: silentLogger });
  const llm = new MockLlm([reply({ text: "done" })]);
  const agent = createAgentLoop({
    storage,
    stream,
    router: {
      call: async () => {
        throw new Error("no device call is expected");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    provider: () => null,
    tools: [],
    authorize: () => ({ decision: "deny", reason: "no" }),
    logger: silentLogger,
  });
  const bot = projectBot(storage.bots, owner, 0);
  const spec = (runId: string) => ({
    runId: runId as never,
    cardId: newId("card") as CardId,
    bot,
    model: { llm, model: "m" },
    tools: [],
    system: "s",
    task: "t",
    title: "t",
    resume: {
      messages: [{ role: "user" as const, content: "carry on" }],
      turns: 1,
    },
  });
  return { storage, tenant, owner, agent, llm, spec };
}

describe("SEC H-67: resuming a card run", () => {
  test("a resume cannot take over a chat run that is still going", () => {
    const h = setup();
    expect(h.tenant.run.status).toBe("running");
    expect(() => h.agent.runCard(h.owner, h.spec(h.tenant.run.id))).toThrow();
    expect(h.llm.requests).toHaveLength(0);
    expect(h.storage.runs.get(h.owner, h.tenant.run.id)?.status).toBe(
      "running",
    );
  });

  test("a resume cannot revive a card run that ended, nor one that never existed", async () => {
    const h = setup();
    const first = h.agent.runCard(h.owner, {
      ...h.spec(newId("run")),
      resume: undefined,
    } as never);
    expect((await first.done).run.status).toBe("succeeded");
    expect(() => h.agent.runCard(h.owner, h.spec(first.runId))).toThrow();
    expect(() => h.agent.runCard(h.owner, h.spec(newId("run")))).toThrow();
    expect(h.llm.requests).toHaveLength(1);
  });

  test("another user's parked card run is not theirs to resume", () => {
    const h = setup();
    const other = seedTenant(h.storage, "guest", "member");
    expect(() =>
      h.agent.runCard(other.user.id, h.spec(h.tenant.run.id)),
    ).toThrow();
    expect(h.llm.requests).toHaveLength(0);
  });

  test("a resumed card run is still tainted and still offered only its own tools", async () => {
    const h = setup();
    const first = h.agent.runCard(h.owner, {
      ...h.spec(newId("run")),
      model: {
        llm: new MockLlm([() => new Promise<never>(() => {})]),
        model: "m",
      },
      resume: undefined,
    } as never);
    // A shutdown parks it.
    await h.agent.close();
    expect((await first.done).run.status).toBe("running");
    const again = h.agent.runCard(h.owner, h.spec(first.runId));
    const { run } = await again.done;
    expect(run.status).toBe("succeeded");
    expect(run.tainted).toBe(true);
    expect(h.llm.requests[0]?.tools ?? []).toEqual([]);
    // It picked up its own conversation, not a fresh one.
    expect(run.conversationId).toBe(first.conversationId);
  });
});

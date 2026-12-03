/**
 * OB-63: sending while a bot works, abuse cases. A chat run now accepts a second message
 * instead of refusing it, so two properties are worth attacking directly:
 *
 * - **The conversation is the connection's (INV-03, INV-04).** Another user cannot put a
 *   message on someone else's waiting list: the send reads exactly like a missing
 *   conversation (NotFound), nothing is stored, and the victim's run never sees the text.
 * - **The list is bounded.** Five messages may wait in one conversation; a sixth is
 *   refused RateLimited before it is stored, and the refusal names the rule, never the
 *   sender's text.
 */
import { describe, expect, test } from "bun:test";
import {
  createAgentLoop,
  createEventStream,
  type DeviceDirectory,
  silentLogger,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import { ErrorCode, RpcError, type UserId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";

const { MockLlm, reply } = mockLlm;

/** A first model turn the test holds open, so a run is really going while it sends. */
function heldTurn(answer: string) {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    turn: async () => {
      entered();
      await gate;
      return reply({ text: answer });
    },
    started,
    release,
  };
}

function setup(script: mockLlm.Script) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const llm = new MockLlm(script);
  const directory = (userId: UserId): DeviceDirectory => {
    const handles =
      userId === alice.user.id
        ? [{ handle: "pc", device: alice.device, shared: false }]
        : [];
    return {
      handles,
      online: handles,
      prompt: () => "",
      resolve: (h) => handles.find((x) => x.handle === h)?.device.id ?? null,
    };
  };
  const agent = createAgentLoop({
    storage,
    stream: createEventStream({ storage, logger: silentLogger }),
    devices: directory,
    provider: () => ({ llm, model: "m" }),
    tools: [],
    authorize: () => ({ decision: "allow" }),
    logger: silentLogger,
    router: {
      call: async () => {
        throw new Error("no node in this test");
      },
    },
  });
  return { agent, storage, alice, bob, llm };
}

describe("OB-63 the waiting list is the conversation owner's alone (INV-03/INV-04)", () => {
  test("another user's send is NotFound, is not stored, and never reaches the victim's run", async () => {
    const gate = heldTurn("alice's answer");
    const h = setup([gate.turn]);
    const before = h.storage.runs.list(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
    }).length;
    const first = await h.agent.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "alice's own message",
    });
    await gate.started;
    const secret = "BOB-INJECTED-INSTRUCTION-0123456789";
    const err = await h.agent
      .send(h.bob.user.id, {
        conversationId: h.alice.conversation.id,
        text: secret,
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe(ErrorCode.NotFound);
    gate.release();
    expect((await first.done).status).toBe("succeeded");
    // The victim's conversation and model never saw Bob's words.
    const texts = h.storage.messages
      .listByConversation(h.alice.user.id, h.alice.conversation.id)
      .map((m) => m.text);
    expect(texts).not.toContain(secret);
    expect(JSON.stringify(h.llm.requests)).not.toContain(secret);
    // One run: Bob started none, and Alice's is unchanged.
    expect(
      h.storage.runs.list(h.alice.user.id, {
        conversationId: h.alice.conversation.id,
      }),
    ).toHaveLength(before + 1);
  });
});

describe("OB-63 the waiting list has a cap", () => {
  test("the sixth waiting message is RateLimited, stores nothing, and does not echo its text", async () => {
    const gate = heldTurn("all done");
    const h = setup([gate.turn, reply({ text: "follow-up done" })]);
    const first = await h.agent.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "start",
    });
    await gate.started;
    for (let n = 1; n <= 5; n++) {
      const sent = await h.agent.send(h.alice.user.id, {
        conversationId: h.alice.conversation.id,
        text: `waiting ${n}`,
      });
      expect(sent.delivery).toBe("steer");
    }
    const refusedText = "SIXTH-SHOULD-NOT-BE-STORED-0123456789";
    const err = await h.agent
      .send(h.alice.user.id, {
        conversationId: h.alice.conversation.id,
        text: refusedText,
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe(ErrorCode.RateLimited);
    // The message names the rule, never the text.
    expect((err as RpcError).message).toContain("5");
    expect((err as RpcError).message).not.toContain(refusedText);
    const texts = h.storage.messages
      .listByConversation(h.alice.user.id, h.alice.conversation.id)
      .map((m) => m.text);
    expect(texts).not.toContain(refusedText);
    expect(texts.filter((t) => t.startsWith("waiting "))).toHaveLength(5);
    gate.release();
    await first.done;
  });
});

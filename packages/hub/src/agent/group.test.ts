/**
 * H-51 group chat: a conversation may hold several of the user's bots, and the bot taking a
 * turn may hand it to another participant. What must hold: a group is created and read back
 * with the lead first and every named bot one the caller can see; the cap is enforced before
 * anything is written; a handoff starts the peer's run in the same conversation, tagged
 * `delegation` and parented to the run that handed over, and the peer's answer is the one the
 * user sees; a conversation is still the caller's alone (INV-03, PR-29).
 */
import { describe, expect, test } from "bun:test";
import {
  type Conversation,
  type DeviceId,
  ErrorCode,
  MAX_GROUP_BOTS,
  newId,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm, tools as sampleTools } from "@bokybot/protocol/testing";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import type { DeviceDirectory } from "../nodes/index.ts";
import type { ToolCallRequest, ToolResult } from "../nodes/router.ts";
import { createEventStream } from "../stream/index.ts";
import { DEFAULT_MAX_HANDOFFS } from "./handoff.ts";
import {
  type AgentLoopOptions,
  type CallToAuthorize,
  createAgentLoop,
} from "./loop.ts";

const { MockLlm, reply } = mockLlm;

/** The conversation a `conversation.*` handler returns, for the OB-61 tests below. */
const conversationOf = (value: unknown) =>
  (value as { conversation: Conversation }).conversation;

function harness(
  script: mockLlm.Script,
  extra: Partial<AgentLoopOptions> = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const withTools = (name: string, tools: string[]) =>
    storage.bots.create(alice.user.id, {
      id: newId("bot"),
      name,
      avatar: "preset:boss",
      instructions: "Be concise.",
      tools,
      allowedDevices: "all",
      createdAt: 1,
      updatedAt: 1,
    });
  // The lead already exists (seedTenant's bot); give it the tools group chat needs.
  storage.bots.update(alice.user.id, alice.bot.id, {
    tools: ["shell", "files_list", "handoff", "subagent"],
  });
  const peer = withTools("Peer", ["handoff", "files_list"]);
  const routed: ToolCallRequest[] = [];
  const authorized: CallToAuthorize[] = [];
  const llm = new MockLlm(script);
  const directory = (): DeviceDirectory => {
    const handles = [{ handle: "pc", device: alice.device, shared: false }];
    return {
      handles,
      online: handles,
      prompt: () => "- pc",
      resolve: (h) => handles.find((x) => x.handle === h)?.device.id ?? null,
    };
  };
  const agent = createAgentLoop({
    storage,
    stream: createEventStream({ storage, logger: silentLogger }),
    router: {
      call: async (req: ToolCallRequest): Promise<ToolResult> => {
        routed.push(req);
        return {
          callId: newId("toolCall") as ToolCallId,
          deviceId: (req.deviceId ?? alice.device.id) as DeviceId,
          status: "ok",
          output: "ok",
          truncated: false,
          durationMs: 1,
        };
      },
    },
    devices: directory,
    provider: () => ({ llm, model: "m" }),
    tools: [sampleTools.shell, sampleTools.filesList],
    authorize: (call) => {
      authorized.push(call);
      return { decision: "allow" };
    },
    logger: silentLogger,
    subagents: {},
    handoffs: {},
    ...extra,
  });
  type Dispatch = (conn: ClientConnection, params: unknown) => Promise<unknown>;
  const methods = (agent.handler.client.methods ?? {}) as Record<
    string,
    Dispatch
  >;
  const conn = (userId: UserId) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  return {
    storage,
    alice,
    bob,
    peer,
    agent,
    llm,
    methods,
    conn,
    routed,
    authorized,
  };
}

/**
 * Waits until `check` holds, so a handoff's run (started after this one ends) is seen. It
 * yields to the event loop a bounded number of times rather than sleeping, so nothing
 * depends on the wall clock (AGENTS.md §5, rvapi 90 #4): the mock LLM and storage never wait
 * on a timer.
 */
async function waitFor(check: () => boolean, turns = 10_000): Promise<void> {
  for (let i = 0; !check(); i++) {
    if (i >= turns) throw new Error("timed out waiting");
    await new Promise((r) => setImmediate(r));
  }
}

describe("H-51 group conversations", () => {
  test("a conversation started with botIds keeps every participant, the lead first", async () => {
    const h = harness([reply({ text: "hi" })]);
    const sent = await h.agent.send(h.alice.user.id, {
      botId: h.alice.bot.id,
      botIds: [h.peer.id],
      text: "hello group",
    });
    const conversation = h.storage.conversations.get(
      h.alice.user.id,
      sent.conversationId,
    );
    expect(conversation?.participantBotIds).toEqual([
      h.alice.bot.id,
      h.peer.id,
    ]);
    expect(
      h.storage.conversations.participants(
        h.alice.user.id,
        sent.conversationId,
      ),
    ).toEqual([h.alice.bot.id, h.peer.id]);
  });

  test("a bot the caller cannot see is refused before a conversation is written", async () => {
    const h = harness([reply({ text: "hi" })]);
    const before = h.storage.conversations.list(h.alice.user.id).length;
    await expect(
      h.agent.send(h.alice.user.id, {
        botId: h.alice.bot.id,
        botIds: [h.bob.bot.id],
        text: "hello group",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(h.storage.conversations.list(h.alice.user.id)).toHaveLength(before);
  });

  test("a group larger than the cap is refused", async () => {
    const h = harness([reply({ text: "hi" })]);
    const extras = Array.from(
      { length: 8 },
      (_, i) =>
        h.storage.bots.create(h.alice.user.id, {
          id: newId("bot"),
          name: `Extra ${i}`,
          avatar: "preset:boss",
          instructions: "Be concise.",
          allowedDevices: "all",
          createdAt: 1,
          updatedAt: 1,
        }).id,
    );
    await expect(
      h.agent.send(h.alice.user.id, {
        botId: h.alice.bot.id,
        botIds: extras,
        text: "hello group",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  test("a handoff starts the peer's run in the same conversation, and the peer answers", async () => {
    const h = harness([
      {
        when: (t) => t.includes("hello group"),
        turn: reply({
          toolCalls: [
            { name: "handoff", args: { bot: "Peer", task: "TASK: answer me" } },
          ],
        }),
      },
      {
        when: (_t, req) =>
          req.messages.some((m) => m.content.includes("TASK: answer me")),
        turn: reply({ text: "Peer here." }),
      },
    ]);
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.alice.bot.id, h.peer.id],
    );
    const sent = await h.agent.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "hello group",
    });
    const lead = await sent.done;
    // The handoff's result step is audit-only: the model never sees it (the run ends via
    // HandoffInitiated), so it is untrusted, not trusted (review 90 #5).
    const handoffResult = h.storage.traceSteps
      .listForRun(h.alice.user.id, lead.id)
      .find((s) => s.kind === "tool_result");
    expect(handoffResult).toMatchObject({ status: "ok", trust: "untrusted" });
    expect(
      handoffResult && "source" in handoffResult
        ? handoffResult.source
        : undefined,
    ).toBeUndefined();
    await waitFor(() =>
      h.storage.runs
        .list(h.alice.user.id, {
          conversationId: h.alice.conversation.id,
        })
        .some((r) => r.trigger === "delegation" && r.status === "succeeded"),
    );
    const runs = h.storage.runs.list(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
    });
    const peerRun = runs.find((r) => r.trigger === "delegation");
    expect(peerRun?.botId).toBe(h.peer.id);
    expect(peerRun?.parentRunId).toBe(lead.id);
    const messages = h.storage.messages.listByConversation(
      h.alice.user.id,
      h.alice.conversation.id,
    );
    expect(messages.some((m) => m.text === "Peer here.")).toBe(true);
    // The handoff task is another model's words, not the user's: it is stored as a
    // `system` message so the UI never shows it as typed, and `history` fences it as
    // untrusted content for the peer, never a system prompt (review 90 #2, INV-10, INV-15).
    const task = messages.find((m) => m.text.includes("TASK: answer me"));
    expect(task?.role).toBe("system");
    // The task points at the run that wrote it, so history reads that run's taint (review 90 #4).
    expect(task?.runId).toBe(lead.id);
    expect(messages.filter((m) => m.role === "user")).toHaveLength(2);
  });

  test("a handoff ends the run at once: the model is never asked to keep acting", async () => {
    const h = harness([
      {
        when: (t) => t.includes("hello group"),
        turn: reply({
          toolCalls: [
            { name: "handoff", args: { bot: "Peer", task: "TASK: go" } },
          ],
        }),
      },
      {
        // Reachable only if the lead were asked again after the handoff: its next turn
        // would carry the handoff's tool result.
        when: (_t, req) => req.messages.some((m) => m.role === "tool"),
        turn: reply({ text: "CONTINUED" }),
      },
      {
        when: (_t, req) =>
          req.messages.some((m) => m.content.includes("TASK: go")),
        turn: reply({ text: "Peer here." }),
      },
    ]);
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.alice.bot.id, h.peer.id],
    );
    const sent = await h.agent.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "hello group",
    });
    const lead = await sent.done;
    expect(lead.status).toBe("succeeded");
    await waitFor(() =>
      h.storage.messages
        .listByConversation(h.alice.user.id, h.alice.conversation.id)
        .some((m) => m.text === "Peer here."),
    );
    const messages = h.storage.messages.listByConversation(
      h.alice.user.id,
      h.alice.conversation.id,
    );
    // The lead cannot hand off and then keep working in the same turn.
    expect(messages.some((m) => m.text === "CONTINUED")).toBe(false);
  });

  test("a handoff chain stops at DEFAULT_MAX_HANDOFFS and the last bot answers", async () => {
    const h = harness([
      {
        when: (t) => t.includes("hello group"),
        turn: reply({
          toolCalls: [
            { name: "handoff", args: { bot: "Peer", task: "HOP 1" } },
          ],
        }),
      },
      {
        // While the chain has room, bounce; at the cap `handoff` is not offered, so the
        // model answers itself rather than handing on to a silent dead end (review 90 #5).
        when: (_t, req) =>
          req.tools?.some((x) => x.name === "handoff") ?? false,
        repeat: true,
        turn: (req) => {
          const current = String(req.messages[0]?.content ?? "");
          const hops = req.messages.filter(
            (m) => typeof m.content === "string" && m.content.startsWith("HOP"),
          ).length;
          const target = current.includes("LEADMARK") ? "Peer" : "Lead";
          return reply({
            toolCalls: [
              {
                name: "handoff",
                args: { bot: target, task: `HOP ${hops + 1}` },
              },
            ],
          });
        },
      },
      {
        when: () => true,
        repeat: true,
        turn: reply({ text: "Final answer from the chain." }),
      },
    ]);
    // Distinct names and instructions let the mock name the other bot and detect whose turn
    // it is; the lead is renamed so `handoff` can resolve it from the peer.
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      name: "Lead",
      instructions: "You are LEADMARK.",
    });
    h.storage.bots.update(h.alice.user.id, h.peer.id, {
      instructions: "You are PEERMARK.",
    });
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.alice.bot.id, h.peer.id],
    );
    await h.agent.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "hello group",
    });
    const delegations = () =>
      h.storage.runs
        .list(h.alice.user.id, { conversationId: h.alice.conversation.id })
        .filter((r) => r.trigger === "delegation");
    await waitFor(() => delegations().length >= DEFAULT_MAX_HANDOFFS);
    // The last run answers, so the user is never left with no reply.
    await waitFor(() =>
      h.storage.messages
        .listByConversation(h.alice.user.id, h.alice.conversation.id)
        .some((m) => m.text === "Final answer from the chain."),
    );
    // No run is left active, so no would-be extra hop can still start (review 90 #7).
    await waitFor(() => h.agent.active === 0);
    expect(delegations()).toHaveLength(DEFAULT_MAX_HANDOFFS);
  });

  test("a handoff run gets the chain's leftover turn budget, not a fresh maxSteps", async () => {
    const h = harness(
      [
        {
          when: (t) => t.includes("hello group"),
          turn: reply({
            toolCalls: [{ name: "files_list", args: { path: "~" } }],
          }),
        },
        {
          // The lead's second turn hands off, so one turn of a 3-turn budget is left.
          when: (_t, req) => req.messages.some((m) => m.role === "tool"),
          turn: reply({
            toolCalls: [
              { name: "handoff", args: { bot: "Peer", task: "TASK: take it" } },
            ],
          }),
        },
        {
          // The peer only has that one turn: it calls a tool and is cut off, rather than
          // getting a fresh `maxSteps` (review 90 #3, T4.09).
          when: (_t, req) =>
            req.messages.some((m) => m.content.includes("TASK: take it")),
          turn: reply({
            toolCalls: [{ name: "files_list", args: { path: "~" } }],
          }),
        },
      ],
      { maxSteps: 3 },
    );
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.alice.bot.id, h.peer.id],
    );
    await h.agent.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "hello group",
    });
    const delegations = () =>
      h.storage.runs
        .list(h.alice.user.id, { conversationId: h.alice.conversation.id })
        .filter((r) => r.trigger === "delegation");
    await waitFor(
      () =>
        delegations().length === 1 && delegations()[0]?.status !== "running",
    );
    await waitFor(() => h.agent.active === 0);
    const peer = delegations()[0];
    // The peer's one leftover turn was spent on a tool call and then it was cut off.
    expect(peer?.status).toBe("failed");
    expect(peer?.error?.code).toBe("max_steps");
    // Two model requests for the lead, one for the peer: a fresh budget would have given
    // the peer up to three and let it keep acting.
    expect(h.llm.requests).toHaveLength(3);
    // Pin the peer's own share of the chain budget, not just the total (review 90 #3): only
    // the peer's requests carry its task, so a fresh `maxSteps` for the hop shows up here.
    expect(
      h.llm.requests.filter((r) =>
        r.messages.some((m) => m.content.includes("TASK: take it")),
      ),
    ).toHaveLength(1);
  });

  test("a hop's own turns come off the budget it hands on, so a second hop gets only what is left", async () => {
    // rvapi 90 #1: a handoff run's turns must count too, not only the first run's.
    const h = harness(
      [
        {
          when: "hello group",
          turn: reply({
            toolCalls: [
              { name: "handoff", args: { bot: "Peer", task: "TASK: over" } },
            ],
          }),
        },
        {
          // The peer spends two of the three turns the lead left it.
          when: "TASK: over",
          turn: reply({
            toolCalls: [{ name: "files_list", args: { path: "~" } }],
          }),
        },
        {
          when: "TASK: over",
          turn: reply({
            toolCalls: [
              {
                name: "handoff",
                args: { bot: "alice's bot", task: "TASK: back" },
              },
            ],
          }),
        },
        {
          // The second hop has one turn left: it calls a tool and is cut off.
          when: "TASK: back",
          repeat: true,
          turn: reply({
            toolCalls: [{ name: "files_list", args: { path: "~" } }],
          }),
        },
      ],
      { maxSteps: 4 },
    );
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.alice.bot.id, h.peer.id],
    );
    await h.agent.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "hello group",
    });
    const delegations = () =>
      h.storage.runs
        .list(h.alice.user.id, { conversationId: h.alice.conversation.id })
        .filter((r) => r.trigger === "delegation");
    await waitFor(
      () =>
        delegations().length === 2 &&
        delegations().every((r) => r.status !== "running"),
    );
    await waitFor(() => h.agent.active === 0);
    const second = delegations().find((r) => r.botId === h.alice.bot.id);
    expect(second?.error?.code).toBe("max_steps");
    // 4 - 1 (lead) - 2 (peer) = 1: a hop that didn't count its own turns would pass on 3.
    expect(
      h.llm.requests.filter((r) =>
        r.messages.some((m) => m.content.includes("TASK: back")),
      ),
    ).toHaveLength(1);
  });

  test("a handoff run inherits the taint of the run that handed over", async () => {
    const h = harness([
      {
        when: (t) => t.includes("hello group"),
        turn: reply({
          toolCalls: [{ name: "files_list", args: { path: "~" } }],
        }),
      },
      {
        when: (_t, req) => req.messages.some((m) => m.role === "tool"),
        turn: reply({
          toolCalls: [
            { name: "handoff", args: { bot: "Peer", task: "TASK: carry it" } },
          ],
        }),
      },
      {
        when: (_t, req) =>
          req.messages.some((m) => m.content.includes("TASK: carry it")),
        turn: reply({ text: "Peer here." }),
      },
    ]);
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.alice.bot.id, h.peer.id],
    );
    await h.agent.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "hello group",
    });
    await waitFor(() =>
      h.storage.runs
        .list(h.alice.user.id, { conversationId: h.alice.conversation.id })
        .some((r) => r.trigger === "delegation" && r.status === "succeeded"),
    );
    const peerRun = h.storage.runs
      .list(h.alice.user.id, { conversationId: h.alice.conversation.id })
      .find((r) => r.trigger === "delegation");
    // The lead read a file (taint "file") before handing over; the peer starts tainted too.
    expect(peerRun?.tainted).toBe(true);
    expect(peerRun?.taintSources).toContain("file");
  });

  test("a clean handoff does not taint the peer or a later run", async () => {
    const h = harness([
      {
        when: (t) => t.includes("hello group"),
        turn: reply({
          toolCalls: [
            { name: "handoff", args: { bot: "Peer", task: "TASK: clean" } },
          ],
        }),
      },
      {
        when: (_t, req) =>
          req.messages.some((m) => m.content.includes("TASK: clean")),
        turn: reply({ text: "Peer here." }),
      },
      {
        when: (t) => t.includes("after"),
        turn: reply({ text: "Later." }),
      },
    ]);
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.alice.bot.id, h.peer.id],
    );
    await (
      await h.agent.send(h.alice.user.id, {
        conversationId: h.alice.conversation.id,
        text: "hello group",
      })
    ).done;
    await waitFor(() =>
      h.storage.runs
        .list(h.alice.user.id, { conversationId: h.alice.conversation.id })
        .some((r) => r.trigger === "delegation" && r.status === "succeeded"),
    );
    const peerRun = h.storage.runs
      .list(h.alice.user.id, { conversationId: h.alice.conversation.id })
      .find((r) => r.trigger === "delegation");
    // Nothing untrusted reached the lead, so a clean handoff must not taint the peer (review 90 #4).
    expect(peerRun?.tainted).toBe(false);
    const later = await (
      await h.agent.send(h.alice.user.id, {
        conversationId: h.alice.conversation.id,
        text: "after",
      })
    ).done;
    // The clean task is not untrusted text, so the group stays untainted.
    expect(later.tainted).toBe(false);
  });

  test("conversation.setBots replaces the participants, keeping the lead, and is owner-only", async () => {
    const h = harness([reply({ text: "hi" })]);
    const set = h.methods["conversation.setBots"];
    const updated = (await set?.(h.conn(h.alice.user.id), {
      conversationId: h.alice.conversation.id,
      botIds: [h.peer.id],
    })) as { conversation: { participantBotIds?: string[] } };
    expect(updated.conversation.participantBotIds).toEqual([
      h.alice.bot.id,
      h.peer.id,
    ]);
    expect(
      h.storage.conversations.participants(
        h.alice.user.id,
        h.alice.conversation.id,
      ),
    ).toEqual([h.alice.bot.id, h.peer.id]);
    // Another user's conversation reads exactly like a missing one (PR-29).
    let code: ErrorCode | undefined;
    try {
      await set?.(h.conn(h.bob.user.id), {
        conversationId: h.alice.conversation.id,
        botIds: [h.bob.bot.id],
      });
    } catch (e) {
      code = (e as { code?: ErrorCode }).code;
    }
    expect(code).toBe(ErrorCode.NotFound);
  });

  test("conversation.setBots refuses to make a main chat a group, so a send to the bot alone never lands in one (OB-61, Sol #476)", async () => {
    const h = harness([reply({ text: "hi" })]);
    const main = h.storage.conversations.getOrCreateMain(h.alice.user.id, {
      id: newId("conversation"),
      botId: h.alice.bot.id,
      title: h.alice.bot.name,
      at: 1,
    });
    let code: ErrorCode | undefined;
    try {
      await h.methods["conversation.setBots"]?.(h.conn(h.alice.user.id), {
        conversationId: main.id,
        botIds: [h.peer.id],
      });
    } catch (e) {
      code = (e as { code?: ErrorCode }).code;
    }
    expect(code).toBe(ErrorCode.InvalidParams);
    expect(
      h.storage.conversations.participants(h.alice.user.id, main.id),
    ).not.toContain(h.peer.id);
    // Naming only the lead is no change and stays allowed.
    await h.methods["conversation.setBots"]?.(h.conn(h.alice.user.id), {
      conversationId: main.id,
      botIds: [h.alice.bot.id],
    });
  });

  test("conversation.setBots counts the lead against the cap", async () => {
    const h = harness([reply({ text: "hi" })]);
    const extra = (i: number) =>
      h.storage.bots.create(h.alice.user.id, {
        id: newId("bot"),
        name: `Extra ${i}`,
        avatar: "preset:boss",
        instructions: "Be concise.",
        allowedDevices: "all",
        createdAt: 1,
        updatedAt: 1,
      }).id;
    const set = (botIds: string[]) =>
      h.methods["conversation.setBots"]?.(h.conn(h.alice.user.id), {
        conversationId: h.alice.conversation.id,
        botIds,
      }) as Promise<{ conversation: { participantBotIds?: string[] } }>;
    // The lead is kept whatever the caller names, so MAX_GROUP_BOTS - 1 others is the
    // most that fits.
    const fits = await set([
      h.peer.id,
      ...Array.from({ length: MAX_GROUP_BOTS - 2 }, (_, i) => extra(i)),
    ]);
    expect(fits.conversation.participantBotIds).toHaveLength(MAX_GROUP_BOTS);
    // One more would make MAX_GROUP_BOTS + 1 with the lead: refused, and the group is
    // left exactly as it was.
    let code: ErrorCode | undefined;
    try {
      await set([
        ...Array.from({ length: MAX_GROUP_BOTS }, (_, i) => extra(i)),
      ]);
    } catch (e) {
      code = (e as { code?: ErrorCode }).code;
    }
    expect(code).toBe(ErrorCode.InvalidParams);
    expect(
      h.storage.conversations.participants(
        h.alice.user.id,
        h.alice.conversation.id,
      ),
    ).toHaveLength(MAX_GROUP_BOTS);
  });

  test("conversation.setBots accepts an empty list, meaning lead only", async () => {
    const h = harness([reply({ text: "hi" })]);
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.peer.id],
    );
    const updated = (await h.methods["conversation.setBots"]?.(
      h.conn(h.alice.user.id),
      { conversationId: h.alice.conversation.id, botIds: [] },
    )) as { conversation: { participantBotIds?: string[] } };
    // The lead is implicit, so `[]` removes the extras and keeps it.
    expect(updated.conversation.participantBotIds).toEqual([h.alice.bot.id]);
  });

  test("a handoff keeps the device the user is chatting from", async () => {
    const h = harness([
      {
        when: (t) => t.includes("hello group"),
        turn: reply({
          toolCalls: [
            { name: "handoff", args: { bot: "Peer", task: "TASK: list it" } },
          ],
        }),
      },
      {
        when: (_t, req) =>
          req.messages.some((m) => m.content.includes("TASK: list it")),
        turn: reply({
          toolCalls: [{ name: "files_list", args: { path: "~" } }],
        }),
      },
      {
        when: (_t, req) =>
          req.messages.some((m) => m.content.includes("TASK: list it")),
        turn: reply({ text: "Peer here." }),
      },
    ]);
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.alice.bot.id, h.peer.id],
    );
    await h.agent.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "hello group",
      originDeviceId: h.alice.device.id,
    });
    // The peer runs as the user's bot on the user's device: its call must fall back to
    // the origin device, or the router refuses it `no_device`.
    await waitFor(() => h.routed.some((r) => r.tool === "files_list"));
    expect(h.routed.find((r) => r.tool === "files_list")?.defaultDeviceId).toBe(
      h.alice.device.id,
    );
  });

  test("a handoff run keeps the parent's devices and starts no subagent or delegate", async () => {
    const h = harness([
      {
        when: (t) => t.includes("hello group"),
        turn: reply({
          toolCalls: [
            { name: "handoff", args: { bot: "Peer", task: "TASK: go" } },
          ],
        }),
      },
      {
        when: (_t, req) =>
          req.messages.some((m) => m.content.includes("TASK: go")),
        turn: reply({
          toolCalls: [{ name: "files_list", args: { path: "~" } }],
        }),
      },
      {
        when: (_t, req) =>
          req.messages.some((m) => m.content.includes("TASK: go")),
        turn: reply({ text: "Peer here." }),
      },
    ]);
    // The parent can reach one device; the peer, all. The handoff must narrow, never widen
    // (INV-16), and the peer must not be offered `subagent` or `delegate` (review 90 #3).
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      allowedDevices: [h.alice.device.id],
    });
    h.storage.bots.update(h.alice.user.id, h.peer.id, {
      allowedDevices: "all",
      tools: ["handoff", "files_list", "subagent", "delegate"],
    });
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.alice.bot.id, h.peer.id],
    );
    await h.agent.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "hello group",
    });
    await waitFor(() => h.routed.some((r) => r.tool === "files_list"));
    expect(
      h.routed.find((r) => r.tool === "files_list")?.allowedDevices,
    ).toEqual([h.alice.device.id]);
    const peerRun = h.llm.requests.find((req) =>
      req.messages.some((m) => m.content.includes("TASK: go")),
    );
    const names = (peerRun?.tools ?? []).map((t) => t.name);
    expect(names).not.toContain("subagent");
    expect(names).not.toContain("delegate");
    // A person started the chain and is there to answer, so the peer's call is attended,
    // not refused as a routine's (review 90 #6, SEC-33).
    const peerCall = h.authorized.find((c) => c.bot.id === h.peer.id);
    expect(peerCall?.unattended).toBeUndefined();
  });

  test("a handoff run whose group shrank mid-chain is not offered DA-03's specialist handoff instead", async () => {
    let archiveLead = () => {};
    const h = harness(
      [
        {
          when: (t) => t.includes("hello group"),
          turn: () => {
            // The lead leaves the group (archived) before the peer's run starts.
            archiveLead();
            return reply({
              toolCalls: [
                { name: "handoff", args: { bot: "Peer", task: "TASK: go" } },
              ],
            });
          },
        },
        {
          when: (_t, req) =>
            req.messages.some((m) => m.content.includes("TASK: go")),
          turn: reply({ text: "Peer here." }),
        },
      ],
      {
        specialists: [
          { name: "Researcher", description: "digs", instructions: "Dig." },
        ],
      },
    );
    archiveLead = () => {
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        archivedAt: 2,
      });
    };
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.alice.bot.id, h.peer.id],
    );
    await h.agent.send(h.alice.user.id, {
      conversationId: h.alice.conversation.id,
      text: "hello group",
    });
    await waitFor(() =>
      h.llm.requests.some((req) =>
        req.messages.some((m) => m.content.includes("TASK: go")),
      ),
    );
    const peerRun = h.llm.requests.find((req) =>
      req.messages.some((m) => m.content.includes("TASK: go")),
    );
    // No peer is left to hand to, and the specialist `handoff` (same name) would add a
    // child level the chain's bounds don't allow for (secd #7).
    expect((peerRun?.tools ?? []).map((t) => t.name)).not.toContain("handoff");
  });

  test("a handoff with an ambiguous peer name is refused, not guessed", async () => {
    const h = harness([
      {
        when: (t) => t.includes("hello group"),
        turn: reply({
          toolCalls: [
            { name: "handoff", args: { bot: "Peer", task: "TASK: go" } },
          ],
        }),
      },
      reply({ text: "Lead answered." }),
    ]);
    // A second participant with the same display name as the peer.
    const twin = h.storage.bots.create(h.alice.user.id, {
      id: newId("bot"),
      name: "Peer",
      avatar: "preset:boss",
      instructions: "Be concise.",
      tools: ["handoff"],
      allowedDevices: "all",
      createdAt: 1,
      updatedAt: 1,
    });
    h.storage.conversations.setParticipants(
      h.alice.user.id,
      h.alice.conversation.id,
      [h.alice.bot.id, h.peer.id, twin.id],
    );
    const run = await (
      await h.agent.send(h.alice.user.id, {
        conversationId: h.alice.conversation.id,
        text: "hello group",
      })
    ).done;
    expect(run.status).toBe("succeeded");
    // No run is active, so a wrongly-started delegation could not be hiding (review 90 #7).
    await waitFor(() => h.agent.active === 0);
    const delegations = h.storage.runs
      .list(h.alice.user.id, { conversationId: h.alice.conversation.id })
      .filter((r) => r.trigger === "delegation");
    expect(delegations).toHaveLength(0);
  });
});

describe("OB-61 main and topical chats", () => {
  /** The error a synchronous-or-async handler throws, or undefined. */
  const rejection = async (call: () => unknown): Promise<unknown> => {
    try {
      await call();
      return undefined;
    } catch (e) {
      return e;
    }
  };

  test("a topical chat is created with the title and expiry the user gave", async () => {
    const h = harness([reply({ text: "ok" })]);
    const created = conversationOf(
      await h.methods["conversation.createTopic"]?.(h.conn(h.alice.user.id), {
        botId: h.alice.bot.id,
        title: "  Tax question  ",
        expiryDays: 3,
      }),
    );
    expect(created).toMatchObject({
      botId: h.alice.bot.id,
      title: "Tax question",
      kind: "topic",
      expiryDays: 3,
    });
    expect(h.storage.conversations.get(h.alice.user.id, created.id)).toEqual(
      created,
    );
  });

  test("an empty title becomes New topic and an absent expiry one week", async () => {
    const h = harness([reply({ text: "ok" })]);
    const created = conversationOf(
      await h.methods["conversation.createTopic"]?.(h.conn(h.alice.user.id), {
        botId: h.alice.bot.id,
        title: "   ",
      }),
    );
    expect(created.title).toBe("New topic");
    expect(created.expiryDays).toBe(7);
  });

  test("a topic's title and expiry change; a main chat's are refused", async () => {
    const h = harness([reply({ text: "ok" })]);
    const created = conversationOf(
      await h.methods["conversation.createTopic"]?.(h.conn(h.alice.user.id), {
        botId: h.alice.bot.id,
        title: "Before",
        expiryDays: 7,
      }),
    );
    const updated = conversationOf(
      await h.methods["conversation.update"]?.(h.conn(h.alice.user.id), {
        conversationId: created.id,
        title: "After",
        expiryDays: null,
      }),
    );
    expect(updated).toMatchObject({
      title: "After",
      expiryDays: null,
      kind: "topic",
    });
    const main = h.storage.conversations.getOrCreateMain(h.alice.user.id, {
      id: newId("conversation"),
      botId: h.alice.bot.id,
      title: h.alice.bot.name,
      at: 1,
    });
    const err = await rejection(() =>
      h.methods["conversation.update"]?.(h.conn(h.alice.user.id), {
        conversationId: main.id,
        title: "Mine now",
      }),
    );
    expect(err).toMatchObject({ code: ErrorCode.InvalidParams });
    expect(h.storage.conversations.get(h.alice.user.id, main.id)?.title).toBe(
      h.alice.bot.name,
    );
  });

  test("another user's conversation can't be renamed or have its expiry changed", async () => {
    const h = harness([reply({ text: "ok" })]);
    const err = await rejection(() =>
      h.methods["conversation.update"]?.(h.conn(h.bob.user.id), {
        conversationId: h.alice.conversation.id,
        title: "Mine now",
        expiryDays: 1,
      }),
    );
    expect(err).toMatchObject({ code: ErrorCode.NotFound });
    expect(
      h.storage.conversations.get(h.alice.user.id, h.alice.conversation.id)
        ?.title,
    ).toBe(h.alice.conversation.title);
  });

  test("two first sends with only a botId make one main chat, not two", async () => {
    const slow = new MockLlm(
      [{ turn: reply({ text: "x ".repeat(40) }), repeat: true }],
      {
        delayMs: 5,
      },
    );
    const h = harness([], { provider: () => ({ llm: slow, model: "m" }) });
    const settled = await Promise.allSettled([
      h.agent.send(h.alice.user.id, {
        botId: h.alice.bot.id,
        text: "one",
      }),
      h.agent.send(h.alice.user.id, {
        botId: h.alice.bot.id,
        text: "two",
      }),
    ]);
    for (const one of settled) {
      if (one.status === "fulfilled") await one.value.done;
    }
    // The second is refused with Conflict while the first runs, exactly as a send into a
    // busy chat is; either way there is one main chat.
    const mains = h.storage.conversations
      .list(h.alice.user.id, { includeArchived: true })
      .filter((c) => c.kind === "main");
    expect(mains).toHaveLength(1);
    expect(mains[0]?.title).toBe(h.alice.bot.name);
  });

  test("a group chat is always a topical chat", async () => {
    const h = harness([reply({ text: "ok" })]);
    const sent = await h.agent.send(h.alice.user.id, {
      botId: h.alice.bot.id,
      botIds: [h.peer.id],
      text: "hello both",
    });
    await sent.done;
    const conversation = h.storage.conversations.get(
      h.alice.user.id,
      sent.conversationId,
    );
    expect(conversation?.kind).toBe("topic");
    expect(conversation?.expiryDays).toBe(7);
  });
});

describe("OB-61 activity keeps a topical chat alive", () => {
  test("a message moves the topic's last activity, so a used chat does not expire on its age", async () => {
    // A clock that advances by a minute, so the comparison is not two ms in the same tick.
    let clock = 1_000_000;
    const h = harness([reply({ text: "ok" })], { now: () => clock });
    const createTopic = h.methods["conversation.createTopic"];
    if (!createTopic) throw new Error("missing conversation.createTopic");
    const created = conversationOf(
      await createTopic(h.conn(h.alice.user.id), {
        botId: h.alice.bot.id,
        title: "One-off",
        expiryDays: 1,
      }),
    );
    const before = h.storage.conversations.get(h.alice.user.id, created.id);
    if (!before) throw new Error("the topic vanished");
    clock += 60_000;
    const sent = await h.agent.send(h.alice.user.id, {
      conversationId: before.id,
      text: "still here",
    });
    await sent.done;
    const after = h.storage.conversations.get(h.alice.user.id, before.id);
    expect(after?.updatedAt).toBeGreaterThan(before.updatedAt);
    // The storage sweep's own clock: an hour later is far inside the new activity's day.
    expect(
      h.storage.conversations.expiredTopics(
        (after?.updatedAt ?? 0) + 60 * 60 * 1000,
      ),
    ).toEqual([]);
  });
});

describe("OB-61 fresh context", () => {
  test("a topical chat's model never sees the main chat's words, or the other way round", async () => {
    const h = harness([reply({ text: "ok" })]);
    const mainSent = await h.agent.send(h.alice.user.id, {
      botId: h.alice.bot.id,
      text: "the main chat's private words",
    });
    await mainSent.done;
    const createTopic = h.methods["conversation.createTopic"];
    if (!createTopic) throw new Error("missing conversation.createTopic");
    const created = conversationOf(
      await createTopic(h.conn(h.alice.user.id), {
        botId: h.alice.bot.id,
        title: "One-off",
      }),
    );
    const topicSent = await h.agent.send(h.alice.user.id, {
      conversationId: created.id,
      text: "a one-off question",
    });
    await topicSent.done;
    const topicRequest = h.llm.requests.at(-1);
    const topicPrompt = (topicRequest?.messages ?? [])
      .map((m) => m.content)
      .join("\n");
    expect(topicPrompt).toContain("a one-off question");
    expect(topicPrompt).not.toContain("the main chat's private words");
    // And the next main-chat turn does not see the topical chat's words.
    const again = await h.agent.send(h.alice.user.id, {
      botId: h.alice.bot.id,
      text: "back on the main chat",
    });
    await again.done;
    const mainPrompt = (h.llm.requests.at(-1)?.messages ?? [])
      .map((m) => m.content)
      .join("\n");
    expect(mainPrompt).toContain("the main chat's private words");
    expect(mainPrompt).not.toContain("a one-off question");
  });
});

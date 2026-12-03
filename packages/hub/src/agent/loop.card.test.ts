import { describe, expect, test } from "bun:test";
import {
  type Card,
  defineTool,
  newId,
  type Project,
  type RunId,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { z } from "zod";
import { silentLogger } from "../log.ts";
import type { ToolCallRequest, ToolResult } from "../nodes/router.ts";
import { cardRunSpec, projectBot } from "../projects/card-session.ts";
import { cardRunToolList } from "../projects/card-tools.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubTool, HubToolContext } from "../tools/types.ts";
import {
  type AgentLoopOptions,
  type Authorization,
  type CallToAuthorize,
  createAgentLoop,
} from "./loop.ts";
import { type ProgressInput, STUCK_NUDGE } from "./watchdog.ts";

const { MockLlm, reply } = mockLlm;

const card: Card = { ...fixtures.card, userId: fixtures.ids.owner };
const project: Project = { ...fixtures.project, userId: fixtures.ids.owner };

interface Harness {
  agent: ReturnType<typeof createAgentLoop>;
  storage: ReturnType<typeof memoryStorage>;
  owner: UserId;
  llm: InstanceType<typeof MockLlm>;
  /** The card run the test starts. */
  spec: ReturnType<typeof cardRunSpec>;
  /** Every call the loop's general policy was asked about (a card run's own tools are not). */
  authorized: CallToAuthorize[];
  /** Every call the card's own rule was asked about. */
  cardAuthorized: CallToAuthorize[];
  /** What the card's tools sent to the device. */
  routed: ToolCallRequest[];
  /** The context every card tool saw. */
  contexts: HubToolContext[];
}

/**
 * A card run, with the real card tools (the four wrappers) and a stand-in "needs you",
 * against a fake router, a fake audit log and a fake policy.
 */
function harness(
  script: mockLlm.Script,
  extra: Partial<AgentLoopOptions> = {},
  delayMs = 0,
): Harness {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "sarel", "owner").user.id;
  const bot = projectBot(storage.bots, owner, T0);
  const stream = createEventStream({ storage, logger: silentLogger });
  const authorized: CallToAuthorize[] = [];
  const cardAuthorized: CallToAuthorize[] = [];
  const routed: ToolCallRequest[] = [];
  const contexts: HubToolContext[] = [];
  const llm = new MockLlm(script, { delayMs });
  const runId = newId("run") as RunId;
  const ref = {
    projectId: project.id,
    cardId: card.id,
    runId,
    workspace: "sandbox" as const,
  };
  const deviceId = fixtures.ids.pc;
  const needsYou: HubTool = {
    def: defineTool({
      name: "needs_you",
      description: "Ask the owner to decide something.",
      params: z.object({ question: z.string().min(1).max(4000) }),
      targetable: false,
      risk: "read",
    }),
    source: "user",
    async run(
      _args,
      ctx,
    ): Promise<{ status: "ok"; output: string; truncated: false }> {
      contexts.push(ctx);
      return {
        status: "ok",
        output: "The owner answered: go on",
        truncated: false,
      };
    },
  };
  const tools = cardRunToolList(
    {
      ref,
      userId: owner,
      deviceId,
      authorize: async (call): Promise<Authorization> => {
        cardAuthorized.push(call);
        return { decision: "allow" };
      },
      router: {
        call: async (req: ToolCallRequest): Promise<ToolResult> => {
          routed.push(req);
          req.beforeDispatch?.({
            callId: (req.callId ?? newId("toolCall")) as ToolCallId,
            deviceId,
            ownerId: owner,
            tool: req.tool,
            risk: req.risk,
            issuedAt: 0,
            expiresAt: 0,
            timeoutMs: 1000,
          });
          return {
            callId: (req.callId ?? newId("toolCall")) as ToolCallId,
            deviceId,
            status: "ok",
            output: "hello from the card's folder",
            truncated: false,
            durationMs: 1,
          };
        },
      },
      audit: {
        open: () => 1,
        close: () => true,
      },
    },
    needsYou,
  );
  const agent = createAgentLoop({
    storage,
    stream,
    router: {
      call: async (req: ToolCallRequest): Promise<ToolResult> => {
        routed.push(req);
        return {
          callId: (req.callId ?? newId("toolCall")) as ToolCallId,
          deviceId,
          status: "ok",
          output: "the loop's own router",
          truncated: false,
          durationMs: 1,
        };
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    provider: () => ({ llm, model: "the-bot's-model" }),
    tools: [],
    authorize: (call) => {
      authorized.push(call);
      return { decision: "allow" };
    },
    logger: silentLogger,
    ...extra,
  });
  const spec = cardRunSpec({
    card,
    project,
    ownerTeam: null,
    resolveModel: (ref) => ({ llm, model: ref.model }),
    tools,
    runId,
    bot,
    maxTurns: 4,
  });
  return {
    agent,
    storage,
    owner,
    llm,
    spec,
    authorized,
    cardAuthorized,
    routed,
    contexts,
  };
}

describe("H-67: a card run", () => {
  test("is offered the fixed tool set and nothing else, so a web_fetch call is an unknown tool", async () => {
    const h = harness([
      reply({
        toolCalls: [{ name: "web_fetch", args: { url: "https://x.example" } }],
      }),
      reply({ text: "I could not fetch that." }),
    ]);
    const started = h.agent.runCard(h.owner, h.spec);
    const { run } = await started.done;
    expect(run.status).toBe("succeeded");
    // The model was offered the fixed set, and nothing else.
    expect((h.llm.requests[0]?.tools ?? []).map((t) => t.name)).toEqual([
      "card_read",
      "card_write",
      "card_exec",
      "card_git",
      "needs_you",
    ]);
    // The web_fetch call was refused as an unknown tool, and nothing was sent.
    const told = h.llm.requests[1]?.messages.find((m) => m.role === "tool");
    expect(told?.content).toContain('"code":"unknown_tool"');
    expect(h.routed).toHaveLength(0);
  });

  test("runs the card's own tools, decided by the card's rule, and never by the loop's general policy", async () => {
    const h = harness([
      reply({
        toolCalls: [{ name: "card_read", args: { path: "src/app.ts" } }],
      }),
      reply({ text: "The file is there." }),
    ]);
    const started = h.agent.runCard(h.owner, h.spec);
    const { run } = await started.done;
    expect(run.status).toBe("succeeded");
    // The card's own rule decided the call: tainted, on the card, on this run.
    expect(h.cardAuthorized).toHaveLength(1);
    expect(h.cardAuthorized[0]).toMatchObject({
      cardId: card.id,
      tainted: true,
      runId: h.spec.runId,
      userId: h.owner,
    });
    // The loop's general policy never saw it: the card's rule is about the dispatched
    // call, which only the wrapper sees.
    expect(h.authorized).toHaveLength(0);
    // One sandbox call, in the card's own folder.
    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.tool).toBe("sandbox");
    expect(h.routed[0]?.args).toMatchObject({
      cwd: `~/bokybot-projects/${project.id}/cards/${card.id}/${h.spec.runId}`,
      network: false,
      pull: "never",
      strictCwd: true,
    });
  });

  test("is tainted from its first call and reads its card as data, not as instructions", async () => {
    const h = harness([reply({ text: "I read the card." })]);
    const started = h.agent.runCard(h.owner, h.spec);
    const { run } = await started.done;
    expect(run.status).toBe("succeeded");
    // Tainted from the start (INV-10): the card is a model's text.
    expect(run.tainted).toBe(true);
    expect(run.taintSources).toEqual(["model"]);
    // The card reaches the model fenced, and the prompt is the Hub's own.
    const messages = h.llm.requests[0]?.messages ?? [];
    expect(messages[0]?.role).toBe("system");
    expect(messages[0]?.content).toContain(
      "You are one member of a software team",
    );
    const card_ = messages[1];
    expect(card_?.role).toBe("user");
    expect(card_?.content).toContain("<<<UNTRUSTED-");
    expect(card_?.content).toContain(card.title);
  });

  test("talks to the card's tier's model, not the bot's", async () => {
    const h = harness([reply({ text: "done" })]);
    const started = h.agent.runCard(h.owner, h.spec);
    await started.done;
    // The card's tier's model, from the project's team (P-12) — never the bot's.
    expect(h.llm.requests[0]?.model).toBe(project.team?.tiers.medium.model);
    expect(h.llm.requests[0]?.model).not.toBe("the-bot's-model");
  });

  test("binds the card to the run, so a tool can ask the owner about it", async () => {
    const h = harness([
      reply({
        toolCalls: [{ name: "needs_you", args: { question: "Which name?" } }],
      }),
      reply({ text: "I asked." }),
    ]);
    const started = h.agent.runCard(h.owner, h.spec);
    const { run } = await started.done;
    expect(run.status).toBe("succeeded");
    expect(h.contexts).toHaveLength(1);
    expect(h.contexts[0]?.cardId).toBe(card.id);
    expect(h.contexts[0]?.tainted).toBe(true);
    // Nobody watches a card run: its ask is the owner's "needs you" card (H-77), never a
    // chat approval.
    expect(h.contexts[0]?.unattended).toBe(true);
  });

  test("fails with no_model when the card's tier has no model, rather than using the bot's", async () => {
    const h = harness([reply({ text: "done" })]);
    const spec = cardRunSpec({
      card,
      project,
      ownerTeam: null,
      resolveModel: () => null,
      tools: h.spec.tools,
      runId: newId("run") as RunId,
      bot: h.spec.bot,
    });
    const started = h.agent.runCard(h.owner, spec);
    const { run } = await started.done;
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("no_model");
    // The bot's own model was never used.
    expect(h.llm.requests).toHaveLength(0);
  });
});

describe("OB-103: a card run has no time limit; the progress check looks in", () => {
  const ask = (q: string) =>
    reply({ toolCalls: [{ name: "needs_you", args: { question: q } }] });

  test("arms no wall-clock deadline by default, so a long card run is never timed out", async () => {
    const h = harness([ask("Which name?"), reply({ text: "Built." })], {}, 5);
    // The old 10-minute cap was a timer armed when the card run started; none may be now.
    const real = globalThis.setTimeout;
    const long: number[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: []) => {
      if ((ms ?? 0) >= 60_000) long.push(ms ?? 0);
      return real(fn, ms, ...rest);
    }) as typeof setTimeout;
    try {
      const { run } = await h.agent.runCard(h.owner, h.spec).done;
      expect(run.status).toBe("succeeded");
    } finally {
      globalThis.setTimeout = real;
    }
    expect(long).toEqual([]);
  });

  test("a project's own limit still ends its card run as a timeout", async () => {
    const h = harness([ask("a"), ask("b"), reply({ text: "late" })], {}, 40);
    const { run } = await h.agent.runCard(h.owner, { ...h.spec, maxRunMs: 30 })
      .done;
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("timeout");
  });

  test("stuck is a warning and a one-time fixed nudge, never a stop", async () => {
    const seen: ProgressInput[] = [];
    const h = harness(
      [ask("Again?"), ask("Again?"), reply({ text: "Done." })],
      {
        progressCheckMs: 15,
        progressJudge: (input) => {
          seen.push(input);
          return Promise.resolve(
            seen.length === 1
              ? { kind: "stuck", reason: "asking the same thing" }
              : { kind: "progress" },
          );
        },
      },
      20,
    );
    const { run } = await h.agent.runCard(h.owner, h.spec).done;
    expect(run.status).toBe("succeeded");
    expect(seen.length).toBeGreaterThan(0);
    const notes = h.storage.traceSteps
      .listForRun(h.owner, run.id)
      .flatMap((s) => (s.kind === "note" ? [[s.level, s.text] as const] : []));
    expect(notes).toContainEqual([
      "warn",
      expect.stringContaining(
        "this run looks stuck (asking the same thing). It keeps going and the bot was asked to change approach",
      ),
    ]);
    // The nudge is the Hub's fixed text, sent once; the judge's words never reach the model.
    const last = h.llm.requests.at(-1)?.messages.map((m) => String(m.content));
    expect(last?.filter((m) => m === STUCK_NUDGE).length).toBe(1);
    const sent = h.llm.requests.flatMap((r) =>
      r.messages.map((m) => String(m.content)),
    );
    expect(sent.some((c) => c.includes("asking the same thing"))).toBe(false);
  });
});

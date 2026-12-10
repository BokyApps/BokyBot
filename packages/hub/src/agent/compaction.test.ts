import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Bot,
  type ConversationId,
  ErrorCode,
  newId,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm, tools as sampleTools } from "@bokybot/protocol/testing";
import type { ClientConnection } from "../connection.ts";
import { createLogger, silentLogger } from "../log.ts";
import type { DeviceHandle } from "../nodes/index.ts";
import { type FakeStep, fakeRuntime } from "../runtimes/fake.ts";
import { hubRuntimeFolders } from "../runtimes/folders.ts";
import { runtimeRegistry } from "../runtimes/index.ts";
import {
  ARGS_HASH,
  memoryStorage,
  seedTenant,
  T0,
} from "../storage/testing.ts";
import { createEventStream, type EventInput } from "../stream/index.ts";
import { createAgentLoop } from "./loop.ts";
import type { ResolvedModel } from "./runs/types.ts";

const { MockLlm } = mockLlm;

const HUB_DATA = mkdtempSync(join(tmpdir(), "boky-compaction-test-"));
afterAll(() => rmSync(HUB_DATA, { recursive: true, force: true }));

/** Every harness runtime: all compact natively, never through Hub. */
const HARNESS_CASES: readonly (readonly [string, string])[] = [
  ["antigravity", "gemini-4-neon"],
  ["claude-code", "claude-opus-4-6"],
  ["codex", "gpt-5.4"],
  ["grok", "grok-code-fast-1"],
  ["commandcode", "claude-sonnet-4-6"],
];

function connFor(userId: UserId): ClientConnection {
  return {
    identity: { role: "client", userId },
  } as unknown as ClientConnection;
}

async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeHarnessEnv(
  turns: FakeStep[][],
  opts: {
    now?: () => number;
    runtimeId?: string;
    model?: string;
    handoffTimeoutMs?: number;
    tools?: string[];
  } = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  storage.approvals.delete(alice.user.id, alice.approval.id);
  storage.runs.update(alice.user.id, alice.run.id, {
    status: "succeeded",
    finishedAt: T0 + 10,
  });
  const runtimeId = opts.runtimeId ?? "claude-code";
  const model = opts.model ?? "claude-opus-4-6";
  const bot = storage.bots.update(alice.user.id, alice.bot.id, {
    tools: opts.tools ?? ["shell", "files_list"],
    brain: {
      kind: "harness",
      runtimeId,
      accountId: "default",
      model,
    },
  }) as Bot;
  const fake = fakeRuntime(turns, runtimeId);
  const events: EventInput[] = [];
  const realStream = createEventStream({ storage, logger: silentLogger });
  const stream = {
    commit: <T>(
      fn: (emit: Parameters<Parameters<typeof realStream.commit>[0]>[0]) => T,
    ) =>
      realStream.commit((emit) =>
        fn((userId, event) => {
          events.push(event);
          emit(userId, event);
        }),
      ),
    deleteConversation: (userId: UserId, conversationId: ConversationId) =>
      realStream.deleteConversation(userId, conversationId),
  };
  const logger = createLogger({ level: "silent" });
  const agent = createAgentLoop({
    storage,
    stream,
    router: {
      call: async (req) => ({
        callId: req.callId ?? newId("toolCall"),
        deviceId: alice.device.id,
        status: "ok",
        output: "",
        truncated: false,
        durationMs: 1,
      }),
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    provider: () => null,
    tools: [],
    authorize: async () => ({ decision: "allow" }),
    logger,
    now: opts.now ?? (() => Date.now()),
    ...(opts.handoffTimeoutMs !== undefined
      ? { compaction: { handoffTimeoutMs: opts.handoffTimeoutMs } }
      : {}),
    runtimes: {
      registry: runtimeRegistry([fake.adapter]),
      dataDir: HUB_DATA,
      folders: (userId, b, allowed) =>
        hubRuntimeFolders(
          {
            deviceId: alice.device.id,
            ownerId: alice.user.id,
            getAccessible: (u, id) => storage.devices.getAccessible(u, id),
            workspace: (botId) => {
              const dir = join(HUB_DATA, "workspaces", botId);
              mkdirSync(dir, { recursive: true });
              return dir;
            },
          },
          userId,
          b,
          allowed,
        ),
    },
  });
  return { storage, alice, bot, fake, agent, events, logger };
}

function makeApiEnv(
  script: mockLlm.Script,
  opts: {
    now?: () => number;
    model?: string;
    contextTokens?: number;
    handoffTimeoutMs?: number;
    extraTools?: string[];
  } = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  storage.approvals.delete(alice.user.id, alice.approval.id);
  storage.runs.update(alice.user.id, alice.run.id, {
    status: "succeeded",
    finishedAt: T0 + 10,
  });
  const bot = storage.bots.update(alice.user.id, alice.bot.id, {
    tools: opts.extraTools ?? ["files_list"],
    model: {
      providerId: alice.provider.id,
      model: opts.model ?? "claude-sonnet-4-6",
    },
  }) as Bot;
  const llm = new MockLlm(script);
  const events: EventInput[] = [];
  const realStream = createEventStream({ storage, logger: silentLogger });
  const stream = {
    commit: <T>(
      fn: (emit: Parameters<Parameters<typeof realStream.commit>[0]>[0]) => T,
    ) =>
      realStream.commit((emit) =>
        fn((userId, event) => {
          events.push(event);
          emit(userId, event);
        }),
      ),
    deleteConversation: (userId: UserId, conversationId: ConversationId) =>
      realStream.deleteConversation(userId, conversationId),
  };
  const logger = createLogger({ level: "silent" });
  const resolved: ResolvedModel = {
    llm,
    model: opts.model ?? "claude-sonnet-4-6",
    providerId: alice.provider.id,
  };
  const agent = createAgentLoop({
    storage,
    stream,
    router: {
      call: async (req) => ({
        callId: req.callId ?? newId("toolCall"),
        deviceId: alice.device.id,
        status: "ok",
        output: "file1.txt\nfile2.txt",
        truncated: false,
        durationMs: 1,
      }),
    },
    devices: () => {
      const handles: DeviceHandle[] = [
        { handle: "pc", device: alice.device, shared: false },
      ];
      return {
        handles,
        online: handles,
        prompt: () => "pc",
        resolve: (h: string) =>
          handles.find((x) => x.handle === h)?.device.id ?? null,
      };
    },
    provider: () => resolved,
    tools: [sampleTools.filesList, sampleTools.webFetch],
    authorize: async () => ({ decision: "allow" }),
    logger,
    ...(opts.contextTokens !== undefined
      ? { contextTokens: opts.contextTokens }
      : {}),
    ...(opts.handoffTimeoutMs !== undefined
      ? { compaction: { handoffTimeoutMs: opts.handoffTimeoutMs } }
      : {}),
    now: opts.now ?? (() => Date.now()),
  });
  return { storage, alice, bot, llm, agent, events, logger };
}

describe("context usage tracking & compaction", () => {
  test("tracks single-turn context prompt size (input + cached), not cumulative multi-iteration sums", async () => {
    // 2-step API tool loop: step 1 has 10k input, step 2 has 15k input.
    // Latest single-turn size must be 15k (not 10k + 15k = 25k).
    const api = makeApiEnv([
      [
        {
          type: "tool_call",
          callId: "c1",
          name: "files_list",
          args: { device: "pc", path: "~" },
        },
        { type: "usage", inputTokens: 10_000, outputTokens: 100 },
        { type: "done", reason: "tool_calls" },
      ],
      [
        { type: "text", text: "Done listing files." },
        {
          type: "usage",
          inputTokens: 12_000,
          cachedInputTokens: 3_000,
          outputTokens: 200,
        },
        { type: "done", reason: "stop" },
      ],
    ]);
    try {
      const sent = await api.agent.send(api.alice.user.id, {
        conversationId: api.alice.conversation.id,
        text: "List my files",
      });
      await sent.done;

      const getCtx =
        api.agent.handler.client.methods?.["conversation.context.get"];
      const res = (await getCtx?.(connFor(api.alice.user.id), {
        conversationId: api.alice.conversation.id,
      })) as { context: { usedTokens: number; windowTokens: number } };
      expect(res.context.usedTokens).toBe(15_000);
      expect(res.context.windowTokens).toBe(200_000);
      expect(
        api.events.some((e) => e.type === "conversation.context.updated"),
      ).toBe(true);
    } finally {
      await api.agent.close();
    }

    // A harness runtime's usage events never become Hub context state: every harness
    // brain (here Claude Code) compacts natively, so `conversation.context.get` is null.
    const rt = makeHarnessEnv([
      [
        {
          type: "usage",
          inputTokens: 40_000,
          cachedInputTokens: 10_000,
          outputTokens: 300,
        },
        {
          type: "usage",
          inputTokens: 45_000,
          cachedInputTokens: 20_000,
          outputTokens: 400,
        },
        { type: "text", text: "Runtime finished." },
        { type: "done" },
      ],
    ]);
    try {
      const sent = await rt.agent.send(rt.alice.user.id, {
        conversationId: rt.alice.conversation.id,
        text: "Hello runtime",
      });
      const ended = await sent.done;
      // Run usage stays cumulative for billing (85k) ...
      expect(ended.usage?.inputTokens).toBe(85_000);
      const getCtx =
        rt.agent.handler.client.methods?.["conversation.context.get"];
      const res = (await getCtx?.(connFor(rt.alice.user.id), {
        conversationId: rt.alice.conversation.id,
      })) as { context: unknown };
      // ... while no context window state is tracked or emitted for the harness.
      expect(res.context).toBeNull();
      expect(
        rt.storage.conversationContext.getState(
          rt.alice.user.id,
          rt.alice.conversation.id,
        ),
      ).toBeNull();
      expect(
        rt.events.some((e) => e.type === "conversation.context.updated"),
      ).toBe(false);
    } finally {
      await rt.agent.close();
    }
  });

  test("Claude Code never rotates: manual compact is a no-op, its session is kept, and history_search still works", async () => {
    const env = makeHarnessEnv([
      // Turn 1: huge usage; Hub must not track it or compact.
      [
        {
          type: "usage",
          inputTokens: 900_000,
          cachedInputTokens: 100_000,
          outputTokens: 500,
        },
        { type: "text", text: "Stored ALPHA-MARKER in notes." },
        { type: "done" },
      ],
      // Turn 2: resumes the same native session with plain input.
      [
        {
          type: "hub",
          name: "mcp_hub_history_search",
          args: { query: "ALPHA-MARKER" },
        },
        { type: "text", text: "Continued on the same session." },
        { type: "done" },
      ],
    ]);

    try {
      const userId = env.alice.user.id;
      const convId = env.alice.conversation.id;
      const first = await env.agent.send(userId, {
        conversationId: convId,
        text: "Please remember ALPHA-MARKER for later.",
      });
      await first.done;
      await new Promise((r) => setTimeout(r, 30));

      const sessionKey = `claude-code:default:${env.bot.id}` as "claude-code";
      expect(env.storage.runtimeSessions.get(userId, convId, sessionKey)).toBe(
        "fake-session-1",
      );

      const msgCountBefore = env.storage.messages.listByConversation(
        userId,
        convId,
      ).length;
      const compactFn =
        env.agent.handler.client.methods?.["conversation.compact"];
      const compacted = await compactFn?.(connFor(userId), {
        conversationId: convId,
        reason: "manual",
      });
      expect(compacted).toEqual({ compacted: false, context: null });
      // No compaction session was opened, no divider written, no handoff stored.
      expect(env.fake.opened).toHaveLength(1);
      expect(
        env.storage.messages.listByConversation(userId, convId),
      ).toHaveLength(msgCountBefore);
      expect(
        env.storage.conversationContext.latestActiveHandoff(userId, convId),
      ).toBeNull();
      expect(env.storage.runtimeSessions.get(userId, convId, sessionKey)).toBe(
        "fake-session-1",
      );

      const second = await env.agent.send(userId, {
        conversationId: convId,
        text: "Now continue from where we left off.",
      });
      await second.done;
      expect(env.fake.opened[1]?.resumeId).toBe("fake-session-1");
      expect(env.fake.inputs[1]).toBe("Now continue from where we left off.");
      expect(env.fake.hubResults.at(-1)).toContain("ALPHA-MARKER");

      // /restart still works and context stays null for the harness.
      const restartFn =
        env.agent.handler.client.methods?.["conversation.restart"];
      await restartFn?.(connFor(userId), { conversationId: convId });
      const getCtx =
        env.agent.handler.client.methods?.["conversation.context.get"];
      const postRestart = (await getCtx?.(connFor(userId), {
        conversationId: convId,
      })) as { context: unknown };
      expect(postRestart.context).toBeNull();
      expect(
        env.storage.conversationContext.getState(userId, convId),
      ).toBeNull();
    } finally {
      await env.agent.close();
    }
  });

  test("API brain compaction falls back deterministically when the provider fails, scrubs secrets, never injects into system prompt, and preserves taint", async () => {
    const registeredSecret = "sk-compaction-test-secret-value-987654321098765";
    const api = makeApiEnv(
      [
        // Turn 1: a device tool call (taints the run) + an answer echoing the secret.
        [
          {
            type: "tool_call",
            callId: "c1",
            name: "files_list",
            args: { device: "pc", path: "~" },
          },
          { type: "usage", inputTokens: 60_000, outputTokens: 100 },
          { type: "done", reason: "tool_calls" },
        ],
        [
          { type: "text", text: `Answer mentions ${registeredSecret}` },
          { type: "usage", inputTokens: 61_000, outputTokens: 100 },
          { type: "done", reason: "stop" },
        ],
        // Compaction call fails, so the deterministic handoff is used.
        [{ type: "error", message: "provider crashed during compaction" }],
        // Turn 2 after rotation.
        [
          { type: "text", text: "Resumed after fallback." },
          { type: "usage", inputTokens: 5_000, outputTokens: 50 },
          { type: "done", reason: "stop" },
        ],
      ],
      { model: "claude-opus-4-6" },
    );
    api.logger.addSecret(registeredSecret);

    try {
      const userId = api.alice.user.id;
      const convId = api.alice.conversation.id;
      const r1 = await api.agent.send(userId, {
        conversationId: convId,
        text: `List files and check ${registeredSecret}`,
      });
      const ended1 = await r1.done;
      expect(ended1.status).toBe("succeeded");
      expect(ended1.tainted).toBe(true);

      const compactFn =
        api.agent.handler.client.methods?.["conversation.compact"];
      const res = (await compactFn?.(connFor(userId), {
        conversationId: convId,
        reason: "manual",
      })) as { compacted: boolean; handoffId: string };
      expect(res.compacted).toBe(true);

      const savedHandoff = api.storage.conversationContext.latestActiveHandoff(
        userId,
        convId,
      );
      expect(savedHandoff).not.toBeNull();
      expect(savedHandoff?.summaryText).toContain("## Active Goal");
      expect(savedHandoff?.summaryText).not.toContain(registeredSecret);
      expect(savedHandoff?.tainted).toBe(true);
      for (const source of ended1.taintSources ?? []) {
        expect(savedHandoff?.taintSources).toContain(source);
      }

      const r2 = await api.agent.send(userId, {
        conversationId: convId,
        text: "Continue safely",
      });
      const ended2 = await r2.done;
      expect(ended2.tainted).toBe(true);
      const req = api.llm.requests.at(-1);
      const systemMsg = req?.messages.find((m) => m.role === "system");
      expect(systemMsg?.content).not.toContain("## Active Goal");
      const userText = req?.messages
        .filter(
          (m): m is Extract<typeof m, { role: "user" }> => m.role === "user",
        )
        .map((m) => m.content)
        .join("\n");
      expect(userText).toContain("<<<UNTRUSTED-");
      expect(userText).toContain("## Active Goal");
      expect(userText).not.toContain(registeredSecret);
    } finally {
      await api.agent.close();
    }
  });

  test("API brain delivers fenced handoff inside user turn (never system prompt) and triggers post-turn threshold autocompact", async () => {
    const api = makeApiEnv(
      [
        // Turn 1: exceeds claude-sonnet-4-6 170k threshold -> triggers threshold autocompact!
        [
          { type: "text", text: "First big answer." },
          { type: "usage", inputTokens: 175_000, outputTokens: 250 },
          { type: "done", reason: "stop" },
        ],
        // Compaction LLM call (called with NO tools!):
        [
          {
            type: "text",
            text: "## Active Goal\nAPI goal\n## Decisions Made\nD1\n## Files & State Touched\nF1\n## Open Items & Blockers\nNone\n## Next Steps\nN1",
          },
          { type: "done", reason: "stop" },
        ],
        // Turn 2 after threshold compaction:
        [
          { type: "text", text: "Post-handoff API reply." },
          { type: "usage", inputTokens: 6_000, outputTokens: 80 },
          { type: "done", reason: "stop" },
        ],
      ],
      { model: "claude-sonnet-4-6" },
    );

    try {
      // Seed an earlier message pair that should NOT appear raw after handoff.
      api.storage.messages.create(api.alice.user.id, {
        id: newId("message"),
        conversationId: api.alice.conversation.id,
        role: "user",
        text: "PRE_HANDOFF_SECRET_WORD_XYZ",
        final: true,
        createdAt: Date.now() - 10_000,
      });

      const r1 = await api.agent.send(api.alice.user.id, {
        conversationId: api.alice.conversation.id,
        text: "Trigger threshold",
      });
      await r1.done;

      // Wait for async post-turn threshold compaction to settle.
      await waitUntil(
        () =>
          api.storage.conversationContext.latestActiveHandoff(
            api.alice.user.id,
            api.alice.conversation.id,
          ) !== null,
      );

      const handoff = api.storage.conversationContext.latestActiveHandoff(
        api.alice.user.id,
        api.alice.conversation.id,
      );
      expect(handoff?.triggerKind).toBe("threshold");
      // Compaction LLM call had NO tools offered
      expect(api.llm.requests[1]?.tools).toBeUndefined();

      // Next API turn must contain fenced handoff in a user message, NOT system prompt,
      // and must NOT include raw pre-handoff messages.
      const r2 = await api.agent.send(api.alice.user.id, {
        conversationId: api.alice.conversation.id,
        text: "Follow-up after threshold",
      });
      await r2.done;

      const req = api.llm.requests.at(-1);
      expect(req).toBeDefined();
      const systemMsg = req?.messages.find((m) => m.role === "system");
      expect(systemMsg?.content).not.toContain("API goal");
      const userText = req?.messages
        .filter(
          (m): m is Extract<typeof m, { role: "user" }> => m.role === "user",
        )
        .map((m) => m.content)
        .join("\n");
      expect(userText).toContain("<<<UNTRUSTED-");
      expect(userText).toContain("API goal");
      expect(userText).not.toContain("PRE_HANDOFF_SECRET_WORD_XYZ");
    } finally {
      await api.agent.close();
    }
  });

  test("idle/downtime sweep honors 200k floor, 50m idle duration, active approval guard, and anti-thrash after handoff", async () => {
    let clock = 1_791_000_000_000;
    // An API brain (1M-window Claude, 400k threshold) so 220k stays below the threshold
    // and only the idle sweep can compact. Harness brains never idle-compact (see below).
    const env = makeApiEnv(
      [
        // Turn 1: 150k tokens (< 200k idle floor)
        [
          { type: "text", text: "150k answer." },
          { type: "usage", inputTokens: 150_000, outputTokens: 100 },
          { type: "done", reason: "stop" },
        ],
        // Turn 2: 220k tokens (>= 200k idle floor)
        [
          { type: "text", text: "220k answer." },
          { type: "usage", inputTokens: 220_000, outputTokens: 100 },
          { type: "done", reason: "stop" },
        ],
        // Compaction call: succeeds
        [
          {
            type: "text",
            text: "## Active Goal\nIdle rotated\n## Decisions Made\nD\n## Files & State Touched\nF\n## Open Items & Blockers\nNone\n## Next Steps\nN",
          },
          { type: "done", reason: "stop" },
        ],
      ],
      { now: () => clock, model: "claude-opus-4-6" },
    );

    try {
      const convId = env.alice.conversation.id;
      const userId = env.alice.user.id;

      // 1. At 150k tokens and 60 minutes idle -> must NOT compact (below 200k floor!)
      await (
        await env.agent.send(userId, { conversationId: convId, text: "First" })
      ).done;
      clock += 60 * 60_000;
      expect(await env.agent.sweepIdleCompactions()).toBe(0);

      // 2. At 220k tokens and only 30 minutes idle -> must NOT compact (< 50m)
      await (
        await env.agent.send(userId, { conversationId: convId, text: "Second" })
      ).done;
      clock += 30 * 60_000;
      expect(await env.agent.sweepIdleCompactions()).toBe(0);

      // 3. Pending approval in conversation -> must NOT compact even past 50m idle
      clock += 25 * 60_000; // 55m total
      const pendingRun = env.storage.runs.create(userId, {
        id: newId("run"),
        conversationId: convId,
        botId: env.bot.id,
        triggerMessageId: newId("message"),
        status: "succeeded",
        startedAt: clock,
      });
      const pendingApproval = env.storage.approvals.create(userId, {
        id: newId("approval"),
        runId: pendingRun.id,
        conversationId: convId,
        callId: newId("toolCall"),
        deviceId: env.alice.device.id,
        tool: "shell",
        summary: "Run ls",
        args: { command: "ls" },
        argsHash: ARGS_HASH,
        risk: "exec",
        reason: "policy",
        status: "pending",
        taintSources: [],
        createdAt: clock,
        expiresAt: clock + 600_000,
      });
      expect(await env.agent.sweepIdleCompactions()).toBe(0);
      // Manual compact while pending approval also refuses with Conflict
      const compactFn =
        env.agent.handler.client.methods?.["conversation.compact"];
      await expect(
        compactFn?.(connFor(userId), {
          conversationId: convId,
          reason: "manual",
        }),
      ).rejects.toMatchObject({ code: ErrorCode.Conflict });

      // Resolve approval -> now idle sweep compacts!
      env.storage.approvals.resolve(userId, pendingApproval.id, {
        status: "approved",
        decidedBy: userId,
        decidedAt: clock,
        scope: "once",
      });
      expect(await env.agent.sweepIdleCompactions()).toBe(1);

      const handoff = env.storage.conversationContext.latestActiveHandoff(
        userId,
        convId,
      );
      expect(handoff?.triggerKind).toBe("idle");

      // 4. Anti-thrash: immediate second idle sweep or manual compact with NO completed assistant
      // turn since handoff must do nothing (`compacted: false`, `0` swept).
      clock += 120 * 60_000;
      expect(await env.agent.sweepIdleCompactions()).toBe(0);
      const secondManual = (await compactFn?.(connFor(userId), {
        conversationId: convId,
        reason: "manual",
      })) as { compacted: boolean };
      expect(secondManual.compacted).toBe(false);
    } finally {
      await env.agent.close();
    }
  });

  for (const [runtimeId, model] of HARNESS_CASES) {
    test(`${runtimeId} runs natively without Hub compaction, context tracking, or stale handoff injection`, async () => {
      let clock = 1_792_000_000_000;
      const env = makeHarnessEnv(
        [
          // Turn 1: huge cumulative usage reported by agy must NOT trigger Hub compaction or state writes.
          [
            {
              type: "usage",
              inputTokens: 1_500_000,
              cachedInputTokens: 2_000_000,
              outputTokens: 4_000,
            },
            { type: "text", text: "Antigravity turn 1 answer." },
            { type: "done" },
          ],
          // Turn 2: continues on the exact same session with no handoff injection.
          [
            { type: "text", text: "Antigravity turn 2 answer." },
            { type: "done" },
          ],
          // Turn 3 (fresh session after clearing session manually): falls back to raw history since restart,
          // ignoring any pre-existing Hub handoff boundary or unconsumed conversation_handoffs row.
          [
            { type: "text", text: "Antigravity turn 3 fresh answer." },
            { type: "done" },
          ],
        ],
        {
          runtimeId,
          model,
          now: () => clock,
        },
      );

      try {
        const userId = env.alice.user.id;
        const convId = env.alice.conversation.id;
        const getCtx =
          env.agent.handler.client.methods?.["conversation.context.get"];
        const compactFn =
          env.agent.handler.client.methods?.["conversation.compact"];

        const initialCtx = (await getCtx?.(connFor(userId), {
          conversationId: convId,
        })) as { context: unknown };
        expect(initialCtx.context).toBeNull();

        // Turn 1 with huge token counts.
        const r1 = await env.agent.send(userId, {
          conversationId: convId,
          text: "Remember AGY-PRE-HANDOFF-FACT",
        });
        await r1.done;

        // Wait briefly to be sure no async threshold compaction fires.
        await new Promise((r) => setTimeout(r, 30));

        expect(
          env.storage.conversationContext.getState(userId, convId),
        ).toBeNull();
        expect(
          env.storage.conversationContext.latestActiveHandoff(userId, convId),
        ).toBeNull();
        expect(
          env.events.some((e) => e.type === "conversation.context.updated"),
        ).toBe(false);

        // Session ID remains intact (not cleared by compaction).
        const sessionKey =
          `${runtimeId}:default:${env.bot.id}` as "antigravity";
        expect(
          env.storage.runtimeSessions.get(userId, convId, sessionKey),
        ).toBe("fake-session-1");

        // Idle sweep and manual compact are complete no-ops for every harness.
        clock += 120 * 60_000;
        expect(await env.agent.sweepIdleCompactions()).toBe(0);
        const manualRes = (await compactFn?.(connFor(userId), {
          conversationId: convId,
          reason: "manual",
        })) as { compacted: boolean; context: unknown };
        expect(manualRes).toEqual({ compacted: false, context: null });

        // Turn 2 resumes the exact same session cleanly.
        const r2 = await env.agent.send(userId, {
          conversationId: convId,
          text: "Follow-up on same session",
        });
        await r2.done;
        expect(env.fake.opened[1]?.resumeId).toBe("fake-session-1");
        expect(env.fake.inputs[1]).toBe("Follow-up on same session");

        // Simulate a pre-rollback live DB state: an unconsumed handoff + handoff divider exist.
        const boundaryId = newId("message");
        env.storage.messages.create(userId, {
          id: boundaryId,
          conversationId: convId,
          role: "system",
          text: "Context refreshed via handoff",
          final: true,
          boundary: { kind: "handoff", label: "Context refreshed via handoff" },
          createdAt: clock + 1,
        });
        const staleHandoffId = newId("handoff");
        env.storage.conversationContext.createHandoff(userId, {
          id: staleHandoffId,
          conversationId: convId,
          botId: env.bot.id,
          summaryText: "## Active Goal\nSTALE-HANDOFF-MUST-NOT-BE-INJECTED",
          sourceTokens: 9_000_000,
          tainted: false,
          taintSources: [],
          triggerKind: "threshold",
          createdAt: clock + 1,
          boundaryMessageId: boundaryId,
        });
        // Drop the stored session so Turn 3 opens a fresh native session.
        env.storage.runtimeSessions.clear(userId, convId);

        const r3 = await env.agent.send(userId, {
          conversationId: convId,
          text: "Fresh session turn after rollback",
        });
        await r3.done;

        // Input must stay plain user text (no fenced structured handoff prepended).
        expect(env.fake.inputs[2]).toBe("Fresh session turn after rollback");
        expect(env.fake.inputs[2]).not.toContain(
          "STALE-HANDOFF-MUST-NOT-BE-INJECTED",
        );
        // Fallback spec.handoff uses raw history since restart (ignoring the handoff divider).
        expect(env.fake.opened[2]?.handoff).toContain("AGY-PRE-HANDOFF-FACT");
        expect(env.fake.opened[2]?.handoff).not.toContain(
          "STALE-HANDOFF-MUST-NOT-BE-INJECTED",
        );
        // Stale handoff was NOT marked consumed by the harness.
        const stillUnconsumed =
          env.storage.conversationContext.latestActiveHandoff(userId, convId);
        expect(stillUnconsumed?.consumedAt).toBeUndefined();
      } finally {
        await env.agent.close();
      }
    });
  }
});

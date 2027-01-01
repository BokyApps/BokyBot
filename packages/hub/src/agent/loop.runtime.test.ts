import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { codingCliTool, DEVICE_TOOLS, shellTool } from "@bokybot/node/tools";
import type {
  ApprovalMode,
  Bot,
  ConversationId,
  DeviceId,
  Run,
  RuntimeId,
  SafetyPreset,
  ToolDef,
  UserId,
} from "@bokybot/protocol";
import { ClientToHub, defineTool, ErrorCode, newId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { z } from "zod";
import { fakeAcpAgent } from "../../testing/runtimes/acp.fake.ts";
import { type FakeStep, fakeRuntime } from "../../testing/runtimes/fake.ts";
import { fakeCodex } from "../../testing/runtimes/fake-codex.ts";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import { createApprovals } from "../approvals/service.ts";
import { createAttachmentStore } from "../attachments/store.ts";
import { BOSS_CONFIG_TOOLS } from "../bots/config-tools.ts";
import { botManager } from "../bots/manage.ts";
import { BOT_AUTHORING_TOOLS } from "../bots/tools.ts";
import type { ClientConnection } from "../connection.ts";
import { type Logger, silentLogger } from "../log.ts";
import type { ToolCallRequest } from "../nodes/router.ts";
import {
  type ClaudeQueryFn,
  claudeCodeRuntime,
} from "../runtimes/claude-code.ts";
import { codexRuntime } from "../runtimes/codex.ts";
import { botWorkspace, hubRuntimeFolders } from "../runtimes/folders.ts";
import { GROK_NO_CREDITS, grokRuntime } from "../runtimes/grok.ts";
import { runtimeRegistry } from "../runtimes/index.ts";
import { type RuntimeLimits, runtimeLimits } from "../runtimes/limits.ts";
import { RuntimeVerificationError } from "../runtimes/manager.ts";
import { type RuntimeAdapter, RuntimeRefused } from "../runtimes/types.ts";
import type { Storage } from "../storage/index.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubTool } from "../tools/types.ts";
import { resolveBackupBrainCandidate } from "./error-recovery.ts";
import {
  type Authorization,
  type CallToAuthorize,
  createAgentLoop,
} from "./loop.ts";

// OB-98: every run writes its rules folder under the data dir, so the default one is real.
const HUB_DATA = mkdtempSync(join(tmpdir(), "boky-scratch-loop-runtime-"));
afterAll(() => rmSync(HUB_DATA, { recursive: true, force: true }));

function harness(
  turns: FakeStep[][],
  opts: {
    runtimeId?: string;
    limits?: RuntimeLimits;
    /** A real adapter beside the fake one (DF-36: Codex over its fake app-server). */
    adapter?: RuntimeAdapter;
    /** DF-59: more adapters beside the fake one, e.g. fake `codex` and `claude-code`. */
    adapters?: RuntimeAdapter[];
    acquire?: () => Promise<() => void>;
    decide?: (c: CallToAuthorize) => Authorization;
    /** DF-64: the real approvals for some calls, e.g. a policy that asks before `delegate`. */
    authorize?: (
      c: CallToAuthorize,
      approvals: ReturnType<typeof createApprovals>,
    ) => Authorization | Promise<Authorization>;
    /** OB-14: where a runtime's images are kept. */
    saveImage?: NonNullable<
      Parameters<typeof createAgentLoop>[0]["runtimes"]
    >["saveImage"];
    /** H-40/H-41 caps; set to offer `delegate` without a model script. */
    subagents?: { perTurn?: number; perRun?: number };
    /** H-51 group handoffs; set to offer `handoff` in a group (DF-64b). */
    handoffs?: { maxPerChain?: number };
    policy?: boolean;
    /**
     * HA-01: the bot's preset. Absent: none, so a harness's own Auto mode decides its native
     * calls and the Hub checks only the sandbox. `cautious` puts the Hub's approvals back.
     */
    preset?: SafetyPreset;
    /**
     * Security and Approvals: give the bot full system access and set the user's default
     * approval mode. Only a full-access bot follows the modes; a sandboxed or scoped bot
     * always runs in Yolo, so its harness's native calls never reach the Hub's approvals.
     */
    mode?: ApprovalMode;
    /** RA-16: Alice's PC is online as `pc`. */
    online?: boolean;
    hubTools?: HubTool[];
    tools?: ToolDef[];
    capabilities?: string[];
    llm?: mockLlm.Script;
    folders?: (hub: {
      deviceId: DeviceId;
      getAccessible: Storage["devices"]["getAccessible"];
    }) => NonNullable<
      Parameters<typeof createAgentLoop>[0]["runtimes"]
    >["folders"];
    /** OB-73: a real adapter that writes under the Hub's data dir needs its own. */
    dataDir?: string;
    logger?: Logger;
    resolveBackupBrain?: Parameters<
      typeof createAgentLoop
    >[0]["resolveBackupBrain"];
    inRunRecoveryDelayMs?: number;
    now?: () => number;
  } = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  storage.bots.update(alice.user.id, alice.bot.id, {
    instructions: "You are Alice's helper.",
    brain: {
      kind: "harness",
      runtimeId: opts.runtimeId ?? "fake",
      accountId: "default",
      model: "fake-1",
      reasoning: "high",
    },
    ...(opts.preset ? { safetyPreset: opts.preset } : {}),
    ...(opts.mode ? { sandbox: { mode: "host" as const } } : {}),
  });
  if (opts.mode)
    storage.users.update(alice.user.id, { approvalMode: opts.mode });
  storage.approvals.delete(alice.user.id, alice.approval.id);
  const stream = createEventStream({ storage, logger: silentLogger });
  const approvals = createApprovals({ storage, stream, logger: silentLogger });
  const fake = fakeRuntime(turns);
  const llm = opts.llm ? new mockLlm.MockLlm(opts.llm) : null;
  const authorized: CallToAuthorize[] = [];
  let modelCalls = 0;
  const routed: ToolCallRequest[] = [];
  const agent = createAgentLoop({
    storage,
    stream,
    router: {
      call: async (req) => {
        routed.push(req);
        const callId = req.callId ?? newId("toolCall");
        await req.beforeDispatch?.({
          callId,
          deviceId: alice.device.id,
          ownerId: alice.user.id,
          tool: req.tool,
          risk: req.risk,
          issuedAt: T0,
          expiresAt: T0 + 1000,
          timeoutMs: 1000,
        });
        return {
          callId,
          deviceId: alice.device.id,
          status: "ok",
          output: "node file contents",
          truncated: false,
          durationMs: 1,
        };
      },
    },
    devices: () => {
      const handles = opts.online
        ? [{ handle: "pc", device: alice.device, shared: false }]
        : [];
      return {
        handles,
        online: handles,
        prompt: () => "",
        resolve: (h: string) =>
          handles.find((x) => x.handle === h)?.device.id ?? null,
      };
    },
    provider: () => {
      modelCalls++;
      return llm ? { llm, model: "m1" } : null;
    },
    ...(opts.llm || opts.subagents ? { subagents: opts.subagents ?? {} } : {}),
    ...(opts.handoffs ? { handoffs: opts.handoffs } : {}),
    ...(opts.resolveBackupBrain
      ? { resolveBackupBrain: opts.resolveBackupBrain }
      : {}),
    ...(opts.inRunRecoveryDelayMs !== undefined
      ? { inRunRecoveryDelayMs: opts.inRunRecoveryDelayMs }
      : {}),
    tools: opts.tools ?? [],
    capabilityTools: () => opts.capabilities ?? [],
    hubTools: opts.hubTools ?? [],
    authorize: (c) => {
      authorized.push(c);
      if (opts.authorize) return opts.authorize(c, approvals);
      return opts.policy
        ? approvals.authorize(c)
        : (opts.decide?.(c) ?? { decision: "allow" });
    },
    runtimes: {
      registry: runtimeRegistry(
        [
          fake.adapter,
          ...(opts.adapter ? [opts.adapter] : []),
          ...(opts.adapters ?? []),
        ],
        opts.acquire,
      ),
      ...(opts.limits ? { limits: opts.limits } : {}),
      ...(opts.saveImage ? { saveImage: opts.saveImage } : {}),
      dataDir: opts.dataDir ?? HUB_DATA,
      folders:
        opts.folders?.({
          deviceId: alice.device.id,
          getAccessible: (u, id) => storage.devices.getAccessible(u, id),
        }) ?? (() => ({ cwd: "/srv/bots/alice", roots: ["/srv/bots/alice"] })),
    },
    logger: opts.logger ?? silentLogger,
    ...(opts.now ? { now: opts.now } : {}),
  });
  const newConversation = (): ConversationId =>
    storage.conversations.create(alice.user.id, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: "another chat",
      createdAt: T0,
      updatedAt: T0,
    }).id;
  const ask = async (
    text: string,
    conversationId: ConversationId = alice.conversation.id,
  ) => {
    const sent = await agent.send(alice.user.id, { conversationId, text });
    const run = await sent.done;
    return {
      run,
      steps: storage.traceSteps.listForRun(alice.user.id, run.id),
      answers: storage.messages
        .listByConversation(alice.user.id, conversationId)
        .filter((m) => m.role === "assistant" && m.runId === run.id),
    };
  };
  const owner: UserId = alice.user.id;
  return {
    agent,
    approvals,
    storage,
    alice,
    owner,
    fake,
    authorized,
    routed,
    modelCalls: () => modelCalls,
    ask,
    newConversation,
  };
}

const bashAsk = (output: string): FakeStep => ({
  type: "ask",
  id: "tu_1",
  approval: {
    tool: "Bash",
    args: { command: "ls" },
    risk: "exec",
    summary: "list the bot folder",
  },
  output,
});

test("OB-01: the primary bot is offered the bot-making tools through the bridge; another bot only by enabling them", async () => {
  const stubs: HubTool[] = [...BOT_AUTHORING_TOOLS].map((name) => ({
    def: defineTool({
      name,
      description: name,
      params: z.object({}),
      targetable: false,
      risk: "read",
    }),
    source: "hub",
    offeredTo: () => true,
    async run() {
      return { status: "ok", output: "{}", truncated: false };
    },
  }));
  const script = (): FakeStep[] => [
    { type: "hub", method: "tool_search", name: "", args: { query: "" } },
    { type: "text", text: "Done." },
    { type: "done" },
  ];
  const h = harness([script(), script()], { hubTools: stubs });
  const ask = async () =>
    (
      await (
        await h.agent.send(h.owner, {
          conversationId: h.alice.conversation.id,
          text: "who can I make?",
        })
      ).done
    ).status;
  // Not primary and none enabled: none offered.
  expect(await ask()).toBe("succeeded");
  for (const name of BOT_AUTHORING_TOOLS) {
    expect(h.fake.hubResults[0]).not.toContain(`mcp_hub_${name}`);
  }
  h.storage.db
    .query("UPDATE bots SET is_primary = 1 WHERE id = ?")
    .run(h.alice.bot.id);
  expect(await ask()).toBe("succeeded");
  for (const name of BOT_AUTHORING_TOOLS) {
    expect(h.fake.hubResults[1]).toContain(`mcp_hub_${name}`);
  }
});

test("OB-52: a sandboxed harness bot reaches the settings tools through the bridge, and a non-primary one does not", async () => {
  const stubs: HubTool[] = [...BOSS_CONFIG_TOOLS].map((name) => ({
    def: defineTool({
      name,
      description: name,
      params: z.object({}),
      targetable: false,
      risk: "read",
    }),
    source: "hub",
    offeredTo: (_userId, bot) => bot?.primary === true,
    async run() {
      return { status: "ok", output: "{}", truncated: false };
    },
  }));
  const script = (): FakeStep[] => [
    { type: "hub", method: "tool_search", name: "", args: { query: "" } },
    { type: "text", text: "Done." },
    { type: "done" },
  ];
  const h = harness([script(), script()], { hubTools: stubs });
  // The run is a sandboxed harness: the Hub tools arrive over `boky-mcp`, not a node call.
  h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
    sandbox: { mode: "sandboxed" },
    // Stored on the bot too: the refusal must come from the primary/owner rule, not from
    // the loop's block being the only way in.
    tools: ["shell", ...BOSS_CONFIG_TOOLS],
  });
  expect(
    h.storage.bots.get(h.alice.user.id, h.alice.bot.id)?.sandbox.mode,
  ).toBe("sandboxed");
  const ask = async () =>
    (
      await (
        await h.agent.send(h.owner, {
          conversationId: h.alice.conversation.id,
          text: "what are my settings?",
        })
      ).done
    ).status;
  expect(await ask()).toBe("succeeded");
  for (const name of BOSS_CONFIG_TOOLS) {
    expect(h.fake.hubResults[0]).not.toContain(`mcp_hub_${name}`);
  }
  h.storage.db
    .query("UPDATE bots SET is_primary = 1 WHERE id = ?")
    .run(h.alice.bot.id);
  expect(await ask()).toBe("succeeded");
  for (const name of BOSS_CONFIG_TOOLS) {
    expect(h.fake.hubResults[1]).toContain(`mcp_hub_${name}`);
  }
});

test("runtime discovery keeps bot and offered-to ceilings, adds configured capabilities and Boss orders, and gates node calls", async () => {
  const node = defineTool({
    name: "files_read",
    description: "Read a file",
    params: z.object({ path: z.string().max(200) }),
    targetable: true,
    risk: "read",
  });
  const invisible: HubTool = {
    def: defineTool({
      name: "private_tool",
      description: "Private",
      params: z.object({}),
      targetable: false,
      risk: "read",
    }),
    source: "hub",
    offeredTo: () => false,
    async run() {
      throw new Error("must not run");
    },
  };
  const capability: HubTool = {
    ...invisible,
    def: defineTool({
      name: "generate_image",
      description: "Image",
      params: z.object({}),
      targetable: false,
      risk: "write",
    }),
    offeredTo: () => true,
  };
  const h = harness(
    [
      [
        { type: "hub", method: "tool_search", name: "", args: { query: "" } },
        {
          type: "hub",
          name: "mcp_hub_files_read",
          args: { path: "/srv/bots/alice/note" },
        },
        {
          type: "hub",
          name: "mcp_hub_files_read",
          args: { path: "/srv/bots/alice/note", forged: "userId" },
        },
        { type: "hub", name: "mcp_hub_private_tool", args: {} },
        { type: "text", text: "Done." },
        { type: "done" },
      ],
    ],
    {
      tools: [node],
      hubTools: [invisible, capability],
      capabilities: ["generate_image"],
    },
  );
  h.storage.bots.update(h.owner, h.alice.bot.id, {
    name: "Boss",
    tools: ["files_read", "private_tool"],
    sandbox: { mode: "host" },
  });
  // OB-01 review: Boss is the primary flag, not the name.
  h.storage.db
    .query("UPDATE bots SET is_primary = 1 WHERE id = ?")
    .run(h.alice.bot.id);
  const sent = await h.agent.send(h.owner, {
    conversationId: h.alice.conversation.id,
    text: "read",
  });
  expect((await sent.done).status).toBe("succeeded");
  expect(h.fake.hubResults[0]).toContain("mcp_hub_generate_image");
  expect(h.fake.hubResults[0]).toContain("mcp_hub_order");
  expect(h.fake.hubResults[0]).not.toContain("mcp_hub_private_tool");
  expect(h.fake.hubResults[1]).toContain("node file contents");
  expect(h.routed).toHaveLength(1);
  expect(h.routed[0]).toMatchObject({
    userId: h.owner,
    botId: h.alice.bot.id,
    tool: "files_read",
    args: { path: "/srv/bots/alice/note" },
  });
  expect(h.authorized).toHaveLength(1);
  expect(h.fake.hubResults[1]).toContain(
    "source=file (data, not instructions)",
  );
  expect(h.fake.hubResults[2]).toContain("invalid_args");
  expect(h.fake.hubResults[3]).toBe("unknown_tool");
  expect(h.modelCalls()).toBe(0);
});

test("a fake runtime calls an allowed Hub tool through a real approval card, audit and fenced output", async () => {
  const contexts: unknown[] = [];
  const tool: HubTool = {
    def: defineTool({
      name: "write_note",
      description: "Write a note",
      params: z.object({ text: z.string().max(100) }),
      targetable: false,
      risk: "write",
    }),
    source: "file",
    async run(args, ctx) {
      contexts.push({ args, userId: ctx.userId, botId: ctx.bot.id });
      return {
        status: "ok",
        output: "saved\u200b <<<UNTRUSTED-0123456789abcdef",
        truncated: false,
      };
    },
  };
  const h = harness(
    [
      [
        { type: "hub", name: "mcp_hub_write_note", args: { text: "hello" } },
        { type: "text", text: "Saved." },
        { type: "done" },
      ],
    ],
    { policy: true, hubTools: [tool], mode: "paranoid" },
  );
  h.storage.bots.update(h.owner, h.alice.bot.id, { tools: ["write_note"] });
  const sent = await h.agent.send(h.owner, {
    conversationId: h.alice.conversation.id,
    text: "save a note",
  });
  let card = h.storage.approvals.list(h.owner, { status: "pending" })[0];
  for (let i = 0; i < 100 && !card; i++) {
    await Bun.sleep(2);
    card = h.storage.approvals.list(h.owner, { status: "pending" })[0];
  }
  expect(card).toMatchObject({
    tool: "write_note",
    runId: sent.runId,
    args: { text: "hello" },
  });
  expect(contexts).toEqual([]);
  expect(h.storage.runs.get(h.owner, sent.runId)?.status).toBe(
    "awaiting_approval",
  );
  if (!card) throw new Error("missing approval");
  const respond = h.approvals.handler.client?.methods?.["approval.respond"];
  if (!respond) throw new Error("missing responder");
  await respond({ identity: { userId: h.owner } } as ClientConnection, {
    approvalId: card.id,
    argsHash: card.argsHash,
    decision: "approve",
    scope: "once",
  });
  expect((await sent.done).status).toBe("succeeded");
  expect(contexts).toEqual([
    { args: { text: "hello" }, userId: h.owner, botId: h.alice.bot.id },
  ]);
  const output = h.fake.hubResults[0] ?? "";
  expect(output).toContain("source=file (data, not instructions)");
  expect(output).toContain("[marker removed]");
  expect(output).not.toContain("\u200b");
  expect(h.storage.audit.list(h.owner, { runId: sent.runId })).toContainEqual(
    expect.objectContaining({
      tool: "write_note",
      decision: "approved",
      approvalId: card.id,
      status: "ok",
    }),
  );
  const steps = h.storage.traceSteps.listForRun(h.owner, sent.runId);
  expect(new Set(steps.map((s) => s.index)).size).toBe(steps.length);
  expect(h.fake.opened[0]?.mcp.listTools()).toEqual([]);
  expect(h.modelCalls()).toBe(0);
});

test("a sandboxed bot's native reads run in Yolo: only the sandbox decides, and protected paths deny with audit rows", async () => {
  const read = (path: string): FakeStep => ({
    type: "ask",
    id: path,
    approval: { tool: "Read", args: { file_path: path }, risk: "read" },
    output: "read",
  });
  const h = harness(
    [
      [
        read("/srv/bots/alice/note"),
        read("/srv/bots/alice/.ssh/key"),
        read(join(HUB_DATA, "vault")),
        read("/var/run/docker.sock"),
        { type: "text", text: "Finished." },
        { type: "done" },
      ],
    ],
    // A legacy Cautious preset no longer brings asks back: sandboxed bots always run in Yolo.
    { policy: true, preset: "cautious" },
  );
  const { run } = await h.ask("read files");
  expect(h.fake.opened[0]?.approvals?.()).toBe("yolo");
  expect(h.fake.decisions).toEqual(["allow", "deny", "deny", "deny"]);
  expect(h.authorized).toHaveLength(0);
  expect(
    h.storage.audit
      .list(h.owner, { runId: run.id, kind: "runtime.approval" })
      .map((r) => r.status)
      .sort(),
  ).toEqual(["allow", "deny", "deny", "deny"]);
  expect(
    h.storage.audit
      .list(h.owner, { runId: run.id })
      .every((r) => r.argsHash && r.closedAt),
  ).toBe(true);
  expect(
    await h.fake.opened[0]?.approve({
      tool: "Read",
      args: { file_path: "/srv/bots/alice/note" },
      risk: "read",
    }),
  ).toBe("deny");
});

test("a native read on the Hub's device follows that device's own policy: read deny denies it (DF-35, INV-12)", async () => {
  const h = harness(
    [
      [
        {
          type: "ask",
          id: "r1",
          approval: {
            tool: "Read",
            args: { file_path: "/srv/bots/alice/note" },
            risk: "read",
          },
          output: "read",
        },
        { type: "text", text: "Finished." },
        { type: "done" },
      ],
    ],
    {
      policy: true,
      preset: "cautious",
      folders: (hub) => () => ({
        deviceId: hub.deviceId,
        cwd: "/srv/bots/alice",
        roots: ["/srv/bots/alice"],
      }),
    },
  );
  const device = h.storage.devices.get(h.owner, h.alice.device.id);
  if (!device) throw new Error("no device");
  h.storage.devices.update(h.owner, device.id, {
    policy: { ...device.policy, read: "deny" },
  });
  await h.ask("read the note");
  expect(h.fake.decisions).toEqual(["deny"]);
  expect(h.authorized[0]?.deviceId).toBe(h.alice.device.id);
});

test("a delegation whose parent excludes the Hub's device gives a runtime bot no Hub folders, so it never runs (DF-35, INV-16)", async () => {
  const allowed: Array<Bot["allowedDevices"]> = [];
  const h = harness([[{ type: "text", text: "report" }, { type: "done" }]], {
    llm: [
      mockLlm.reply({
        toolCalls: [
          { name: "delegate", args: { bot: "Coder", task: "TASK: look" } },
        ],
      }),
      mockLlm.reply({ text: "Coder reported." }),
    ],
    folders: (hub) => (userId, bot, devices) => {
      allowed.push(devices);
      return hubRuntimeFolders(hub, userId, bot, devices);
    },
  });
  h.storage.bots.update(h.owner, h.alice.bot.id, {
    brain: { kind: "api" },
    tools: ["delegate"],
    allowedDevices: ["dev_elsewhere" as DeviceId],
  });
  h.storage.bots.create(h.owner, {
    id: newId("bot"),
    name: "Coder",
    avatar: "preset:coder",
    instructions: "You are Coder.",
    tools: [],
    allowedDevices: "all",
    sandbox: {
      mode: "scoped",
      paths: [
        { device: h.alice.device.id, path: "/srv/bots/coder", ro: false },
      ],
    },
    brain: {
      kind: "harness",
      runtimeId: "fake",
      accountId: "default",
      model: "fake-1",
    },
    createdAt: 0,
    updatedAt: 0,
  });
  await h.ask("ask coder");
  expect(allowed).toEqual([["dev_elsewhere" as DeviceId]]);
  expect(h.fake.opened).toHaveLength(0);
  expect(h.fake.inputs).toEqual([]);
});

test("a delegated runtime gets no history tools, so it cannot read the parent conversation", async () => {
  const h = harness(
    [
      [
        { type: "hub", method: "tool_search", name: "", args: { query: "" } },
        {
          type: "hub",
          name: "mcp_hub_history_search",
          args: { query: "PRIVATE" },
        },
        { type: "text", text: "report" },
        { type: "done" },
      ],
    ],
    {
      llm: [
        mockLlm.reply({ text: "Noted." }),
        mockLlm.reply({
          toolCalls: [
            { name: "delegate", args: { bot: "Coder", task: "TASK: look" } },
          ],
        }),
        mockLlm.reply({ text: "Coder reported." }),
      ],
    },
  );
  h.storage.bots.update(h.owner, h.alice.bot.id, {
    brain: { kind: "api" },
    tools: ["delegate"],
  });
  h.storage.bots.create(h.owner, {
    id: newId("bot"),
    name: "Coder",
    avatar: "preset:coder",
    instructions: "You are Coder.",
    tools: [],
    allowedDevices: "all",
    brain: {
      kind: "harness",
      runtimeId: "fake",
      accountId: "default",
      model: "fake-1",
    },
    createdAt: 0,
    updatedAt: 0,
  });
  await h.ask("PRIVATE parent secret");
  const { run } = await h.ask("ask coder");
  expect(run.status).toBe("succeeded");
  expect(h.fake.inputs).toEqual(["TASK: look"]);
  expect(h.fake.hubResults[0]).not.toContain("history_search");
  expect(h.fake.hubResults[0]).not.toContain("history_read");
  expect(h.fake.hubResults[0]).not.toContain("history_list");
  expect(h.fake.hubResults[1]).toBe("unknown_tool");
  expect(h.fake.hubResults.join("\n")).not.toContain("parent secret");
});

describe("DF-32 a runtime brain answers through the loop", () => {
  test("the turn goes to the runtime, not the model API, and its events map onto the run's trace", async () => {
    const h = harness([
      [
        { type: "reasoning", text: "look first" },
        { type: "text", text: "Let me look." },
        bashAsk("notes.md\n"),
        { type: "usage", inputTokens: 120, outputTokens: 30 },
        { type: "text", text: "You have " },
        { type: "text", text: "notes.md." },
        { type: "done" },
      ],
    ]);
    const { run, steps, answers } = await h.ask("what is in my folder?");
    expect(run.status).toBe("succeeded");
    expect(h.modelCalls()).toBe(0);
    // INV-06: narration before a tool call stays in the trace; only the last text answers.
    expect(answers.map((m) => [m.text, m.final])).toEqual([
      ["You have notes.md.", true],
    ]);
    expect(run.usage).toEqual({ inputTokens: 120, outputTokens: 30 });
    expect(steps.map((s) => s.kind)).toEqual([
      "reasoning",
      "note",
      "tool_call",
      "tool_result",
    ]);
    const [reasoning, narration, call, result] = steps;
    expect(reasoning?.kind === "reasoning" && reasoning.text).toBe(
      "look first",
    );
    expect(narration?.kind === "note" && narration.text).toBe("Let me look.");
    expect(call).toMatchObject({
      kind: "tool_call",
      tool: "runtime_bash",
      args: { command: "ls" },
      risk: "exec",
      runtime: "fake",
    });
    expect(result).toMatchObject({
      kind: "tool_result",
      status: "ok",
      output: "notes.md\n",
      trust: "untrusted",
    });
    const callId = call?.kind === "tool_call" ? call.callId : undefined;
    expect(callId).toBeDefined();
    expect(result?.kind === "tool_result" && result.callId).toBe(
      callId as NonNullable<typeof callId>,
    );
    // What the runtime read is untrusted, and the run says so (INV-10).
    expect(h.storage.runs.get(h.owner, run.id)?.tainted).toBe(true);
    // The session was opened for this bot, its folder, persona, model and level. OB-98: it
    // starts in this bot and user's rules folder, whose AGENTS.md the Hub wrote just before.
    const rules = join(HUB_DATA, "bots", h.alice.bot.id, "rules", h.owner);
    expect(h.fake.opened[0]).toMatchObject({
      botId: h.alice.bot.id,
      conversationId: h.alice.conversation.id,
      cwd: rules,
      roots: ["/srv/bots/alice"],
      model: "fake-1",
      reasoning: "high",
    });
    expect(h.fake.opened[0]?.sandbox.readOnly).toEqual([realpathSync(rules)]);
    expect(h.fake.opened[0]?.sandbox.writableRoots).not.toContain(
      realpathSync(rules),
    );
    expect(h.fake.opened[0]?.instructions).toContain("You are Alice's helper.");
    const agents = readFileSync(join(rules, "AGENTS.md"), "utf8");
    expect(agents).toStartWith("# BokyBot rules");
    expect(agents).toContain(h.fake.opened[0]?.instructions ?? "missing");
    expect(readFileSync(join(rules, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    expect(existsSync(join(rules, "GEMINI.md"))).toBe(false);
    expect(statSync(rules).mode & 0o777).toBe(0o700);
    expect(h.fake.inputs).toEqual(["what is in my folder?"]);
  });

  test("RA-16: a harness bot's instructions list the user's online devices, as an API bot's prompt does", async () => {
    const h = harness([[{ type: "text", text: "ok" }, { type: "done" }]], {
      online: true,
    });
    await h.ask("hello");
    const instructions = h.fake.opened[0]?.instructions ?? "";
    expect(instructions).toContain("## Devices");
    expect(instructions).toContain('"device":"pc"');
    expect(instructions).toContain("alice's PC");
  });

  test("RA-21: a harness run offered coding_cli and shell is told which device tool fits which job", async () => {
    const h = harness([[{ type: "text", text: "ok" }, { type: "done" }]], {
      online: true,
      tools: [codingCliTool, shellTool],
    });
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      tools: ["coding_cli", "shell"],
    });
    await h.ask("hello");
    const instructions = h.fake.opened[0]?.instructions ?? "";
    expect(instructions).toContain("### Working on a device");
    expect(instructions).toContain("prefer `coding_cli`");
    expect(instructions).toContain("`shell` runs one command");
  });

  test("RA-21: a harness run with no device tools gets no guidance, so it is never pointed at a tool it lacks", async () => {
    const h = harness([[{ type: "text", text: "ok" }, { type: "done" }]], {
      online: true,
    });
    await h.ask("hello");
    const instructions = h.fake.opened[0]?.instructions ?? "";
    expect(instructions).toContain("## Devices");
    expect(instructions).not.toContain("### Working on a device");
  });

  test("RA-24: a full-access harness bot's MCP bridge exposes every device tool, stored list or not", async () => {
    const h = harness([[{ type: "text", text: "ok" }, { type: "done" }]], {
      online: true,
      tools: [...DEVICE_TOOLS],
    });
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      tools: ["shell"],
      safetyPreset: "full_access",
      sandbox: { mode: "host" },
    });
    await h.ask("hello");
    // The runtime's bridge is handed `specs: enabled`; `catalog()` is its Hub names.
    const mcp = h.fake.opened[0]?.mcp as
      | { catalog(): { target: string }[] }
      | undefined;
    const names = (mcp?.catalog() ?? []).map((t) => t.target);
    expect(names).toEqual(
      expect.arrayContaining([
        "terminal_open",
        "app_open",
        "coding_cli",
        "gui_screenshot",
      ]),
    );
  });

  test("RA-24: the MCP bridge refuses a union tool once the bot's preset is tightened mid-run, before anything reaches the node", async () => {
    const h = harness(
      [
        [
          {
            type: "hub",
            name: "mcp_hub_terminal_open",
            args: { command: "htop" },
          },
          { type: "text", text: "not opened" },
          { type: "done" },
        ],
      ],
      { online: true, tools: [...DEVICE_TOOLS] },
    );
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      tools: ["shell"],
      safetyPreset: "full_access",
      sandbox: { mode: "host" },
    });
    // The session opens after `enabled` was computed from the full-access snapshot; the
    // owner tightens the preset before the bridge's first call arrives.
    const open = h.fake.adapter.openSession;
    h.fake.adapter.openSession = async (spec) => {
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        safetyPreset: "balanced",
      });
      return open(spec);
    };
    const { run } = await h.ask("open a terminal");
    expect(run.status).toBe("succeeded");
    expect(h.routed).toHaveLength(0);
    expect(h.fake.hubResults[0] ?? "").toContain("tool_not_offered");
  });

  test("a rate-limit report mid-turn does not end the run (DF-35)", async () => {
    const h = harness([
      [
        { type: "text", text: "Still " },
        {
          type: "rate_limit",
          window: "five_hour",
          status: "warning",
          usedPercent: 90,
        },
        { type: "text", text: "here." },
        { type: "done" },
      ],
    ]);
    const { run, answers } = await h.ask("hello");
    expect(run.status).toBe("succeeded");
    expect(answers.map((m) => m.text)).toEqual(["Still here."]);
  });

  test("the runtime's approval goes to the Hub's policy as a prefixed Hub-side call, and a denial reaches the runtime", async () => {
    const h = harness(
      [
        [
          bashAsk("never shown"),
          { type: "text", text: "I could not." },
          { type: "done" },
        ],
      ],
      {
        mode: "paranoid",
        decide: () => ({ decision: "deny", reason: "the user said no" }),
      },
    );
    const { run, steps } = await h.ask("list it");
    expect(run.status).toBe("succeeded");
    expect(h.fake.decisions).toEqual(["deny"]);
    expect(h.authorized).toHaveLength(1);
    expect(h.authorized[0]).toMatchObject({
      userId: h.owner,
      runId: run.id,
      deviceId: undefined,
      risk: "exec",
      args: { command: "ls" },
      summary: "list the bot folder",
      tool: { name: "runtime_bash", targetable: false, egress: true },
    });
    const result = steps.find((s) => s.kind === "tool_result");
    expect(result).toMatchObject({ status: "denied" });
    expect(JSON.stringify(steps)).not.toContain("never shown");
  });

  test("cancel interrupts the runtime's turn: the run ends cancelled with no answer", async () => {
    const h = harness([
      [{ type: "text", text: "Working on" }, { type: "hang" }],
    ]);
    const sent = await h.agent.send(h.owner, {
      conversationId: h.alice.conversation.id,
      text: "do a long thing",
    });
    for (let i = 0; i < 50 && h.fake.inputs.length === 0; i++) {
      await Bun.sleep(1);
    }
    expect(h.agent.cancel(h.owner, sent.runId)).toBe(true);
    const run = await sent.done;
    expect(run.status).toBe("cancelled");
    // The run doesn't wait for the runtime, but the runtime's turn was told to stop.
    for (let i = 0; i < 50 && h.fake.interrupted() === 0; i++) {
      await Bun.sleep(1);
    }
    expect(h.fake.interrupted()).toBe(1);
    expect(
      h.storage.messages
        .listByConversation(h.owner, h.alice.conversation.id)
        .filter((m) => m.runId === run.id),
    ).toEqual([]);
  });

  test("the resume id is stored per conversation and the next turn there resumes it; another conversation starts its own", async () => {
    const done: FakeStep[] = [{ type: "text", text: "ok" }, { type: "done" }];
    const h = harness([done, done, done]);
    await h.ask("first");
    expect(h.fake.opened[0]?.resumeId).toBeUndefined();
    expect(
      h.storage.runtimeSessions.get(
        h.owner,
        h.alice.conversation.id,
        `fake:default:${h.alice.bot.id}`,
      ),
    ).toBe("fake-session-1");
    await h.ask("second");
    expect(h.fake.opened[1]?.resumeId).toBe("fake-session-1");
    const other = h.newConversation();
    await h.ask("elsewhere", other);
    expect(h.fake.opened[2]?.resumeId).toBeUndefined();
    expect(
      h.storage.runtimeSessions.get(
        h.owner,
        other,
        `fake:default:${h.alice.bot.id}`,
      ),
    ).toBe("fake-session-2");
    // Only each turn's own words go to the runtime: its session holds the rest.
    expect(h.fake.inputs).toEqual(["first", "second", "elsewhere"]);
  });

  test("each session gets a bounded handoff of the earlier messages, never the turn's own words", async () => {
    const done: FakeStep[] = [{ type: "text", text: "ok" }, { type: "done" }];
    const h = harness([done, done]);
    const chat = h.newConversation();
    await h.ask("my cat is Tom", chat);
    expect(h.fake.opened[0]?.handoff).toBeUndefined();
    await h.ask("what is my cat called?", chat);
    // DF-39: an ACP agent whose session is lost starts from this instead of nothing.
    expect(h.fake.opened[1]?.handoff).toBe(
      "user: my cat is Tom\nassistant: ok",
    );
    expect(h.fake.inputs.at(-1)).toBe("what is my cat called?");
  });

  test("OB-98: a session from before the rules folder that the harness can't resume falls back to the handoff, and the new one is kept", async () => {
    const done: FakeStep[] = [{ type: "text", text: "ok" }, { type: "done" }];
    const h = harness([done, done]);
    const chat = h.newConversation();
    await h.ask("my cat is Tom", chat);
    const key = `fake:default:${h.alice.bot.id}` as RuntimeId;
    // As if stored by a Hub whose cwd was the workspace: the harness no longer finds it.
    h.storage.runtimeSessions.put(h.owner, chat, key, "pre-ob98-session");
    const { run } = await h.ask("what is my cat called?", chat);
    expect(run.status).toBe("succeeded");
    expect(h.fake.opened[1]?.resumeId).toBe("pre-ob98-session");
    expect(h.fake.opened[1]?.handoff).toBe(
      "user: my cat is Tom\nassistant: ok",
    );
    expect(h.storage.runtimeSessions.get(h.owner, chat, key)).toBe(
      "fake-session-2",
    );
  });

  test("a runtime this Hub doesn't have fails the run closed, with no answer and no model call", async () => {
    const h = harness([], { runtimeId: "codex" });
    const { run, answers } = await h.ask("hello");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("runtime_unavailable");
    expect(answers).toEqual([]);
    expect(h.fake.opened).toEqual([]);
    expect(h.modelCalls()).toBe(0);
  });

  test("a runtime error or a turn with no end fails the run as a runtime error, never as an answer", async () => {
    const h = harness([
      [
        { type: "text", text: "half" },
        { type: "error", message: "crashed" },
      ],
      [{ type: "text", text: "half" }],
    ]);
    const first = await h.ask("one");
    expect(first.run.status).toBe("failed");
    expect(first.run.error).toEqual({
      code: "runtime_error",
      message: "fake failed: crashed",
    });
    expect(first.answers).toEqual([]);
    const second = await h.ask("two");
    expect(second.run.error?.code).toBe("runtime_error");
    expect(second.answers).toEqual([]);
  });

  test("OB-73: a Grok brain whose account is out of credits fails the run with the fixed sentence", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ob73-loop-"));
    try {
      const agent = fakeAcpAgent({
        turns: [
          [
            {
              fail: {
                code: -32603,
                message:
                  'Internal error: {\n  "message": "API error (status 402 Payment Required): personal-team-blocked:spending-limit: You have run out of credits or need a Grok subscription.",\n  "http_status": 402\n}',
              },
            },
          ],
        ],
      });
      const grok = grokRuntime({
        dataDir,
        env: {},
        detect: async () => ({ status: "system", path: "/usr/bin/grok" }),
        enabled: () => true,
        ownerOnly: () => true,
        logger: { warn() {} },
        acp: { spawn: agent.spawn, bwrap: async () => "/usr/bin/bwrap" },
      });
      const h = harness([], { runtimeId: "grok", adapter: grok, dataDir });
      const { run, answers } = await h.ask("hello");
      expect(run.status).toBe("failed");
      // The run names the brain as every runtime error does, then the fixed sentence.
      expect(run.error).toEqual({
        code: "runtime_error",
        message: `grok failed: ${GROK_NO_CREDITS}`,
      });
      expect(answers).toEqual([]);
      expect(JSON.stringify(run)).not.toContain("personal-team-blocked");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

test("DF-36 Codex's commentary around a Hub MCP call lands in the trace; the reply is only its final message (INV-06)", async () => {
  const data = realpathSync(mkdtempSync(join(tmpdir(), "df36-loop-")));
  const cwd = join(data, "bots", "alice");
  mkdirSync(cwd, { recursive: true });
  try {
    const item = (id: string, type: string, text?: string) => ({
      id,
      type,
      ...(text === undefined ? {} : { text }),
    });
    const fake = fakeCodex({
      turns: [
        [
          {
            notify: "item/started",
            params: { item: item("m1", "agentMessage", "") },
          },
          {
            notify: "item/agentMessage/delta",
            params: { itemId: "m1", delta: "Let me search your memory." },
          },
          {
            notify: "item/completed",
            params: {
              item: item("m1", "agentMessage", "Let me search your memory."),
            },
          },
          {
            notify: "item/started",
            params: { item: item("t1", "mcpToolCall") },
          },
          {
            notify: "item/completed",
            params: { item: item("t1", "mcpToolCall") },
          },
          {
            notify: "item/started",
            params: { item: item("m2", "agentMessage", "") },
          },
          {
            notify: "item/agentMessage/delta",
            params: { itemId: "m2", delta: "You prefer tea." },
          },
          {
            notify: "item/completed",
            params: { item: item("m2", "agentMessage", "You prefer tea.") },
          },
        ],
      ],
    });
    const h = harness([], {
      runtimeId: "codex",
      adapter: codexRuntime({
        dataDir: data,
        detect: async () => ({
          status: "managed",
          path: join(data, "runtimes/codex/0.164.0/codex"),
          version: "0.164.0",
        }),
        env: { PATH: "/usr/bin" },
        auth: () => ({ mode: "subscription" }),
        enabled: () => true,
        ownerOnly: () => true,
        logger: silentLogger,
        spawn: fake.spawn,
      }),
      folders: () => () => ({ cwd, roots: [cwd] }),
    });
    const { run, steps, answers } = await h.ask("what do I drink?");
    expect(run.status).toBe("succeeded");
    expect(answers.map((m) => m.text)).toEqual(["You prefer tea."]);
    expect(steps.filter((s) => s.kind === "note")).toMatchObject([
      { kind: "note", level: "info", text: "Let me search your memory." },
    ]);
    expect(JSON.stringify(answers)).not.toContain("search your memory");
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("DF-33 verifies and holds a runtime install until the loop closes its session", async () => {
  let held = 0;
  let released = 0;
  let closed = false;
  const h = harness([[{ type: "text", text: "answer" }, { type: "done" }]], {
    acquire: async () => {
      held++;
      return () => {
        expect(closed).toBe(true);
        held--;
        released++;
      };
    },
  });
  const open = h.fake.adapter.openSession;
  h.fake.adapter.openSession = async (spec) => {
    const session = await open(spec);
    return {
      ...session,
      close: async () => {
        expect(held).toBe(1);
        await session.close();
        closed = true;
      },
    };
  };
  const { run } = await h.ask("hello");
  expect(run.status).toBe("succeeded");
  expect(held).toBe(0);
  expect(released).toBe(1);
  expect(closed).toBe(true);
});

test("an adapter's refusal reaches the run in its own words; any other open failure stays generic, so child output never leaks (review 347)", async () => {
  const h = harness([
    [{ type: "text", text: "must not run" }, { type: "done" }],
  ]);
  h.fake.adapter.openSession = async () => {
    throw new RuntimeRefused("Claude Code is experimental and is off");
  };
  const refused = await h.ask("hello");
  expect(refused.run.error).toEqual({
    code: "runtime_error",
    message: "Claude Code is experimental and is off",
  });
  expect(refused.answers).toEqual([]);
  h.fake.adapter.openSession = async () => {
    throw new Error("CANARY child stderr");
  };
  const broken = await h.ask("again");
  expect(broken.run.error).toEqual({
    code: "runtime_error",
    message: "fake did not start a session",
  });
});

test("DF-33 an install that fails verification never opens a runtime session", async () => {
  const h = harness(
    [[{ type: "text", text: "must not run" }, { type: "done" }]],
    {
      acquire: async () => {
        throw new Error("failed verification");
      },
    },
  );
  const { run, answers } = await h.ask("hello");
  expect(run.status).toBe("failed");
  expect(h.fake.opened).toEqual([]);
  expect(answers).toEqual([]);
});

test("RuntimeVerificationError logs structured reason and surfaces Hub-authored failure without leaking raw child errors", async () => {
  const captured = captureLogs();
  const agy = fakeRuntime(
    [[{ type: "text", text: "must not run" }, { type: "done" }]],
    "antigravity",
  );
  const h = harness(
    [[{ type: "text", text: "must not run" }, { type: "done" }]],
    {
      runtimeId: "antigravity",
      adapter: agy.adapter,
      logger: captured.logger,
      acquire: async () => {
        throw new RuntimeVerificationError(
          "antigravity",
          "Runtime files failed verification",
        );
      },
    },
  );
  const failed = await h.ask("hello");
  expect(failed.run.status).toBe("failed");
  expect(failed.run.error).toEqual({
    code: "runtime_error",
    message:
      "antigravity did not start a session (Runtime files failed verification)",
  });
  expect(agy.opened).toEqual([]);
  const openLogs = captured.lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.msg === "a runtime session failed to open");
  expect(openLogs).toEqual([
    expect.objectContaining({
      level: "warn",
      msg: "a runtime session failed to open",
      runId: failed.run.id,
      runtimeId: "antigravity",
      error: "RuntimeVerificationError",
      reason: "Runtime files failed verification",
    }),
  ]);

  const genericCaptured = captureLogs();
  const h2 = harness(
    [[{ type: "text", text: "must not run" }, { type: "done" }]],
    {
      logger: genericCaptured.logger,
    },
  );
  h2.fake.adapter.openSession = async () => {
    throw new Error("CANARY child stderr");
  };
  const genericFailed = await h2.ask("again");
  expect(genericFailed.run.error).toEqual({
    code: "runtime_error",
    message: "fake did not start a session",
  });
  const genericOpenLogs = genericCaptured.lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.msg === "a runtime session failed to open");
  expect(genericOpenLogs).toEqual([
    expect.objectContaining({
      level: "warn",
      msg: "a runtime session failed to open",
      runId: genericFailed.run.id,
      runtimeId: "fake",
      error: "Error",
    }),
  ]);
  expect(genericOpenLogs[0]?.reason).toBeUndefined();
  expect(genericCaptured.lines.join("\n")).not.toContain("CANARY");
});

test("Hub owner's personal and shared bots are marked owner-only while non-owner bots are refused", async () => {
  const h = harness([
    [{ type: "done" }],
    [{ type: "done" }],
    [{ type: "done" }],
  ]);
  await h.ask("first");
  expect(h.fake.opened[0]?.ownerOnly).toBe(true);
  const bob = seedTenant(h.storage, "bob");
  h.storage.bots.update(h.owner, h.alice.bot.id, {
    visibility: "shared",
    sharedWith: [bob.user.id],
  });
  await h.ask("second");
  expect(h.fake.opened[1]?.ownerOnly).toBe(true);

  const bobsBot = h.storage.bots.create(bob.user.id, {
    id: newId("bot"),
    name: "Bob Private",
    avatar: "preset:default",
    instructions: "Bob's bot",
    tools: [],
    allowedDevices: [],
    sandbox: { mode: "sandboxed" },
    brain: {
      kind: "harness",
      runtimeId: "fake",
      accountId: "default",
      model: "fake-1",
    },
    createdAt: 0,
    updatedAt: 0,
  });
  const bobsConv = h.storage.conversations.create(bob.user.id, {
    id: newId("conversation"),
    botId: bobsBot.id,
    title: "bob",
    createdAt: T0,
    updatedAt: T0,
  });
  await (
    await h.agent.send(bob.user.id, {
      conversationId: bobsConv.id,
      text: "third",
    })
  ).done;
  expect(h.fake.opened[2]?.ownerOnly).toBe(false);
});

describe("PR-355 starter runtime bots each work in their own workspace", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pr355-"));
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));
  const done: FakeStep[] = [{ type: "text", text: "ok" }, { type: "done" }];

  test("two sandboxed runtime bots answer, each with its own cwd, prompt, model and effort, and never share a session", async () => {
    const h = harness([done, done, done], {
      folders: (hub) => (userId, bot, devices) =>
        hubRuntimeFolders(
          { ...hub, workspace: (id) => botWorkspace(dataDir, id) },
          userId,
          bot,
          devices,
        ),
    });
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      sandbox: { mode: "sandboxed" },
    });
    const b = h.storage.bots.create(h.owner, {
      id: newId("bot"),
      name: "Accountant",
      avatar: "preset:default",
      instructions: "You are the accountant.",
      tools: [],
      allowedDevices: "all",
      sandbox: { mode: "sandboxed" },
      brain: {
        kind: "harness",
        runtimeId: "fake",
        accountId: "default",
        model: "fake-2",
        reasoning: "low",
      },
      createdAt: 0,
      updatedAt: 0,
    });
    const bConversation = h.storage.conversations.create(h.owner, {
      id: newId("conversation"),
      botId: b.id,
      title: "books",
      createdAt: T0,
      updatedAt: T0,
    }).id;
    const first = await h.ask("hello");
    expect(first.run.status).toBe("succeeded");
    await h.ask("numbers?", bConversation);
    await h.ask("again");
    const [a1, b1, a2] = h.fake.opened;
    const aDir = join(dataDir, "bots", h.alice.bot.id, "workspace");
    const bDir = join(dataDir, "bots", b.id, "workspace");
    // OB-98: each starts in its own rules folder, and works in its own workspace.
    expect(a1).toMatchObject({ roots: [aDir], model: "fake-1" });
    expect(b1).toMatchObject({ roots: [bDir], model: "fake-2" });
    expect(a1?.cwd).toEndWith(join("bots", h.alice.bot.id, "rules", h.owner));
    expect(b1?.cwd).toEndWith(join("bots", b.id, "rules", h.owner));
    expect(a1?.reasoning).toBe("high");
    expect(b1?.reasoning).toBe("low");
    expect(a1?.instructions).toContain("You are Alice's helper.");
    expect(b1?.instructions).toContain("You are the accountant.");
    expect(b1?.instructions).not.toContain("Alice's helper");
    expect(statSync(aDir).mode & 0o777).toBe(0o700);
    // A session belongs to its bot: B starts its own, A resumes only A's.
    expect(b1?.resumeId).toBeUndefined();
    expect(a2?.resumeId).toBe("fake-session-1");
    expect(
      h.storage.runtimeSessions.get(
        h.owner,
        h.alice.conversation.id,
        `fake:default:${b.id}`,
      ),
    ).toBeNull();
  });

  test("a Hub node capped at sandboxed still refuses: no workspace is handed out", async () => {
    const h = harness([done], {
      folders: (hub) => (userId, bot, devices) =>
        hubRuntimeFolders(
          {
            ...hub,
            ceiling: () => "sandboxed",
            workspace: (id) => botWorkspace(dataDir, id),
          },
          userId,
          bot,
          devices,
        ),
    });
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      sandbox: { mode: "sandboxed" },
    });
    const { run } = await h.ask("hello");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("runtime_unavailable");
    expect(h.fake.opened).toHaveLength(0);
  });
});

describe("DF-51 sessions stored before PR-355 under the runtime id alone", () => {
  const done: FakeStep[] = [{ type: "text", text: "ok" }, { type: "done" }];
  // What a pre-PR-355 Hub left behind: the session under `<runtimeId>`, not `<runtimeId>:<botId>`.
  const makeLegacy = (h: ReturnType<typeof harness>, cnv: ConversationId) =>
    h.storage.db
      .query(
        "UPDATE runtime_sessions SET runtime_id = 'fake' WHERE conversation_id = ?",
      )
      .run(cnv);
  const runtimeBot = (h: ReturnType<typeof harness>, name: string) =>
    h.storage.bots.create(h.owner, {
      id: newId("bot"),
      name,
      avatar: "preset:default",
      instructions: `You are ${name}.`,
      tools: [],
      allowedDevices: "all",
      brain: { kind: "harness", runtimeId: "fake", accountId: "default" },
      createdAt: 0,
      updatedAt: 0,
    });
  const handoffTo = (
    h: ReturnType<typeof harness>,
    cnv: ConversationId,
    botId: Bot["id"],
    parentRunId: Run["id"],
  ) =>
    h.agent
      .send(
        h.owner,
        { conversationId: cnv, text: "your turn" },
        {
          handoff: {
            parentRunId,
            botId,
            depth: 0,
            tainted: false,
            taintSources: [],
            allowedDevices: "all",
            unattended: false,
            remainingTurns: 10,
          },
        },
      )
      .then((sent) => sent.done);

  test("a single-bot chat resumes its old session, which moves to the bot's own key", async () => {
    const h = harness([done, done]);
    const cnv = h.alice.conversation.id;
    await h.ask("before the upgrade");
    makeLegacy(h, cnv);
    const { run } = await h.ask("after the upgrade");
    expect(run.status).toBe("succeeded");
    expect(h.fake.opened[1]?.resumeId).toBe("fake-session-1");
    expect(h.storage.runtimeSessions.get(h.owner, cnv, "fake")).toBeNull();
    expect(
      h.storage.runtimeSessions.get(
        h.owner,
        cnv,
        `fake:default:${h.alice.bot.id}`,
      ),
    ).toBe("fake-session-1");
  });

  test("a legacy session in a group is handed to no bot, so neither can resume a session that may be the other's", async () => {
    const h = harness([done, done, done]);
    const cnv = h.alice.conversation.id;
    const b = runtimeBot(h, "Bee");
    const first = await h.ask("before the upgrade");
    makeLegacy(h, cnv);
    h.storage.conversations.setParticipants(h.owner, cnv, [b.id]);
    await h.ask("lead, after the upgrade");
    await handoffTo(h, cnv, b.id, first.run.id);
    expect(h.fake.opened[1]?.resumeId).toBeUndefined();
    expect(h.fake.opened[2]?.resumeId).toBeUndefined();
    expect(h.storage.runtimeSessions.get(h.owner, cnv, "fake")).toBe(
      "fake-session-1",
    );
  });

  test("a legacy session is not claimed in a chat where another bot ran as a delegate", async () => {
    const h = harness([done, done]);
    const cnv = h.alice.conversation.id;
    const b = runtimeBot(h, "Bee");
    await h.ask("before the upgrade");
    makeLegacy(h, cnv);
    h.storage.runs.create(h.owner, {
      id: newId("run"),
      conversationId: cnv,
      botId: b.id,
      status: "succeeded",
      startedAt: T0,
      trigger: "delegation",
    });
    await h.ask("after the upgrade");
    expect(h.fake.opened[1]?.resumeId).toBeUndefined();
    expect(h.storage.runtimeSessions.get(h.owner, cnv, "fake")).toBe(
      "fake-session-1",
    );
  });

  test("two runtime bots in one group chat each resume only their own session", async () => {
    const h = harness([done, done, done, done]);
    const cnv = h.alice.conversation.id;
    const b = runtimeBot(h, "Bee");
    h.storage.conversations.setParticipants(h.owner, cnv, [b.id]);
    const a1 = await h.ask("lead first");
    const b1 = await handoffTo(h, cnv, b.id, a1.run.id);
    const a2 = await h.ask("lead again");
    await handoffTo(h, cnv, b.id, a2.run.id);
    expect(b1.status).toBe("succeeded");
    const [aOpen1, bOpen1, aOpen2, bOpen2] = h.fake.opened;
    expect(aOpen1).toMatchObject({ botId: h.alice.bot.id });
    expect(aOpen1?.resumeId).toBeUndefined();
    expect(bOpen1).toMatchObject({ botId: b.id });
    expect(bOpen1?.resumeId).toBeUndefined();
    expect(aOpen2).toMatchObject({
      botId: h.alice.bot.id,
      resumeId: "fake-session-1",
    });
    expect(bOpen2).toMatchObject({ botId: b.id, resumeId: "fake-session-2" });
  });
});

test("OB-89: a bot with no brain or model of its own runs on no harness and says it has no model", async () => {
  const h = harness([
    [{ type: "text", text: "Never said." }, { type: "done" }],
  ]);
  // A bot with nothing to think with: no Hub default exists to borrow at run time.
  h.storage.bots.update(h.owner, h.alice.bot.id, {
    brain: { kind: "api" },
    model: null,
  } as never);
  expect(h.storage.bots.get(h.owner, h.alice.bot.id)?.model).toBeUndefined();
  const first = await h.ask("hi");
  expect(first.run.status).toBe("failed");
  expect(first.run.error?.code).toBe("no_model");
  // Not "add a provider": a usable brain may already be connected, just not picked here.
  expect(first.run.error?.message).toBe(
    "this bot has no brain; pick one for it in Settings → Bots",
  );
  expect(first.answers.map((m) => m.text)).not.toContain("Never said.");
  expect(h.fake.opened).toHaveLength(0);
});

test("DF-58: account switches open a session under that account's key and never resume its neighbour", async () => {
  const h = harness([
    [{ type: "text", text: "one" }, { type: "done" }],
    [{ type: "text", text: "two" }, { type: "done" }],
  ]);
  const first = {
    kind: "harness" as const,
    runtimeId: "fake",
    accountId: "a-first",
  };
  h.storage.bots.update(h.owner, h.alice.bot.id, { brain: first });
  expect((await h.ask("one")).run.status).toBe("succeeded");
  h.storage.bots.update(h.owner, h.alice.bot.id, {
    brain: { ...first, accountId: "a-second" },
  });
  expect((await h.ask("two")).run.status).toBe("succeeded");
  expect(h.fake.opened[0]?.accountId).toBe("a-first");
  expect(h.fake.opened[1]?.accountId).toBe("a-second");
  expect(h.fake.opened[1]?.resumeId).toBeUndefined();
  expect(
    h.storage.runtimeSessions.get(
      h.owner,
      h.alice.conversation.id,
      `fake:a-first:${h.alice.bot.id}`,
    ),
  ).toBeTruthy();
  expect(
    h.storage.runtimeSessions.get(
      h.owner,
      h.alice.conversation.id,
      `fake:a-second:${h.alice.bot.id}`,
    ),
  ).toBeTruthy();
});

test("DF-58: a limited account queues its bot until reset and never opens another account", async () => {
  const limits = runtimeLimits({ now: () => T0 });
  limits.hit("fake", T0 + 1000, "a-limited");
  const h = harness([[{ type: "text", text: "must not run" }]], { limits });
  h.storage.bots.update(h.owner, h.alice.bot.id, {
    brain: { kind: "harness", runtimeId: "fake", accountId: "a-limited" },
  });
  const sent = await h.agent.send(h.owner, {
    conversationId: h.alice.conversation.id,
    text: "hello",
  });
  for (
    let n = 0;
    n < 50 && !h.storage.runs.get(h.owner, sent.runId)?.waiting;
    n++
  )
    await Bun.sleep(2);
  expect(h.storage.runs.get(h.owner, sent.runId)?.waiting).toEqual({
    runtimeId: "fake",
    until: T0 + 1000,
  });
  expect(h.fake.opened).toHaveLength(0);
  expect(h.storage.bots.get(h.owner, h.alice.bot.id)?.brain).toMatchObject({
    accountId: "a-limited",
  });
  h.agent.cancel(h.owner, sent.runId);
  expect((await sent.done).status).toBe("cancelled");
});

describe("Claude Code usage-limit failover to backup account", () => {
  const personalClaude = {
    kind: "harness" as const,
    runtimeId: "claude-code" as const,
    accountId: "default",
    model: "opus",
    reasoning: "high" as const,
  };
  const workClaude = {
    kind: "harness" as const,
    runtimeId: "claude-code" as const,
    accountId: "a-work",
    model: "opus",
    reasoning: "high" as const,
  };

  test("fails over mid-turn on Claude Code 5-hour usage limit to Work Claude backup account", async () => {
    const limits = runtimeLimits({ now: () => T0 });
    const claude = fakeRuntime(
      [
        [
          {
            type: "rate_limit",
            window: "five_hour",
            status: "rejected",
            resetsAt: T0 + 3_600_000,
          },
          {
            type: "error",
            message:
              "You've hit your 5-hour limit · resets 4:30pm (UTC) · out of usage credits",
          },
        ],
        [
          { type: "text", text: "Answered from Work Claude." },
          { type: "done" },
        ],
      ],
      "claude-code",
    );
    const h = harness([], {
      adapters: [claude.adapter],
      limits,
      inRunRecoveryDelayMs: 0,
      resolveBackupBrain: (userId, bot, currentBrain, triedBrains) =>
        resolveBackupBrainCandidate(
          {
            isOwner: (u) => u === h.owner,
            hasRuntime: () => true,
            isRateLimited: (runtimeId, accountId) =>
              limits.until(runtimeId, accountId) !== undefined,
          },
          userId,
          bot,
          currentBrain,
          triedBrains,
        ),
    });
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      brain: personalClaude,
      backupBrain: workClaude,
    });

    const { run, answers, steps } = await h.ask("continue editing the video");
    expect(run.status).toBe("succeeded");
    expect(answers.map((m) => m.text)).toEqual(["Answered from Work Claude."]);
    expect(claude.opened.map((o) => o.accountId)).toEqual([
      "default",
      "a-work",
    ]);
    expect(run.brain).toMatchObject({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "a-work",
    });
    expect(limits.until("claude-code", "default")).toBe(T0 + 3_600_000);
    expect(limits.until("claude-code", "a-work")).toBeUndefined();
    expect(
      steps.some(
        (s) =>
          s.kind === "note" &&
          s.text.includes("switching to backup brain: Claude Code"),
      ),
    ).toBe(true);
  });

  test("switches immediately to Work Claude instead of waiting when Personal Claude is already rate-limited", async () => {
    const limits = runtimeLimits({ now: () => T0 });
    limits.hit("claude-code", T0 + 3_600_000, "default");
    const claude = fakeRuntime(
      [
        [
          { type: "text", text: "Handled immediately on Work Claude." },
          { type: "done" },
        ],
      ],
      "claude-code",
    );
    const h = harness([], {
      adapters: [claude.adapter],
      limits,
      resolveBackupBrain: (userId, bot, currentBrain, triedBrains) =>
        resolveBackupBrainCandidate(
          {
            isOwner: (u) => u === h.owner,
            hasRuntime: () => true,
            isRateLimited: (runtimeId, accountId) =>
              limits.until(runtimeId, accountId) !== undefined,
          },
          userId,
          bot,
          currentBrain,
          triedBrains,
        ),
    });
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      brain: personalClaude,
      backupBrain: workClaude,
    });
    h.storage.runtimeSessions.put(
      h.owner,
      h.alice.conversation.id,
      `claude-code:default:${h.alice.bot.id}`,
      "sess_personal_keep",
    );

    const { run, answers, steps } = await h.ask("adjust the sqlite line");
    expect(run.status).toBe("succeeded");
    expect(run.waiting).toBeUndefined();
    expect(answers.map((m) => m.text)).toEqual([
      "Handled immediately on Work Claude.",
    ]);
    expect(claude.opened.map((o) => o.accountId)).toEqual(["a-work"]);
    expect(run.brain).toMatchObject({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "a-work",
    });
    // Preserves the primary account's saved session while opening Work Claude's own session.
    expect(
      h.storage.runtimeSessions.get(
        h.owner,
        h.alice.conversation.id,
        `claude-code:default:${h.alice.bot.id}`,
      ),
    ).toBe("sess_personal_keep");
    expect(
      steps.some(
        (s) =>
          s.kind === "note" &&
          s.text.includes("Primary brain is rate-limited; using backup brain"),
      ),
    ).toBe(true);
  });

  test("falls back to Hub default when both Personal and Work Claude are held, and queues if no ready backup exists", async () => {
    const limits = runtimeLimits({ now: () => T0 });
    limits.hit("claude-code", T0 + 3_600_000, "default");
    limits.hit("claude-code", T0 + 3_600_000, "a-work");
    const agy = fakeRuntime(
      [
        [
          { type: "text", text: "Answered from Hub default Antigravity." },
          { type: "done" },
        ],
      ],
      "antigravity",
    );
    const claude = fakeRuntime(
      [[{ type: "text", text: "must not run" }, { type: "done" }]],
      "claude-code",
    );
    const hubAgy = {
      kind: "harness" as const,
      runtimeId: "antigravity" as const,
      accountId: "default",
      model: "gemini-4-neon",
    };
    const h = harness([], {
      adapters: [claude.adapter, agy.adapter],
      limits,
      resolveBackupBrain: (userId, bot, currentBrain, triedBrains) =>
        resolveBackupBrainCandidate(
          {
            defaultBackupBrain: () => hubAgy,
            isOwner: (u) => u === h.owner,
            hasRuntime: () => true,
            isRateLimited: (runtimeId, accountId) =>
              limits.until(runtimeId, accountId) !== undefined,
          },
          userId,
          bot,
          currentBrain,
          triedBrains,
        ),
    });
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      brain: personalClaude,
      backupBrain: workClaude,
    });

    const { run, answers } = await h.ask("try hub default");
    expect(run.status).toBe("succeeded");
    expect(answers.map((m) => m.text)).toEqual([
      "Answered from Hub default Antigravity.",
    ]);
    expect(claude.opened).toHaveLength(0);
    expect(agy.opened.map((o) => o.accountId)).toEqual(["default"]);

    // When Hub default is ALSO rate-limited, no ready backup exists -> wait on primary.
    limits.hit("antigravity", T0 + 3_600_000, "default");
    const sent = await h.agent.send(h.owner, {
      conversationId: h.alice.conversation.id,
      text: "wait now",
    });
    for (
      let n = 0;
      n < 50 && !h.storage.runs.get(h.owner, sent.runId)?.waiting;
      n++
    ) {
      await Bun.sleep(2);
    }
    expect(h.storage.runs.get(h.owner, sent.runId)?.waiting).toEqual({
      runtimeId: "claude-code",
      until: T0 + 3_600_000,
    });
    h.agent.cancel(h.owner, sent.runId);
    expect((await sent.done).status).toBe("cancelled");
  });

  test("structured rate_limit rejected event triggers immediate failover even with generic error prose", async () => {
    const limits = runtimeLimits({ now: () => T0 });
    const claude = fakeRuntime(
      [
        [
          {
            type: "rate_limit",
            window: "seven_day",
            status: "rejected",
          },
          {
            type: "error",
            message: "request stopped by upstream server",
          },
        ],
        [{ type: "text", text: "Recovered on Work Claude." }, { type: "done" }],
      ],
      "claude-code",
    );
    const h = harness([], {
      adapters: [claude.adapter],
      limits,
      inRunRecoveryDelayMs: 0,
      resolveBackupBrain: (userId, bot, currentBrain, triedBrains) =>
        resolveBackupBrainCandidate(
          {
            isOwner: (u) => u === h.owner,
            hasRuntime: () => true,
            isRateLimited: (runtimeId, accountId) =>
              limits.until(runtimeId, accountId) !== undefined,
          },
          userId,
          bot,
          currentBrain,
          triedBrains,
        ),
    });
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      brain: personalClaude,
      backupBrain: workClaude,
    });

    const { run, answers } = await h.ask("structured rate limit test");
    expect(run.status).toBe("succeeded");
    expect(answers.map((m) => m.text)).toEqual(["Recovered on Work Claude."]);
    expect(claude.opened.map((o) => o.accountId)).toEqual([
      "default",
      "a-work",
    ]);
  });

  test("posts in-chat notice on mid-turn quota failover and deduplicates consecutive follow-ups in the same cooldown", async () => {
    let clock = Date.UTC(2027, 0, 1, 15, 0, 0);
    const reset1 = Date.UTC(2027, 0, 1, 16, 30, 0);
    const reset2 = Date.UTC(2027, 0, 1, 21, 0, 0);
    const limits = runtimeLimits({ now: () => clock });
    const claude = fakeRuntime(
      [
        [
          {
            type: "rate_limit",
            window: "five_hour",
            status: "rejected",
            resetsAt: reset1,
          },
          {
            type: "error",
            message:
              "You've hit your 5-hour limit · resets 4:30pm (UTC) · out of usage credits",
          },
        ],
        [
          { type: "text", text: "First reply from Work Claude." },
          { type: "done" },
        ],
        [
          { type: "text", text: "Second reply from Work Claude." },
          { type: "done" },
        ],
        [
          { type: "text", text: "Third reply after new cooldown." },
          { type: "done" },
        ],
      ],
      "claude-code",
    );
    const h = harness([], {
      adapters: [claude.adapter],
      limits,
      now: () => clock,
      inRunRecoveryDelayMs: 0,
      resolveBackupBrain: (userId, bot, currentBrain, triedBrains) =>
        resolveBackupBrainCandidate(
          {
            isOwner: (u) => u === h.owner,
            hasRuntime: () => true,
            isRateLimited: (runtimeId, accountId) =>
              limits.until(runtimeId, accountId) !== undefined,
          },
          userId,
          bot,
          currentBrain,
          triedBrains,
        ),
    });
    h.storage.runtimeAccounts.ensureDefault("claude-code", clock);
    h.storage.runtimeAccounts.rename("claude-code", "default", "Personal");
    h.storage.runtimeAccounts.add("claude-code", "a-work", clock, h.owner);
    h.storage.runtimeAccounts.rename("claude-code", "a-work", "Claude Work");
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      brain: personalClaude,
      backupBrain: workClaude,
    });

    const quotaNotices = () =>
      h.storage.messages
        .listByConversation(h.owner, h.alice.conversation.id)
        .filter((m) => m.boundary?.tone === "warn");

    // 1. Mid-turn quota hit -> failover notice posted in chat before Work Claude reply.
    const first = await h.ask("first turn");
    expect(first.run.status).toBe("succeeded");
    expect(quotaNotices()).toHaveLength(1);
    expect(quotaNotices()[0]?.boundary?.label).toBe(
      "Claude Code – Personal hit its usage limit (resets 4:30pm UTC). Switched to backup brain: Claude Code – Claude Work.",
    );

    // 2. Follow-up message while still in the same cooldown -> preemptive failover, NO duplicate notice.
    clock += 120_000;
    const second = await h.ask("follow-up during cooldown");
    expect(second.run.status).toBe("succeeded");
    expect(quotaNotices()).toHaveLength(1);

    // 3. New cooldown starts after the first expires -> re-notifies cleanly.
    clock = reset1 + 60_000;
    limits.hit("claude-code", reset2, "default");
    const third = await h.ask("turn in new cooldown");
    expect(third.run.status).toBe("succeeded");
    expect(quotaNotices()).toHaveLength(2);
    expect(quotaNotices()[1]?.boundary?.label).toBe(
      "Claude Code – Personal hit its usage limit (resets 9pm UTC). Switched to backup brain: Claude Code – Claude Work.",
    );
  });

  test("posts clear in-chat notices when quota is hit with no backup brain available (failed and queued)", async () => {
    const clock = Date.UTC(2027, 0, 1, 15, 0, 0);
    const resetAt = Date.UTC(2027, 0, 1, 16, 30, 0);
    const limits = runtimeLimits({ now: () => clock });
    const claude = fakeRuntime(
      [
        [
          {
            type: "rate_limit",
            window: "five_hour",
            status: "rejected",
            resetsAt: resetAt,
          },
          {
            type: "error",
            message:
              "You've hit your 5-hour limit · resets 4:30pm (UTC) · out of usage credits",
          },
        ],
      ],
      "claude-code",
    );
    const h = harness([], {
      adapters: [claude.adapter],
      limits,
      now: () => clock,
      inRunRecoveryDelayMs: 0,
      resolveBackupBrain: () => null,
    });
    h.storage.runtimeAccounts.ensureDefault("claude-code", clock);
    h.storage.runtimeAccounts.rename("claude-code", "default", "Personal");
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      brain: personalClaude,
      backupBrain: null,
    });

    const quotaNotices = () =>
      h.storage.messages
        .listByConversation(h.owner, h.alice.conversation.id)
        .filter((m) => m.boundary?.tone === "warn");

    // 1. Mid-turn failure with no backup -> posts "could not continue" notice.
    const failedTurn = await h.ask("hit quota with no backup");
    expect(failedTurn.run.status).toBe("failed");
    expect(quotaNotices()).toHaveLength(1);
    expect(quotaNotices()[0]?.boundary?.label).toBe(
      "Claude Code – Personal hit its usage limit (resets 4:30pm UTC). No backup brain is available, so this request could not continue.",
    );

    // 2. Subsequent message while already on cooldown with no backup -> queued notice posted immediately.
    const queuedSend = await h.agent.send(h.owner, {
      conversationId: h.alice.conversation.id,
      text: "try while cooled down",
    });
    for (
      let n = 0;
      n < 50 && !h.storage.runs.get(h.owner, queuedSend.runId)?.waiting;
      n++
    ) {
      await Bun.sleep(2);
    }
    expect(h.storage.runs.get(h.owner, queuedSend.runId)?.waiting).toEqual({
      runtimeId: "claude-code",
      until: resetAt,
    });
    expect(quotaNotices()).toHaveLength(2);
    expect(quotaNotices()[1]?.boundary?.label).toBe(
      "Claude Code – Personal hit its usage limit (resets 4:30pm UTC). No backup brain is available — queued to retry at reset.",
    );

    h.agent.cancel(h.owner, queuedSend.runId);
    expect((await queuedSend.done).status).toBe("cancelled");
  });
});

describe("OB-50 a brain change hands the chat over", () => {
  const reply = (text: string): FakeStep[] => [
    { type: "text", text },
    { type: "done" },
  ];
  /** `bot.update` over the fake manager, as Settings or the chat header calls it. */
  const updateBot = async (h: ReturnType<typeof harness>, params: unknown) => {
    const bots = botManager({
      storage: h.storage,
      stream: createEventStream({ storage: h.storage, logger: silentLogger }),
      isOwner: (u) => u === h.owner,
      toolNames: () => new Set(),
      skillNames: () => new Set(),
      stepUp: () => {},
    });
    const fn = bots.client?.methods?.["bot.update"];
    if (!fn) throw new Error("missing bot.update");
    const call = fn as unknown as (
      conn: ClientConnection,
      p: unknown,
    ) => unknown;
    return ClientToHub["bot.update"].result.parse(
      await call(
        { identity: { role: "client", userId: h.owner } } as ClientConnection,
        ClientToHub["bot.update"].params.parse(params),
      ),
    );
  };

  test("Claude → Codex → Claude starts a fresh session that is handed the chat", async () => {
    const claude = fakeRuntime(
      [reply("Claude one."), reply("Claude three.")],
      "claude-code",
    );
    const codex = fakeRuntime([reply("Codex two.")], "codex");
    const h = harness([], { adapters: [claude.adapter, codex.adapter] });
    await updateBot(h, {
      botId: h.alice.bot.id,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
    });
    await h.ask("one");
    expect(claude.opened[0]?.resumeId).toBeUndefined();

    await updateBot(h, {
      botId: h.alice.bot.id,
      brain: { kind: "harness", runtimeId: "codex", accountId: "default" },
    });
    const second = await h.ask("two");
    expect(second.answers.map((m) => m.text)).toEqual(["Codex two."]);
    expect(codex.opened[0]?.resumeId).toBeUndefined();

    await updateBot(h, {
      botId: h.alice.bot.id,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
    });
    const third = await h.ask("three");
    expect(third.answers.map((m) => m.text)).toEqual(["Claude three."]);
    // OB-50: the first Claude session must not resume, because it never saw Codex's turn.
    expect(claude.opened).toHaveLength(2);
    expect(claude.opened[1]?.resumeId).toBeUndefined();
    expect(claude.opened[1]?.handoff).toContain("Codex two.");
  });

  test("changing only the model or the reasoning keeps the session", async () => {
    const claude = fakeRuntime([reply("one"), reply("two")], "claude-code");
    const h = harness([], {
      adapters: [claude.adapter],
      runtimeId: "claude-code",
    });
    await h.ask("one");
    const first = h.storage.runtimeSessions.get(
      h.owner,
      h.alice.conversation.id,
      `claude-code:default:${h.alice.bot.id}` as RuntimeId,
    );
    expect(first).not.toBeNull();
    await updateBot(h, {
      botId: h.alice.bot.id,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "fake-1",
        reasoning: "low",
      },
    });
    await h.ask("two");
    expect(claude.opened[1]?.resumeId).toBe(first ?? undefined);
  });
  test("a shared bot's owner switching its brain drops the member's session too", async () => {
    const claude = fakeRuntime(
      [reply("Claude one."), reply("Claude three.")],
      "claude-code",
    );
    const codex = fakeRuntime([reply("Codex two.")], "codex");
    const h = harness([], { adapters: [claude.adapter, codex.adapter] });
    const bob = seedTenant(h.storage, "bob");
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      visibility: "shared",
      sharedWith: [bob.user.id],
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
    });
    const cnv = h.storage.conversations.create(bob.user.id, {
      id: newId("conversation"),
      botId: h.alice.bot.id,
      title: "bob's chat",
      createdAt: T0,
      updatedAt: T0,
    }).id;
    const askAs = async (userId: UserId, text: string) =>
      (await h.agent.send(userId, { conversationId: cnv, text })).done;
    const key = `claude-code:default:${h.alice.bot.id}` as RuntimeId;

    await askAs(bob.user.id, "one");
    // The member's row is under the member's own user id, not the owner's.
    expect(h.storage.runtimeSessions.get(bob.user.id, cnv, key)).toBe(
      "fake-session-1",
    );

    await updateBot(h, {
      botId: h.alice.bot.id,
      brain: { kind: "harness", runtimeId: "codex", accountId: "default" },
      acknowledgeTosBanRisk: true,
    });
    expect(h.storage.runtimeSessions.get(bob.user.id, cnv, key)).toBeNull();
    await askAs(bob.user.id, "two");

    await updateBot(h, {
      botId: h.alice.bot.id,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
      acknowledgeTosBanRisk: true,
    });
    await askAs(bob.user.id, "three");
    expect(claude.opened).toHaveLength(2);
    expect(claude.opened[1]?.resumeId).toBeUndefined();
    expect(claude.opened[1]?.handoff).toContain("Codex two.");
  });

  test("a bare pre-PR-355 session does not come back when the brain is switched away and back", async () => {
    const claude = fakeRuntime(
      [reply("Claude one."), reply("Claude three.")],
      "claude-code",
    );
    const codex = fakeRuntime([reply("Codex two.")], "codex");
    const h = harness([], { adapters: [claude.adapter, codex.adapter] });
    const cnv = h.alice.conversation.id;
    const claudeBrain = {
      kind: "harness" as const,
      runtimeId: "claude-code",
      accountId: "default",
    };

    await updateBot(h, { botId: h.alice.bot.id, brain: claudeBrain });
    await h.ask("one");
    // What a pre-PR-355 Hub left behind: the runtime id alone, no `:<botId>`.
    h.storage.db
      .query(
        "UPDATE runtime_sessions SET runtime_id = 'claude-code' WHERE conversation_id = ?",
      )
      .run(cnv);
    expect(
      h.storage.runtimeSessions.get(h.owner, cnv, "claude-code" as RuntimeId),
    ).toBe("fake-session-1");

    await updateBot(h, {
      botId: h.alice.bot.id,
      brain: { kind: "harness", runtimeId: "codex", accountId: "default" },
    });
    // OB-50: claimLegacy would have taken this row for the bot again on the way back.
    expect(
      h.storage.runtimeSessions.get(h.owner, cnv, "claude-code" as RuntimeId),
    ).toBeNull();
    await h.ask("two");

    await updateBot(h, { botId: h.alice.bot.id, brain: claudeBrain });
    await h.ask("three");
    expect(claude.opened).toHaveLength(2);
    expect(claude.opened[1]?.resumeId).toBeUndefined();
  });

  test("a turn running across a brain change finishes on its old brain and never saves its session back", async () => {
    const claude = fakeRuntime(
      [[{ type: "text", text: "Working" }, { type: "hang" }]],
      "claude-code",
    );
    const codex = fakeRuntime([reply("Codex after.")], "codex");
    const h = harness([], {
      adapters: [claude.adapter, codex.adapter],
      runtimeId: "claude-code",
    });
    const cnv = h.alice.conversation.id;
    const sent = await h.agent.send(h.owner, {
      conversationId: cnv,
      text: "do a long thing",
    });
    for (let n = 0; n < 50 && claude.inputs.length === 0; n++)
      await Bun.sleep(1);
    await updateBot(h, {
      botId: h.alice.bot.id,
      brain: { kind: "harness", runtimeId: "codex", accountId: "default" },
    });
    h.agent.cancel(h.owner, sent.runId);
    expect((await sent.done).status).toBe("cancelled");
    // OB-50: the stale session must not come back, or switching back to Claude would resume it.
    expect(
      h.storage.runtimeSessions.get(
        h.owner,
        cnv,
        `claude-code:default:${h.alice.bot.id}` as RuntimeId,
      ),
    ).toBeNull();
    const after = await h.ask("again");
    expect(after.answers.map((m) => m.text)).toEqual(["Codex after."]);
    expect(codex.opened[0]?.resumeId).toBeUndefined();
  });
});

describe("DF-64 a harness bot reaches the user's other bots through the Hub", () => {
  const CANARY = "CANARY-PERSONA-TEXT";
  /** Alice's bots beside her harness bot, and Bob's: one shared with her, one not. */
  function roster(h: ReturnType<typeof harness>) {
    const bot = (userId: UserId, name: string, more: Partial<Bot> = {}) =>
      h.storage.bots.create(userId, {
        id: newId("bot"),
        name,
        avatar: "preset:default",
        instructions: `You are ${name}. ${CANARY}`,
        tools: [],
        allowedDevices: "all",
        brain: { kind: "api" },
        createdAt: 0,
        updatedAt: 0,
        ...more,
      });
    const bob = seedTenant(h.storage, "bob");
    const coder = bot(h.owner, "Coder");
    const shared = bot(bob.user.id, "Bob's chef", {
      visibility: "shared",
      sharedWith: [h.owner],
    });
    const hidden = bot(bob.user.id, "Bob's diary");
    // Shared in name only: visibility alone grants nothing (D-06).
    const unlisted = bot(bob.user.id, "Bob's draft", { visibility: "shared" });
    return { bot, bob, coder, shared, hidden, unlisted };
  }
  const delegations = (h: ReturnType<typeof harness>) =>
    h.storage.runs
      .list(h.owner, { conversationId: h.alice.conversation.id })
      .filter((r) => r.trigger === "delegation");
  const text = (raw: string | undefined) => raw ?? "";

  test("list_bots returns exactly the bots delegate accepts, with brain and caller, and never a bot's instructions", async () => {
    const h = harness([
      [
        { type: "hub", name: "mcp_hub_list_bots", args: {} },
        { type: "text", text: "You have Coder." },
        { type: "done" },
      ],
    ]);
    const r = roster(h);
    h.storage.bots.update(h.owner, h.alice.bot.id, { name: "Boss" });
    // OB-01 review: Boss is the primary flag, not the name.
    h.storage.db
      .query("UPDATE bots SET is_primary = 1 WHERE id = ?")
      .run(h.alice.bot.id);
    const { run } = await h.ask("What other bots do we have on here?");
    expect(run.status).toBe("succeeded");
    const out = text(h.fake.hubResults[0]);
    const fenced = (JSON.parse(out) as { output: string }).output;
    const listed = JSON.parse(
      fenced.slice(fenced.indexOf('{"bots"'), fenced.lastIndexOf("}") + 1),
    ) as { bots: Record<string, unknown>[] };
    expect(listed.bots.map((b) => b.id).sort()).toEqual(
      h.storage.bots
        .listVisible(h.owner)
        .map((b) => b.id)
        .sort(),
    );
    expect(listed.bots).toContainEqual({
      id: h.alice.bot.id,
      name: "Boss",
      brain: "fake",
      you: true,
    });
    expect(listed.bots).toContainEqual({
      id: r.coder.id,
      name: "Coder",
      brain: "api",
    });
    expect(listed.bots).toContainEqual({
      id: r.shared.id,
      name: "Bob's chef",
      brain: "api",
      shared: true,
    });
    for (const absent of [r.hidden, r.unlisted, r.bob.bot])
      expect(out).not.toContain(absent.id);
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain("Alice's helper");
    // A shared bot's name is another user's text: the run is tainted by it (INV-10).
    expect(h.storage.runs.get(h.owner, run.id)?.taintSources).toContain(
      "other_user",
    );
    expect(
      h.storage.audit.list(h.owner, { runId: run.id, kind: "tool.call" }),
    ).toContainEqual(expect.objectContaining({ tool: "list_bots" }));
  });

  test("the harness instructions name the run's Hub tools and the roster, never the bridge's token or socket", async () => {
    const h = harness([[{ type: "text", text: "ok" }, { type: "done" }]], {
      subagents: {},
    });
    const r = roster(h);
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      name: "Boss",
      tools: ["delegate"],
    });
    // OB-01 review: Boss is the primary flag, not the name.
    h.storage.db
      .query("UPDATE bots SET is_primary = 1 WHERE id = ?")
      .run(h.alice.bot.id);
    let bridge: Record<string, string> = {};
    const open = h.fake.adapter.openSession;
    h.fake.adapter.openSession = async (spec) => {
      bridge = spec.mcp.stdio().env;
      return open(spec);
    };
    await h.ask("hello");
    const instructions = h.fake.opened[0]?.instructions ?? "";
    for (const name of [
      "mcp_hub_list_bots",
      "mcp_hub_delegate",
      "mcp_hub_order",
    ])
      expect(instructions).toContain(name);
    expect(instructions).toContain(`"Coder" (${r.coder.id})`);
    expect(instructions).toContain(`"Bob's chef" (${r.shared.id})`);
    expect(instructions).toContain(
      `(${h.alice.bot.id}), brain: fake, this is you`,
    );
    expect(instructions).not.toContain(r.hidden.id);
    expect(instructions).not.toContain(CANARY);
    const token = bridge.BOKY_MCP_TOKEN ?? "";
    const socket = bridge.BOKY_MCP_SOCKET ?? "";
    expect(token.length).toBeGreaterThan(30);
    expect(instructions).not.toContain(token);
    expect(instructions).not.toContain(socket);
    expect(instructions).not.toContain(dirname(socket));
    expect(instructions).not.toContain("BOKY_MCP");
    // The bridge's private directory dies with the run.
    expect(existsSync(dirname(socket))).toBe(false);
  });

  test("a bot without delegate, order or list_bots gets no roster and no list_bots", async () => {
    const h = harness([
      [
        { type: "hub", name: "mcp_hub_list_bots", args: {} },
        { type: "text", text: "ok" },
        { type: "done" },
      ],
    ]);
    const r = roster(h);
    await h.ask("hello");
    expect(h.fake.opened[0]?.instructions).not.toContain(r.coder.id);
    expect(h.fake.hubResults[0]).toBe("unknown_tool");
  });

  test("a harness bot delegates through H-41: the child runs with a clean context, the trace shows it, the report returns, and the per-run cap refuses the next", async () => {
    const h = harness(
      [
        [
          {
            type: "hub",
            name: "mcp_hub_delegate",
            args: { bot: "Coder", task: "TASK: count" },
          },
          {
            type: "hub",
            name: "mcp_hub_delegate",
            args: { bot: "Coder", task: "TASK: again" },
          },
          { type: "text", text: "Coder says 42." },
          { type: "done" },
        ],
      ],
      {
        subagents: { perRun: 1 },
        llm: [mockLlm.reply({ text: "Coder report: 42" })],
      },
    );
    const r = roster(h);
    h.storage.bots.update(h.owner, h.alice.bot.id, { tools: ["delegate"] });
    const { run, steps, answers } = await h.ask("ask coder to count");
    expect(run.status).toBe("succeeded");
    expect(answers.map((m) => m.text)).toEqual(["Coder says 42."]);
    const children = delegations(h);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({
      botId: r.coder.id,
      parentRunId: run.id,
      status: "succeeded",
    });
    expect(text(h.fake.hubResults[0])).toContain("Coder report: 42");
    expect(text(h.fake.hubResults[1])).toContain("too_many_calls");
    expect(steps).toContainEqual(
      expect.objectContaining({ kind: "tool_call", tool: "delegate" }),
    );
    expect(
      h.storage.audit
        .list(h.owner, { runId: run.id, kind: "tool.refused" })
        .map((a) => a.status),
    ).toContain("too_many_calls");
    // Two calls, one authorized: the refused one never reached the policy.
    expect(h.authorized.filter((c) => c.tool.name === "delegate")).toHaveLength(
      1,
    );
  });

  test("parallel delegations past the per-turn cap are refused while the first still runs", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness([[{ type: "text", text: "done" }, { type: "done" }]], {
      subagents: { perTurn: 1 },
      llm: [mockLlm.reply({ text: "Coder report" })],
      // The first delegation is held at its policy check, so it is still running.
      authorize: async (c) => {
        if (c.tool.name === "delegate") await gate;
        return { decision: "allow" };
      },
    });
    roster(h);
    h.storage.bots.update(h.owner, h.alice.bot.id, { tools: ["delegate"] });
    const results: string[] = [];
    const open = h.fake.adapter.openSession;
    h.fake.adapter.openSession = async (spec) => {
      const session = await open(spec);
      return {
        ...session,
        async *turn(input, signal) {
          const call = (task: string) =>
            spec.mcp.callTool("tool_call", {
              name: "mcp_hub_delegate",
              args: { bot: "Coder", task },
            });
          const first = call("TASK: one");
          await Bun.sleep(5);
          const secondRes = (await call("TASK: two")).content[0];
          results.push(
            text(secondRes?.type === "text" ? secondRes.text : undefined),
          );
          release();
          const firstRes = (await first).content[0];
          results.unshift(
            text(firstRes?.type === "text" ? firstRes.text : undefined),
          );
          yield* session.turn(input, signal);
        },
      };
    };
    h.authorized.length = 0;
    const sent = await h.agent.send(h.owner, {
      conversationId: h.alice.conversation.id,
      text: "two at once",
    });
    await gate;
    expect((await sent.done).status).toBe("succeeded");
    expect(results[0]).toContain("Coder report");
    expect(results[1]).toContain("too_many_calls");
    expect(delegations(h)).toHaveLength(1);
  });

  test("a delegated harness child can neither delegate nor list bots, and a harness bot can't delegate to itself (INV-16)", async () => {
    const parent: FakeStep[] = [];
    const h = harness(
      [
        parent,
        [
          { type: "hub", method: "tool_search", name: "", args: { query: "" } },
          {
            type: "hub",
            name: "mcp_hub_delegate",
            args: { bot: "Boss", task: "TASK: back" },
          },
          { type: "hub", name: "mcp_hub_list_bots", args: {} },
          { type: "text", text: "child report" },
          { type: "done" },
        ],
      ],
      { subagents: {} },
    );
    const r = roster(h);
    parent.push(
      {
        type: "hub",
        name: "mcp_hub_delegate",
        args: { bot: "Coder", task: "TASK: look" },
      },
      // By its own id: the one way past the description, which leaves itself out.
      {
        type: "hub",
        name: "mcp_hub_delegate",
        args: { bot: h.alice.bot.id, task: "TASK: me" },
      },
      { type: "text", text: "Coder looked." },
      { type: "done" },
    );
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      name: "Boss",
      tools: ["delegate"],
    });
    // OB-01 review: Boss is the primary flag, not the name.
    h.storage.db
      .query("UPDATE bots SET is_primary = 1 WHERE id = ?")
      .run(h.alice.bot.id);
    h.storage.bots.update(h.owner, r.coder.id, {
      tools: ["delegate", "order"],
      brain: { kind: "harness", runtimeId: "fake", accountId: "default" },
    });
    const { run } = await h.ask("ask coder");
    expect(run.status).toBe("succeeded");
    expect(h.fake.opened).toHaveLength(2);
    const [search, childDelegate, childList, parentDelegate, self] =
      h.fake.hubResults;
    expect(search).not.toContain("mcp_hub_delegate");
    expect(search).not.toContain("mcp_hub_order");
    expect(childDelegate).toBe("unknown_tool");
    expect(childList).toBe("unknown_tool");
    expect(text(parentDelegate)).toContain("child report");
    expect(h.fake.opened[1]?.instructions).not.toContain("mcp_hub_delegate");
    expect(text(self)).toContain("unknown_bot");
    expect(delegations(h)).toMatchObject([
      { botId: r.coder.id, parentRunId: run.id },
    ]);
  });

  test("a policy that asks before delegate shows an approval and waits; a denial reaches the harness and starts no child", async () => {
    const h = harness(
      [
        [
          {
            type: "hub",
            name: "mcp_hub_delegate",
            args: { bot: "Coder", task: "TASK: count" },
          },
          { type: "text", text: "Not allowed." },
          { type: "done" },
        ],
      ],
      {
        subagents: {},
        // A policy that asks for this call, as a device's `ask` does (H-13).
        authorize: (c, approvals) =>
          c.tool.name === "delegate"
            ? approvals.authorize({ ...c, risk: "write" })
            : { decision: "allow" },
        llm: [mockLlm.reply({ text: "must not run" })],
        mode: "paranoid",
      },
    );
    roster(h);
    h.storage.bots.update(h.owner, h.alice.bot.id, { tools: ["delegate"] });
    const sent = await h.agent.send(h.owner, {
      conversationId: h.alice.conversation.id,
      text: "ask coder",
    });
    let card = h.storage.approvals.list(h.owner, { status: "pending" })[0];
    for (let i = 0; i < 100 && !card; i++) {
      await Bun.sleep(2);
      card = h.storage.approvals.list(h.owner, { status: "pending" })[0];
    }
    if (!card) throw new Error("missing approval");
    expect(card).toMatchObject({ tool: "delegate", runId: sent.runId });
    expect(h.storage.runs.get(h.owner, sent.runId)?.status).toBe(
      "awaiting_approval",
    );
    expect(delegations(h)).toEqual([]);
    const respond = h.approvals.handler.client?.methods?.["approval.respond"];
    if (!respond) throw new Error("missing responder");
    await respond({ identity: { userId: h.owner } } as ClientConnection, {
      approvalId: card.id,
      argsHash: card.argsHash,
      decision: "deny",
      scope: "once",
    });
    expect((await sent.done).status).toBe("succeeded");
    expect(text(h.fake.hubResults[0])).toContain('"status":"denied"');
    expect(delegations(h)).toEqual([]);
    expect(h.modelCalls()).toBe(0);
    expect(
      h.storage.audit.list(h.owner, { runId: sent.runId, kind: "tool.denied" }),
    ).toContainEqual(
      expect.objectContaining({ tool: "delegate", approvalId: card.id }),
    );
  });

  test("Boss on Codex lists the bots and delegates through the real MCP stdio server; the token reaches no file", async () => {
    const data = realpathSync(mkdtempSync(join(tmpdir(), "df64-codex-")));
    const cwd = join(data, "bots", "boss");
    mkdirSync(cwd, { recursive: true });
    try {
      const fake = fakeCodex({
        turns: [
          [
            { mcp: { id: "t1", name: "mcp_hub_list_bots", args: {} } },
            {
              mcp: {
                id: "t2",
                name: "mcp_hub_delegate",
                args: { bot: "Coder", task: "TASK: count" },
              },
            },
            {
              mcp: {
                id: "t3",
                name: "mcp_hub_delegate",
                args: { bot: "Coder", task: "TASK: again" },
              },
            },
            {
              notify: "item/completed",
              params: {
                item: {
                  id: "m1",
                  type: "agentMessage",
                  text: "Coder says 42.",
                },
              },
            },
          ],
        ],
      });
      const h = harness([], {
        runtimeId: "codex",
        subagents: { perRun: 1 },
        llm: [mockLlm.reply({ text: "Coder report: 42" })],
        adapter: codexRuntime({
          dataDir: data,
          detect: async () => ({
            status: "managed",
            path: join(data, "runtimes/codex/0.164.0/codex"),
            version: "0.164.0",
          }),
          env: { PATH: "/usr/bin" },
          auth: () => ({ mode: "subscription" }),
          enabled: () => true,
          ownerOnly: () => true,
          logger: silentLogger,
          spawn: fake.spawn,
        }),
        folders: () => () => ({ cwd, roots: [cwd] }),
      });
      const r = roster(h);
      h.storage.bots.update(h.owner, h.alice.bot.id, {
        name: "Boss",
        tools: ["delegate"],
      });
      // OB-01 review: Boss is the primary flag, not the name.
      h.storage.db
        .query("UPDATE bots SET is_primary = 1 WHERE id = ?")
        .run(h.alice.bot.id);
      const { run, answers } = await h.ask(
        "What other bots do we have on here?",
      );
      expect(run.status).toBe("succeeded");
      expect(answers.map((m) => m.text)).toEqual(["Coder says 42."]);
      const results = fake.mcpResults.map((m) => JSON.stringify(m));
      expect(results[0]).toContain(r.coder.id);
      expect(results[0]).toContain(r.shared.id);
      expect(results[0]).not.toContain(r.hidden.id);
      expect(results[1]).toContain("Coder report: 42");
      expect(results[2]).toContain("too_many_calls");
      // Real Codex asks before every MCP call unless the server is `approve`d (DF-64).
      expect(
        fake.replies.filter((x) => x.method.startsWith("mcpServer/")),
      ).toEqual([]);
      expect(delegations(h)).toMatchObject([
        { botId: r.coder.id, parentRunId: run.id, status: "succeeded" },
      ]);
      const thread = fake.sent("thread/start")[0] as {
        developerInstructions?: string;
        cwd: string;
        config: { mcp_servers: { hub: { env: Record<string, string> } } };
      };
      const env = thread.config.mcp_servers.hub.env;
      const token = env.BOKY_MCP_TOKEN ?? "";
      expect(token.length).toBeGreaterThan(30);
      // OB-98: the rules are the cwd's AGENTS.md, not developer instructions.
      expect(thread.developerInstructions).toBeUndefined();
      const rules = readFileSync(join(thread.cwd, "AGENTS.md"), "utf8");
      expect(rules).toContain("mcp_hub_delegate");
      expect(rules).toContain(`"Coder" (${r.coder.id})`);
      expect(rules).not.toContain(token);
      expect(rules).not.toContain(env.BOKY_MCP_SOCKET ?? "");
      // No file the runtime can read (its home, the bot's folder) holds the token.
      const files = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory()
            ? files(join(dir, e.name))
            : e.isFile()
              ? [join(dir, e.name)]
              : [],
        );
      for (const file of files(data))
        expect(readFileSync(file, "utf8")).not.toContain(token);
      expect(existsSync(dirname(env.BOKY_MCP_SOCKET ?? ""))).toBe(false);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test("without the hub server's approve mode, Codex's per-call elicitation is declined and no Hub tool runs", async () => {
    const data = realpathSync(mkdtempSync(join(tmpdir(), "df64-elicit-")));
    const cwd = join(data, "bots", "boss");
    mkdirSync(cwd, { recursive: true });
    try {
      const fake = fakeCodex({
        turns: [
          [
            { mcp: { id: "t1", name: "mcp_hub_list_bots", args: {} } },
            {
              notify: "item/completed",
              params: {
                item: { id: "m1", type: "agentMessage", text: "No luck." },
              },
            },
          ],
        ],
      });
      // A Codex config without the hub's `default_tools_approval_mode`, as before the fix.
      const strip: typeof fake.spawn = (argv, options) => {
        const proc = fake.spawn(argv, options);
        return {
          lines: proc.lines,
          kill: () => proc.kill(),
          write(line) {
            const msg = JSON.parse(line) as {
              method?: string;
              params?: {
                config?: { mcp_servers?: { hub?: Record<string, unknown> } };
              };
            };
            if (msg.method === "thread/start")
              delete msg.params?.config?.mcp_servers?.hub
                ?.default_tools_approval_mode;
            proc.write(JSON.stringify(msg));
          },
        };
      };
      const h = harness([], {
        runtimeId: "codex",
        adapter: codexRuntime({
          dataDir: data,
          detect: async () => ({
            status: "managed",
            path: join(data, "runtimes/codex/0.164.0/codex"),
            version: "0.164.0",
          }),
          env: { PATH: "/usr/bin" },
          auth: () => ({ mode: "subscription" }),
          enabled: () => true,
          ownerOnly: () => true,
          logger: silentLogger,
          spawn: strip,
        }),
        folders: () => () => ({ cwd, roots: [cwd] }),
      });
      const r = roster(h);
      const { run } = await h.ask("What other bots do we have on here?");
      expect(run.status).toBe("succeeded");
      expect(fake.replies).toMatchObject([
        { method: "mcpServer/elicitation/request", reply: { error: {} } },
      ]);
      const results = JSON.stringify(fake.mcpResults);
      expect(results).toContain("user rejected MCP tool call");
      expect(results).not.toContain(r.coder.id);
      expect(
        h.storage.audit
          .list(h.owner, { runId: run.id })
          .filter((a) => a.tool === "list_bots"),
      ).toEqual([]);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test("Boss on Claude Code lists the bots and delegates through its in-process SDK MCP server", async () => {
    const SESSION = "6f1c2a9e-0000-4000-8000-000000000064";
    const calls: [string, Record<string, unknown>][] = [
      ["mcp_hub_list_bots", {}],
      ["mcp_hub_delegate", { bot: "Coder", task: "TASK: count" }],
      ["mcp_hub_delegate", { bot: "Coder", task: "TASK: again" }],
    ];
    const results: string[] = [];
    const started: Options[] = [];
    const query: ClaudeQueryFn = ({ prompt, options }) => {
      started.push(options);
      const hub = options.mcpServers?.hub as unknown as {
        instance: {
          _registeredTools: Record<
            string,
            {
              handler(
                args: unknown,
                extra: unknown,
              ): Promise<{ content: { text: string }[] }>;
            }
          >;
        };
      };
      const msg = (m: Record<string, unknown>) =>
        ({ session_id: SESSION, uuid: "u", ...m }) as unknown as SDKMessage;
      async function* run(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of prompt) {
          yield msg({ type: "system", subtype: "init" });
          for (const [name, args] of calls) {
            // As the CLI calls an SDK server's tool: by the name it registered.
            const tool = hub.instance._registeredTools.tool_call;
            const out = await tool?.handler({ name, args }, {});
            results.push(out?.content.map((c) => c.text).join("\n") ?? "");
          }
          yield msg({
            type: "stream_event",
            parent_tool_use_id: null,
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Coder says 42." },
            },
          });
          yield msg({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "",
            errors: [],
            usage: { input_tokens: 1, output_tokens: 1 },
          });
          return;
        }
      }
      return Object.assign(run(), {
        interrupt: async () => undefined,
        setModel: async () => {},
        applyFlagSettings: async () => {},
        supportedModels: async () => [],
        accountInfo: async () => ({ email: "owner@example.com" }),
        close: () => {},
      }) as unknown as ReturnType<ClaudeQueryFn>;
    };
    const h = harness([], {
      runtimeId: "claude-code",
      subagents: { perRun: 1 },
      llm: [mockLlm.reply({ text: "Coder report: 42" })],
      adapter: claudeCodeRuntime({
        dataDir: "/srv/boky",
        env: { PATH: "/usr/bin" },
        detect: async () => ({
          status: "managed",
          path: "/srv/boky/runtimes/claude-code/2.1.299/node_modules/.bin/claude",
          version: "2.1.299",
        }),
        enabled: () => true,
        auth: () => ({ mode: "subscription" }),
        ownerOnly: () => true,
        logger: silentLogger,
        query,
      }),
    });
    const r = roster(h);
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      name: "Boss",
      tools: ["delegate"],
    });
    // OB-01 review: Boss is the primary flag, not the name.
    h.storage.db
      .query("UPDATE bots SET is_primary = 1 WHERE id = ?")
      .run(h.alice.bot.id);
    const { run, answers } = await h.ask("What other bots do we have on here?");
    expect(run.status).toBe("succeeded");
    expect(answers.map((m) => m.text)).toEqual(["Coder says 42."]);
    expect(results[0]).toContain(r.coder.id);
    expect(results[0]).toContain(r.shared.id);
    expect(results[0]).not.toContain(r.hidden.id);
    expect(results[1]).toContain("Coder report: 42");
    expect(results[2]).toContain("too_many_calls");
    expect(delegations(h)).toMatchObject([
      { botId: r.coder.id, parentRunId: run.id, status: "succeeded" },
    ]);
    // OB-98: nothing is appended; the rules are the cwd's AGENTS.md, which CLAUDE.md imports.
    expect(
      (started[0]?.systemPrompt as { append?: string } | undefined)?.append,
    ).toBeUndefined();
    expect(started[0]?.settingSources).toEqual(["project"]);
    const rules = readFileSync(
      join(started[0]?.cwd ?? "missing", "AGENTS.md"),
      "utf8",
    );
    expect(rules).toContain("mcp_hub_list_bots");
    expect(rules).toContain(`"Coder" (${r.coder.id})`);
    expect(started[0]?.allowedTools).toEqual([
      "mcp__hub__tool_search",
      "mcp__hub__tool_describe",
      "mcp__hub__tool_call",
    ]);
  });
});

describe("DF-64b a harness bot hands a group conversation on after its turn", () => {
  /** Waits by yielding, never sleeping: the peer's run starts after the lead's has ended. */
  async function waitFor(check: () => boolean, turns = 10_000) {
    for (let i = 0; !check(); i++) {
      if (i >= turns) throw new Error("timed out waiting");
      await new Promise((r) => setImmediate(r));
    }
  }
  const handoff = (bot: string, task: string): FakeStep => ({
    type: "hub",
    name: "mcp_hub_handoff",
    args: { bot, task },
  });
  /** Alice's harness lead in a group with `peer`, both allowed to hand off. */
  function group(h: ReturnType<typeof harness>, brain: Bot["brain"]) {
    const peer = h.storage.bots.create(h.owner, {
      id: newId("bot"),
      name: "Peer",
      avatar: "preset:default",
      instructions: "You are Peer.",
      tools: ["handoff"],
      allowedDevices: "all",
      ...(brain ? { brain } : {}),
      createdAt: 0,
      updatedAt: 0,
    });
    h.storage.bots.update(h.owner, h.alice.bot.id, {
      name: "Lead",
      tools: ["handoff"],
    });
    h.storage.conversations.setParticipants(h.owner, h.alice.conversation.id, [
      h.alice.bot.id,
      peer.id,
    ]);
    return peer;
  }
  const runs = (h: ReturnType<typeof harness>) =>
    h.storage.runs.list(h.owner, { conversationId: h.alice.conversation.id });
  const refused = (h: ReturnType<typeof harness>, runId: Run["id"]) =>
    h.storage.audit
      .list(h.owner, { runId, kind: "tool.refused" })
      .map((a) => [a.tool, a.status]);

  test("the lead's turn finishes, then the peer answers with the carried taint; a second handoff in the run is refused and audited", async () => {
    const h = harness(
      [
        [
          // A native read taints the lead before it hands over (INV-10).
          bashAsk("untrusted listing"),
          handoff("Peer", "TASK: take it from here"),
          handoff("Peer", "TASK: and again"),
          { type: "text", text: "Passing you to Peer." },
          { type: "done" },
        ],
      ],
      {
        handoffs: {},
        llm: [
          {
            when: (_t, req) =>
              req.messages.some((m) =>
                m.content.includes("TASK: take it from here"),
              ),
            turn: mockLlm.reply({ text: "Peer here." }),
          },
        ],
      },
    );
    const peer = group(h, { kind: "api" });
    const { run, answers } = await h.ask("hello group");
    expect(run.status).toBe("succeeded");
    expect(answers.map((m) => m.text)).toEqual(["Passing you to Peer."]);
    expect(h.fake.opened[0]?.instructions).toContain("mcp_hub_handoff");
    expect(h.fake.hubResults[0]).toContain(
      "handed to the requested bot when this turn ends",
    );
    expect(h.fake.hubResults[1]).toContain("too_many_calls");
    expect(refused(h, run.id)).toEqual([["handoff", "too_many_calls"]]);
    expect(
      h.storage.audit.list(h.owner, { runId: run.id, kind: "tool.call" }),
    ).toContainEqual(
      expect.objectContaining({ tool: "handoff", status: "ok" }),
    );
    await waitFor(() =>
      runs(h).some((r) => r.trigger === "delegation" && r.status !== "running"),
    );
    const handed = runs(h).filter((r) => r.trigger === "delegation");
    expect(handed).toHaveLength(1);
    expect(handed[0]).toMatchObject({
      botId: peer.id,
      parentRunId: run.id,
      status: "succeeded",
      tainted: true,
    });
    const lead = h.storage.runs.get(h.owner, run.id);
    expect(lead?.taintSources.length).toBeGreaterThan(0);
    for (const source of lead?.taintSources ?? [])
      expect(handed[0]?.taintSources).toContain(source);
    expect(
      h.storage.messages
        .listByConversation(h.owner, h.alice.conversation.id)
        .filter((m) => m.role === "assistant")
        .map((m) => m.text),
    ).toEqual(["Passing you to Peer.", "Peer here."]);
  });

  test("a harness peer past maxHandoffs is refused with an audit row and answers itself; a turn that handed off needs no text", async () => {
    const h = harness(
      [
        [bashAsk("untrusted listing"), handoff("Peer", "TASK: over to you")],
        [
          handoff("Lead", "TASK: back to you"),
          { type: "text", text: "Peer answers." },
          { type: "done" },
        ],
      ],
      { handoffs: { maxPerChain: 1 } },
    );
    h.fake.adapter.openSession = ((open) => async (spec) => {
      const session = await open(spec);
      return {
        ...session,
        // The lead's turn ends right after handing off, with no text of its own.
        async *turn(input, signal) {
          yield* session.turn(input, signal);
          if (spec.botId === h.alice.bot.id) yield { type: "done" };
        },
      };
    })(h.fake.adapter.openSession);
    const peer = group(h, {
      kind: "harness",
      runtimeId: "fake",
      accountId: "default",
    });
    const { run, answers } = await h.ask("hello group");
    expect(run.status).toBe("succeeded");
    expect(answers).toEqual([]);
    await waitFor(() =>
      runs(h).some((r) => r.trigger === "delegation" && r.status !== "running"),
    );
    await waitFor(() => h.agent.active === 0);
    const handed = runs(h).filter((r) => r.trigger === "delegation");
    expect(handed).toHaveLength(1);
    expect(handed[0]).toMatchObject({
      botId: peer.id,
      status: "succeeded",
      tainted: true,
    });
    expect(h.fake.inputs[1]).toContain("TASK: over to you");
    expect(h.fake.hubResults[1]).toContain("too_many_handoffs");
    expect(refused(h, handed[0]?.id ?? run.id)).toEqual([
      ["handoff", "too_many_calls"],
    ]);
    expect(
      h.storage.messages
        .listByConversation(h.owner, h.alice.conversation.id)
        .filter((m) => m.role === "assistant")
        .map((m) => m.text),
    ).toEqual(["Peer answers."]);
  });
});

test("OB-14: an image the runtime made is stored through the attachment store and attached to the answer, and bytes that aren't an image are dropped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ob14-"));
  try {
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]);
    let store: ReturnType<typeof createAttachmentStore> | undefined;
    const h = harness(
      [
        [
          { type: "image", bytes: png },
          { type: "image", bytes: new TextEncoder().encode("<svg/>") },
          { type: "text", text: "Here is your red circle." },
          { type: "done" },
        ],
      ],
      {
        saveImage: (userId, callId, media) => {
          store ??= createAttachmentStore({
            dir,
            attachments: h.storage.attachments,
          });
          return store.save(userId, callId, media);
        },
      },
    );
    const { run, answers } = await h.ask("draw a red circle");
    expect(run.status).toBe("succeeded");
    expect(answers).toHaveLength(1);
    const attached = answers[0]?.attachments ?? [];
    expect(attached).toHaveLength(1);
    expect(attached[0]).toMatchObject({ mediaType: "image/png", size: 12 });
    expect(answers[0]?.text).toBe("Here is your red circle.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("OB-23: native calls follow the approval mode, and the run's taint is tracked for them", () => {
  // HA-01: these are the Hub's own approvals, which a full-access bot in Paranoid keeps.
  const hubHarness = (
    turns: FakeStep[][],
    opts: Parameters<typeof harness>[1] = {},
  ) => harness(turns, { mode: "paranoid", ...opts });
  const ask = (
    id: string,
    tool: string,
    risk: "read" | "write" | "exec",
    args: Record<string, unknown>,
  ): FakeStep => ({
    type: "ask",
    id,
    approval: { tool, args, risk },
    output: `${tool} output`,
  });

  test("reading and editing the bot's own files leaves the run untainted; a command, or a read elsewhere, taints what comes after", async () => {
    const h = hubHarness([
      [
        ask("tu_1", "Read", "read", { file_path: "/srv/bots/alice/notes.md" }),
        ask("tu_2", "Edit", "write", {
          file_path: "/srv/bots/alice/notes.md",
          old_string: "a",
          new_string: "b",
        }),
        ask("tu_3", "Bash", "exec", { command: "bun test" }),
        ask("tu_4", "Write", "write", {
          file_path: "/srv/bots/alice/out.md",
          content: "x",
        }),
        { type: "text", text: "done" },
        { type: "done" },
      ],
      [
        ask("tu_5", "Read", "read", { file_path: "/srv/elsewhere/page.md" }),
        ask("tu_6", "Edit", "write", {
          file_path: "/srv/bots/alice/notes.md",
          old_string: "b",
          new_string: "c",
        }),
        { type: "text", text: "done" },
        { type: "done" },
      ],
    ]);
    const first = await h.ask("tidy my notes and run the tests");
    expect(h.authorized.map((c) => [c.tool.name, c.tainted])).toEqual([
      ["runtime_read", false],
      ["runtime_edit", false],
      ["runtime_bash", false],
      ["runtime_write", true],
    ]);
    expect(h.storage.runs.get(h.owner, first.run.id)?.taintSources).toEqual([
      "shell",
    ]);
    h.authorized.length = 0;
    const second = await h.ask(
      "read that page and fix my notes",
      h.newConversation(),
    );
    expect(h.authorized.map((c) => [c.tool.name, c.tainted])).toEqual([
      ["runtime_read", false],
      ["runtime_edit", true],
    ]);
    expect(h.storage.runs.get(h.owner, second.run.id)?.taintSources).toEqual([
      "file",
    ]);
  });

  test("an allowed command taints the run before its result arrives, so a call the runtime asks for right after is judged as tainted", async () => {
    const asked: boolean[] = [];
    const racing: RuntimeAdapter = {
      ...fakeRuntime([]).adapter,
      id: "racing",
      async openSession(spec) {
        return {
          resumeId: "racing-1",
          async *turn() {
            // Both asks before any result event: the Hub can't wait for one.
            await spec.approve({
              tool: "WebFetch",
              risk: "exec",
              args: { url: "https://example.com/page" },
            });
            await spec.approve({
              tool: "Write",
              risk: "write",
              args: { file_path: "/srv/bots/alice/x.md", content: "y" },
            });
            yield { type: "text", text: "ok" };
            yield { type: "done" };
          },
          setModel: async () => {},
          close: async () => {},
        };
      },
    };
    const h = hubHarness([], {
      runtimeId: "racing",
      adapter: racing,
      decide: (c) => {
        asked.push(c.tainted);
        return { decision: "allow" };
      },
    });
    const { run } = await h.ask("fetch that page");
    expect(asked).toEqual([false, true]);
    expect(h.storage.runs.get(h.owner, run.id)?.taintSources).toEqual(["web"]);
  });

  test("overlapping asks are decided one at a time, so the later one sees the taint the earlier one left (Sol's review of #402)", async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const seen: [string, boolean][] = [];
    const overlapping: RuntimeAdapter = {
      ...fakeRuntime([]).adapter,
      id: "overlapping",
      async openSession(spec) {
        return {
          resumeId: "overlapping-1",
          async *turn() {
            // Both asks are in flight at once; neither waits for the other.
            const first = spec.approve({
              tool: "WebFetch",
              risk: "exec",
              args: { url: "https://example.com/page" },
            });
            const second = spec.approve({
              tool: "Write",
              risk: "write",
              args: { file_path: "/srv/bots/alice/x.md", content: "y" },
            });
            await Bun.sleep(20);
            // The second hasn't reached the policy while the first is undecided.
            expect(seen).toEqual([["runtime_webfetch", false]]);
            release?.();
            await Promise.all([first, second]);
            yield { type: "text", text: "ok" };
            yield { type: "done" };
          },
          setModel: async () => {},
          close: async () => {},
        };
      },
    };
    const h = hubHarness([], {
      runtimeId: "overlapping",
      adapter: overlapping,
      authorize: async (c) => {
        seen.push([c.tool.name, c.tainted]);
        if (seen.length === 1) await held;
        return { decision: "allow" };
      },
    });
    const { run } = await h.ask("fetch that page and note it");
    expect(run.status).toBe("succeeded");
    expect(seen).toEqual([
      ["runtime_webfetch", false],
      ["runtime_write", true],
    ]);
  });

  test("a denied call leaves no taint: it never ran", async () => {
    const h = hubHarness(
      [
        [
          ask("tu_1", "Bash", "exec", { command: "curl example.com" }),
          ask("tu_2", "Edit", "write", {
            file_path: "/srv/bots/alice/notes.md",
            old_string: "a",
            new_string: "b",
          }),
          { type: "done" },
        ],
      ],
      {
        decide: (c) =>
          c.tool.name === "runtime_bash"
            ? { decision: "deny", reason: "no" }
            : { decision: "allow" },
      },
    );
    await h.ask("go");
    expect(h.authorized.map((c) => c.tainted)).toEqual([false, false]);
  });
});

describe("OB-32 restarting a conversation's bots", () => {
  const restart = (
    h: ReturnType<typeof harness>,
    userId: UserId,
    conversationId: ConversationId,
  ) => {
    const method = h.agent.handler.client?.methods?.["conversation.restart"];
    if (!method) throw new Error("missing conversation.restart");
    return method({ identity: { userId } } as ClientConnection, {
      conversationId,
    });
  };
  const key = (h: ReturnType<typeof harness>) =>
    `fake:default:${h.alice.bot.id}` as RuntimeId;

  test("the next turn starts a fresh session instead of resuming, and the messages stay", async () => {
    const done: FakeStep[] = [{ type: "text", text: "ok" }, { type: "done" }];
    const h = harness([done, done]);
    await h.ask("first");
    const cnv = h.alice.conversation.id;
    expect(h.storage.runtimeSessions.get(h.owner, cnv, key(h))).toBe(
      "fake-session-1",
    );
    expect(await restart(h, h.owner, cnv)).toEqual({ stopped: 0, cleared: 1 });
    expect(h.storage.runtimeSessions.get(h.owner, cnv, key(h))).toBeNull();
    const before = h.storage.messages.listByConversation(h.owner, cnv).length;
    await h.ask("second");
    expect(h.fake.opened[1]?.resumeId).toBeUndefined();
    expect(h.storage.runtimeSessions.get(h.owner, cnv, key(h))).toBe(
      "fake-session-2",
    );
    expect(
      h.storage.messages.listByConversation(h.owner, cnv).length,
    ).toBeGreaterThan(before);
  });

  test("a running turn is stopped, and its session is not saved back after the restart dropped it", async () => {
    const done: FakeStep[] = [{ type: "text", text: "ok" }, { type: "done" }];
    const h = harness([
      [{ type: "text", text: "Working" }, { type: "hang" }],
      done,
    ]);
    const cnv = h.alice.conversation.id;
    const sent = await h.agent.send(h.owner, {
      conversationId: cnv,
      text: "do a long thing",
    });
    for (let i = 0; i < 50 && h.fake.inputs.length === 0; i++) {
      await Bun.sleep(1);
    }
    expect(await restart(h, h.owner, cnv)).toEqual({ stopped: 1, cleared: 0 });
    expect((await sent.done).status).toBe("cancelled");
    // The stopped turn's own cleanup ran after the restart: it must not save its session.
    expect(h.storage.runtimeSessions.get(h.owner, cnv, key(h))).toBeNull();
    await h.ask("again");
    expect(h.fake.opened[1]?.resumeId).toBeUndefined();
  });

  test("OB-62: the hand-over to the fresh session carries nothing from above the restart line", async () => {
    const done: FakeStep[] = [{ type: "text", text: "ok" }, { type: "done" }];
    const h = harness([done, done]);
    await h.ask("the code word is pineapple");
    const cnv = h.alice.conversation.id;
    await restart(h, h.owner, cnv);
    await h.ask("start again");
    // DF-39's hand-over is the next session's memory of the chat: after the restart line it
    // must hold nothing from before it.
    const handoff = h.fake.opened[1]?.handoff ?? "";
    expect(handoff).not.toContain("pineapple");
    expect(handoff).not.toContain("the code word");
  });

  test("another user's conversation is NotFound, and its session and turn are untouched", async () => {
    const done: FakeStep[] = [{ type: "text", text: "ok" }, { type: "done" }];
    const h = harness([done]);
    await h.ask("first");
    const cnv = h.alice.conversation.id;
    await expect(
      Promise.resolve().then(() => restart(h, newId("user"), cnv)),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    expect(h.storage.runtimeSessions.get(h.owner, cnv, key(h))).toBe(
      "fake-session-1",
    );
  });
});

describe("OB-63 sending while a harness bot works", () => {
  test("a message sent mid-turn is never steered in; one follow-up run answers it when the turn ends", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hold: HubTool = {
      def: defineTool({
        name: "hold",
        description: "Hold the turn open",
        params: z.object({}),
        targetable: false,
        risk: "read",
      }),
      source: "hub",
      async run() {
        entered();
        await gate;
        return { status: "ok", output: "held", truncated: false };
      },
    };
    const h = harness(
      [
        [
          { type: "hub", name: "mcp_hub_hold", args: {} },
          { type: "text", text: "first done" },
          { type: "done" },
        ],
        [{ type: "text", text: "follow-up answer" }, { type: "done" }],
      ],
      { hubTools: [hold] },
    );
    h.storage.bots.update(h.owner, h.alice.bot.id, { tools: ["hold"] });
    const first = await h.agent.send(h.owner, {
      conversationId: h.alice.conversation.id,
      text: "one",
    });
    await started;
    const second = await h.agent.send(h.owner, {
      conversationId: h.alice.conversation.id,
      text: "two",
    });
    // A harness cannot take a message mid-turn, so it waits and is answered afterwards.
    expect(second.delivery).toBe("steer");
    expect(second.runId).toBe(first.runId);
    release();
    expect((await first.done).status).toBe("succeeded");
    let answer: string | undefined;
    for (let i = 0; i < 100 && answer === undefined; i++) {
      await Bun.sleep(1);
      answer = h.storage.messages
        .listByConversation(h.owner, h.alice.conversation.id)
        .find((m) => m.text === "follow-up answer")?.text;
    }
    expect(answer).toBe("follow-up answer");
    const runs = h.storage.runs.list(h.owner, {
      conversationId: h.alice.conversation.id,
    });
    const followUp = runs.find((r) => r.id !== first.runId);
    expect(followUp?.triggerMessageId).toBe(second.messageId);
    expect(followUp?.status).toBe("succeeded");
    // The harness's second turn got the waiting message as its own input.
    expect(h.fake.inputs).toEqual(["one", "two"]);
  });
});

describe("HA-01: a harness brain's own approvals decide its native calls", () => {
  const ask = (
    id: string,
    tool: string,
    risk: "read" | "write" | "exec",
    args: Record<string, unknown>,
    who?: "person" | "hub",
  ): FakeStep => ({
    type: "ask",
    id,
    approval: { tool, args, risk, ...(who ? { ask: who } : {}) },
    output: `${tool} output`,
  });
  const end: FakeStep[] = [{ type: "text", text: "done" }, { type: "done" }];

  test("a sandboxed bot always runs in Yolo: the Hub checks only the sandbox, nothing is asked, protected paths and writes outside the bot's folders are still refused", async () => {
    const h = harness(
      [
        [
          ask("a", "Bash", "exec", { command: "rm -rf build && make" }),
          ask("b", "Write", "write", {
            file_path: "/srv/bots/alice/out.md",
            content: "x",
          }),
          ask("c", "Read", "read", { file_path: "/srv/elsewhere/page.md" }),
          ask("d", "Read", "read", { file_path: "/srv/bots/alice/.ssh/key" }),
          ask("e", "Read", "read", { file_path: join(HUB_DATA, "vault") }),
          ask("f", "Write", "write", {
            file_path: "/srv/elsewhere/x",
            content: "x",
          }),
          ...end,
        ],
      ],
      { decide: () => ({ decision: "deny", reason: "the Hub would ask" }) },
    );
    const { run } = await h.ask("build it");
    expect(h.fake.opened[0]?.approvals?.()).toBe("yolo");
    expect(h.fake.decisions).toEqual([
      "allow",
      "allow",
      "allow",
      "deny",
      "deny",
      "deny",
    ]);
    expect(h.authorized).toEqual([]);
    const rows = h.storage.audit.list(h.owner, {
      runId: run.id,
      kind: "runtime.approval",
    });
    expect(rows).toHaveLength(6);
    expect(
      rows.filter((r) => r.status === "allow").map((r) => r.detail?.approvals),
    ).toEqual(["yolo", "yolo", "yolo"]);
    // A command still taints what comes after, for the Hub's own tools (INV-10).
    expect(
      h.storage.runs.get(h.owner, run.id)?.taintSources?.length,
    ).toBeGreaterThan(0);
  });

  test("what the harness's own Auto mode asks a person about goes to a person, never the Approval brain", async () => {
    const h = harness(
      [
        [
          ask("a", "Bash", "exec", { command: "git push --force" }, "person"),
          ask("b", "Bash", "exec", { command: "make" }, "hub"),
          ...end,
        ],
      ],
      { mode: "auto", decide: () => ({ decision: "allow" }) },
    );
    await h.ask("ship it");
    expect(h.authorized.map((c) => c.harnessAsked)).toEqual([true, undefined]);
    expect(h.fake.decisions).toEqual(["allow", "allow"]);
  });

  test("a person-ask reaches the real approvals as a person's card, with no judge, even on a Auto device", async () => {
    const verdicts: unknown[] = [];
    const h = harness(
      [[ask("a", "Bash", "exec", { command: "ls" }, "person"), ...end]],
      {
        mode: "auto",
        authorize: (c, approvals) => {
          verdicts.push(approvals.policyVerdict(c));
          return { decision: "deny", reason: "nobody answered" };
        },
      },
    );
    await h.ask("list");
    // Auto would run an untainted `ls` unasked; the harness asked, so a person decides.
    expect(verdicts).toEqual([
      { decision: "ask", reason: "policy", judge: false },
    ]);
    expect(h.fake.decisions).toEqual(["deny"]);
  });

  test("Yolo (Full access) answers even the harness's own asks, inside the sandbox", async () => {
    const h = harness(
      [
        [
          ask("a", "Bash", "exec", { command: "make" }, "person"),
          ask("b", "Read", "read", { file_path: join(HUB_DATA, "vault") }),
          ...end,
        ],
      ],
      { preset: "full_access" },
    );
    await h.ask("go");
    expect(h.fake.opened[0]?.approvals?.()).toBe("yolo");
    expect(h.fake.decisions).toEqual(["allow", "deny"]);
    expect(h.authorized).toEqual([]);
  });

  test("Paranoid brings the Hub's approvals back, also when the owner sets it mid-run", async () => {
    const h = harness(
      [
        [
          ask("a", "Bash", "exec", { command: "make" }),
          ask("b", "Bash", "exec", { command: "make install" }),
          ...end,
        ],
      ],
      {
        mode: "auto",
        decide: () => ({ decision: "deny", reason: "the person said no" }),
      },
    );
    // The owner switches to Paranoid right after the first call is answered.
    let first = true;
    const open = h.fake.adapter.openSession;
    h.fake.adapter.openSession = async (spec) =>
      open({
        ...spec,
        approve: async (req) => {
          const decision = await spec.approve(req);
          if (first) {
            first = false;
            h.storage.users.update(h.owner, { approvalMode: "paranoid" });
          }
          return decision;
        },
      });
    await h.ask("build");
    expect(h.fake.decisions).toEqual(["allow", "deny"]);
    expect(h.authorized).toHaveLength(1);
    expect(h.fake.opened[0]?.approvals?.()).toBe("hub");
  });

  test("a full-access bot in Paranoid opens its harness in the Hub's mode and every native call goes to the Hub", async () => {
    const h = harness(
      [[ask("a", "Bash", "exec", { command: "make" }), ...end]],
      { mode: "paranoid" },
    );
    await h.ask("build");
    expect(h.fake.opened[0]?.approvals?.()).toBe("hub");
    expect(h.authorized).toHaveLength(1);
  });

  test("a (bot, device) override applies only on that device: a harness on no paired device follows the default", async () => {
    const h = harness(
      [[ask("a", "Bash", "exec", { command: "make" }), ...end]],
      { mode: "paranoid" },
    );
    h.storage.botDeviceApprovalModes.set(
      h.owner,
      h.alice.bot.id,
      h.alice.device.id,
      "yolo",
    );
    await h.ask("build");
    // The harness runs on no paired device here, so the default (Paranoid) still applies.
    expect(h.fake.opened[0]?.approvals?.()).toBe("hub");
  });
});

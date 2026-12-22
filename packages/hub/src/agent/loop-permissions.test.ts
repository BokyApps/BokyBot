import { describe, expect, test } from "bun:test";
import {
  type Approval,
  type ApprovalScope,
  defineTool,
  type GitAccountId,
  newId,
  type ToolSpec,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm, tools as sampleTools } from "@bokybot/protocol/testing";
import { z } from "zod";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { REQUEST_PERMISSION_TOOL } from "../approvals/permission-policy.ts";
import { createApprovals } from "../approvals/service.ts";
import { createBotManager } from "../bots/manage.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import type { DeviceDirectory } from "../nodes/index.ts";
import type { ToolCallRequest } from "../nodes/router.ts";
import { createHubMcp } from "../runtimes/mcp.ts";
import { createEventStream, type EventInput } from "../stream/index.ts";
import type { HubTool } from "../tools/types.ts";
import { createAgentLoop } from "./loop.ts";

const { MockLlm } = mockLlm;

const connFor = (userId: UserId) =>
  ({ identity: { userId } }) as unknown as ClientConnection;

const webFetchStub: HubTool = {
  def: defineTool({
    name: "web_fetch",
    description: "Fetch a web page by URL.",
    params: z.object({ url: z.string() }),
    targetable: false,
    risk: "read",
  }),
  source: "web",
  taints: false,
  run: async (args) => ({
    status: "ok",
    output: `fetched:${String(args.url)}`,
    truncated: false,
  }),
};

const repoReadStub: HubTool = {
  def: defineTool({
    name: "repo_read",
    description: "Read repository metadata.",
    params: z.object({ repo: z.string() }),
    targetable: false,
    risk: "read",
  }),
  source: "hub",
  taints: false,
  offeredTo: (_userId, bot) => (bot?.repos?.length ?? 0) > 0,
  run: async (args, ctx) => ({
    status: "ok",
    output: `repo:${String(args.repo)}:count=${ctx.bot.repos?.length ?? 0}`,
    truncated: false,
  }),
};

describe("mid-run JIT permission activation", () => {
  test("API loop: request_permission unlocks a missing tool immediately on the next turn in the SAME run", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const events: { userId: UserId; event: EventInput }[] = [];
    const approvalsWait: Approval[] = [];
    let onRequested: ((a: Approval) => void) | undefined;

    const stream = createEventStream({
      storage,
      logger: silentLogger,
      now: () => T0,
      onEvents: (userId, evs) => {
        for (const event of evs) {
          events.push({ userId, event });
          if (event.type === "approval.requested") {
            approvalsWait.push(event.data.approval);
            onRequested?.(event.data.approval);
          }
        }
      },
    });

    // Bot starts WITHOUT web_fetch
    storage.bots.update(alice.user.id, alice.bot.id, {
      tools: [],
      allowedDevices: [],
    });

    const validTools = new Set(["web_fetch", "shell"]);
    const botManager = createBotManager({
      storage,
      stream,
      toolNames: () => validTools,
      skillNames: () => new Set(),
      isOwner: (uid) => uid === alice.user.id,
      now: () => T0,
    });
    const approvals = createApprovals({
      storage,
      stream,
      isOwner: (uid) => uid === alice.user.id,
      grantPermission: botManager.grantPermission,
      isToolValid: (_uid, t) => validTools.has(t),
      logger: silentLogger,
      now: () => T0,
    });

    // Auto-approve the permission card with scope "task" as soon as it arrives
    onRequested = (a) => {
      queueMicrotask(() => {
        approvals.handler.client?.methods?.["approval.respond"]?.(
          connFor(alice.user.id),
          {
            approvalId: a.id,
            decision: "approve",
            scope: "task",
            argsHash: a.argsHash,
          },
        );
      });
    };

    const seenToolNamesPerTurn: string[][] = [];
    const llm = new MockLlm([
      // Turn 1: ask for web_fetch
      (req) => {
        seenToolNamesPerTurn.push((req.tools ?? []).map((t) => t.name));
        return [
          {
            type: "tool_call",
            callId: "c1",
            name: REQUEST_PERMISSION_TOOL,
            args: {
              kind: "tool",
              tool: "web_fetch",
              reason: "Fetch the changelog page.",
            },
          },
          { type: "done", reason: "tool_calls" },
        ];
      },
      // Turn 2: web_fetch is now in req.tools — call it immediately!
      (req) => {
        seenToolNamesPerTurn.push((req.tools ?? []).map((t) => t.name));
        return [
          {
            type: "tool_call",
            callId: "c2",
            name: "web_fetch",
            args: { url: "https://example.com/changelog" },
          },
          { type: "done", reason: "tool_calls" },
        ];
      },
      // Turn 3: final answer
      () => [
        { type: "text", text: "Fetched changelog successfully." },
        { type: "done", reason: "stop" },
      ],
    ]);

    const directory: DeviceDirectory = {
      handles: [
        {
          handle: "vm",
          device: alice.device,
          shared: false,
        },
      ],
      online: [
        {
          handle: "vm",
          device: alice.device,
          shared: false,
        },
      ],
      resolve: (ref) =>
        ref === "vm" || ref === alice.device.id ? alice.device.id : null,
      prompt: () => "",
    };

    const agent = createAgentLoop({
      storage,
      stream,
      router: {
        call: async (req) => ({
          callId: req.callId ?? newId("toolCall"),
          deviceId: req.deviceId ?? alice.device.id,
          status: "ok",
          output: "ok",
          truncated: false,
          durationMs: 1,
        }),
      },
      devices: () => directory,
      provider: () => ({ llm, model: "mock-1" }),
      tools: [sampleTools.shell],
      hubTools: [webFetchStub],
      toolCatalog: () => [
        { name: "web_fetch", summary: "Fetch a web page by URL." },
      ],
      isToolValid: (_uid, t) => validTools.has(t),
      authorize: approvals.authorize,
      requestPermission: approvals.requestPermission,
      isOwner: (uid) => uid === alice.user.id,
      logger: silentLogger,
      now: () => T0,
    });

    const sent = await agent.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "Check the changelog",
    });
    const ended = await sent.done;
    expect(ended.status).toBe("succeeded");

    // Turn 1 did NOT have web_fetch, Turn 2 DID have web_fetch!
    expect(seenToolNamesPerTurn[0]).not.toContain("web_fetch");
    expect(seenToolNamesPerTurn[0]).toContain(REQUEST_PERMISSION_TOOL);
    expect(seenToolNamesPerTurn[1]).toContain("web_fetch");

    // Verify tool actually executed
    const steps = storage.traceSteps.listForRun(alice.user.id, ended.id);
    const fetchResult = steps.find(
      (s) =>
        s.kind === "tool_result" &&
        s.output.includes("fetched:https://example.com/changelog"),
    );
    expect(fetchResult).toBeDefined();

    // And because it was "task" (reply-scoped) on direct chat, bot's permanent tools did NOT change
    expect(storage.bots.get(alice.user.id, alice.bot.id)?.tools).not.toContain(
      "web_fetch",
    );
    await agent.close();
  });

  test("API loop: request_permission for repo immediately activates repo_read and prepares repo in the same run", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const accountId = newId("gitAccount") as GitAccountId;
    let preparedCount = 0;

    const stream = createEventStream({
      storage,
      logger: silentLogger,
      now: () => T0,
      onEvents: (_userId, evs) => {
        for (const event of evs) {
          if (event.type === "approval.requested") {
            const a = event.data.approval;
            queueMicrotask(() => {
              approvals.handler.client?.methods?.["approval.respond"]?.(
                connFor(alice.user.id),
                {
                  approvalId: a.id,
                  decision: "approve",
                  scope: "permanent",
                  argsHash: a.argsHash,
                },
              );
            });
          }
        }
      },
    });

    storage.bots.update(alice.user.id, alice.bot.id, {
      tools: [],
      repos: [],
    });

    const botManager = createBotManager({
      storage,
      stream,
      toolNames: () => new Set(["repo_read"]),
      skillNames: () => new Set(),
      isOwner: (uid) => uid === alice.user.id,
      gitAccounts: {
        get: (_u, id) =>
          id === accountId
            ? { provider: "github", baseUrl: "https://github.com" }
            : null,
      },
      now: () => T0,
    });
    const approvals = createApprovals({
      storage,
      stream,
      isOwner: (uid) => uid === alice.user.id,
      grantPermission: botManager.grantPermission,
      hasGitAccount: (_u, id) => id === accountId,
      logger: silentLogger,
      now: () => T0,
    });

    const llm = new MockLlm([
      () => [
        {
          type: "tool_call",
          callId: "c1",
          name: REQUEST_PERMISSION_TOOL,
          args: {
            kind: "repo",
            repo: "acme/app",
            permission: "branch_pr",
            reason: "Open a PR with the bugfix.",
          },
        },
        { type: "done", reason: "tool_calls" },
      ],
      (req) => {
        expect((req.tools ?? []).map((t) => t.name)).toContain("repo_read");
        return [
          {
            type: "tool_call",
            callId: "c2",
            name: "repo_read",
            args: { repo: "acme/app" },
          },
          { type: "done", reason: "tool_calls" },
        ];
      },
      () => [
        { type: "text", text: "Done." },
        { type: "done", reason: "stop" },
      ],
    ]);

    const agent = createAgentLoop({
      storage,
      stream,
      router: {
        call: async (req) => ({
          callId: req.callId ?? newId("toolCall"),
          deviceId: req.deviceId ?? alice.device.id,
          status: "ok",
          output: "ok",
          truncated: false,
          durationMs: 1,
        }),
      },
      devices: () => ({
        handles: [],
        online: [],
        resolve: () => null,
        prompt: () => "",
      }),
      provider: () => ({ llm, model: "mock-1" }),
      tools: [],
      hubTools: [repoReadStub],
      capabilityTools: (u, b) =>
        repoReadStub.offeredTo?.(u, b) ? ["repo_read"] : [],
      listGitAccounts: () => [
        {
          id: accountId,
          provider: "github",
          label: "Work",
          baseUrl: "https://github.com",
          status: "connected",
          createdAt: T0,
          updatedAt: T0,
        },
      ],
      prepareRepos: async () => {
        preparedCount++;
      },
      authorize: approvals.authorize,
      requestPermission: approvals.requestPermission,
      isOwner: (uid) => uid === alice.user.id,
      logger: silentLogger,
      now: () => T0,
    });

    const sent = await agent.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "Check acme/app",
    });
    const ended = await sent.done;
    expect(ended.status).toBe("succeeded");
    expect(preparedCount).toBe(1);
    expect(storage.bots.get(alice.user.id, alice.bot.id)?.repos).toHaveLength(
      1,
    );
    const steps = storage.traceSteps.listForRun(alice.user.id, ended.id);
    expect(
      steps.some(
        (s) =>
          s.kind === "tool_result" &&
          s.output.includes("repo:acme/app:count=1"),
      ),
    ).toBe(true);
    await agent.close();
  });

  test("automatic JIT device intercept asks Stage 1 Permission Card, then still enforces Stage 2 Paranoid policy", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const requestedApprovals: Approval[] = [];
    const routed: ToolCallRequest[] = [];

    storage.users.update(alice.user.id, { approvalMode: "paranoid" });
    storage.bots.update(alice.user.id, alice.bot.id, {
      tools: ["shell"],
      allowedDevices: [],
      sandbox: { mode: "host" },
    });

    const stream = createEventStream({
      storage,
      logger: silentLogger,
      now: () => T0,
      onEvents: (_userId, evs) => {
        for (const event of evs) {
          if (event.type === "approval.requested") {
            const a = event.data.approval;
            requestedApprovals.push(a);
            const scope: ApprovalScope = a.permissionGrant ? "task" : "once";
            queueMicrotask(() => {
              approvals.handler.client?.methods?.["approval.respond"]?.(
                connFor(alice.user.id),
                {
                  approvalId: a.id,
                  decision: "approve",
                  scope,
                  argsHash: a.argsHash,
                },
              );
            });
          }
        }
      },
    });

    const approvals = createApprovals({
      storage,
      stream,
      isOwner: (uid) => uid === alice.user.id,
      logger: silentLogger,
      now: () => T0,
    });

    const directory: DeviceDirectory = {
      handles: [{ handle: "vm", device: alice.device, shared: false }],
      online: [{ handle: "vm", device: alice.device, shared: false }],
      resolve: (ref) =>
        ref === "vm" || ref === alice.device.id ? alice.device.id : null,
      prompt: () => "",
    };

    const llm = new MockLlm([
      () => [
        {
          type: "tool_call",
          callId: "c1",
          name: "shell",
          args: { device: "vm", command: "uptime" },
        },
        { type: "done", reason: "tool_calls" },
      ],
      () => [
        { type: "text", text: "Uptime checked." },
        { type: "done", reason: "stop" },
      ],
    ]);

    const agent = createAgentLoop({
      storage,
      stream,
      router: {
        call: async (req) => {
          routed.push(req);
          return {
            callId: req.callId ?? newId("toolCall"),
            deviceId: req.deviceId ?? alice.device.id,
            status: "ok",
            output: "up 5 days",
            truncated: false,
            durationMs: 1,
          };
        },
      },
      devices: () => directory,
      provider: () => ({ llm, model: "mock-1" }),
      tools: [sampleTools.shell],
      authorize: approvals.authorize,
      requestPermission: approvals.requestPermission,
      isOwner: (uid) => uid === alice.user.id,
      logger: silentLogger,
      now: () => T0,
    });

    const sent = await agent.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "Check uptime on vm",
    });
    const ended = await sent.done;
    expect(ended.status).toBe("succeeded");

    // Stage 1: Permission card for device (forTool: "shell", deviceId unset)
    // Stage 2: Normal shell exec approval card (Paranoid mode still enforced!)
    expect(requestedApprovals).toHaveLength(2);
    expect(requestedApprovals[0]?.permissionGrant?.kind).toBe("device");
    expect(requestedApprovals[0]?.deviceId).toBeUndefined();
    expect(requestedApprovals[1]?.permissionGrant).toBeUndefined();
    expect(requestedApprovals[1]?.tool).toBe("shell");
    expect(requestedApprovals[1]?.deviceId).toBe(alice.device.id);
    expect(routed).toHaveLength(1);
    expect(routed[0]?.deviceId).toBe(alice.device.id);
    await agent.close();
  });

  test("Harness MCP addSpecs makes newly granted tools immediately discoverable and callable without restarting session", async () => {
    const controller = new AbortController();
    const called: { name: string; args: Record<string, unknown> }[] = [];
    const initialSpec: ToolSpec = {
      name: REQUEST_PERMISSION_TOOL,
      description: "Request permission.",
      params: { type: "object", properties: {} },
      risk: "read",
      targetable: false,
      egress: false,
    };
    const mcp = createHubMcp({
      specs: [initialSpec],
      call: async (name, args) => {
        called.push({ name, args });
        return `ok:${name}`;
      },
      signal: controller.signal,
      expiresAt: Date.now() + 60_000,
    });

    try {
      // Before grant: web_fetch is unknown
      const before = await mcp.callTool("tool_describe", {
        name: "mcp_hub_web_fetch",
      });
      expect(before.isError).toBe(true);

      // Grant activates mid-run via addSpecs
      const added = mcp.addSpecs([webFetchStub.def.spec]);
      expect(added).toHaveLength(1);
      expect(added[0]?.name).toBe("mcp_hub_web_fetch");

      // Duplicate addSpecs is a no-op
      expect(mcp.addSpecs([webFetchStub.def.spec])).toEqual([]);

      // Immediately discoverable via tool_search, tool_describe, and callable via tool_call!
      const search = await mcp.callTool("tool_search", { query: "web_fetch" });
      const searchBlock = search.content[0];
      expect(searchBlock?.type === "text" ? searchBlock.text : "").toContain(
        "mcp_hub_web_fetch",
      );

      const desc = await mcp.callTool("tool_describe", {
        name: "mcp_hub_web_fetch",
      });
      expect(desc.isError).toBeUndefined();

      const call = await mcp.callTool("tool_call", {
        name: "mcp_hub_web_fetch",
        args: { url: "https://example.com" },
      });
      expect(call.isError).toBeUndefined();
      const callBlock = call.content[0];
      expect(callBlock?.type === "text" ? callBlock.text : "").toBe(
        "ok:web_fetch",
      );
      expect(called).toEqual([
        { name: "web_fetch", args: { url: "https://example.com" } },
      ]);
    } finally {
      mcp.close();
    }
  });
});

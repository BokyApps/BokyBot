import { describe, expect, test } from "bun:test";
import {
  type Approval,
  type ApprovalScope,
  type BotPermissionGrant,
  type GitAccountId,
  newId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { tools as sampleTools } from "@bokybot/protocol/testing";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { DELEGATE_TOOL } from "../agent/delegate.ts";
import { ORDER_TOOL } from "../agent/order.ts";
import { HANDOFF_TOOL } from "../agent/specialists.ts";
import { SUBAGENT_TOOL } from "../agent/subagent.ts";
import { BOSS_CONFIG_TOOLS } from "../bots/config-tools.ts";
import { createBotManager } from "../bots/manage.ts";
import { BOT_AUTHORING_TOOLS } from "../bots/tools.ts";
import { BOSS_RECIPE_TOOLS } from "../capabilities/recipes/boss.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { tasksRepo } from "../projects/repo.ts";
import { createEventStream, type EventInput } from "../stream/index.ts";
import {
  FORBIDDEN_JIT_TOOLS,
  REQUEST_PERMISSION_TOOL,
} from "./permission-policy.ts";
import { createPermissionTool } from "./permission-tool.ts";
import {
  createApprovals,
  MAX_DENIALS_PER_RUN,
  MAX_PENDING_PER_RUN,
} from "./service.ts";

const connFor = (userId: UserId) =>
  ({ identity: { userId } }) as unknown as ClientConnection;

function setup(
  opts: {
    judge?: () => Promise<{ verdict: "allow" }>;
    validTools?: string[];
    gitAccounts?: GitAccountId[];
  } = {},
) {
  let clock = T0;
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob", "member");
  const events: { userId: UserId; event: EventInput }[] = [];
  const stream = createEventStream({
    storage,
    logger: silentLogger,
    now: () => clock,
    onEvents: (userId, evs) => {
      for (const event of evs) events.push({ userId, event });
    },
  });

  // Restrict alice's bot initially so permissions are missing
  const bot = storage.bots.update(alice.user.id, alice.bot.id, {
    allowedDevices: [],
    tools: ["think"],
    repos: [],
  });
  if (!bot) throw new Error("failed to update seeded bot");
  const tasks = tasksRepo(storage.db);
  const taskConv = storage.conversations.create(alice.user.id, {
    id: newId("conversation"),
    botId: bot.id,
    title: "Task Thread",
    createdAt: clock,
    updatedAt: clock,
  });
  const task = tasks.insert({
    id: newId("task"),
    userId: alice.user.id,
    botId: bot.id,
    conversationId: taskConv.id,
    title: "Check server",
    prompt: "Check logs on VM",
    state: "working",
    createdBy: { kind: "user" },
    createdAt: clock,
    updatedAt: clock,
  });
  const taskRun = storage.runs.create(alice.user.id, {
    id: newId("run"),
    conversationId: taskConv.id,
    botId: bot.id,
    status: "running",
    trigger: "task",
    tainted: false,
    taintSources: [],
    startedAt: clock,
  });

  const validToolSet = new Set(opts.validTools ?? ["web_fetch", "shell"]);
  const gitAccountSet = new Set<string>(opts.gitAccounts ?? []);

  const botManager = createBotManager({
    storage,
    stream,
    toolNames: () => validToolSet,
    skillNames: () => new Set(),
    isOwner: (uid) => uid === alice.user.id,
    gitAccounts: {
      get: (_uid, id) =>
        gitAccountSet.has(id)
          ? { provider: "github", baseUrl: "https://github.com" }
          : null,
    },
    now: () => clock,
  });

  const approvals = createApprovals({
    storage,
    stream,
    isOwner: (uid) => uid === alice.user.id,
    grantPermission: botManager.grantPermission,
    isToolValid: (_uid, t) => validToolSet.has(t),
    hasGitAccount: (_uid, id) => gitAccountSet.has(id),
    getTask: (uid, tid) => tasks.get(uid, tid),
    taskForConversation: (uid, cid) => tasks.getByConversation(uid, cid),
    ...(opts.judge ? { judge: opts.judge } : {}),
    logger: silentLogger,
    now: () => clock,
  });

  const respondMethod = approvals.handler.client?.methods?.["approval.respond"];
  if (!respondMethod) throw new Error("approval.respond handler missing");
  const respond = (
    userId: UserId,
    approval: Approval,
    decision: "approve" | "deny" | "self_entry",
    scope: ApprovalScope,
    argsHash = approval.argsHash,
  ) =>
    respondMethod(connFor(userId), {
      approvalId: approval.id,
      decision,
      scope,
      argsHash,
    });

  const requestedCards = (): Approval[] =>
    events
      .filter((e) => e.event.type === "approval.requested")
      .map((e) => (e.event as { data: { approval: Approval } }).data.approval);

  const waitForRequested = async (count: number): Promise<Approval> => {
    const deadline = Date.now() + 2000;
    while (requestedCards().length < count) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for approval.requested #${count}`);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const card = requestedCards().at(-1);
    if (!card) throw new Error("no approval.requested event found");
    return card;
  };

  return {
    storage,
    stream,
    alice,
    bob,
    bot,
    task,
    taskConv,
    taskRun,
    tasks,
    events,
    approvals,
    botManager,
    respond,
    requestedCards,
    waitForRequested,
    gitAccountSet,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe("JIT bot permission approvals", () => {
  test("never auto-approves in Auto or Yolo mode, never calls judge, and keeps Approval.deviceId unset", async () => {
    let judgeCalls = 0;
    const h = setup({
      judge: async () => {
        judgeCalls++;
        return { verdict: "allow" };
      },
    });
    h.storage.users.update(h.alice.user.id, { approvalMode: "yolo" });
    h.storage.bots.update(h.alice.user.id, h.bot.id, {
      sandbox: { mode: "host" },
    });

    const controller = new AbortController();
    const grant: BotPermissionGrant = {
      kind: "device",
      botId: h.bot.id,
      botName: h.bot.name,
      taskId: h.task.id,
      deviceId: h.alice.device.id,
      deviceName: h.alice.device.name,
      justification: "Inspect nginx logs on prod VM.",
    };

    const p = h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant,
      tainted: false,
      signal: controller.signal,
    });

    const card = await h.waitForRequested(1);
    expect(judgeCalls).toBe(0);
    expect(card.permissionGrant?.kind).toBe("device");
    expect(card.deviceId).toBeUndefined();
    expect(
      card.permissionGrant?.kind === "device" && card.permissionGrant.deviceId,
    ).toBe(h.alice.device.id);

    h.respond(h.alice.user.id, card, "approve", "task");
    const res = await p;
    expect(res.decision).toBe("allow");
    expect(res.decision === "allow" && res.scope).toBe("task");
    expect(judgeCalls).toBe(0);
    expect(
      h.storage.permissionGrants.hasDevice(
        h.alice.user.id,
        h.bot.id,
        { conversationId: h.taskConv.id, taskId: h.task.id },
        h.alice.device.id,
      ),
    ).toBe(true);
  });

  test("enforces strict approval.respond scope matrix for permission vs normal approvals", async () => {
    const h = setup();
    const controller = new AbortController();

    const permPromise = h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant: {
        kind: "tool",
        botId: h.bot.id,
        botName: h.bot.name,
        taskId: h.task.id,
        tool: "web_fetch",
        justification: "Fetch API docs.",
      },
      tainted: false,
      signal: controller.signal,
    });
    const permCard = await h.waitForRequested(1);

    expect(() =>
      h.respond(h.alice.user.id, permCard, "approve", "once"),
    ).toThrow(RpcError);
    expect(() =>
      h.respond(h.alice.user.id, permCard, "approve", "always_device"),
    ).toThrow(RpcError);
    expect(() =>
      h.respond(h.alice.user.id, permCard, "approve", "screen_session"),
    ).toThrow(RpcError);
    expect(() =>
      h.respond(h.alice.user.id, permCard, "self_entry", "once"),
    ).toThrow(RpcError);
    expect(() => h.respond(h.alice.user.id, permCard, "deny", "task")).toThrow(
      RpcError,
    );
    expect(() =>
      h.respond(h.alice.user.id, permCard, "deny", "permanent"),
    ).toThrow(RpcError);
    expect(() =>
      h.respond(
        h.alice.user.id,
        permCard,
        "approve",
        "task",
        `sha256:${"f".repeat(64)}` as Approval["argsHash"],
      ),
    ).toThrow(RpcError);
    expect(() => h.respond(h.bob.user.id, permCard, "approve", "task")).toThrow(
      RpcError,
    );

    h.respond(h.alice.user.id, permCard, "deny", "once");
    const permRes = await permPromise;
    expect(permRes.decision).toBe("deny");

    h.storage.users.update(h.alice.user.id, { approvalMode: "paranoid" });
    const botWithDev = h.storage.bots.update(h.alice.user.id, h.bot.id, {
      allowedDevices: [h.alice.device.id],
      sandbox: { mode: "host" },
    });
    if (!botWithDev) throw new Error("failed to update bot");
    const normalPromise = h.approvals.authorize({
      userId: h.alice.user.id,
      bot: botWithDev,
      runId: h.alice.run.id,
      tool: sampleTools.filesWrite.spec,
      args: { path: "a.txt", content: "hi" },
      deviceId: h.alice.device.id,
      risk: "write",
      tainted: false,
      callId: newId("toolCall"),
      signal: controller.signal,
    });
    const normalCard = await h.waitForRequested(2);
    expect(normalCard.permissionGrant).toBeUndefined();

    expect(() =>
      h.respond(h.alice.user.id, normalCard, "approve", "permanent"),
    ).toThrow(RpcError);
    expect(() =>
      h.respond(h.alice.user.id, normalCard, "approve", "task"),
    ).toThrow(RpcError);
    h.respond(h.alice.user.id, normalCard, "approve", "once");
    expect((await normalPromise).decision).toBe("allow");
  });

  test("Permanent grant saves to bot config, emits bot.changed, and preserves live runtimeSessions", async () => {
    const h = setup();
    const sessionKey = `claude-code:default:${h.bot.id}`;
    h.storage.runtimeSessions.put(
      h.alice.user.id,
      h.taskConv.id,
      sessionKey as never,
      "sess_live_123",
    );

    const controller = new AbortController();
    const p = h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant: {
        kind: "tool",
        botId: h.bot.id,
        botName: h.bot.name,
        taskId: h.task.id,
        tool: "web_fetch",
        justification: "Need web_fetch to read release notes.",
      },
      tainted: false,
      signal: controller.signal,
    });
    const card = await h.waitForRequested(1);
    h.respond(h.alice.user.id, card, "approve", "permanent");
    const res = await p;
    expect(res.decision).toBe("allow");
    expect(res.decision === "allow" && res.scope).toBe("permanent");

    const updatedBot = h.storage.bots.get(h.alice.user.id, h.bot.id);
    expect(updatedBot?.tools).toContain("web_fetch");
    expect(h.events.some((e) => e.event.type === "bot.changed")).toBe(true);
    expect(
      h.storage.runtimeSessions.get(
        h.alice.user.id,
        h.taskConv.id,
        sessionKey as never,
      ),
    ).toBe("sess_live_123");

    const auditRows = h.storage.audit.list(h.alice.user.id, { limit: 20 });
    const reqAudit = auditRows.find((a) => a.kind === "permission.requested");
    const grantAudit = auditRows.find((a) => a.kind === "permission.granted");
    expect(reqAudit).toBeDefined();
    expect(grantAudit).toBeDefined();
    expect(reqAudit?.summary).not.toContain("release notes");
    expect(grantAudit?.summary).not.toContain("release notes");
  });

  test("coalesces concurrent identical asks into ONE approval card and blocks repeat asks after Deny", async () => {
    const h = setup();
    const controller = new AbortController();
    const grant: BotPermissionGrant = {
      kind: "device",
      botId: h.bot.id,
      botName: h.bot.name,
      taskId: h.task.id,
      deviceId: h.alice.device.id,
      deviceName: h.alice.device.name,
      forTool: "shell",
    };

    const p1 = h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant,
      tainted: false,
      signal: controller.signal,
    });
    const p2 = h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant,
      tainted: false,
      signal: controller.signal,
    });

    const coalescedCard = await h.waitForRequested(1);
    expect(h.requestedCards()).toHaveLength(1);

    h.respond(h.alice.user.id, coalescedCard, "deny", "once");
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.decision).toBe("deny");
    expect(r2.decision).toBe("deny");

    const r3 = await h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant,
      tainted: false,
      signal: controller.signal,
    });
    expect(r3.decision).toBe("deny");
    expect(
      h.events.filter((e) => e.event.type === "approval.requested"),
    ).toHaveLength(1);
  });

  test("enforces TOCTOU checks at click time: revoked device, settled task, removed git account", async () => {
    const accountId = newId("gitAccount");
    const h = setup({ gitAccounts: [accountId] });
    const controller = new AbortController();

    const pDev = h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant: {
        kind: "device",
        botId: h.bot.id,
        botName: h.bot.name,
        taskId: h.task.id,
        deviceId: h.alice.device.id,
        deviceName: h.alice.device.name,
      },
      tainted: false,
      signal: controller.signal,
    });
    const devCard = await h.waitForRequested(1);
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      revokedAt: T0 + 1,
    });
    expect(() =>
      h.respond(h.alice.user.id, devCard, "approve", "task"),
    ).toThrow(RpcError);
    h.respond(h.alice.user.id, devCard, "deny", "once");
    await pDev;

    const pRepo = h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant: {
        kind: "repo",
        botId: h.bot.id,
        botName: h.bot.name,
        taskId: h.task.id,
        accountId,
        provider: "github",
        baseUrl: "https://github.com",
        owner: "acme",
        name: "app",
        permission: "read",
      },
      tainted: false,
      signal: controller.signal,
    });
    const repoCard = await h.waitForRequested(2);
    h.gitAccountSet.delete(accountId);
    expect(() =>
      h.respond(h.alice.user.id, repoCard, "approve", "permanent"),
    ).toThrow(RpcError);
    h.respond(h.alice.user.id, repoCard, "deny", "once");
    await pRepo;

    const pTask = h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant: {
        kind: "tool",
        botId: h.bot.id,
        botName: h.bot.name,
        taskId: h.task.id,
        tool: "web_fetch",
      },
      tainted: false,
      signal: controller.signal,
    });
    const taskCard = await h.waitForRequested(3);
    h.tasks.update(h.alice.user.id, {
      ...h.task,
      state: "settled",
      settledAt: T0 + 5,
    });
    expect(() =>
      h.respond(h.alice.user.id, taskCard, "approve", "task"),
    ).toThrow(RpcError);
    h.respond(h.alice.user.id, taskCard, "deny", "once");
    await pTask;
  });

  test("refuses forbidden Boss/authoring/recipe/nesting tools, unknown tools, non-owners, and shared/revoked devices", async () => {
    const h = setup();
    const controller = new AbortController();

    for (const forbidden of FORBIDDEN_JIT_TOOLS) {
      const res = await h.approvals.requestPermission({
        userId: h.alice.user.id,
        bot: h.bot,
        runId: h.taskRun.id,
        conversationId: h.taskConv.id,
        callId: newId("toolCall"),
        grant: {
          kind: "tool",
          botId: h.bot.id,
          botName: h.bot.name,
          tool: forbidden,
        },
        tainted: false,
        signal: controller.signal,
      });
      expect(res.decision).toBe("deny");
    }

    const unknown = await h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant: {
        kind: "tool",
        botId: h.bot.id,
        botName: h.bot.name,
        tool: "nonexistent_tool",
      },
      tainted: false,
      signal: controller.signal,
    });
    expect(unknown.decision).toBe("deny");

    h.storage.devices.update(h.bob.user.id, h.bob.device.id, {
      sharedWith: [h.alice.user.id],
    });
    const sharedRes = await h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant: {
        kind: "device",
        botId: h.bot.id,
        botName: h.bot.name,
        deviceId: h.bob.device.id,
        deviceName: h.bob.device.name,
      },
      tainted: false,
      signal: controller.signal,
    });
    expect(sharedRes.decision).toBe("deny");

    const memberRes = await h.approvals.requestPermission({
      userId: h.bob.user.id,
      bot: h.bob.bot,
      runId: h.bob.run.id,
      conversationId: h.bob.conversation.id,
      callId: newId("toolCall"),
      grant: {
        kind: "tool",
        botId: h.bob.bot.id,
        botName: h.bob.bot.name,
        tool: "web_fetch",
      },
      tainted: false,
      signal: controller.signal,
    });
    expect(memberRes.decision).toBe("deny");

    const tool = createPermissionTool({
      storage: h.storage,
      directory: {
        handles: [],
        online: [],
        resolve: () => null,
        prompt: () => "",
      },
      isOwner: (uid) => uid === h.alice.user.id,
      jitEligible: true,
      requestPermission: h.approvals.requestPermission,
      onApproved: () => {},
      getEffectiveBot: () => h.bot,
    });
    for (const flags of [
      { unattended: true },
      { emailRun: true },
      { externalApp: true },
    ]) {
      const out = await tool.run(
        { kind: "tool", tool: "web_fetch", reason: "Check docs" },
        {
          userId: h.alice.user.id,
          bot: h.bot,
          allowedDevices: [],
          runId: h.alice.run.id,
          callId: newId("toolCall"),
          conversationId: h.alice.conversation.id,
          progress: () => {},
          model: "mock",
          signal: controller.signal,
          tainted: false,
          outsideTaint: false,
          taintSources: [],
          ...flags,
        },
      );
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("not_allowed");
    }
  });

  test("enforces MAX_PENDING_PER_RUN and MAX_DENIALS_PER_RUN limits", async () => {
    const tools = Array.from(
      { length: MAX_PENDING_PER_RUN + 2 },
      (_, i) => `tool_${i}`,
    );
    const h = setup({ validTools: tools });
    const controller = new AbortController();

    const pending: Promise<unknown>[] = [];
    for (let i = 0; i < MAX_PENDING_PER_RUN; i++) {
      pending.push(
        h.approvals.requestPermission({
          userId: h.alice.user.id,
          bot: h.bot,
          runId: h.taskRun.id,
          conversationId: h.taskConv.id,
          callId: newId("toolCall"),
          grant: {
            kind: "tool",
            botId: h.bot.id,
            botName: h.bot.name,
            tool: `tool_${i}`,
          },
          tainted: false,
          signal: controller.signal,
        }),
      );
    }
    await h.waitForRequested(MAX_PENDING_PER_RUN);

    const overflow = await h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant: {
        kind: "tool",
        botId: h.bot.id,
        botName: h.bot.name,
        tool: `tool_${MAX_PENDING_PER_RUN}`,
      },
      tainted: false,
      signal: controller.signal,
    });
    expect(overflow.decision).toBe("deny");

    const cards = h.events
      .filter((e) => e.event.type === "approval.requested")
      .map((e) => (e.event as { data: { approval: Approval } }).data.approval);
    for (let i = 0; i < MAX_DENIALS_PER_RUN; i++) {
      const card = cards[i];
      if (card) h.respond(h.alice.user.id, card, "deny", "once");
    }
    controller.abort();
    await Promise.all(pending);

    const c2 = new AbortController();
    const afterCap = await h.approvals.requestPermission({
      userId: h.alice.user.id,
      bot: h.bot,
      runId: h.taskRun.id,
      conversationId: h.taskConv.id,
      callId: newId("toolCall"),
      grant: {
        kind: "tool",
        botId: h.bot.id,
        botName: h.bot.name,
        tool: `tool_${MAX_PENDING_PER_RUN + 1}`,
      },
      tainted: false,
      signal: c2.signal,
    });
    expect(afterCap.decision).toBe("deny");
    expect(afterCap.decision === "deny" && afterCap.reason).toContain(
      "denied too often",
    );
  });

  test("bot.update revokes active temporary grants when owner narrows config or widens sandbox", async () => {
    const h = setup();
    h.storage.permissionGrants.upsert({
      userId: h.alice.user.id,
      botId: h.bot.id,
      conversationId: h.taskConv.id,
      taskId: h.task.id,
      grant: {
        kind: "device",
        botId: h.bot.id,
        botName: h.bot.name,
        taskId: h.task.id,
        deviceId: h.alice.device.id,
        deviceName: h.alice.device.name,
      },
      approvalId: newId("approval"),
      createdAt: T0,
    });
    h.storage.permissionGrants.upsert({
      userId: h.alice.user.id,
      botId: h.bot.id,
      conversationId: h.taskConv.id,
      taskId: h.task.id,
      grant: {
        kind: "tool",
        botId: h.bot.id,
        botName: h.bot.name,
        taskId: h.task.id,
        tool: "web_fetch",
      },
      approvalId: newId("approval"),
      createdAt: T0,
    });

    const updateMethod = h.botManager.handler.client?.methods?.["bot.update"];
    if (!updateMethod) throw new Error("bot.update missing");
    await updateMethod(connFor(h.alice.user.id), {
      botId: h.bot.id,
      allowedDevices: [],
      tools: ["think"],
    });
    expect(
      h.storage.permissionGrants.listActive(h.alice.user.id, h.bot.id, {
        conversationId: h.taskConv.id,
        taskId: h.task.id,
      }),
    ).toEqual([]);
  });

  test("FORBIDDEN_JIT_TOOLS stays synchronized with all Boss/authoring/recipe/nesting sets", () => {
    for (const tool of [
      ...BOSS_CONFIG_TOOLS,
      ...BOT_AUTHORING_TOOLS,
      ...BOSS_RECIPE_TOOLS,
      SUBAGENT_TOOL,
      DELEGATE_TOOL,
      HANDOFF_TOOL,
      ORDER_TOOL,
      REQUEST_PERMISSION_TOOL,
    ]) {
      expect(FORBIDDEN_JIT_TOOLS.has(tool)).toBe(true);
    }
  });
});

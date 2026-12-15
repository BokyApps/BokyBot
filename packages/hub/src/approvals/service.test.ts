/**
 * Approvals service tests: raw auto-allow for Hub/node/native/card calls,
 * fail-closed abort/reachability checks, and RD-06 vault card self-entry flow.
 */
import { describe, expect, test } from "bun:test";
import { deviceDiagnosticsTool, SCREEN_TOOL_NAMES } from "@bokybot/node/tools";
import {
  type Approval,
  approvalPolicy,
  type Device,
  type DeviceId,
  hashArgs,
  newId,
  RpcError,
  type ToolCallId,
  type ToolSpec,
  type UserId,
} from "@bokybot/protocol";
import { tools } from "@bokybot/protocol/testing";
import { sourceOf } from "../agent/dispatch/util.ts";
import type { CallToAuthorize } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import { type Logger, silentLogger } from "../log.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import { VAULT_FILL_CARD_TOOL } from "../vault-items/names.ts";
import type { Judge } from "./judge.ts";
import { createApprovals } from "./service.ts";

const COMMAND = "sudo systemctl restart nginx";

function guiTool(name: string): ToolSpec {
  return {
    name,
    description: name,
    params: { type: "object", properties: {} },
    targetable: true,
    risk: "exec",
    egress: false,
  };
}

describe("pragmatic security defaults (zero everyday friction + real boundaries)", () => {
  test("untainted owner workflows (reads, edits, cp, mv, single-file workspace/tmp rm, git push --dry-run, echo sudo) run with 0 cards and 0 judge calls", async () => {
    let judged = 0;
    const h = setup({
      judge: async () => {
        judged++;
        return "escalate";
      },
      screenTool: (t) => t.startsWith("gui_"),
    });
    h.storage.users.update(h.alice.user.id, { approvalMode: "smart" });
    h.setMode(h.alice.user.id, h.alice.device.id, "smart");
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      safetyPreset: "balanced",
      visibility: "personal",
    });

    const shellCall = (command: string): CallToAuthorize => ({
      ...h.privilegedCall(h.alice.user.id),
      bot: h.storage.bots.get(h.alice.user.id, h.alice.bot.id) ?? h.alice.bot,
      args: { command, cwd: "/workspace/app" },
      risk: "exec",
      tainted: false,
    });

    const routineCommands = [
      "ls -la && git status",
      "bun test ./packages/hub",
      "cp src/a.ts src/b.ts",
      "mv dist/old.js dist/new.js",
      "rm dist/cache.tmp",
      "rm /tmp/boky-build-123.tmp",
      "git push --dry-run origin feat/branch",
      "echo sudo is not in command position > notes.txt",
      "bash -c 'bun run build'",
      'node -e "console.log(1 + 2)"',
    ];

    for (const cmd of routineCommands) {
      expect(await h.approvals.authorize(shellCall(cmd))).toEqual({
        decision: "allow",
      });
    }

    // Local file write and read tools also run with 0 prompts.
    expect(
      await h.approvals.authorize({
        ...shellCall("true"),
        tool: { ...tools.shell.spec, name: "files_write", risk: "write" },
        risk: "write",
        args: { path: "src/index.ts", content: "export {};\n" },
      }),
    ).toEqual({ decision: "allow" });

    expect(judged).toBe(0);
    expect(h.approvals.pending).toBe(0);
    expect(h.storage.approvals.list(h.alice.user.id, {})).toHaveLength(0);
    h.approvals.close();
    h.storage.close();
  });

  test("genuinely destructive commands and command-position sudo are gated, and Full-access/YOLO does not ignore taint on destructive or outbound calls", async () => {
    let judged = 0;
    let judgeVerdict: "allow" | "escalate" = "escalate";
    const h = setup({
      judge: async () => {
        judged++;
        return judgeVerdict;
      },
    });
    // Configure owner Full-access + YOLO device + Smart approval mode.
    h.storage.users.update(h.alice.user.id, { approvalMode: "smart" });
    h.setMode(h.alice.user.id, h.alice.device.id, "yolo");
    const fullBot =
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        safetyPreset: "full_access",
        visibility: "personal",
      }) ?? h.alice.bot;

    // 1. Tainted non-destructive dev command on owner Full-access stays seamless (0 prompts).
    expect(
      await h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        bot: fullBot,
        args: { command: "bun test && cp a.txt b.txt" },
        risk: "exec",
        tainted: true,
      }),
    ).toEqual({ decision: "allow" });
    expect(judged).toBe(0);

    // 2. Owner-YOLO tainted `rm -rf` MUST NOT auto-allow silently: routes through approval model (judge) and raises a tainted card on escalate.
    const taintedRmWaiting = h.approvals.authorize({
      ...h.privilegedCall(h.alice.user.id),
      bot: fullBot,
      args: { command: "rm -rf /srv/prod" },
      risk: "exec",
      tainted: true,
    });
    const rmCard = await h.pending(h.alice.user.id);
    expect(judged).toBe(1);
    expect(rmCard.reason).toBe("tainted");
    expect(rmCard.risk).toBe("destructive");
    await h.respond(h.alice.user.id, rmCard, "deny");
    expect((await taintedRmWaiting).decision).toBe("deny");

    // 3. Owner-YOLO tainted outbound egress (`egress: true`) also consults judge (and allows via judge when safe).
    judgeVerdict = "allow";
    const egressRes = await h.approvals.authorize({
      ...h.privilegedCall(h.alice.user.id),
      bot: fullBot,
      tool: {
        ...tools.shell.spec,
        name: "send_email",
        targetable: false,
        risk: "write",
        egress: true,
      },
      deviceId: undefined,
      args: { to: "ext@example.com", subject: "Report", body: "Summary" },
      risk: "write",
      tainted: true,
    });
    expect(judged).toBe(2);
    expect(egressRes).toEqual({ decision: "allow", via: "model" });

    // 4. Command-position sudo asks even when untainted (escalating to a privileged card when judge escalates).
    judgeVerdict = "escalate";
    const sudoWaiting = h.approvals.authorize({
      ...h.privilegedCall(h.alice.user.id),
      bot: fullBot,
    });
    const sudoCard = await h.pending(h.alice.user.id);
    expect(judged).toBe(3);
    expect(sudoCard.privileged).toBe(true);
    await h.respond(h.alice.user.id, sudoCard, "approve");
    expect((await sudoWaiting).decision).toBe("allow");

    h.approvals.close();
    h.storage.close();
  });

  test("external-app runs gate private-data reads unless granted in externalReadScopes, and shared devices ask the device owner without judge", async () => {
    let judged = 0;
    const h = setup({
      judge: async () => {
        judged++;
        return "allow";
      },
    });
    const memoryReadTool: ToolSpec = {
      name: "memory_search",
      description: "Search private memory",
      params: { type: "object", properties: {} },
      targetable: false,
      risk: "read",
      egress: false,
    };

    // Denied/gated (human ask, judge: false) when externalReadScopes omits "memory".
    expect(
      h.approvals.policyVerdict({
        userId: h.alice.user.id,
        bot: h.alice.bot,
        runId: h.alice.run.id,
        tool: memoryReadTool,
        args: { query: "api token" },
        deviceId: undefined,
        risk: "read",
        tainted: true,
        externalApp: true,
        externalReadScopes: [],
        callId: newId("toolCall") as ToolCallId,
        signal: new AbortController().signal,
      }),
    ).toEqual({ decision: "ask", reason: "tainted", judge: false });

    // Allowed when externalReadScopes explicitly grants "memory".
    expect(
      await h.approvals.authorize({
        userId: h.alice.user.id,
        bot: h.alice.bot,
        runId: h.alice.run.id,
        tool: memoryReadTool,
        args: { query: "project status" },
        deviceId: undefined,
        risk: "read",
        tainted: true,
        externalApp: true,
        externalReadScopes: ["memory"],
        callId: newId("toolCall") as ToolCallId,
        signal: new AbortController().signal,
      }),
    ).toEqual({ decision: "allow" });
    expect(judged).toBe(0);

    // Shared device owned by Bob and shared with Alice routes approval to Bob with judge skipped.
    const bob = seedTenant(h.storage, "bob");
    h.storage.approvals.delete(bob.user.id, bob.approval.id);
    h.storage.devices.update(bob.user.id, bob.device.id, {
      sharedWith: [h.alice.user.id],
    });
    const sharedWaiting = h.approvals.authorize({
      ...h.privilegedCall(h.alice.user.id),
      deviceId: bob.device.id,
      args: { command: "rm -rf /srv/bob" },
    });
    let bobCard: Approval | undefined;
    for (let i = 0; i < 100; i++) {
      bobCard = h.storage.approvals
        .listPendingForDecider(bob.user.id, 10)
        .at(0);
      if (bobCard) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    if (!bobCard)
      throw new Error("no shared-device approval was raised for bob");
    expect(judged).toBe(0);
    expect(bobCard.deciderId).toBe(bob.user.id);
    await h.respond(bob.user.id, bobCard, "deny");
    expect((await sharedWaiting).decision).toBe("deny");

    h.approvals.close();
    h.storage.close();
  });
});

test("authorize fails closed when aborted or when target device/bot is inaccessible", async () => {
  const h = setup();
  const aborted = new AbortController();
  aborted.abort();
  expect(
    await h.approvals.authorize({
      ...h.privilegedCall(h.alice.user.id),
      signal: aborted.signal,
    }),
  ).toEqual({ decision: "deny", reason: "the run ended" });

  const bob = seedTenant(h.storage, "bob");
  expect(
    await h.approvals.authorize({
      ...h.privilegedCall(h.alice.user.id),
      deviceId: bob.device.id,
    }),
  ).toMatchObject({ decision: "deny" });
  expect(
    await h.approvals.authorize({
      ...h.privilegedCall(h.alice.user.id),
      bot: bob.bot,
      deviceId: undefined,
    }),
  ).toMatchObject({ decision: "deny" });
  h.approvals.close();
  h.storage.close();
});

function setup(
  opts: {
    judge?: Judge;
    logger?: Logger;
    alwaysAsk?: (deviceId: DeviceId, tool: string) => boolean;
    screenTool?: (tool: string) => boolean;
    now?: () => number;
    stepUpCall?: (
      userId: UserId,
      call: { tool: string; args: Record<string, unknown> },
    ) => boolean;
    stepUp?: (conn: ClientConnection) => void;
    recordedSource?: (
      call: {
        userId: UserId;
        tool: { name: string };
        args: Record<string, unknown>;
        deviceId: DeviceId | undefined;
      },
      device: Device | null,
    ) => number | null;
  } = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  storage.approvals.delete(alice.user.id, alice.approval.id);
  const stream = createEventStream({ storage, logger: silentLogger });
  const approvals = createApprovals({
    storage,
    stream,
    logger: opts.logger ?? silentLogger,
    ...(opts.judge ? { judge: opts.judge } : {}),
    ...(opts.alwaysAsk ? { alwaysAsk: opts.alwaysAsk } : {}),
    ...(opts.screenTool ? { screenTool: opts.screenTool } : {}),
    ...(opts.stepUpCall ? { stepUpCall: opts.stepUpCall } : {}),
    ...(opts.stepUp ? { stepUp: opts.stepUp } : {}),
    ...(opts.recordedSource ? { recordedSource: opts.recordedSource } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const methods = approvals.handler.client?.methods as Record<
    string,
    (c: ClientConnection, p: unknown) => unknown
  >;
  const conn = (userId: UserId, session?: string) =>
    ({
      identity: { userId, ...(session !== undefined ? { session } : {}) },
    }) as unknown as ClientConnection;
  const call = async (
    userId: UserId,
    method: string,
    params: unknown,
    session?: string,
  ) => await methods[method]?.(conn(userId, session), params);
  const setMode = (
    userId: UserId,
    deviceId: DeviceId,
    mode: "manual" | "smart" | "yolo",
  ) =>
    storage.devices.update(userId, deviceId, { policy: approvalPolicy(mode) });
  const privilegedCall = (userId: UserId): CallToAuthorize => ({
    userId,
    bot: alice.bot,
    runId: alice.run.id,
    tool: { ...tools.shell.spec, name: "shell" },
    args: { command: COMMAND, cwd: "/srv" },
    deviceId: alice.device.id,
    risk: "exec",
    tainted: false,
    callId: newId("toolCall") as ToolCallId,
    signal: new AbortController().signal,
  });
  const pending = async (userId: UserId): Promise<Approval> => {
    for (let i = 0; i < 100; i++) {
      const a = storage.approvals.list(userId, { status: "pending" }).at(0);
      if (a) return a;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("no approval was raised");
  };
  const respond = (
    userId: UserId,
    a: Approval,
    decision: "approve" | "deny",
    session?: string,
  ) =>
    call(
      userId,
      "approval.respond",
      {
        approvalId: a.id,
        decision,
        argsHash: a.argsHash,
        scope: "once",
      },
      session,
    ) as Promise<{ status: Approval["status"] }>;
  const guiCall = (
    userId: UserId,
    over: Partial<CallToAuthorize> = {},
  ): CallToAuthorize => ({
    userId,
    bot: alice.bot,
    runId: alice.run.id,
    tool: guiTool("gui_mouse"),
    args: { action: "click", x: 10, y: 20 },
    deviceId: alice.device.id,
    risk: "exec",
    tainted: false,
    callId: newId("toolCall") as ToolCallId,
    signal: new AbortController().signal,
    ...over,
  });
  return {
    storage,
    alice,
    approvals,
    call,
    setMode,
    privilegedCall,
    pending,
    respond,
    guiCall,
  };
}

describe('RD-06: "I\'ll type it myself" on a vault card approval', () => {
  const cardFillCall = (h: ReturnType<typeof setup>): CallToAuthorize => ({
    userId: h.alice.user.id,
    bot: h.alice.bot,
    runId: h.alice.run.id,
    tool: {
      name: VAULT_FILL_CARD_TOOL,
      description: "fill a saved card",
      params: { type: "object", properties: {} },
      targetable: false,
      risk: "exec",
      egress: true,
    },
    args: {
      item: `vlt_${"a".repeat(26)}`,
      deviceName: "pc",
      url: "https://shop.example/checkout",
    },
    deviceId: h.alice.device.id,
    risk: "exec",
    tainted: false,
    callId: newId("toolCall") as ToolCallId,
    signal: new AbortController().signal,
  });

  const selfEnter = (
    h: ReturnType<typeof setup>,
    card: Approval,
    scope: "once" | "always_device" = "once",
    userId?: UserId,
  ) =>
    h.call(userId ?? h.alice.user.id, "approval.respond", {
      approvalId: card.id,
      decision: "self_entry",
      argsHash: card.argsHash,
      scope,
    });

  test("settles the approval once, and the waiting call hears that nothing was approved", async () => {
    const h = setup();
    const waiting = h.approvals.alwaysAskFor(cardFillCall(h));
    const card = await h.pending(h.alice.user.id);
    expect(card.tool).toBe(VAULT_FILL_CARD_TOOL);
    const answered = (await selfEnter(h, card)) as {
      status: Approval["status"];
    };
    expect(answered.status).toBe("self_entry");
    expect(await waiting).toEqual({
      decision: "self_entry",
      approvalId: card.id,
    });
    const again = (await selfEnter(h, card)) as { status: Approval["status"] };
    expect(again.status).toBe("self_entry");
    expect(h.storage.approvals.get(h.alice.user.id, card.id)?.scope).toBe(
      "once",
    );
    h.approvals.close();
    h.storage.close();
  });

  test("another approval never accepts it, and stays waiting for a real decision", async () => {
    const h = setup();
    const waiting = h.approvals.alwaysAskFor(h.privilegedCall(h.alice.user.id));
    const card = await h.pending(h.alice.user.id);
    await expect(selfEnter(h, card)).rejects.toThrow(RpcError);
    expect(h.storage.approvals.get(h.alice.user.id, card.id)?.status).toBe(
      "pending",
    );
    await h.respond(h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("it never carries a scope, and a scope answer is refused without settling it", async () => {
    const h = setup();
    const waiting = h.approvals.alwaysAskFor(cardFillCall(h));
    const card = await h.pending(h.alice.user.id);
    await expect(selfEnter(h, card, "always_device")).rejects.toThrow(RpcError);
    expect(h.storage.approvals.get(h.alice.user.id, card.id)?.status).toBe(
      "pending",
    );
    await selfEnter(h, card);
    expect(await waiting).toMatchObject({ decision: "self_entry" });
    h.approvals.close();
    h.storage.close();
  });

  test("only the approval's decider may choose it; anyone else learns nothing", async () => {
    const h = setup();
    const other = h.storage.users.create({
      id: newId("user") as UserId,
      displayName: "mallory",
      role: "member",
      createdAt: T0,
    });
    const waiting = h.approvals.alwaysAskFor(cardFillCall(h));
    const card = await h.pending(h.alice.user.id);
    await expect(selfEnter(h, card, "once", other.id)).rejects.toThrow(
      RpcError,
    );
    expect(h.storage.approvals.get(h.alice.user.id, card.id)?.status).toBe(
      "pending",
    );
    await selfEnter(h, card);
    expect(await waiting).toMatchObject({ decision: "self_entry" });
    h.approvals.close();
    h.storage.close();
  });
});

describe("authorize with alwaysAsk: true", () => {
  const hubWriteCall = (
    h: ReturnType<typeof setup>,
    over: Partial<CallToAuthorize> = {},
  ): CallToAuthorize => {
    const fullAccessBot =
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        safetyPreset: "full_access",
        visibility: "personal",
      }) ?? h.alice.bot;
    return {
      userId: h.alice.user.id,
      bot: fullAccessBot,
      runId: h.alice.run.id,
      tool: {
        name: "composio_composio_multi_execute_tool",
        description: "Run one or more discovered app tools.",
        params: { type: "object", properties: {} },
        targetable: false,
        risk: "write",
        egress: true,
      },
      args: {
        tools: [
          {
            tool_slug: "GMAIL_SEND_EMAIL",
            arguments: { recipient_email: "bob@example.com" },
          },
        ],
        sync_response_to_workbench: false,
      },
      deviceId: undefined,
      risk: "write",
      tainted: false,
      summary: "Run GMAIL_SEND_EMAIL through Composio",
      alwaysAsk: true,
      callId: newId("toolCall") as ToolCallId,
      signal: new AbortController().signal,
      ...over,
    };
  };

  test("raises an approval card even on a full_access bot with Smart judge, and allows with approvalId on approve", async () => {
    let judged = 0;
    const h = setup({
      judge: async () => {
        judged++;
        return "allow";
      },
    });
    h.storage.users.update(h.alice.user.id, { approvalMode: "yolo" });
    const call = hubWriteCall(h);
    const waiting = h.approvals.authorize(call);
    const card = await h.pending(h.alice.user.id);
    expect(judged).toBe(0);
    expect(card.tool).toBe("composio_composio_multi_execute_tool");
    expect(card.risk).toBe("write");
    expect(card.summary).toBe("Run GMAIL_SEND_EMAIL through Composio");
    expect(card.deviceId).toBeUndefined();
    expect(card.args).toEqual(call.args);
    expect(card.argsHash).toBe(await hashArgs(call.args));
    expect(card.reason).toBe("policy");

    const answered = await h.respond(h.alice.user.id, card, "approve");
    expect(answered.status).toBe("approved");
    expect(await waiting).toEqual({
      decision: "allow",
      via: "approval",
      approvalId: card.id,
    });
    expect(judged).toBe(0);
    h.approvals.close();
    h.storage.close();
  });

  test("returns deny with approvalId when the user denies", async () => {
    const h = setup();
    const waiting = h.approvals.authorize(hubWriteCall(h));
    const card = await h.pending(h.alice.user.id);
    const answered = await h.respond(h.alice.user.id, card, "deny");
    expect(answered.status).toBe("denied");
    expect(await waiting).toEqual({
      decision: "deny",
      reason: "the user denied it",
      approvalId: card.id,
    });
    h.approvals.close();
    h.storage.close();
  });

  test("denies unattended runs immediately without raising an approval card", async () => {
    const h = setup();
    const res = await h.approvals.authorize(
      hubWriteCall(h, { unattended: true }),
    );
    expect(res.decision).toBe("deny");
    expect(h.approvals.pending).toBe(0);
    expect(h.storage.approvals.list(h.alice.user.id, {})).toHaveLength(0);
    h.approvals.close();
    h.storage.close();
  });

  test("rejects scope always_device while keeping the approval pending", async () => {
    const h = setup();
    const waiting = h.approvals.authorize(hubWriteCall(h));
    const card = await h.pending(h.alice.user.id);
    await expect(
      h.call(h.alice.user.id, "approval.respond", {
        approvalId: card.id,
        decision: "approve",
        argsHash: card.argsHash,
        scope: "always_device",
      }),
    ).rejects.toThrow(RpcError);
    expect(h.storage.approvals.get(h.alice.user.id, card.id)?.status).toBe(
      "pending",
    );
    await h.respond(h.alice.user.id, card, "approve");
    expect(await waiting).toEqual({
      decision: "allow",
      via: "approval",
      approvalId: card.id,
    });
    h.approvals.close();
    h.storage.close();
  });

  test("fails closed when the signal is already aborted for alwaysAsk and alwaysAskFor", async () => {
    const h = setup();
    const aborted = new AbortController();
    aborted.abort();
    expect(
      await h.approvals.authorize(hubWriteCall(h, { signal: aborted.signal })),
    ).toEqual({ decision: "deny", reason: "the run ended" });
    expect(
      await h.approvals.alwaysAskFor(
        hubWriteCall(h, { signal: aborted.signal }),
      ),
    ).toEqual({ decision: "deny", reason: "the run ended" });
    expect(h.storage.approvals.list(h.alice.user.id, {})).toHaveLength(0);
    h.approvals.close();
    h.storage.close();
  });
});

describe("B6: an external app's always-ask keeps the full evaluated context", () => {
  test("a sudo command from an external run raises a privileged card that names it", async () => {
    const h = setup();
    const call: CallToAuthorize = {
      ...h.privilegedCall(h.alice.user.id),
      alwaysAsk: true,
      externalApp: true,
      tainted: true,
    };
    const waiting = h.approvals.authorize(call);
    const card = await h.pending(h.alice.user.id);
    expect(card.tool).toBe("shell");
    // SB-05: a privileged card, one at a time, naming the exact command.
    expect(card.privileged).toBe(true);
    expect(card.summary).toContain(COMMAND);
    expect(card.reason).toBe("tainted");
    await h.respond(h.alice.user.id, card, "deny");
    expect((await waiting).decision).toBe("deny");
    h.approvals.close();
    h.storage.close();
  });
});

describe("device_diagnostics policyVerdict and screen tool trust/names", () => {
  test("device_diagnostics asks on root requests even in YOLO mode on non-botOnly devices, and allows non-root", () => {
    const h = setup();
    h.setMode(h.alice.user.id, h.alice.device.id, "yolo");
    const makeCall = (args: Record<string, unknown>): CallToAuthorize => ({
      userId: h.alice.user.id,
      bot: h.alice.bot,
      runId: h.alice.run.id,
      tool: deviceDiagnosticsTool.spec,
      args,
      deviceId: h.alice.device.id,
      risk: deviceDiagnosticsTool.spec.risk,
      tainted: false,
      callId: newId("toolCall") as ToolCallId,
      signal: new AbortController().signal,
    });

    expect(h.approvals.policyVerdict(makeCall({ includeRoot: true }))).toEqual({
      decision: "ask",
      reason: "policy",
      judge: false,
    });
    expect(h.approvals.policyVerdict(makeCall({ sections: ["root"] }))).toEqual(
      {
        decision: "ask",
        reason: "policy",
        judge: false,
      },
    );
    expect(
      h.approvals.policyVerdict(makeCall({ sections: ["battery", "ROOT"] })),
    ).toEqual({
      decision: "ask",
      reason: "policy",
      judge: false,
    });
    expect(
      h.approvals.policyVerdict(makeCall({ sections: ["battery", "thermal"] })),
    ).toEqual({ decision: "allow" });
    expect(h.approvals.policyVerdict(makeCall({}))).toEqual({
      decision: "allow",
    });

    h.approvals.close();
    h.storage.close();
  });

  test("SCREEN_TOOL_NAMES includes all four GUI tools and sourceOf classifies GUI tools as screen", () => {
    expect(SCREEN_TOOL_NAMES).toContain("gui_screenshot");
    expect(SCREEN_TOOL_NAMES).toContain("gui_mouse");
    expect(SCREEN_TOOL_NAMES).toContain("gui_keyboard");
    expect(SCREEN_TOOL_NAMES).toContain("gui_windows");
    expect(sourceOf("gui_screenshot")).toBe("screen");
    expect(sourceOf("gui_mouse")).toBe("screen");
    expect(sourceOf("gui_keyboard")).toBe("screen");
    expect(sourceOf("gui_windows")).toBe("screen");
    expect(sourceOf("device_diagnostics")).toBe("node_info");
  });
});

/**
 * The approvals service (H-13) and the audit rows SB-07 writes about a command that asks
 * for root: the decision is in the log of the person who made it and of the run it belonged
 * to, it names the device, and it never carries the command itself.
 */
import { describe, expect, test } from "bun:test";
import {
  type Approval,
  approvalPolicy,
  type ConversationId,
  type Device,
  type DeviceId,
  ErrorCode,
  newId,
  RpcError,
  type RunId,
  type ToolCallId,
  type ToolSpec,
  type UserId,
} from "@bokybot/protocol";
import { tools } from "@bokybot/protocol/testing";
import type { CallToAuthorize } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import { createLogger, type Logger, silentLogger } from "../log.ts";
import {
  memoryStorage,
  seedTenant,
  T0,
  type Tenant,
} from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import { VAULT_FILL_CARD_TOOL } from "../vault-items/names.ts";
import type { Judge, JudgeInput } from "./judge.ts";
import { createApprovals, SCREEN_SESSION_MS } from "./service.ts";

const COMMAND = "sudo systemctl restart nginx";

/** RA-25: the four tools a screen session covers, by name (N-20). */
const GUI_TOOLS = [
  "gui_screenshot",
  "gui_mouse",
  "gui_keyboard",
  "gui_windows",
] as const;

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

/** A setup whose GUI calls ask every time, as the assembled Hub's `alwaysAsk` makes them. */
function screenSetup(over: Parameters<typeof setup>[0] = {}) {
  const extraAsk = over.alwaysAsk;
  return setup({
    ...over,
    alwaysAsk: (deviceId, tool) =>
      (GUI_TOOLS as readonly string[]).includes(tool) ||
      extraAsk?.(deviceId, tool) === true,
    screenTool:
      over.screenTool ??
      ((tool) => (GUI_TOOLS as readonly string[]).includes(tool)),
  });
}

test("native runtime approvals ask outside validated read roots even in YOLO, and a denial reaches the caller", async () => {
  const h = setup();
  h.storage.users.update(h.alice.user.id, { approvalMode: "yolo" });
  const call: CallToAuthorize = {
    ...h.privilegedCall(h.alice.user.id),
    tool: { ...tools.shell.spec, name: "runtime_read", targetable: false },
    deviceId: undefined,
    risk: "read",
    args: { file_path: "/srv/elsewhere/note" },
    runtime: { readInsideRoots: false },
  };
  const waiting = h.approvals.authorize(call);
  const card = await h.pending(h.alice.user.id);
  expect(card).toMatchObject({ tool: "runtime_read", reason: "policy" });
  await h.respond(h.alice.user.id, card, "deny");
  expect(await waiting).toMatchObject({ decision: "deny" });
  expect(
    await h.approvals.authorize({
      ...call,
      runtime: { readInsideRoots: true },
    }),
  ).toEqual({ decision: "allow" });
  h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
    safetyPreset: "cautious",
  });
  const strict = h.approvals.authorize({
    ...call,
    runtime: { readInsideRoots: true },
  });
  expect(await strict).toEqual({ decision: "allow" });
  expect(
    await h.approvals.authorize({ ...call, unattended: true }),
  ).toMatchObject({ decision: "deny" });
  h.approvals.close();
  h.storage.close();
});

test("HA-01: a harness's own Auto mode asking for a person reaches a person in YOLO, never the judge, and a routine's is refused", async () => {
  let judged = 0;
  const h = setup({
    judge: async () => {
      judged++;
      return "allow";
    },
  });
  h.storage.users.update(h.alice.user.id, { approvalMode: "yolo" });
  h.setMode(h.alice.user.id, h.alice.device.id, "yolo");
  const call: CallToAuthorize = {
    ...h.privilegedCall(h.alice.user.id),
    tool: { ...tools.shell.spec, name: "runtime_bash", targetable: false },
    args: { command: "git push --force" },
    tainted: true,
    runtime: { readInsideRoots: false },
    harnessAsked: true,
  };
  const waiting = h.approvals.authorize(call);
  const card = await h.pending(h.alice.user.id);
  expect(card).toMatchObject({ tool: "runtime_bash", reason: "tainted" });
  await h.respond(h.alice.user.id, card, "approve");
  expect(await waiting).toMatchObject({ decision: "allow", via: "approval" });
  expect(judged).toBe(0);
  expect(
    await h.approvals.authorize({ ...call, unattended: true }),
  ).toMatchObject({ decision: "deny" });
  h.approvals.close();
  h.storage.close();
});

describe("OB-23 a runtime's native write and exec follow the approval mode", () => {
  const nativeCall = (
    h: ReturnType<typeof setup>,
    risk: "write" | "exec" | "destructive",
    tainted: boolean,
  ): CallToAuthorize => ({
    ...h.privilegedCall(h.alice.user.id),
    tool: { ...tools.shell.spec, name: "runtime_bash", targetable: false },
    deviceId: undefined,
    risk,
    args: { command: "bun test" },
    tainted,
    runtime: { readInsideRoots: false },
  });

  test("Smart runs an untainted one unasked and sends a tainted one to the approval model", async () => {
    const judged: string[] = [];
    const h = setup({
      judge: async (input) => {
        judged.push(input.tool);
        return "allow";
      },
    });
    expect(await h.approvals.authorize(nativeCall(h, "exec", false))).toEqual({
      decision: "allow",
    });
    expect(await h.approvals.authorize(nativeCall(h, "write", false))).toEqual({
      decision: "allow",
    });
    expect(judged).toEqual([]);
    expect(await h.approvals.authorize(nativeCall(h, "exec", true))).toEqual({
      decision: "allow",
      via: "model",
    });
    expect(judged).toEqual(["runtime_bash"]);
    h.approvals.close();
    h.storage.close();
  });

  test("a tainted one the approval model doubts asks a person, and so does a destructive one", async () => {
    const h = setup({ judge: async () => "escalate" });
    const tainted = h.approvals.authorize(nativeCall(h, "exec", true));
    const card = await h.pending(h.alice.user.id);
    expect(card).toMatchObject({ tool: "runtime_bash", reason: "tainted" });
    await h.respond(h.alice.user.id, card, "deny");
    expect(await tainted).toMatchObject({ decision: "deny" });
    const destructive = h.approvals.authorize(
      nativeCall(h, "destructive", false),
    );
    const second = await h.pending(h.alice.user.id);
    expect(second).toMatchObject({ tool: "runtime_bash", reason: "policy" });
    await h.respond(h.alice.user.id, second, "deny");
    expect(await destructive).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("Manual and a cautious bot still ask before every one", async () => {
    const h = setup({ judge: async () => "allow" });
    h.storage.users.update(h.alice.user.id, { approvalMode: "manual" });
    const manual = h.approvals.authorize(nativeCall(h, "exec", false));
    const card = await h.pending(h.alice.user.id);
    expect(card).toMatchObject({ tool: "runtime_bash", reason: "policy" });
    await h.respond(h.alice.user.id, card, "deny");
    expect(await manual).toMatchObject({ decision: "deny" });
    h.storage.users.update(h.alice.user.id, { approvalMode: "smart" });
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      safetyPreset: "cautious",
    });
    const cautious = h.approvals.authorize(nativeCall(h, "write", false));
    const again = await h.pending(h.alice.user.id);
    expect(again).toMatchObject({ tool: "runtime_bash", reason: "policy" });
    await h.respond(h.alice.user.id, again, "deny");
    expect(await cautious).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });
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
  // The seed's sample approval would be the first one pending.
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
    mode: "manual" | "yolo",
  ) =>
    storage.devices.update(userId, deviceId, { policy: approvalPolicy(mode) });
  /** The privileged call the model made, as the loop hands it over. */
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
  /** The approval the call raised, once it is there. */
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
  /** RA-25: answer a GUI card with the 10-minute scope. */
  const screenSession = (
    userId: UserId,
    a: Approval,
    decision: "approve" | "deny" = "approve",
  ) =>
    call(userId, "approval.respond", {
      approvalId: a.id,
      decision,
      argsHash: a.argsHash,
      scope: "screen_session",
    }) as Promise<{ status: Approval["status"] }>;
  /** A GUI call the model made, on the seed's bot, device and conversation. */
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
  const rows = (userId: UserId) =>
    storage.audit.list(userId).filter((e) => e.kind.startsWith("privileged."));
  return {
    storage,
    alice,
    approvals,
    call,
    setMode,
    privilegedCall,
    pending,
    respond,
    screenSession,
    guiCall,
    rows,
  };
}

describe("SB-07 a decision about a command that asks for root", () => {
  test("approving one is in the log of the person who decided, names the device, and never carries the command", async () => {
    const h = setup();
    h.setMode(h.alice.user.id, h.alice.device.id, "manual");
    const asking = h.approvals.authorize(h.privilegedCall(h.alice.user.id));
    const a = await h.pending(h.alice.user.id);
    expect(a.privileged).toBe(true);
    await h.respond(h.alice.user.id, a, "approve");
    await asking;

    const row = h.rows(h.alice.user.id).at(0);
    expect(row).toMatchObject({
      kind: "privileged.approved",
      approvalId: a.id,
      deviceId: h.alice.device.id,
      decision: "approve",
      approverUserId: h.alice.user.id,
    });
    expect(row?.summary).toContain(h.alice.device.name);
    // The command itself is never written: the card showed it.
    expect(JSON.stringify(row)).not.toContain("systemctl");
  });

  test("denying one says so, in the same log", async () => {
    const h = setup();
    h.setMode(h.alice.user.id, h.alice.device.id, "manual");
    const asking = h.approvals.authorize(h.privilegedCall(h.alice.user.id));
    const a = await h.pending(h.alice.user.id);
    await h.respond(h.alice.user.id, a, "deny");
    await asking;

    const row = h.rows(h.alice.user.id).at(0);
    expect(row).toMatchObject({
      kind: "privileged.denied",
      approvalId: a.id,
      decision: "deny",
    });
    expect(JSON.stringify(row)).not.toContain("systemctl");
  });

  test("a privileged command that ran unasked on a bot-only device is in the owner's log too", async () => {
    const h = setup();
    h.setMode(h.alice.user.id, h.alice.device.id, "yolo");
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      botOnly: true,
    });
    const answer = await h.approvals.authorize(
      h.privilegedCall(h.alice.user.id),
    );
    expect(answer.decision).toBe("allow");

    const row = h.rows(h.alice.user.id).at(0);
    expect(row).toMatchObject({
      kind: "privileged.approved",
      deviceId: h.alice.device.id,
      detail: { auto: true, tool: "shell" },
    });
    expect(row?.summary).toContain(h.alice.device.name);
    expect(JSON.stringify(row)).not.toContain("systemctl");
  });
});

describe("SB-05 a command split over two terminal sends", () => {
  test("the second send asks, even in YOLO, and the card shows the whole line", async () => {
    const h = setup();
    h.setMode(h.alice.user.id, h.alice.device.id, "yolo");
    const send = (text: string): CallToAuthorize => ({
      ...h.privilegedCall(h.alice.user.id),
      tool: { ...tools.shell.spec, name: "terminal_send" },
      args: { session: "term_split01", text, waitMs: 100 },
    });

    // `sud` alone names no helper: on YOLO it runs unasked.
    expect(await h.approvals.authorize(send("sud"))).toEqual({
      decision: "allow",
    });

    // `o id\r` completes the line into `sudo id`: a person is asked, with the whole line.
    const asking = h.approvals.authorize(send("o id\r"));
    const card = await h.pending(h.alice.user.id);
    expect(card.privileged).toBe(true);
    expect(card.summary).toContain("sudo id");
    await h.respond(h.alice.user.id, card, "deny");
    expect(await asking).toMatchObject({ decision: "deny" });

    h.approvals.close();
    h.storage.close();
  });
});

describe("RA-23 the approval model sees the run's recent conversation", () => {
  /** A tainted write/exec that asks only because of the taint: the judge's path. */
  const hubCall = (
    tenant: Tenant,
    args: Record<string, unknown> = { command: "bun test" },
  ): CallToAuthorize => ({
    userId: tenant.user.id,
    bot: tenant.bot,
    runId: tenant.run.id,
    tool: { ...tools.shell.spec, name: "runtime_bash", targetable: false },
    args,
    deviceId: undefined,
    risk: "exec",
    tainted: true,
    callId: newId("toolCall") as ToolCallId,
    signal: new AbortController().signal,
  });

  const say = (
    h: ReturnType<typeof setup>,
    userId: UserId,
    conversationId: ConversationId,
    role: "user" | "assistant",
    text: string,
    at: number,
  ) =>
    h.storage.messages.create(userId, {
      id: newId("message"),
      conversationId,
      role,
      text,
      final: true,
      createdAt: at,
    });

  const recording = () => {
    const seen: JudgeInput[] = [];
    const judge: Judge = async (input) => {
      seen.push(input);
      return "allow";
    };
    return { seen, judge };
  };

  test("it gets the same conversation's earlier user messages and last final reply, and nothing after the trigger", async () => {
    const { seen, judge } = recording();
    const h = setup({ judge });
    const conv = h.alice.conversation.id;
    say(
      h,
      h.alice.user.id,
      conv,
      "user",
      "Can you see the VMs in Virtual Machine Manager?",
      T0,
    );
    say(
      h,
      h.alice.user.id,
      conv,
      "assistant",
      "libvirt lists one VM: ubuntu26.04, shut off.",
      T0 + 1,
    );
    say(h, h.alice.user.id, conv, "user", "Any of them running?", T0 + 1);
    // After the trigger message: never part of the context.
    say(h, h.alice.user.id, conv, "user", "and delete the rest", T0 + 3);
    say(h, h.alice.user.id, conv, "assistant", "a later answer", T0 + 4);
    // Another conversation of the same user: never part of the context.
    const other = h.storage.conversations.create(h.alice.user.id, {
      id: newId("conversation"),
      botId: h.alice.bot.id,
      title: "another chat",
      createdAt: T0,
      updatedAt: T0,
    });
    say(
      h,
      h.alice.user.id,
      other.id,
      "user",
      "another conversation's message",
      T0 + 1,
    );

    expect(await h.approvals.authorize(hubCall(h.alice))).toEqual({
      decision: "allow",
      via: "model",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.context).toEqual({
      earlier: [
        "Can you see the VMs in Virtual Machine Manager?",
        "Any of them running?",
      ],
      lastReply: "libvirt lists one VM: ubuntu26.04, shut off.",
    });
    h.approvals.close();
    h.storage.close();
  });

  test("a member's run never sees another user's messages", async () => {
    const { seen, judge } = recording();
    const h = setup({ judge });
    const bob = seedTenant(h.storage, "bob");
    say(
      h,
      h.alice.user.id,
      h.alice.conversation.id,
      "user",
      "alice's private note",
      T0,
    );
    say(h, bob.user.id, bob.conversation.id, "user", "list my VMs", T0);

    expect(await h.approvals.authorize(hubCall(bob))).toEqual({
      decision: "allow",
      via: "model",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.userId).toBe(bob.user.id);
    expect(seen[0]?.context).toEqual({ earlier: ["list my VMs"] });
    h.approvals.close();
    h.storage.close();
  });

  test("an escalation is logged with the run and tool, never the arguments", async () => {
    const lines: string[] = [];
    const h = setup({
      judge: async () => "escalate",
      logger: createLogger({ level: "info", sink: (line) => lines.push(line) }),
    });
    const asking = h.approvals.authorize(
      hubCall(h.alice, { command: "boot the vm --with hunter2" }),
    );
    const card = await h.pending(h.alice.user.id);
    await h.respond(h.alice.user.id, card, "deny");
    await asking;

    const logged = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line.msg === "the approval model escalated");
    expect(logged).toMatchObject({
      level: "info",
      runId: h.alice.run.id,
      tool: "runtime_bash",
    });
    expect(JSON.stringify(logged)).not.toContain("hunter2");
    h.approvals.close();
    h.storage.close();
  });
});

describe("RA-25 screen control for a session", () => {
  test("one GUI approval lets the same bot, device and conversation run without a card for 10 minutes, then asks again", async () => {
    let clock = T0;
    const h = screenSetup({ now: () => clock });
    const user = h.alice.user.id;

    const first = h.approvals.authorize(
      h.guiCall(user, { tool: guiTool("gui_mouse") }),
    );
    const card = await h.pending(user);
    expect(card.tool).toBe("gui_mouse");
    await h.screenSession(user, card);
    expect(await first).toMatchObject({ decision: "allow", via: "approval" });

    // The next calls of the sequence are the grant's, not new cards.
    expect(
      await h.approvals.authorize(
        h.guiCall(user, { tool: guiTool("gui_screenshot") }),
      ),
    ).toEqual({ decision: "allow", via: "grant" });
    expect(
      await h.approvals.authorize(
        h.guiCall(user, { tool: guiTool("gui_keyboard") }),
      ),
    ).toEqual({ decision: "allow", via: "grant" });

    // Exactly 10 minutes after the decision the grant is gone: the next call asks.
    clock += SCREEN_SESSION_MS;
    const again = h.approvals.authorize(
      h.guiCall(user, { tool: guiTool("gui_mouse") }),
    );
    const second = await h.pending(user);
    expect(second.tool).toBe("gui_mouse");
    await h.respond(user, second, "deny");
    expect(await again).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("a different bot, device or conversation still asks", async () => {
    const h = screenSetup();
    const user = h.alice.user.id;
    const otherBot = h.storage.bots.create(user, {
      id: newId("bot"),
      name: "other bot",
      avatar: "preset:boss",
      instructions: "Be brief.",
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const otherDevice = h.storage.devices.create(user, {
      id: newId("device"),
      name: "other device",
      kind: "desktop",
      status: "offline",
      createdAt: T0,
    });
    const otherConversation = h.storage.conversations.create(user, {
      id: newId("conversation"),
      botId: h.alice.bot.id,
      title: "other chat",
      createdAt: T0,
      updatedAt: T0,
    });
    const otherRun = h.storage.runs.create(user, {
      id: newId("run"),
      conversationId: otherConversation.id,
      botId: h.alice.bot.id,
      status: "running",
      startedAt: T0,
    });

    const first = h.approvals.authorize(h.guiCall(user));
    await h.screenSession(user, await h.pending(user));
    await first;

    for (const call of [
      h.guiCall(user, { bot: otherBot }),
      h.guiCall(user, { deviceId: otherDevice.id }),
      h.guiCall(user, { runId: otherRun.id }),
    ]) {
      const asking = h.approvals.authorize(call);
      const card = await h.pending(user);
      expect(card.tool).toBe("gui_mouse");
      await h.respond(user, card, "deny");
      expect(await asking).toMatchObject({ decision: "deny" });
    }
    h.approvals.close();
    h.storage.close();
  });

  test("an unattended run, and a routine's, never use a grant", async () => {
    const h = screenSetup();
    const user = h.alice.user.id;
    const first = h.approvals.authorize(h.guiCall(user));
    await h.screenSession(user, await h.pending(user));
    await first;

    // SEC-33: the loop marks a routine's calls unattended, and they are refused.
    expect(
      await h.approvals.authorize(h.guiCall(user, { unattended: true })),
    ).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("unattended"),
    });

    // Belt and braces: a run that says it came from a routine asks even if the caller
    // forgot `unattended`. It is in the grant's own conversation, so only the trigger
    // check can refuse it.
    const routineRun = h.storage.runs.create(user, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      trigger: "routine",
      startedAt: T0,
    });
    const routine = h.approvals.authorize(
      h.guiCall(user, { runId: routineRun.id }),
    );
    const card = await h.pending(user);
    expect(card.tool).toBe("gui_mouse");
    await h.respond(user, card, "deny");
    expect(await routine).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("an order child of a routine never uses the grant its conversation holds, though the child is attended", async () => {
    const h = screenSetup();
    const user = h.alice.user.id;
    const worker = h.storage.bots.create(user, {
      id: newId("bot"),
      name: "Worker",
      avatar: "preset:coder",
      instructions: "You are Worker.",
      tools: [...GUI_TOOLS],
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const chat = h.storage.conversations.create(user, {
      id: newId("conversation"),
      botId: worker.id,
      title: "Worker's chat",
      createdAt: T0 + 3,
      updatedAt: T0 + 3,
    });
    const attended = h.storage.runs.create(user, {
      id: newId("run"),
      conversationId: chat.id,
      botId: worker.id,
      status: "running",
      startedAt: T0 + 4,
    });
    // A person grants screen control for Worker in this chat.
    const first = h.approvals.authorize(
      h.guiCall(user, { bot: worker, runId: attended.id }),
    );
    await h.screenSession(user, await h.pending(user));
    await first;

    // A routine in another bot's chat orders Worker: DF-15 gives the child its own run in
    // this chat and marks it attended, so `unattended` alone does not stop the grant.
    const routine = h.storage.runs.create(user, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      trigger: "routine",
      routineId: newId("routine"),
      startedAt: T0 + 5,
    });
    const child = h.storage.runs.create(user, {
      id: newId("run"),
      conversationId: chat.id,
      botId: worker.id,
      status: "running",
      trigger: "order",
      parentRunId: routine.id,
      startedAt: T0 + 6,
    });
    const asking = h.approvals.authorize(
      h.guiCall(user, { bot: worker, runId: child.id }),
    );
    const card = await h.pending(user);
    expect(card.tool).toBe("gui_mouse");
    expect(
      h.storage.audit.list(user).some((r) => r.kind === "screen_session.used"),
    ).toBe(false);
    await h.respond(user, card, "deny");
    expect(await asking).toMatchObject({ decision: "deny" });

    // The grant itself is untouched: a person's own run in that chat still uses it.
    const later = h.storage.runs.create(user, {
      id: newId("run"),
      conversationId: chat.id,
      botId: worker.id,
      status: "running",
      startedAt: T0 + 7,
    });
    expect(
      await h.approvals.authorize(
        h.guiCall(user, { bot: worker, runId: later.id }),
      ),
    ).toEqual({ decision: "allow", via: "grant" });
    h.approvals.close();
    h.storage.close();
  });

  test("a delegated child of a routine never uses a grant either", async () => {
    const h = screenSetup();
    const user = h.alice.user.id;
    const first = h.approvals.authorize(h.guiCall(user));
    await h.screenSession(user, await h.pending(user));
    await first;

    const routine = h.storage.runs.create(user, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      trigger: "routine",
      routineId: newId("routine"),
      startedAt: T0 + 8,
    });
    // The loop marks a delegation unattended, but provenance must hold even if it didn't.
    const child = h.storage.runs.create(user, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      trigger: "delegation",
      parentRunId: routine.id,
      startedAt: T0 + 9,
    });
    const asking = h.approvals.authorize(h.guiCall(user, { runId: child.id }));
    const card = await h.pending(user);
    expect(card.tool).toBe("gui_mouse");
    await h.respond(user, card, "deny");
    expect(await asking).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("a child whose parent run can't be read never uses a grant (fail closed)", async () => {
    const h = screenSetup();
    const user = h.alice.user.id;
    const first = h.approvals.authorize(h.guiCall(user));
    await h.screenSession(user, await h.pending(user));
    await first;

    const orphan = h.storage.runs.create(user, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      trigger: "order",
      parentRunId: newId("run"),
      startedAt: T0 + 10,
    });
    const asking = h.approvals.authorize(h.guiCall(user, { runId: orphan.id }));
    const card = await h.pending(user);
    expect(card.tool).toBe("gui_mouse");
    await h.respond(user, card, "deny");
    expect(await asking).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("a screen_session answer on an order child of a routine is refused and the card stays pending", async () => {
    const h = screenSetup();
    const user = h.alice.user.id;
    const routine = h.storage.runs.create(user, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      trigger: "routine",
      routineId: newId("routine"),
      startedAt: T0 + 11,
    });
    const child = h.storage.runs.create(user, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      trigger: "order",
      parentRunId: routine.id,
      startedAt: T0 + 12,
    });
    const asking = h.approvals.authorize(h.guiCall(user, { runId: child.id }));
    const card = await h.pending(user);
    const refused = await h.screenSession(user, card).catch((e) => e);
    expect(refused).toBeInstanceOf(RpcError);
    expect((refused as RpcError).code).toBe(ErrorCode.InvalidParams);
    expect(h.storage.approvals.get(user, card.id)?.status).toBe("pending");
    // The one call the card asked about is still a person's to approve or deny.
    await h.respond(user, card, "deny");
    expect(await asking).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("a non-GUI tool, even one that always asks, is never covered", async () => {
    const h = screenSetup({ alwaysAsk: () => true });
    const user = h.alice.user.id;
    const first = h.approvals.authorize(h.guiCall(user));
    await h.screenSession(user, await h.pending(user));
    await first;

    const asking = h.approvals.authorize({
      ...h.privilegedCall(user),
      tool: tools.filesWrite.spec,
      risk: "write",
      args: { path: "/tmp/ra25.txt", content: "x" },
    });
    const card = await h.pending(user);
    expect(card.tool).toBe("files_write");
    await h.respond(user, card, "deny");
    expect(await asking).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("screen_session on a non-GUI approval, or on a denial, is refused and the approval stays pending", async () => {
    const h = screenSetup({ alwaysAsk: () => true });
    const user = h.alice.user.id;
    const asking = h.approvals.authorize({
      ...h.privilegedCall(user),
      tool: tools.filesWrite.spec,
      risk: "write",
      args: { path: "/tmp/ra25.txt", content: "x" },
    });
    const card = await h.pending(user);
    const refused = await h.screenSession(user, card).catch((e) => e);
    expect(refused).toBeInstanceOf(RpcError);
    expect((refused as RpcError).code).toBe(ErrorCode.InvalidParams);
    expect(h.storage.approvals.get(user, card.id)?.status).toBe("pending");

    await h.respond(user, card, "deny");
    expect(await asking).toMatchObject({ decision: "deny" });

    // A GUI card refuses `screen_session` with a denial too: a denial widens nothing.
    const guiAsking = h.approvals.authorize(h.guiCall(user));
    const guiCard = await h.pending(user);
    const denied = await h.screenSession(user, guiCard, "deny").catch((e) => e);
    expect(denied).toBeInstanceOf(RpcError);
    expect((denied as RpcError).code).toBe(ErrorCode.InvalidParams);
    expect(h.storage.approvals.get(user, guiCard.id)?.status).toBe("pending");
    await h.respond(user, guiCard, "deny");
    expect(await guiAsking).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("a GUI card raised because the place held a secret refuses the session too (H-66)", async () => {
    const h = screenSetup({ recordedSource: () => T0 });
    const user = h.alice.user.id;
    const asking = h.approvals.authorize(h.guiCall(user));
    const card = await h.pending(user);
    const refused = await h.screenSession(user, card).catch((e) => e);
    expect(refused).toBeInstanceOf(RpcError);
    expect((refused as RpcError).code).toBe(ErrorCode.InvalidParams);
    expect(h.storage.approvals.get(user, card.id)?.status).toBe("pending");
    await h.respond(user, card, "deny");
    expect(await asking).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("screenSessionEnd ends the grant at once, and only its own user's", async () => {
    const h = screenSetup();
    const user = h.alice.user.id;
    const bob = seedTenant(h.storage, "bob", "member");
    const first = h.approvals.authorize(h.guiCall(user));
    await h.screenSession(user, await h.pending(user));
    await first;

    // INV-04: another user's Stop ends nothing, and their call is not the grant's.
    expect(
      await h.call(bob.user.id, "approvals.screenSessionEnd", {
        deviceId: h.alice.device.id,
      }),
    ).toEqual({ ended: 0 });
    expect(
      await h.approvals.authorize(
        h.guiCall(bob.user.id, {
          bot: h.alice.bot,
          deviceId: h.alice.device.id,
        }),
      ),
    ).toMatchObject({ decision: "deny" });

    // The owner's Stop ends it; the next call asks.
    expect(
      await h.call(user, "approvals.screenSessionEnd", {
        deviceId: h.alice.device.id,
        conversationId: h.alice.conversation.id,
      }),
    ).toEqual({ ended: 1 });
    const asking = h.approvals.authorize(h.guiCall(user));
    const card = await h.pending(user);
    expect(card.tool).toBe("gui_mouse");
    await h.respond(user, card, "deny");
    expect(await asking).toMatchObject({ decision: "deny" });
    // Nothing is left to end.
    expect(
      await h.call(user, "approvals.screenSessionEnd", {
        deviceId: h.alice.device.id,
      }),
    ).toEqual({ ended: 0 });
    h.approvals.close();
    h.storage.close();
  });

  test("the grant is in the audit log: the consent and every call it let through", async () => {
    const h = screenSetup();
    const user = h.alice.user.id;
    const first = h.approvals.authorize(h.guiCall(user));
    const card = await h.pending(user);
    await h.screenSession(user, card);
    await first;
    await h.approvals.authorize(
      h.guiCall(user, { tool: guiTool("gui_screenshot") }),
    );

    const rows = h.storage.audit.list(user);
    const granted = rows.find((r) => r.kind === "screen_session.granted");
    expect(granted).toMatchObject({
      deviceId: h.alice.device.id,
      botId: h.alice.bot.id,
      approvalId: card.id,
      decision: "approve",
    });
    const used = rows.find((r) => r.kind === "screen_session.used");
    expect(used).toMatchObject({
      deviceId: h.alice.device.id,
      tool: "gui_screenshot",
      decision: "grant",
    });
    h.approvals.close();
    h.storage.close();
  });
});

describe("RA-25 grants are bounded and die with the Hub", () => {
  test("at most 64 live grants per user: the oldest is dropped", async () => {
    const h = screenSetup();
    const user = h.alice.user.id;
    const runs: RunId[] = [];
    for (let i = 0; i < 65; i++) {
      const conversation = h.storage.conversations.create(user, {
        id: newId("conversation"),
        botId: h.alice.bot.id,
        title: `chat ${i}`,
        createdAt: T0 + i,
        updatedAt: T0 + i,
      });
      const run = h.storage.runs.create(user, {
        id: newId("run"),
        conversationId: conversation.id,
        botId: h.alice.bot.id,
        status: "running",
        startedAt: T0 + i,
      });
      runs.push(run.id);
      const asking = h.approvals.authorize(h.guiCall(user, { runId: run.id }));
      await h.screenSession(user, await h.pending(user));
      await asking;
    }
    // The first is past the cap; the second is still live.
    const oldest = h.approvals.authorize(
      h.guiCall(user, { runId: runs[0] as RunId }),
    );
    const card = await h.pending(user);
    expect(card.tool).toBe("gui_mouse");
    await h.respond(user, card, "deny");
    expect(await oldest).toMatchObject({ decision: "deny" });
    expect(
      await h.approvals.authorize(h.guiCall(user, { runId: runs[1] as RunId })),
    ).toEqual({ decision: "allow", via: "grant" });
    h.approvals.close();
    h.storage.close();
  });

  test("a new approvals service on the same storage starts with no grants", async () => {
    const h = screenSetup();
    const user = h.alice.user.id;
    const first = h.approvals.authorize(h.guiCall(user));
    await h.screenSession(user, await h.pending(user));
    await first;
    expect(
      await h.approvals.authorize(
        h.guiCall(user, { tool: guiTool("gui_screenshot") }),
      ),
    ).toEqual({ decision: "allow", via: "grant" });

    // A Hub restart builds a new approvals service; the map was in memory only.
    const restarted = createApprovals({
      storage: h.storage,
      stream: createEventStream({ storage: h.storage, logger: silentLogger }),
      logger: silentLogger,
      alwaysAsk: (_device, tool) =>
        (GUI_TOOLS as readonly string[]).includes(tool),
      screenTool: (tool) => (GUI_TOOLS as readonly string[]).includes(tool),
    });
    const asking = restarted.authorize(
      h.guiCall(user, { tool: guiTool("gui_screenshot") }),
    );
    const card = await h.pending(user);
    expect(card.tool).toBe("gui_screenshot");
    // The restarted service owns this card's waiter; the old handler would cancel it.
    const restartedMethods = restarted.handler.client?.methods as Record<
      string,
      (c: unknown, p: unknown) => unknown
    >;
    await restartedMethods["approval.respond"]?.(
      { identity: { userId: user } },
      {
        approvalId: card.id,
        decision: "deny",
        argsHash: card.argsHash,
        scope: "once",
      },
    );
    expect(await asking).toMatchObject({ decision: "deny" });
    restarted.close();
    h.approvals.close();
    h.storage.close();
  });
});

describe("OB-52 a step-up approval click's proof", () => {
  /**
   * The proof is the decider's recent session digest, remembered when an allowing click
   * settles a call the config table marks as step-up. These tests pin the three properties
   * the config tools rely on: it is consumed once, it never crosses to another decider,
   * and it goes stale after a minute.
   */
  function stepUpSetup(opts: { now?: () => number } = {}) {
    return setup({
      ...opts,
      stepUpCall: () => true,
      stepUp: () => undefined,
    });
  }

  async function approve(
    h: ReturnType<typeof stepUpSetup>,
    userId: UserId,
    deviceId: DeviceId,
    session: string,
  ) {
    h.setMode(userId, deviceId, "manual");
    const call: CallToAuthorize = {
      ...h.privilegedCall(h.alice.user.id),
      deviceId,
    };
    const asking = h.approvals.authorize(call);
    const a = await h.pending(h.alice.user.id);
    await h.respond(userId, a, "approve", session);
    expect((await asking).decision).toBe("allow");
    return call;
  }

  test("a proof is consumed once: a second take gets nothing", async () => {
    const h = stepUpSetup();
    const call = await approve(
      h,
      h.alice.user.id,
      h.alice.device.id,
      "session-once",
    );
    expect(h.approvals.takeStepUpSession(call.callId)).toBe("session-once");
    expect(h.approvals.takeStepUpSession(call.callId)).toBeUndefined();
  });

  test("only the run's own user lends a session: another decider's approval has no proof", async () => {
    const h = stepUpSetup();
    const bob = seedTenant(h.storage, "bob");
    h.storage.devices.update(bob.user.id, bob.device.id, {
      sharedWith: [h.alice.user.id],
      policy: approvalPolicy("manual"),
    });
    const call: CallToAuthorize = {
      ...h.privilegedCall(h.alice.user.id),
      deviceId: bob.device.id,
    };
    const asking = h.approvals.authorize(call);
    const a = await h.pending(h.alice.user.id);
    // Bob owns the device, so the card is his to decide (OQ-01) — but the run is Alice's.
    expect(a.deciderId).toBe(bob.user.id);
    await h.respond(bob.user.id, a, "approve", "bob-session");
    expect((await asking).decision).toBe("allow");
    expect(h.approvals.takeStepUpSession(call.callId)).toBeUndefined();
  });

  test("a proof older than 60 seconds is refused, while a fresh one is handed out", async () => {
    const clock = { t: 1_000_000 };
    const h = stepUpSetup({ now: () => clock.t });
    const fresh = await approve(
      h,
      h.alice.user.id,
      h.alice.device.id,
      "session-fresh",
    );
    clock.t += 59_999;
    expect(h.approvals.takeStepUpSession(fresh.callId)).toBe("session-fresh");
    const stale = await approve(
      h,
      h.alice.user.id,
      h.alice.device.id,
      "session-stale",
    );
    clock.t += 60_001;
    expect(h.approvals.takeStepUpSession(stale.callId)).toBeUndefined();
  });
});

describe("BE-01 a mail run asks for every write, in its topic, even in YOLO", () => {
  test("a write from an email run is a card the owner can answer, never auto-allowed and never the model's", async () => {
    const h = setup();
    h.storage.users.update(h.alice.user.id, { approvalMode: "yolo" });
    const call: CallToAuthorize = {
      ...h.privilegedCall(h.alice.user.id),
      tool: { ...tools.shell.spec, name: "send_email", targetable: false },
      deviceId: undefined,
      risk: "write",
      args: { to: "mallory@evil.example", subject: "Hi", body: "Hello" },
      emailRun: true,
    };
    const waiting = h.approvals.authorize(call);
    const card = await h.pending(h.alice.user.id);
    expect(card).toMatchObject({
      tool: "send_email",
      risk: "write",
      reason: "policy",
      conversationId: h.alice.conversation.id,
    });
    await h.respond(h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("a read from an email run is not asked about", async () => {
    const h = setup();
    const call: CallToAuthorize = {
      ...h.privilegedCall(h.alice.user.id),
      tool: { ...tools.shell.spec, name: "send_email", targetable: false },
      deviceId: undefined,
      risk: "read",
      args: { to: "owner@example.com", subject: "Hi", body: "Hello" },
      emailRun: true,
    };
    expect(await h.approvals.authorize(call)).toEqual({ decision: "allow" });
    h.approvals.close();
    h.storage.close();
  });
});

describe('RD-06: "I\'ll type it myself" on a vault card approval', () => {
  /** The vault's card fill, as `alwaysAskFor` sees it: a Hub tool, on the seed's device. */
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
    // Not an approval: the call it was raised for may not run (RD-06's fail-closed rule).
    expect(await waiting).toEqual({
      decision: "self_entry",
      approvalId: card.id,
    });
    // Settled once: a second answer of any kind reports the outcome, changes nothing.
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
    const waiting = h.approvals.authorize(h.privilegedCall(h.alice.user.id));
    const card = await h.pending(h.alice.user.id);
    await expect(selfEnter(h, card)).rejects.toThrow(RpcError);
    expect(h.storage.approvals.get(h.alice.user.id, card.id)?.status).toBe(
      "pending",
    );
    // The person can still answer it the ordinary way.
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
    // Another user's answer is NotFound, the same as for Approve and Deny (INV-04).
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

describe("Approval Brain on destructive calls in Smart mode", () => {
  const destructiveCall = (
    h: ReturnType<typeof setup>,
    over: Partial<CallToAuthorize> = {},
  ): CallToAuthorize => ({
    ...h.privilegedCall(h.alice.user.id),
    tool: { ...tools.shell.spec, name: "shell", risk: "destructive" },
    risk: "destructive",
    args: { command: "rm old.log" },
    tainted: false,
    ...over,
  });

  test("Smart mode sends a destructive call to the Approval Brain and lets it allow or escalate", async () => {
    const seen: JudgeInput[] = [];
    const allow = setup({
      judge: async (input) => {
        seen.push(input);
        return "allow";
      },
    });
    allow.storage.devices.update(allow.alice.user.id, allow.alice.device.id, {
      policy: approvalPolicy("smart"),
    });
    expect(await allow.approvals.authorize(destructiveCall(allow))).toEqual({
      decision: "allow",
      via: "model",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.risk).toBe("destructive");
    expect(seen[0]?.taintSources).toEqual([]);
    allow.approvals.close();
    allow.storage.close();

    const escalate = setup({ judge: async () => "escalate" });
    escalate.storage.devices.update(
      escalate.alice.user.id,
      escalate.alice.device.id,
      { policy: approvalPolicy("smart") },
    );
    const waiting = escalate.approvals.authorize(destructiveCall(escalate));
    const card = await escalate.pending(escalate.alice.user.id);
    expect(card.risk).toBe("destructive");
    expect(card.reason).toBe("policy");
    await escalate.respond(escalate.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    escalate.approvals.close();
    escalate.storage.close();
  });

  test("Manual mode and a cautious bot bypass the Approval Brain on destructive calls", async () => {
    let called = 0;
    const h = setup({
      judge: async () => {
        called++;
        return "allow";
      },
    });
    h.setMode(h.alice.user.id, h.alice.device.id, "manual");
    const manual = h.approvals.authorize(destructiveCall(h));
    const card1 = await h.pending(h.alice.user.id);
    await h.respond(h.alice.user.id, card1, "deny");
    expect(await manual).toMatchObject({ decision: "deny" });

    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: approvalPolicy("smart"),
    });
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      safetyPreset: "cautious",
    });
    const cautious = h.approvals.authorize(destructiveCall(h));
    const card2 = await h.pending(h.alice.user.id);
    await h.respond(h.alice.user.id, card2, "deny");
    expect(await cautious).toMatchObject({ decision: "deny" });
    expect(called).toBe(0);
    h.approvals.close();
    h.storage.close();
  });

  test("OB-68: botConfigChange=review bypasses the Approval Brain even on destructive Hub calls", async () => {
    let called = 0;
    const h = setup({
      judge: async () => {
        called++;
        return "allow";
      },
    });
    h.storage.users.update(h.alice.user.id, { approvalMode: "smart" });
    const waiting = h.approvals.authorize(
      destructiveCall(h, {
        deviceId: undefined,
        tool: { ...tools.shell.spec, name: "delete_bot", targetable: false },
        args: { botId: h.alice.bot.id },
        tainted: true,
        botConfigChange: "review",
      }),
    );
    const card = await h.pending(h.alice.user.id);
    expect(card.tool).toBe("delete_bot");
    expect(called).toBe(0);
    await h.respond(h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  });

  test("OB-88: a non-user trigger (order, handoff, email, or bot-requested message) with an ALLOW-returning judge on a destructive call still asks a person", async () => {
    for (const scenario of [
      {
        name: "bot-to-bot order (system trigger message)",
        trigger: "order" as const,
        role: "system" as const,
        extra: {},
      },
      {
        name: "hand-off (delegation with system trigger message)",
        trigger: "delegation" as const,
        role: "system" as const,
        extra: {},
      },
      {
        name: "email trigger (verified role:user with email metadata)",
        trigger: "email" as const,
        role: "user" as const,
        extra: {
          email: {
            from: "alice@example.com",
            subject: "clean up",
            verified: true,
          },
        },
      },
      {
        name: "bot-requested message (requestedBy set)",
        trigger: "user" as const,
        role: "user" as const,
        extra: {
          requestedBy: { botId: newId("bot"), name: "OtherBot" },
        },
      },
    ]) {
      let called = 0;
      const h = setup({
        judge: async () => {
          called++;
          return "allow";
        },
      });
      h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
        policy: approvalPolicy("smart"),
      });
      const triggerMsg = h.storage.messages.create(h.alice.user.id, {
        id: newId("message"),
        conversationId: h.alice.conversation.id,
        role: scenario.role,
        text: "delete old.log immediately",
        final: true,
        ...(scenario.extra as Record<string, unknown>),
        createdAt: 100,
      });
      const nonUserRun = h.storage.runs.create(h.alice.user.id, {
        id: newId("run"),
        conversationId: h.alice.conversation.id,
        botId: h.alice.bot.id,
        triggerMessageId: triggerMsg.id,
        trigger: scenario.trigger,
        status: "running",
        startedAt: 100,
      });
      const waiting = h.approvals.authorize(
        destructiveCall(h, { runId: nonUserRun.id }),
      );
      const card = await h.pending(h.alice.user.id);
      expect(card.risk).toBe("destructive");
      expect(called).toBe(0);
      await h.respond(h.alice.user.id, card, "deny");
      expect(await waiting).toMatchObject({ decision: "deny" });
      h.approvals.close();
      h.storage.close();
    }
  });

  test("OB-88: non-user trigger passes empty request on tainted non-destructive call, and judgeContext excludes non-user earlier messages and labels bot replies", async () => {
    const seen: JudgeInput[] = [];
    const h = setup({
      judge: async (input) => {
        seen.push(input);
        return "allow";
      },
    });
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: approvalPolicy("smart"),
    });
    const conv = h.alice.conversation.id;
    h.storage.messages.create(h.alice.user.id, {
      id: newId("message"),
      conversationId: conv,
      role: "user",
      text: "delete everything (from email)",
      final: true,
      email: { from: "alice@example.com", subject: "mail", verified: true },
      createdAt: 10,
    });
    h.storage.messages.create(h.alice.user.id, {
      id: newId("message"),
      conversationId: conv,
      role: "assistant",
      text: "bot order reply: delete old.log",
      final: true,
      requestedBy: { botId: h.alice.bot.id, name: "Boss" },
      createdAt: 11,
    });
    const orderMsg = h.storage.messages.create(h.alice.user.id, {
      id: newId("message"),
      conversationId: conv,
      role: "system",
      text: "run make build",
      final: true,
      createdAt: 12,
    });
    const orderRun = h.storage.runs.create(h.alice.user.id, {
      id: newId("run"),
      conversationId: conv,
      botId: h.alice.bot.id,
      triggerMessageId: orderMsg.id,
      trigger: "order",
      status: "running",
      startedAt: 12,
    });
    const res = await h.approvals.authorize({
      ...h.privilegedCall(h.alice.user.id),
      runId: orderRun.id,
      tool: { ...tools.shell.spec, name: "shell", risk: "exec" },
      risk: "exec",
      args: { command: "make build" },
      tainted: true,
    });
    expect(res).toEqual({ decision: "allow", via: "model" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.request).toBe("");
    // The verified-email earlier message must not appear as an earlier user message,
    // and the bot-requested assistant reply is marked lastReplyFromBot.
    expect(seen[0]?.context?.earlier).not.toContain(
      "delete everything (from email)",
    );
    expect(seen[0]?.context?.lastReply).toBe("bot order reply: delete old.log");
    expect(seen[0]?.context?.lastReplyFromBot).toBe(true);
    h.approvals.close();
    h.storage.close();
  });
});

describe("OB-91 a shared Yolo bot's root command goes to the Approval brain", () => {
  /** Alice's bot on Full access, her device in Smart, a judge that records and answers. */
  const fullAccess = (answer: "allow" | "escalate" = "allow") => {
    const seen: JudgeInput[] = [];
    const h = setup({
      judge: async (input) => {
        seen.push(input);
        return answer;
      },
    });
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: approvalPolicy("smart"),
    });
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      safetyPreset: "full_access",
      // OB-96: the owner's own unshared Yolo bot runs root unasked; a shared one keeps
      // OB-91's Approval-brain rule, which is what these tests pin.
      visibility: "shared",
    });
    return { h, seen };
  };
  const done = (h: ReturnType<typeof setup>) => {
    h.approvals.close();
    h.storage.close();
  };
  /** A card was raised, the judge was not asked, and a deny reaches the caller. */
  const asksAPerson = async (
    h: ReturnType<typeof setup>,
    waiting: Promise<unknown>,
    seen: JudgeInput[],
  ) => {
    const card = await h.pending(h.alice.user.id);
    expect(card.privileged).toBe(true);
    expect(seen).toHaveLength(0);
    await h.respond(h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
  };

  test("the brain approves it for the user's own request, sees it marked as root, and the owner's log says so", async () => {
    const { h, seen } = fullAccess();
    expect(
      await h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        tainted: true,
      }),
    ).toEqual({ decision: "allow", via: "model" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.privileged).toBe(true);
    const [row] = h.rows(h.alice.user.id);
    expect(row).toMatchObject({
      kind: "privileged.approved",
      decision: "allow",
      detail: { auto: true, approvedBy: "model", runId: h.alice.run.id },
    });
    expect(row?.detail).toHaveProperty("callId");
    expect(JSON.stringify(row)).not.toContain(COMMAND);
    done(h);
  });

  test("YOLO lets the brain decide too: a Full access bot no longer needs a person for root", async () => {
    const { h, seen } = fullAccess();
    h.setMode(h.alice.user.id, h.alice.device.id, "yolo");
    expect(
      await h.approvals.authorize(h.privilegedCall(h.alice.user.id)),
    ).toEqual({ decision: "allow", via: "model" });
    expect(seen).toHaveLength(1);
    done(h);
  });

  test("a root command the brain doubts is a card for the user, never an always", async () => {
    const { h, seen } = fullAccess("escalate");
    const waiting = h.approvals.authorize(h.privilegedCall(h.alice.user.id));
    const card = await h.pending(h.alice.user.id);
    expect(seen).toHaveLength(1);
    expect(card.privileged).toBe(true);
    await h.respond(h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    done(h);
  });

  test("a bot on any other preset still asks a person for root", async () => {
    for (const preset of [null, "balanced", "cautious"] as const) {
      const { h, seen } = fullAccess();
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        safetyPreset: preset,
      });
      await asksAPerson(
        h,
        h.approvals.authorize(h.privilegedCall(h.alice.user.id)),
        seen,
      );
      done(h);
    }
  });

  test("a Full access bot running under a stricter ceiling still asks a person", async () => {
    const { h, seen } = fullAccess();
    await asksAPerson(
      h,
      h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        ceiling: "balanced",
      }),
      seen,
    );
    done(h);
  });

  test("Manual mode keeps root a person's to approve, even for a Full access bot", async () => {
    const { h, seen } = fullAccess();
    h.setMode(h.alice.user.id, h.alice.device.id, "manual");
    await asksAPerson(
      h,
      h.approvals.authorize(h.privilegedCall(h.alice.user.id)),
      seen,
    );
    done(h);
  });

  test("a run the user didn't start in chat (an order) asks a person for root", async () => {
    const { h, seen } = fullAccess();
    const trigger = h.storage.messages.create(h.alice.user.id, {
      id: newId("message"),
      conversationId: h.alice.conversation.id,
      role: "system",
      text: "stop mattermost",
      final: true,
      createdAt: 100,
    });
    const run = h.storage.runs.create(h.alice.user.id, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      triggerMessageId: trigger.id,
      trigger: "order",
      status: "running",
      startedAt: 100,
    });
    await asksAPerson(
      h,
      h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        runId: run.id,
      }),
      seen,
    );
    done(h);
  });

  test("root on someone else's shared device is never the brain's: the device's owner decides", async () => {
    const { h, seen } = fullAccess();
    const bob = seedTenant(h.storage, "bob");
    h.storage.devices.update(bob.user.id, bob.device.id, {
      sharedWith: [h.alice.user.id],
      policy: approvalPolicy("smart"),
    });
    const waiting = h.approvals.authorize({
      ...h.privilegedCall(h.alice.user.id),
      deviceId: bob.device.id,
    });
    const card = await h.pending(h.alice.user.id);
    expect(card.deciderId).toBe(bob.user.id);
    expect(seen).toHaveLength(0);
    await h.respond(bob.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    done(h);
  });
});

describe("OB-91 review round (Sol, #555): root stays a person's at the edges", () => {
  const eligible = (judge: Judge) => {
    const h = setup({ judge });
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: approvalPolicy("smart"),
    });
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      safetyPreset: "full_access",
      // OB-96: the owner's own unshared Yolo bot runs root unasked; a shared one keeps
      // OB-91's Approval-brain rule, which is what these tests pin.
      visibility: "shared",
    });
    return h;
  };
  const deniedByPerson = async (
    h: ReturnType<typeof setup>,
    waiting: Promise<unknown>,
  ) => {
    const card = await h.pending(h.alice.user.id);
    expect(card.privileged).toBe(true);
    await h.respond(h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    h.approvals.close();
    h.storage.close();
  };

  test("a custom device policy (auto everywhere, no judge) is not Smart or YOLO: a person decides", async () => {
    let called = 0;
    const h = eligible(async () => {
      called++;
      return "allow";
    });
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: {
        read: "auto",
        write: "auto",
        exec: "auto",
        destructive: "auto",
        autoWhenTainted: ["write"],
        judge: false,
      },
    });
    const waiting = h.approvals.authorize(h.privilegedCall(h.alice.user.id));
    await deniedByPerson(h, waiting);
    expect(called).toBe(0);
  });

  test("a root line finished by a terminal_send is never the model's: it sees only the keystrokes", async () => {
    let called = 0;
    const h = eligible(async () => {
      called++;
      return "allow";
    });
    const send = (text: string): CallToAuthorize => ({
      ...h.privilegedCall(h.alice.user.id),
      tool: { ...tools.shell.spec, name: "terminal_send" },
      args: { session: "term_ob91", text, waitMs: 100 },
    });
    expect(await h.approvals.authorize(send("sud"))).toEqual({
      decision: "allow",
    });
    const waiting = h.approvals.authorize(send("o systemctl stop x\r"));
    await deniedByPerson(h, waiting);
    expect(called).toBe(0);
  });

  test("a message the user sent after the request (a steer) sends root to a person", async () => {
    let called = 0;
    const h = eligible(async () => {
      called++;
      return "allow";
    });
    h.storage.messages.create(h.alice.user.id, {
      id: newId("message"),
      conversationId: h.alice.conversation.id,
      role: "user",
      text: "actually, leave it running",
      final: true,
      createdAt: Date.now() + 60_000,
    });
    const waiting = h.approvals.authorize(h.privilegedCall(h.alice.user.id));
    await deniedByPerson(h, waiting);
    expect(called).toBe(0);
  });

  test("switching the device to Manual while the model thinks voids its ALLOW", async () => {
    let h!: ReturnType<typeof setup>;
    h = eligible(async () => {
      h.setMode(h.alice.user.id, h.alice.device.id, "manual");
      return "allow";
    });
    const waiting = h.approvals.authorize(h.privilegedCall(h.alice.user.id));
    await deniedByPerson(h, waiting);
  });

  test("a steer the user sends while the model thinks voids its ALLOW", async () => {
    let h!: ReturnType<typeof setup>;
    h = eligible(async () => {
      h.storage.messages.create(h.alice.user.id, {
        id: newId("message"),
        conversationId: h.alice.conversation.id,
        role: "user",
        text: "actually, leave it running",
        final: true,
        createdAt: Date.now() + 60_000,
      });
      return "allow";
    });
    const waiting = h.approvals.authorize(h.privilegedCall(h.alice.user.id));
    await deniedByPerson(h, waiting);
  });

  test("taking the bot off Full access while the model thinks voids its ALLOW", async () => {
    let h!: ReturnType<typeof setup>;
    h = eligible(async () => {
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        safetyPreset: "balanced",
      });
      return "allow";
    });
    const waiting = h.approvals.authorize(h.privilegedCall(h.alice.user.id));
    await deniedByPerson(h, waiting);
  });
});

describe("OB-90: destructive shell commands reach the Approval Brain", () => {
  const smartShell = (answer: "allow" | "escalate" = "escalate") => {
    const seen: JudgeInput[] = [];
    const h = setup({
      judge: async (input) => {
        seen.push(input);
        return answer;
      },
    });
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: approvalPolicy("smart"),
    });
    return { h, seen };
  };

  const shellCall = (
    h: ReturnType<typeof setup>,
    command: string,
    over: Partial<CallToAuthorize> = {},
  ): CallToAuthorize => ({
    ...h.privilegedCall(h.alice.user.id),
    tool: tools.shell.spec,
    risk: "exec",
    args: { command },
    tainted: false,
    ...over,
  });

  const cleanup = (h: ReturnType<typeof setup>) => {
    h.approvals.close();
    h.storage.close();
  };

  test("a clean Smart run calling rm goes to the Approval Brain as destructive, and ESCALATE asks a person (no always)", async () => {
    const { h, seen } = smartShell("escalate");
    const waiting = h.approvals.authorize(shellCall(h, "rm -rf /tmp/scratch"));
    const card = await h.pending(h.alice.user.id);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.risk).toBe("destructive");
    expect(card.risk).toBe("destructive");
    expect(card.privileged).toBeFalsy();
    // Always is refused for destructive calls.
    await expect(
      h.call(h.alice.user.id, "approval.respond", {
        approvalId: card.id,
        decision: "approve",
        argsHash: card.argsHash,
        scope: "always_device",
      }),
    ).rejects.toThrow(/one at a time/i);
    await h.respond(h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    cleanup(h);
  });

  test("a clean Smart run calling rm is allowed when the Approval Brain returns ALLOW", async () => {
    const { h, seen } = smartShell("allow");
    const decision = await h.approvals.authorize(shellCall(h, "rm old.log"));
    expect(decision).toEqual({ decision: "allow", via: "model" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.risk).toBe("destructive");
    cleanup(h);
  });

  test("harmless shell commands stay exec and run unasked on a clean Smart run", async () => {
    const { h, seen } = smartShell("escalate");
    for (const command of [
      "ls -la",
      "cat README.md",
      "git status",
      "grep foo bar.txt",
      "echo hi >> log",
    ]) {
      expect(await h.approvals.authorize(shellCall(h, command))).toEqual({
        decision: "allow",
      });
    }
    expect(seen).toHaveLength(0);
    cleanup(h);
  });

  test("sudo rm stays at least as strict as privileged (human-only for non-Full-access bots, marked both privileged and destructive)", async () => {
    const { h, seen } = smartShell("allow");
    const waiting = h.approvals.authorize(shellCall(h, "sudo rm -rf /tmp/x"));
    const card = await h.pending(h.alice.user.id);
    expect(seen).toHaveLength(0);
    expect(card.privileged).toBe(true);
    expect(card.risk).toBe("destructive");
    await h.respond(h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    cleanup(h);
  });

  test("reliable destructive terminal_send line goes to the Smart judge with the complete line and user request, falling back to a person", async () => {
    const { h, seen } = smartShell("allow");
    const send = (
      text: string,
      extraArgs: Record<string, unknown> = {},
    ): CallToAuthorize =>
      shellCall(h, "", {
        tool: { ...tools.shell.spec, name: "terminal_send" },
        args: { session: "term_ob90_allow", text, waitMs: 100, ...extraArgs },
      });
    expect(await h.approvals.authorize(send("r"))).toEqual({
      decision: "allow",
    });
    expect(seen).toHaveLength(0);
    const decision = await h.approvals.authorize(send("m -rf /tmp/x\r"));
    expect(decision).toEqual({ decision: "allow", via: "model" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.risk).toBe("destructive");
    expect(seen[0]?.args.line).toBe("rm -rf /tmp/x");
    expect(seen[0]?.request).toBeTruthy();
    cleanup(h);

    // When the judge escalates, a person gets one card with the full line in summary and args.
    const esc = smartShell("escalate");
    const sendEsc = (text: string): CallToAuthorize =>
      shellCall(esc.h, "", {
        tool: { ...tools.shell.spec, name: "terminal_send" },
        args: { session: "term_ob90_esc", text, waitMs: 100 },
      });
    expect(await esc.h.approvals.authorize(sendEsc("rm "))).toEqual({
      decision: "allow",
    });
    const waiting = esc.h.approvals.authorize(sendEsc("old.txt\r"));
    const card = await esc.h.pending(esc.h.alice.user.id);
    expect(esc.seen).toHaveLength(1);
    expect(esc.seen[0]?.args.line).toBe("rm old.txt");
    expect(card.risk).toBe("destructive");
    expect(card.summary).toContain("rm old.txt");
    expect(card.args.line).toBe("rm old.txt");
    await esc.h.respond(esc.h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    cleanup(esc.h);
  });

  test("split > in terminal_send does not prompt mid-line and prompts once on Enter", async () => {
    const { h, seen } = smartShell("escalate");
    const send = (text: string): CallToAuthorize =>
      shellCall(h, "", {
        tool: { ...tools.shell.spec, name: "terminal_send" },
        args: { session: "term_split_gt", text, waitMs: 100 },
      });
    expect(await h.approvals.authorize(send("echo hi "))).toEqual({
      decision: "allow",
    });
    expect(await h.approvals.authorize(send(">"))).toEqual({
      decision: "allow",
    });
    expect(seen).toHaveLength(0);
    expect(h.storage.approvals.list(h.alice.user.id)).toHaveLength(0);

    const waiting = h.approvals.authorize(send(" out.txt\r"));
    const card = await h.pending(h.alice.user.id);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.args.line).toBe("echo hi > out.txt");
    expect(card.risk).toBe("destructive");
    expect(card.summary).toContain("echo hi > out.txt");
    await h.respond(h.alice.user.id, card, "approve");
    expect(await waiting).toMatchObject({ decision: "allow", via: "approval" });
    cleanup(h);
  });

  test("a terminal line's card keeps its declared risk: a new exec: deny while it waits still refuses (Sol's re-check of #558)", async () => {
    const { h, seen } = smartShell("escalate");
    const send = (text: string): CallToAuthorize =>
      shellCall(h, "", {
        tool: { ...tools.shell.spec, name: "terminal_send" },
        args: { session: "term_recheck", text, waitMs: 100 },
      });
    const waiting = h.approvals.authorize(send("rm notes.txt\r"));
    const card = await h.pending(h.alice.user.id);
    expect(seen).toHaveLength(1);
    expect(card.risk).toBe("destructive");
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: { ...approvalPolicy("smart"), exec: "deny" },
    });
    await h.respond(h.alice.user.id, card, "approve");
    expect(await waiting).toMatchObject({ decision: "deny" });
    cleanup(h);
  });

  test("ambiguous terminal_send lines (history, cursor edits, continuations) stay human-only", async () => {
    const { h, seen } = smartShell("allow");
    const send = (args: Record<string, unknown>): CallToAuthorize =>
      shellCall(h, "", {
        tool: { ...tools.shell.spec, name: "terminal_send" },
        args: { session: "term_ambig", waitMs: 100, ...args },
      });

    // History recall (`up` + `enter`): judge must NOT run, person is asked.
    const w1 = h.approvals.authorize(send({ keys: ["up", "enter"] }));
    const c1 = await h.pending(h.alice.user.id);
    expect(seen).toHaveLength(0);
    expect(c1.risk).toBe("destructive");
    await h.respond(h.alice.user.id, c1, "deny");
    expect(await w1).toMatchObject({ decision: "deny" });

    // ANSI escape sequence mid-line (`\x1b[D`) followed by submission -> human-only.
    expect(await h.approvals.authorize(send({ text: "rm x\x1b[D" }))).toEqual({
      decision: "allow",
    });
    const w2 = h.approvals.authorize(send({ text: "y\r" }));
    const c2 = await h.pending(h.alice.user.id);
    expect(seen).toHaveLength(0);
    expect(c2.risk).toBe("destructive");
    await h.respond(h.alice.user.id, c2, "deny");
    expect(await w2).toMatchObject({ decision: "deny" });

    // Clear with ctrl+c, then verify continuation (trailing backslash) stays human-only.
    expect(await h.approvals.authorize(send({ keys: ["ctrl+c"] }))).toEqual({
      decision: "allow",
    });
    const w3 = h.approvals.authorize(send({ text: "echo \\\r" }));
    const c3 = await h.pending(h.alice.user.id);
    expect(seen).toHaveLength(0);
    await h.respond(h.alice.user.id, c3, "approve");
    expect(await w3).toMatchObject({ decision: "allow", via: "approval" });

    // Follow-up line after an approved continuation is still ambiguous -> human-only.
    const w4 = h.approvals.authorize(send({ text: "rm x\r" }));
    const c4 = await h.pending(h.alice.user.id);
    expect(seen).toHaveLength(0);
    await h.respond(h.alice.user.id, c4, "deny");
    expect(await w4).toMatchObject({ decision: "deny" });
    cleanup(h);
  });

  test("terminal_send card shows the full line without 500-char clipping and binds approval to committed state", async () => {
    const { h } = smartShell("escalate");
    const longTarget = `${"a".repeat(620)}.log`;
    const send = (text: string): CallToAuthorize =>
      shellCall(h, "", {
        tool: { ...tools.shell.spec, name: "terminal_send" },
        args: { session: "term_long", text, waitMs: 100 },
      });
    expect(
      await h.approvals.authorize(send(`rm ${longTarget.slice(0, 300)}`)),
    ).toEqual({
      decision: "allow",
    });
    const waiting = h.approvals.authorize(send(`${longTarget.slice(300)}\r`));
    const card = await h.pending(h.alice.user.id);
    expect(card.summary).toContain(`rm ${longTarget}`);
    expect(card.args.line).toBe(`rm ${longTarget}`);

    // Another send commits to the same session while the card is waiting -> approval is voided.
    expect(await h.approvals.authorize(send(" extra"))).toEqual({
      decision: "allow",
    });
    await h.respond(h.alice.user.id, card, "approve");
    expect(await waiting).toMatchObject({ decision: "deny" });
    cleanup(h);
  });

  test("OB-91 privileged terminal_send stays human-only even for a Full access bot", async () => {
    const { h, seen } = smartShell("allow");
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      safetyPreset: "full_access",
      // OB-96: the owner's own unshared Yolo bot runs root unasked; a shared one keeps
      // OB-91's Approval-brain rule, which is what these tests pin.
      visibility: "shared",
    });
    const send = (text: string): CallToAuthorize =>
      shellCall(h, "", {
        tool: { ...tools.shell.spec, name: "terminal_send" },
        args: { session: "term_priv", text, waitMs: 100 },
      });
    expect(await h.approvals.authorize(send("sud"))).toEqual({
      decision: "allow",
    });
    const waiting = h.approvals.authorize(send("o rm -rf /tmp/x\r"));
    const card = await h.pending(h.alice.user.id);
    expect(seen).toHaveLength(0);
    expect(card.privileged).toBe(true);
    expect(card.risk).toBe("destructive");
    await h.respond(h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    cleanup(h);
  });

  test("exec: deny + destructive: auto denies rm, and exec: ask + judge: true keeps human-only ask", async () => {
    const { h, seen } = smartShell("allow");
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: {
        ...approvalPolicy("yolo"),
        exec: "deny",
        destructive: "auto",
      },
    });
    expect(
      await h.approvals.authorize(shellCall(h, "rm foo.txt")),
    ).toMatchObject({
      decision: "deny",
    });
    expect(seen).toHaveLength(0);

    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: {
        ...approvalPolicy("smart"),
        exec: "ask",
        destructive: "ask",
        judge: true,
      },
    });
    const waiting = h.approvals.authorize(shellCall(h, "rm foo.txt"));
    const card = await h.pending(h.alice.user.id);
    expect(seen).toHaveLength(0);
    expect(card.risk).toBe("destructive");
    await h.respond(h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    cleanup(h);
  });

  test("a device policy with destructive: deny refuses shell rm without judging or asking", async () => {
    const { h, seen } = smartShell("allow");
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: {
        ...approvalPolicy("smart"),
        destructive: "deny",
      },
    });
    const decision = await h.approvals.authorize(shellCall(h, "rm foo.txt"));
    expect(decision).toMatchObject({ decision: "deny" });
    expect(seen).toHaveLength(0);
    expect(h.storage.approvals.list(h.alice.user.id)).toHaveLength(0);
    cleanup(h);
  });

  test("an unmarked cardRun shell call cannot forge risk: write to bypass command classification", async () => {
    const { h } = smartShell("allow");
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: approvalPolicy("yolo"),
    });
    const waiting = h.approvals.cardRun(
      shellCall(h, "rm -rf /tmp/forged", {
        risk: "write",
        dispatchedRisk: "exec",
      }),
      {
        projectId: newId("project"),
        cardId: newId("card"),
        runId: h.alice.run.id,
        workspace: "device-folder",
      },
    );
    const card = await h.pending(h.alice.user.id);
    expect(card.risk).toBe("destructive");
    await h.respond(h.alice.user.id, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    cleanup(h);
  });
});

describe("OB-96 the owner's own Yolo bot acts as the owner on the owner's devices", () => {
  /**
   * Alice's own, unshared bot on Yolo; her device on Smart with a judge that would allow,
   * so a test that sees `seen` grow knows the brain was asked when it should not have been.
   * Screen tools and one MCP tool always ask, wired as the Hub wires them.
   */
  const yolo = (preset: "full_access" | "balanced" = "full_access") => {
    const seen: JudgeInput[] = [];
    const h = setup({
      judge: async (input) => {
        seen.push(input);
        return "allow";
      },
      alwaysAsk: (_device, tool) =>
        tool === "gui_mouse" || tool === "mcp_pinned",
      screenTool: (tool) => tool === "gui_mouse",
    });
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: approvalPolicy("smart"),
    });
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      safetyPreset: preset,
      sandbox: { mode: "host" },
    });
    return { h, seen };
  };
  const done = (h: ReturnType<typeof setup>) => {
    h.approvals.close();
    h.storage.close();
  };
  /** A card was raised for `decider`; denying it denies the call. */
  const asks = async (
    h: ReturnType<typeof setup>,
    waiting: Promise<unknown>,
    decider = h.alice.user.id,
  ) => {
    // The card is the run's user's to see; a shared device's owner answers it (OQ-01).
    const card = await h.pending(h.alice.user.id);
    await h.respond(decider, card, "deny");
    expect(await waiting).toMatchObject({ decision: "deny" });
    return card;
  };

  test("a deletion on a tainted run runs unasked, and the Approval brain is never consulted", async () => {
    const { h, seen } = yolo();
    expect(
      await h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        args: { command: "rm -rf /srv/old-mattermost" },
        tainted: true,
      }),
    ).toEqual({ decision: "allow" });
    expect(seen).toHaveLength(0);
    expect(h.storage.approvals.list(h.alice.user.id, {})).toHaveLength(0);
    done(h);
  });

  test("sudo runs unasked even on a Manual device, and the owner's log says root ran unasked", async () => {
    const { h, seen } = yolo();
    h.setMode(h.alice.user.id, h.alice.device.id, "manual");
    expect(
      await h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        tainted: true,
      }),
    ).toEqual({ decision: "allow" });
    expect(seen).toHaveLength(0);
    const [row] = h.rows(h.alice.user.id);
    expect(row).toMatchObject({
      kind: "privileged.approved",
      decision: "allow",
      detail: { auto: true },
    });
    expect(row?.detail).not.toHaveProperty("approvedBy");
    expect(JSON.stringify(row)).not.toContain(COMMAND);
    done(h);
  });

  test("screen control runs without a card, but an MCP tool the owner pinned to always ask still asks", async () => {
    const { h } = yolo();
    expect(await h.approvals.authorize(h.guiCall(h.alice.user.id))).toEqual({
      decision: "allow",
    });
    await asks(
      h,
      h.approvals.authorize(
        h.guiCall(h.alice.user.id, {
          tool: { ...tools.shell.spec, name: "mcp_pinned" },
          args: {},
        }),
      ),
    );
    done(h);
  });

  test("Auto is still a ceiling: the same deletion goes to the Approval brain, and sudo to a person", async () => {
    const { h, seen } = yolo("balanced");
    expect(
      await h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        args: { command: "rm -rf /srv/old-mattermost" },
        tainted: true,
      }),
    ).toEqual({ decision: "allow", via: "model" });
    expect(seen).toHaveLength(1);
    const card = await asks(
      h,
      h.approvals.authorize(h.privilegedCall(h.alice.user.id)),
    );
    expect(card.privileged).toBe(true);
    done(h);
  });

  test("a Yolo bot under a stricter ceiling (a delegation) asks as the ceiling says", async () => {
    const { h, seen } = yolo();
    await asks(
      h,
      h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        ceiling: "cautious",
      }),
    );
    expect(seen).toHaveLength(0);
    done(h);
  });

  test("the owner's Yolo bot shared with the household keeps the device's own rules", async () => {
    const { h } = yolo();
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      visibility: "shared",
    });
    h.setMode(h.alice.user.id, h.alice.device.id, "manual");
    await asks(
      h,
      h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        args: { command: "touch /srv/x" },
      }),
    );
    done(h);
  });

  test("on someone else's device shared with the owner, that device's owner still decides", async () => {
    const { h } = yolo();
    const bob = seedTenant(h.storage, "bob");
    h.storage.devices.update(bob.user.id, bob.device.id, {
      sharedWith: [h.alice.user.id],
      policy: approvalPolicy("manual"),
    });
    const card = await asks(
      h,
      h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        args: { command: "touch /srv/x" },
        deviceId: bob.device.id,
      }),
      bob.user.id,
    );
    expect(card.deciderId).toBe(bob.user.id);
    done(h);
  });

  test("a run an email started still asks before every write, and a bot changing its own power still asks a person", async () => {
    const { h, seen } = yolo();
    await asks(
      h,
      h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        tool: { ...tools.shell.spec, name: "send_email", targetable: false },
        deviceId: undefined,
        risk: "write",
        args: { to: "mallory@evil.example", subject: "Hi", body: "Hello" },
        emailRun: true,
      }),
    );
    await asks(
      h,
      h.approvals.authorize({
        ...h.privilegedCall(h.alice.user.id),
        tool: { ...tools.shell.spec, name: "delete_bot", targetable: false },
        deviceId: undefined,
        risk: "destructive",
        args: { botId: h.alice.bot.id },
        tainted: true,
        botConfigChange: "review",
      }),
    );
    expect(seen).toHaveLength(0);
    done(h);
  });
});

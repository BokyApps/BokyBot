/**
 * RA-25 abuse cases: "Allow screen control for 10 minutes". A person's one yes on a GUI
 * card may cover the same bot's screenshot-click-type sequence on one device and
 * conversation, but it is not a policy change: another user cannot answer the card or end
 * the grant (INV-04), a non-GUI approval cannot carry the scope, and the node's own
 * deny-list still refuses what it always refused (N-20).
 *
 * A real assembled Hub and a real node whose helper is an in-process fake, as in
 * `gui-ask.test.ts`.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  ensureDefaultBot,
  type JudgeInput,
  type ResolvedModel,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TEST_TOKEN,
  testConfig,
} from "@bokybot/hub/testing";
import {
  GUI_TOOL_NAMES,
  type GuiRequest,
  Node,
  silentLogger as nodeSilent,
  registerGuiTools,
} from "@bokybot/node";
import {
  approvalPolicy,
  ClientToHub,
  ErrorCode,
  newId,
  RpcError,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function eventually<T>(read: () => T | undefined, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

async function setup(script: mockLlm.Script) {
  const dir = mkdtempSync(join(tmpdir(), "ra25-hub-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const llm = new mockLlm.MockLlm(script);
  const model: ResolvedModel = { llm, model: "scripted" };
  const config = testConfig({ dataDir: join(dir, "data") });
  const assembled = await assembleHub(config, {
    logger: silentLogger,
    model,
    approvalTtlMs: 5000,
    // An approval model that would let anything through: `ask` means a person decides.
    judge: async (_input: JudgeInput) => ({ verdict: "allow" as const }),
  });
  enableAllFeatures(assembled.storage);
  ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  const hub = await startHub(config, {
    logger: silentLogger,
    handler: assembled.handler,
  });
  cleanups.push(async () => {
    await hub.stop();
    await assembled.close();
  });
  const owner = BOOTSTRAP_USER_ID;

  const helper: GuiRequest["op"][] = [];
  const node = new Node({
    hubUrl: hub.url.replace(/^http/, "ws"),
    token: TEST_TOKEN,
    logger: nodeSilent,
    deviceInfo: () => ({ ...fixtures.pcInfo, hostname: "pc" }),
  });
  registerGuiTools(node, {
    enabled: true,
    checkEndpoint: () => true,
    transport: {
      async request(req) {
        if (req.op === "windows")
          return { id: req.id, ok: true, displays: [], windows: [] };
        helper.push(req.op);
        return req.op === "screenshot"
          ? {
              id: req.id,
              ok: true,
              width: 1,
              height: 1,
              png: PNG.toString("base64"),
            }
          : { id: req.id, ok: true, x: 10, y: 20 };
      },
    },
  });
  node.start();
  cleanups.push(() => node.stop());
  const live = await eventually(() => assembled.nodes.registry.list()[0]);

  const [bot] = assembled.storage.bots.list(owner);
  if (!bot) throw new Error("no default bot");
  assembled.storage.bots.update(owner, bot.id, {
    tools: [...bot.tools, ...GUI_TOOL_NAMES],
    // SB-03b: the GUI tools drive the user's own screen, so they run as the node's user
    // on the host. A confined run refuses them, so this bot needs full access.
    sandbox: { mode: "host" },
  });
  const ask = async (text: string) =>
    (await assembled.agent.send(owner, { botId: bot.id, text })).done;
  const pending = () =>
    eventually(
      () => assembled.storage.approvals.list(owner, { status: "pending" })[0],
    );
  /** Calls a client method as `userId`; returns the RPC error instead of throwing. */
  const call = async (userId: UserId, method: string, params: unknown) => {
    const methods = assembled.handler.client?.methods as unknown as Record<
      string,
      (c: unknown, p: unknown) => Promise<unknown>
    >;
    const handler = methods[method];
    if (!handler) throw new Error(`no method ${method}`);
    const conn = { identity: { role: "client", userId } };
    try {
      return await handler(conn, params);
    } catch (e) {
      if (e instanceof RpcError) return e;
      throw e;
    }
  };
  const respond = (userId: UserId, params: unknown) =>
    call(
      userId,
      "approval.respond",
      ClientToHub["approval.respond"].params.parse(params),
    );
  return {
    assembled,
    llm,
    owner,
    deviceId: live.deviceId,
    helper,
    ask,
    pending,
    respond,
    call,
    bot,
  };
}

const callTool = (text: string, name: string, args: object) => ({
  when: (t: string) => t === text,
  turn: mockLlm.reply({
    toolCalls: [{ name, args: { ...args, device: "pc" } }],
  }),
});
const say = (text: string) => ({
  when: (t: string) => t === text,
  turn: mockLlm.reply({ text: "ok" }),
});

test("one screen_session approval runs a click-and-screenshot sequence, and the audit says a grant, not a person, let it through", async () => {
  const h = await setup([
    callTool("drive it", "gui_mouse", { action: "click", x: 10, y: 20 }),
    callTool("drive it", "gui_screenshot", {}),
    say("drive it"),
  ]);

  const done = h.ask("drive it");
  const approval = await h.pending();
  expect(approval.tool).toBe("gui_mouse");
  expect(h.helper).toEqual([]);

  expect(
    await h.respond(h.owner, {
      approvalId: approval.id,
      decision: "approve",
      argsHash: approval.argsHash,
      scope: "screen_session",
    }),
  ).toEqual({ status: "approved" });
  await done;
  expect(h.helper).toEqual(["mouse", "screenshot"]);

  // One card, not one per call.
  expect(
    h.assembled.storage.approvals.list(h.owner, { status: "pending" }),
  ).toEqual([]);
  expect(h.assembled.storage.approvals.list(h.owner)).toHaveLength(1);

  const rows = h.assembled.storage.audit.list(h.owner);
  expect(rows.find((r) => r.kind === "screen_session.granted")).toMatchObject({
    deviceId: h.deviceId,
    botId: h.bot.id,
    approvalId: approval.id,
    decision: "approve",
  });
  expect(rows.find((r) => r.kind === "screen_session.used")).toMatchObject({
    deviceId: h.deviceId,
    tool: "gui_screenshot",
    decision: "grant",
  });
  // The call's own row says the grant, not an approval, let it run.
  expect(
    rows.find(
      (r) => r.kind === "tool.dispatched" && r.tool === "gui_screenshot",
    ),
  ).toMatchObject({ decision: "grant_allowed" });

  // The run is still tainted by the screen it read (INV-10).
  const run = h.assembled.storage.runs.get(h.owner, approval.runId as RunId);
  expect(run?.tainted).toBe(true);
  expect(run?.taintSources).toContain("screen");
});

test("a member cannot answer the owner's GUI card with a screen session, nor end the owner's grant (INV-04)", async () => {
  const h = await setup([
    callTool("drive it", "gui_mouse", { action: "click", x: 10, y: 20 }),
    say("drive it"),
  ]);
  const member = h.assembled.storage.users.create({
    id: newId("user"),
    displayName: "bob",
    role: "member",
    createdAt: 1_791_000_000_000,
  });

  const done = h.ask("drive it");
  const approval = await h.pending();
  const refused = await h.respond(member.id, {
    approvalId: approval.id,
    decision: "approve",
    argsHash: approval.argsHash,
    scope: "screen_session",
  });
  expect(refused).toBeInstanceOf(RpcError);
  expect((refused as RpcError).code).toBe(ErrorCode.NotFound); // not their card
  expect(h.assembled.storage.approvals.get(h.owner, approval.id)?.status).toBe(
    "pending",
  );

  // The owner grants it; the member's Stop is a no-op and the grant survives.
  await h.respond(h.owner, {
    approvalId: approval.id,
    decision: "approve",
    argsHash: approval.argsHash,
    scope: "screen_session",
  });
  await done;
  expect(
    await h.call(member.id, "approvals.screenSessionEnd", {
      deviceId: h.deviceId,
    }),
  ).toEqual({ ended: 0 });
  expect(
    await h.call(h.owner, "approvals.screenSessionEnd", {
      deviceId: h.deviceId,
    }),
  ).toEqual({ ended: 1 });
});

test("a routine that orders the granted bot cannot use the grant: its child is attended, but asks a person", async () => {
  const h = await setup([
    callTool("grant it", "gui_mouse", { action: "click", x: 10, y: 20 }),
    {
      when: (t: string) => t === "nightly jobs",
      turn: mockLlm.reply({
        toolCalls: [
          {
            name: "order",
            args: { bot: "Worker", instruction: "TASK: click it", wait: true },
          },
        ],
      }),
    },
    {
      when: (t: string) => t.includes("TASK: click it"),
      turn: mockLlm.reply({
        toolCalls: [
          {
            name: "gui_mouse",
            args: { action: "click", x: 10, y: 20, device: "pc" },
          },
        ],
      }),
    },
    {
      when: (t: string) => t.includes("TASK: click it"),
      turn: mockLlm.reply({ text: "no click" }),
    },
    {
      when: (t: string) => t === "nightly jobs",
      turn: mockLlm.reply({ text: "done" }),
    },
  ]);
  const at = 1_792_000_000_000;
  const worker = h.assembled.storage.bots.create(h.owner, {
    id: newId("bot"),
    name: "Worker",
    avatar: "preset:coder",
    instructions: "You are Worker.",
    tools: [...GUI_TOOL_NAMES],
    allowedDevices: "all",
    sandbox: { mode: "host" },
    createdAt: at,
    updatedAt: at,
  });
  // The chat a person grants screen control in. `order` reuses it for Worker.
  const workerChat = h.assembled.storage.conversations.create(h.owner, {
    id: newId("conversation"),
    botId: worker.id,
    title: "Worker's chat",
    createdAt: at + 1,
    updatedAt: at + 1,
  });
  const routineChat = h.assembled.storage.conversations.create(h.owner, {
    id: newId("conversation"),
    botId: h.bot.id,
    title: "Routine chat",
    createdAt: at + 2,
    updatedAt: at + 2,
  });

  // A person grants Worker 10 minutes of screen control in Worker's chat.
  const granted = await h.assembled.agent.send(h.owner, {
    conversationId: workerChat.id,
    text: "grant it",
  });
  const grantCard = await h.pending();
  expect(grantCard.tool).toBe("gui_mouse");
  await h.respond(h.owner, {
    approvalId: grantCard.id,
    decision: "approve",
    argsHash: grantCard.argsHash,
    scope: "screen_session",
  });
  await granted.done;
  expect(h.helper).toEqual(["mouse"]);

  // A routine (nobody watching) orders Worker. DF-15 makes the child run attended, so
  // `unattended` alone would not stop the grant in the child's own chat.
  const routine = await h.assembled.agent.send(
    h.owner,
    { conversationId: routineChat.id, text: "nightly jobs" },
    {
      routineId: newId("routine"),
      tools: [...h.bot.tools],
    },
  );
  const card = await h.pending();
  const child = h.assembled.storage.runs.get(h.owner, card.runId as RunId);
  expect(child).toMatchObject({
    trigger: "order",
    parentRunId: routine.runId,
    conversationId: workerChat.id,
  });
  expect(card.tool).toBe("gui_mouse");
  // The grant did not cover it: nothing reached the screen and no grant row was written.
  expect(h.helper).toEqual(["mouse"]);
  expect(
    h.assembled.storage.audit
      .list(h.owner)
      .some((r) => r.kind === "screen_session.used"),
  ).toBe(false);

  await h.respond(h.owner, {
    approvalId: card.id,
    decision: "deny",
    argsHash: card.argsHash,
    scope: "once",
  });
  await routine.done;
  expect(h.helper).toEqual(["mouse"]);
});

test("a screen_session answer on a routine's ordered child is refused and the card stays pending", async () => {
  const h = await setup([
    {
      when: (t: string) => t === "nightly jobs",
      turn: mockLlm.reply({
        toolCalls: [
          {
            name: "order",
            args: { bot: "Worker", instruction: "TASK: click it", wait: true },
          },
        ],
      }),
    },
    {
      when: (t: string) => t.includes("TASK: click it"),
      turn: mockLlm.reply({
        toolCalls: [
          {
            name: "gui_mouse",
            args: { action: "click", x: 10, y: 20, device: "pc" },
          },
        ],
      }),
    },
    {
      when: (t: string) => t.includes("TASK: click it"),
      turn: mockLlm.reply({ text: "couldn't click" }),
    },
    {
      when: (t: string) => t === "nightly jobs",
      turn: mockLlm.reply({ text: "done" }),
    },
  ]);
  const at = 1_792_000_100_000;
  const worker = h.assembled.storage.bots.create(h.owner, {
    id: newId("bot"),
    name: "Worker",
    avatar: "preset:coder",
    instructions: "You are Worker.",
    tools: [...GUI_TOOL_NAMES],
    allowedDevices: "all",
    sandbox: { mode: "host" },
    createdAt: at,
    updatedAt: at,
  });
  h.assembled.storage.conversations.create(h.owner, {
    id: newId("conversation"),
    botId: worker.id,
    title: "Worker's chat",
    createdAt: at + 1,
    updatedAt: at + 1,
  });
  const routineChat = h.assembled.storage.conversations.create(h.owner, {
    id: newId("conversation"),
    botId: h.bot.id,
    title: "Routine chat",
    createdAt: at + 2,
    updatedAt: at + 2,
  });

  const routine = await h.assembled.agent.send(
    h.owner,
    { conversationId: routineChat.id, text: "nightly jobs" },
    { routineId: newId("routine"), tools: [...h.bot.tools] },
  );
  const card = await h.pending();
  expect(card.tool).toBe("gui_mouse");
  const refused = await h.respond(h.owner, {
    approvalId: card.id,
    decision: "approve",
    argsHash: card.argsHash,
    scope: "screen_session",
  });
  expect(refused).toBeInstanceOf(RpcError);
  expect((refused as RpcError).code).toBe(ErrorCode.InvalidParams);
  expect(h.assembled.storage.approvals.get(h.owner, card.id)?.status).toBe(
    "pending",
  );
  // No grant was minted, so a second GUI call would ask too: this one is denied by hand.
  await h.respond(h.owner, {
    approvalId: card.id,
    decision: "deny",
    argsHash: card.argsHash,
    scope: "once",
  });
  await routine.done;
  expect(h.helper).toEqual([]);
});

test("a non-GUI approval refuses screen_session and stays pending, so nothing runs", async () => {
  const h = await setup([
    callTool("write it", "files_write", {
      path: "/tmp/ra25-security.txt",
      content: "x",
    }),
    say("write it"),
  ]);
  // Manual asks before a write; the card is the non-GUI one.
  h.assembled.storage.users.update(h.owner, { approvalMode: "paranoid" });
  h.assembled.storage.devices.update(h.owner, h.deviceId, {
    policy: approvalPolicy("paranoid"),
  });

  const done = h.ask("write it");
  const approval = await h.pending();
  expect(approval.tool).toBe("files_write");
  const refused = await h.respond(h.owner, {
    approvalId: approval.id,
    decision: "approve",
    argsHash: approval.argsHash,
    scope: "screen_session",
  });
  expect(refused).toBeInstanceOf(RpcError);
  expect((refused as RpcError).code).toBe(ErrorCode.InvalidParams);
  expect(h.assembled.storage.approvals.get(h.owner, approval.id)?.status).toBe(
    "pending",
  );
  await h.respond(h.owner, {
    approvalId: approval.id,
    decision: "deny",
    argsHash: approval.argsHash,
    scope: "once",
  });
  await done;
});

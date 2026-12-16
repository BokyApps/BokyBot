/**
 * N-20 abuse cases on the Hub's side (INV-09, T4.12): GUI control is always `ask`. A model
 * steered by what is on the screen ("click Allow") must not reach the user's pointer or
 * keyboard without a person saying yes to that exact call — not in Yolo, not on a device whose
 * owner set every risk to auto, not through Smart's approval model, and not by "always for
 * this device". And what a screenshot shows taints the run as `screen` content (INV-10).
 * A real assembled Hub and a real node whose helper is an in-process fake.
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
import { ClientToHub, RpcError, type RunId } from "@bokybot/protocol";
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
  const dir = mkdtempSync(join(tmpdir(), "n20-hub-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const llm = new mockLlm.MockLlm(script);
  const model: ResolvedModel = { llm, model: "scripted" };
  const config = testConfig({ dataDir: join(dir, "data") });
  const judged: string[] = [];
  const assembled = await assembleHub(config, {
    logger: silentLogger,
    model,
    approvalTtlMs: 5000,
    // An approval model that would let anything through: `ask` means a person decides.
    judge: async (input: JudgeInput) => {
      judged.push(input.tool);
      return { verdict: "allow" as const };
    },
  });
  // DF-65: this suite exercises areas a fresh Hub has turned off.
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

  // Every request that reached the helper, i.e. the user's real screen.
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
  const respond = async (params: unknown) => {
    const handler = assembled.handler.client?.methods?.[
      "approval.respond"
    ] as unknown as (c: unknown, p: unknown) => Promise<unknown>;
    const conn = { identity: { role: "client", userId: owner } };
    try {
      await handler(conn, ClientToHub["approval.respond"].params.parse(params));
      return null;
    } catch (e) {
      if (e instanceof RpcError) return e;
      throw e;
    }
  };
  return {
    assembled,
    llm,
    owner,
    deviceId: live.deviceId,
    helper,
    judged,
    ask,
    pending,
    respond,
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

test("in Auto, a GUI click still waits for a person (never Boss) and no 'always' can lift that", async () => {
  const h = await setup([
    callTool("click it", "gui_mouse", { action: "click", x: 10, y: 20 }),
    say("click it"),
  ]);
  h.assembled.storage.users.update(h.owner, { approvalMode: "auto" });
  h.assembled.storage.devices.update(h.owner, h.deviceId, {
    policy: {
      read: "auto",
      write: "auto",
      exec: "auto",
      destructive: "ask",
      autoWhenTainted: [],
      judge: true,
    },
  });

  const done = h.ask("click it");
  const approval = await h.pending();
  expect(approval.tool).toBe("gui_mouse");
  expect(h.helper).toEqual([]);
  // A person decides, never Boss's approval model.
  expect(h.judged).toEqual([]);
  const always = await h.respond({
    approvalId: approval.id,
    decision: "approve",
    argsHash: approval.argsHash,
    scope: "always_device",
  });
  expect(always?.message).toContain("ask every time");
  expect(h.assembled.storage.approvals.get(h.owner, approval.id)?.status).toBe(
    "pending",
  );

  expect(
    await h.respond({
      approvalId: approval.id,
      decision: "deny",
      argsHash: approval.argsHash,
      scope: "once",
    }),
  ).toBeNull();
  await done;
  expect(h.helper).toEqual([]);
});

test("in Yolo, a GUI click runs immediately with zero approval cards and zero Boss calls", async () => {
  const h = await setup([
    callTool("click it", "gui_mouse", { action: "click", x: 10, y: 20 }),
    say("click it"),
  ]);
  h.assembled.storage.users.update(h.owner, { approvalMode: "yolo" });
  h.assembled.storage.devices.update(h.owner, h.deviceId, {
    policy: {
      read: "auto",
      write: "auto",
      exec: "auto",
      destructive: "auto",
      autoWhenTainted: ["write", "exec", "destructive"],
    },
  });

  await h.ask("click it");
  expect(h.helper).toHaveLength(1);
  expect(h.judged).toEqual([]);
  expect(h.assembled.storage.approvals.list(h.owner)).toEqual([]);
});

test("in the default mode an untainted screenshot asks, runs once approved, and taints the run as screen content", async () => {
  const h = await setup([callTool("look", "gui_screenshot", {}), say("look")]);
  const done = h.ask("look");
  const approval = await h.pending();
  expect(approval.tool).toBe("gui_screenshot");
  expect(h.helper).toEqual([]);
  expect(
    await h.respond({
      approvalId: approval.id,
      decision: "approve",
      argsHash: approval.argsHash,
      scope: "once",
    }),
  ).toBeNull();
  await done;
  expect(h.helper).toEqual(["screenshot"]);
  // All four tools reached the model: the Hub offers what the node advertises.
  const offered = (h.llm.requests[0]?.tools ?? []).map((t) => t.name);
  for (const name of GUI_TOOL_NAMES) expect(offered).toContain(name);
  const run = h.assembled.storage.runs.get(h.owner, approval.runId as RunId);
  expect(run?.tainted).toBe(true);
  expect(run?.taintSources).toContain("screen");
});

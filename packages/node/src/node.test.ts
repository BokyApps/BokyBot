/**
 * The node against `FakeHub`: handshake, auth, tool calls routed over the wire, reconnects.
 * What FakeHub can't do (hand-made calls, withheld acks, odd auth errors) is in
 * `node.raw.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceId, DeviceInfo, ToolCallId } from "@bokybot/protocol";
import {
  defineTool,
  LIMITS,
  ToolCallId as ToolCallIdSchema,
} from "@bokybot/protocol";
import {
  FakeHub,
  type FakeHubOptions,
  fixtures,
  type ScriptedToolCall,
  tools as sampleTools,
  type ToolOutcome,
} from "@bokybot/protocol/testing";
import { z } from "zod";
import { registerEcho } from "./echo.ts";
import { Node, type NodeOptions } from "./node.ts";
import { DEFAULT_POLICY } from "./policy.ts";
import { captureLogger } from "./testing/log.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

const FAST = { initialDelayMs: 20, maxDelayMs: 100, jitter: 0, stableMs: 0 };

async function setup(
  hubOptions: FakeHubOptions = {},
  nodeOptions: Partial<NodeOptions> = {},
  { start = true }: { start?: boolean } = {},
) {
  // One device, so a reconnecting node always gets the same identity back.
  const hub = await FakeHub.start({ devices: [fixtures.vm], ...hubOptions });
  const logs = captureLogger();
  const node = new Node({
    hubUrl: hub.nodeUrl,
    token: hub.nodeToken,
    logger: logs.logger,
    reconnect: FAST,
    minHeartbeatMs: 10,
    ...nodeOptions,
  });
  registerEcho(node);
  cleanups.push(async () => {
    await node.stop();
    await hub.stop();
  });
  if (start) {
    node.start();
    await node.whenReady(5000);
  }
  return { hub, node, logs, deviceId: fixtures.ids.vm as DeviceId };
}

/** Has the hub call a tool on `deviceId` (over the wire if a node is connected). */
async function callTool(
  hub: FakeHub,
  call: Partial<ScriptedToolCall> & Pick<ScriptedToolCall, "tool" | "args">,
  deviceId: DeviceId = fixtures.ids.vm as DeviceId,
): Promise<ToolOutcome> {
  let outcome: ToolOutcome | undefined;
  await hub.play(async function* (ctx) {
    outcome = await ctx.callTool({ deviceId, risk: "read", ...call });
    yield { delayMs: 0 };
  });
  if (!outcome) throw new Error("no outcome");
  return outcome;
}

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error("timed out waiting for a condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};

const toolResults = (hub: FakeHub) =>
  hub.received.filter((c) => c.method === "tool.result");

describe("handshake and auth", () => {
  test("hello, then auth with the token, then ready as the Hub's device", async () => {
    const { hub, node, deviceId } = await setup();
    expect(node.state).toBe("ready");
    expect(node.device).toMatchObject({
      deviceId,
      deviceName: fixtures.vm.name,
    });
    expect(hub.connectedDevices).toEqual([deviceId]);

    const methods = hub.received
      .filter((c) => c.role === "node")
      .map((c) => c.method);
    expect(methods.slice(0, 2)).toEqual(["node.hello", "node.auth"]);
    const hello = hub.received.find((c) => c.method === "node.hello");
    expect(hello?.params).toMatchObject({
      protocolVersion: 0,
      device: {
        os: process.platform === "win32" ? "windows" : process.platform,
        arch: expect.any(String),
        hostname: expect.any(String),
        username: expect.any(String),
        homeDir: expect.any(String),
        nodeVersion: expect.any(String),
      },
      tools: [], // echo is registered but not advertised
    });
  });

  test("the hello reports the local sandbox ceiling, so the Hub caps a run before it dispatches (SB-03b)", async () => {
    const { hub } = await setup(
      {},
      { policy: { ...DEFAULT_POLICY, maxSandboxMode: "sandboxed" } },
    );
    const hello = hub.received.find((c) => c.method === "node.hello");
    expect(hello?.params).toMatchObject({ maxSandboxMode: "sandboxed" });
  });

  test("the hello names terminal.secret only once a handler serves it, so the Hub never sends it to an older node (OB-92)", async () => {
    const { hub } = await setup();
    const plain = hub.received.find((c) => c.method === "node.hello");
    expect(plain?.params).not.toHaveProperty("features");

    const served = await setup({}, {}, { start: false });
    served.node.onHubRequest("terminal.secret", async () => ({
      ok: false,
      code: "unsupported",
      message: "test",
    }));
    served.node.start();
    await served.node.whenReady(5000);
    const hello = served.hub.received.find((c) => c.method === "node.hello");
    expect(hello?.params).toMatchObject({ features: ["terminal.secret"] });
  });

  test("advertises registered tools by name, skipping the ones this OS can't run", async () => {
    const linux: DeviceInfo = { ...fixtures.vmInfo };
    const darwin: DeviceInfo = { ...fixtures.vmInfo, os: "darwin" };
    for (const [info, expected] of [
      [linux, ["files_list"]],
      [darwin, ["files_list", "launchctl"]],
    ] as const) {
      const hub = await FakeHub.start({ devices: [fixtures.vm] });
      const node = new Node({
        hubUrl: hub.nodeUrl,
        token: hub.nodeToken,
        logger: captureLogger().logger,
        deviceInfo: () => info,
      });
      node.registerTool(sampleTools.filesList, () => ({
        status: "ok",
        output: "",
      }));
      node.registerTool(sampleTools.launchctl, () => ({
        status: "ok",
        output: "",
      }));
      node.registerTool(
        sampleTools.shell,
        () => ({ status: "ok", output: "" }),
        {
          advertise: false,
        },
      );
      node.start();
      await node.whenReady(5000);
      const hello = hub.received.find((c) => c.method === "node.hello");
      expect(hello?.params).toMatchObject({ tools: [...expected] });
      await node.stop();
      await hub.stop();
    }
  });

  test("a wrong token is a definitive rejection: it stops and does not retry", async () => {
    const { hub, node, logs } = await setup(
      { nodeToken: "the-right-token" },
      { token: "the-wrong-token-12345" },
      { start: false },
    );
    node.start();
    const exit = await node.finished;
    expect(exit.reason).toBe("fatal");
    if (exit.reason !== "fatal") throw new Error("unreachable");
    expect(exit.error.reason).toBe("auth_rejected");
    expect(exit.error.message).toContain("Not retrying");
    expect(node.state).toBe("failed");

    // Wait several reconnect intervals: a retrying node would have said hello again.
    await new Promise((r) => setTimeout(r, 300));
    expect(hub.received.filter((c) => c.method === "node.hello")).toHaveLength(
      1,
    );
    expect(hub.connectionCount("node")).toBe(0);

    // The token never shows up in logs or in the error.
    expect(logs.text()).not.toContain("the-wrong-token-12345");
    expect(exit.error.message).not.toContain("the-wrong-token-12345");
  });

  test("the token is not reachable from the node object", async () => {
    const { node } = await setup(
      {},
      { token: "super-secret-token-value" },
      { start: false },
    );
    const dump = `${JSON.stringify(node)} ${Bun.inspect(node, { depth: 10 })}`;
    expect(dump).not.toContain("super-secret-token-value");
  });

  test("the token is never logged over a whole session", async () => {
    const { hub, node, logs } = await setup();
    await callTool(hub, { tool: "echo", args: { text: "x" } });
    hub.disconnectNodes();
    await until(
      () => hub.received.filter((c) => c.method === "node.hello").length >= 2,
    );
    await node.stop();
    expect(logs.text()).not.toContain(hub.nodeToken);
  });
});

describe("tool calls", () => {
  test("a full round trip over the wire", async () => {
    const { hub, node } = await setup();
    const outcome = await callTool(hub, {
      tool: "echo",
      args: { text: "hello node" },
    });
    expect(outcome).toMatchObject({
      via: "node",
      status: "ok",
      output: "hello node",
      truncated: false,
    });
    // The result was acknowledged and forgotten.
    await until(() => node.unackedResults === 0);
    expect(node.runningCalls).toBe(0);
  });

  test("streams progress with increasing chunk numbers, before the result", async () => {
    const { hub } = await setup();
    const outcome = await callTool(hub, {
      tool: "echo",
      args: { text: "line\n", repeat: 5 },
    });
    expect(outcome.status).toBe("ok");
    const progress = hub.received
      .filter((c) => c.method === "tool.progress")
      .map(
        (c) =>
          c.params as {
            callId: string;
            chunk: number;
            stream: string;
            data: string;
          },
      );
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.map((p) => p.chunk)).toEqual(progress.map((_, i) => i));
    expect(new Set(progress.map((p) => p.callId)).size).toBe(1);
    expect(progress.every((p) => p.stream === "stdout")).toBe(true);
    expect(progress.map((p) => p.data).join("")).toBe("line\n".repeat(5));
    // Progress arrived before the result.
    const order = hub.received.map((c) => c.method);
    expect(order.lastIndexOf("tool.progress")).toBeLessThan(
      order.indexOf("tool.result"),
    );
  });

  test("a tool the node doesn't have is UnknownTool", async () => {
    const { hub } = await setup();
    const outcome = await callTool(hub, { tool: "no_such_tool", args: {} });
    expect(outcome.status).toBe("error");
    expect(outcome.error?.code).toBe("UnknownTool");
  });

  test("invalid arguments are InvalidParams and the handler never runs", async () => {
    const { hub, node } = await setup({}, {}, { start: false });
    let ran = false;
    node.registerTool(sampleTools.filesList, () => {
      ran = true;
      return { status: "ok", output: "" };
    });
    node.start();
    await node.whenReady(5000);
    const outcome = await callTool(hub, {
      tool: "files_list",
      args: { path: 42 },
    });
    expect(outcome.status).toBe("error");
    expect(outcome.error?.code).toBe("InvalidParams");
    expect(ran).toBe(false);
  });

  test("a call's confinement reaches the handler, so files_* and sandbox can honour it (SB-03)", async () => {
    const { hub, node } = await setup({}, {}, { start: false });
    const seen: unknown[] = [];
    node.registerTool(sampleTools.filesList, (_args, ctx) => {
      seen.push(ctx.sandbox);
      return { status: "ok", output: "" };
    });
    node.start();
    await node.whenReady(5000);
    const sandbox = {
      bot: fixtures.ids.boss,
      roots: [{ path: "/srv/projects", ro: true }],
    };
    await callTool(hub, { tool: "files_list", args: { path: "~" }, sandbox });
    await callTool(hub, { tool: "files_list", args: { path: "~" } });
    expect(seen).toEqual([sandbox, undefined]);
  });

  test("the bot the Hub named reaches the handler, so per-bot state stays apart (N-10)", async () => {
    const { hub, node } = await setup({}, {}, { start: false });
    const seen: unknown[] = [];
    node.registerTool(sampleTools.filesList, (_args, ctx) => {
      seen.push(ctx.bot);
      return { status: "ok", output: "" };
    });
    node.start();
    await node.whenReady(5000);
    await callTool(hub, {
      tool: "files_list",
      args: { path: "~" },
      bot: fixtures.ids.boss,
    });
    await callTool(hub, { tool: "files_list", args: { path: "~" } });
    expect(seen).toEqual([fixtures.ids.boss, undefined]);
  });

  test("a reused callId is a Conflict and doesn't run twice", async () => {
    const { hub, node } = await setup({}, {}, { start: false });
    let runs = 0;
    node.registerTool(sampleTools.filesList, () => {
      runs++;
      return { status: "ok", output: "once" };
    });
    node.start();
    await node.whenReady(5000);
    const callId: ToolCallId = ToolCallIdSchema.parse("call_replay000001");
    const first = await callTool(hub, {
      tool: "files_list",
      args: { path: "~" },
      callId,
    });
    expect(first.status).toBe("ok");
    const second = await callTool(hub, {
      tool: "files_list",
      args: { path: "~" },
      callId,
    });
    expect(second.status).toBe("error");
    expect(second.error?.code).toBe("Conflict");
    expect(runs).toBe(1);
  });

  test("a call that expired before it arrived is refused", async () => {
    // The hub's clock runs 20 minutes behind: it issues calls that are already stale.
    const { hub, node } = await setup(
      { now: () => Date.now() - 20 * 60_000 },
      {},
      { start: false },
    );
    let ran = false;
    node.registerTool(sampleTools.filesList, () => {
      ran = true;
      return { status: "ok", output: "" };
    });
    node.start();
    await node.whenReady(5000);
    const outcome = await callTool(hub, {
      tool: "files_list",
      args: { path: "~" },
    });
    expect(outcome.status).toBe("error");
    expect(outcome.error?.code).toBe("InvalidRequest");
    expect(outcome.error?.message).toContain("expired");
    expect(ran).toBe(false);
  });

  test("when the hub gives up on a call (timeout), the node stops it and reports it", async () => {
    const { hub, node } = await setup();
    const outcome = await callTool(hub, {
      tool: "echo",
      args: { text: "slow", delayMs: 10_000 },
      timeoutMs: 150,
    });
    expect(outcome.status).toBe("timeout");
    // The node's own result still arrives (the hub drops it as late) and the call is gone.
    await until(() => toolResults(hub).length === 1);
    expect(toolResults(hub)[0]?.params).toMatchObject({ status: "timeout" });
    await until(() => node.runningCalls === 0 && node.unackedResults === 0);
  });
});

describe("heartbeat", () => {
  test("pings the hub when idle", async () => {
    const { hub } = await setup({ heartbeatMs: 100 });
    hub.clearReceived();
    // The deadline is for a 100 ms heartbeat, but it is not the subject of the test: under a
    // loaded machine (the whole suite runs its files in parallel) a timer callback can be
    // delayed by seconds, and 2 s made this fail for reasons that had nothing to do with the
    // node. Bounded, just not tight.
    const deadline = 10_000;
    const ping = await hub.waitForCall("ping", {
      role: "node",
      timeoutMs: deadline,
    });
    expect(ping.params).toMatchObject({ t: expect.any(Number) });
    // And keeps doing it.
    const first = ping.n;
    await hub.waitForCall("ping", {
      role: "node",
      where: (c) => c.n > first,
      timeoutMs: deadline,
    });
    // bun's default 5 s per-test timeout is tighter than the two deadlines above, and it
    // was the one that fired on a loaded CI runner.
  }, 25_000);

  test("stays connected through hub pings (it answers them)", async () => {
    const { hub, node } = await setup({ heartbeatMs: 50 });
    await new Promise((r) => setTimeout(r, 400));
    expect(node.state).toBe("ready");
    expect(hub.connectionCount("node")).toBe(1);
  });
});

describe("reconnect", () => {
  test("reconnects after the hub drops it, and works again", async () => {
    const { hub, node } = await setup();
    const events: string[] = [];
    node.on("disconnected", () => events.push("disconnected"));
    node.on("reconnecting", () => events.push("reconnecting"));
    node.on("ready", () => events.push("ready"));

    expect(hub.disconnectNodes()).toBe(1);
    await until(() => events.includes("ready"));
    expect(events).toEqual(["disconnected", "reconnecting", "ready"]);
    expect(node.state).toBe("ready");
    expect(hub.received.filter((c) => c.method === "node.hello")).toHaveLength(
      2,
    );

    const outcome = await callTool(hub, {
      tool: "echo",
      args: { text: "again" },
    });
    expect(outcome).toMatchObject({
      via: "node",
      status: "ok",
      output: "again",
    });
  });

  test("reconnects after an abrupt drop too", async () => {
    const { hub, node } = await setup();
    hub.disconnectNodes({ abrupt: true });
    await until(
      () => hub.received.filter((c) => c.method === "node.hello").length === 2,
    );
    await node.whenReady(3000);
    expect(node.state).toBe("ready");
  });

  test("a result that couldn't be delivered is resent after re-auth, then forgotten", async () => {
    // Long enough backoff that the result is finished while the node is offline.
    const { hub, node } = await setup(
      {},
      { reconnect: { ...FAST, initialDelayMs: 400 } },
      {
        start: false,
      },
    );
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    node.registerTool(sampleTools.filesList, async () => {
      await gate;
      return { status: "ok", output: "finished while offline" };
    });
    node.start();
    await node.whenReady(5000);

    const callId = ToolCallIdSchema.parse("call_resend000001");
    const outcomePromise = callTool(hub, {
      tool: "files_list",
      args: { path: "~" },
      callId,
    });
    await until(() => node.runningCalls === 1);

    hub.disconnectNodes();
    await until(() => node.state === "backoff");
    // The hub closed the call when the node dropped...
    expect((await outcomePromise).error?.code).toBe("node_disconnected");
    // ...but the handler is still running, and now finishes with no link.
    release();
    await until(() => node.runningCalls === 0);
    expect(node.unackedResults).toBe(1);
    expect(toolResults(hub)).toHaveLength(0);

    // After re-auth the result is sent again, on the new connection, and acknowledged.
    await until(() => toolResults(hub).length === 1, 5000);
    const resent = toolResults(hub)[0];
    expect(resent?.params).toMatchObject({
      callId,
      status: "ok",
      output: "finished while offline",
    });
    const hello2 = hub.received.filter((c) => c.method === "node.hello")[1];
    expect(resent?.connectionId).toBe(hello2?.connectionId);
    await until(() => node.unackedResults === 0);
  });

  test("stop() ends it: no more connection attempts", async () => {
    const { hub, node } = await setup();
    await node.stop();
    expect(node.state).toBe("stopped");
    expect(await node.finished).toEqual({ reason: "stopped" });
    await new Promise((r) => setTimeout(r, 200));
    expect(hub.connectionCount("node")).toBe(0);
    expect(hub.received.filter((c) => c.method === "node.hello")).toHaveLength(
      1,
    );
  });

  test("late ws.onopen / handshake completion after stop() stays stopping/stopped with no ready event or leaked timers", async () => {
    let releaseCollect: (() => void) | undefined;
    const collectStarted = new Promise<void>((resolve) => {
      releaseCollect = resolve;
    });
    let allowCollectFinish: (() => void) | undefined;
    const collectGate = new Promise<void>((resolve) => {
      allowCollectFinish = resolve;
    });
    const { hub, node } = await setup(
      {},
      {
        deviceInfo: async () => {
          releaseCollect?.();
          await collectGate;
          return {
            os: "linux",
            arch: "x64",
            hostname: "test-host",
            username: "tester",
            homeDir: "/tmp",
            shells: [],
            tools: [],
            nodeVersion: "1.0.0",
          };
        },
      },
      { start: false },
    );

    const states: string[] = [];
    let readyCount = 0;
    node.on("state", (s) => states.push(s));
    node.on("ready", () => {
      readyCount++;
    });

    node.start();
    await collectStarted;
    const stopPromise = node.stop();
    // Release handshake after stop() has transitioned the node to stopping.
    allowCollectFinish?.();
    await stopPromise;

    expect(node.state).toBe("stopped");
    expect(readyCount).toBe(0);
    expect(states).not.toContain("ready");
    // Once stopping started, state must never transition back to handshaking or ready.
    const stoppingIdx = states.indexOf("stopping");
    expect(stoppingIdx).toBeGreaterThanOrEqual(0);
    expect(states.slice(stoppingIdx)).toEqual(["stopping", "stopped"]);
    await new Promise((r) => setTimeout(r, 80));
    expect(hub.received.filter((c) => c.method === "ping")).toHaveLength(0);
  });

  test("backward wall-clock jump does not break heartbeat pings or reconnect stability window", async () => {
    let wallClock = Date.now();
    let monoClock = 1_000;
    const { hub, node } = await setup(
      { heartbeatMs: 40 },
      {
        minHeartbeatMs: 20,
        now: () => wallClock,
        monotonicNow: () => monoClock,
        reconnect: {
          initialDelayMs: 10,
          maxDelayMs: 100,
          jitter: 0,
          stableMs: 50,
        },
      },
    );

    // Wall clock jumps backward by 1 hour while monotonic clock moves forward past heartbeatMs.
    wallClock -= 3_600_000;
    monoClock += 100;
    await until(() => hub.received.some((c) => c.method === "ping"), 2000);
    const ping = hub.received.find((c) => c.method === "ping");
    expect(ping).toBeDefined();
    // Wire ping timestamp still uses wall-clock `now()`.
    expect((ping?.params as { t?: number })?.t).toBe(wallClock);

    // Verify reconnect stability uses monotonic clock even after backward wall-clock jump.
    const delays: number[] = [];
    node.on("reconnecting", (info) => delays.push(info.delayMs));
    hub.disconnectNodes();
    await until(() => delays.length >= 1, 2000);
    // Because monoClock - authedAt >= stableMs (100 >= 50), backoff reset to initialDelayMs (10).
    expect(delays[0]).toBe(10);
  });
});

describe("tool images as attachments (U-23)", () => {
  /** A tool that "wrote" an image file, for the node to pick up and upload. */
  async function setupImageTool(size: number) {
    const dir = mkdtempSync(join(tmpdir(), "boky-img-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "shot.png");
    // The node checks the media type and size, never the pixels, so any bytes do.
    writeFileSync(file, Buffer.alloc(size, 7));
    const { hub, node } = await setup({}, {}, { start: false });
    node.registerTool(
      defineTool({
        name: "shot",
        description: "returns an image file",
        params: z.object({}),
        targetable: true,
        risk: "read",
      }),
      async () => ({
        status: "ok",
        output: "saved the screenshot",
        images: [{ path: file, mediaType: "image/png", name: "shot.png" }],
      }),
      { advertise: false },
    );
    node.start();
    await node.whenReady(5000);
    return { hub, file };
  }

  const attachmentsOf = (params: unknown): unknown =>
    (params as { attachments?: unknown }).attachments;

  test("a tool's image is uploaded and referenced by id in the result", async () => {
    const size = 16;
    const { hub } = await setupImageTool(size);
    await callTool(hub, { tool: "shot", args: {} });

    const puts = hub.received.filter((c) => c.method === "attachment.put");
    expect(puts).toHaveLength(1);
    expect(puts[0]?.params).toMatchObject({
      chunk: 0,
      last: true,
      mediaType: "image/png",
      size,
      name: "shot.png",
      data: Buffer.alloc(size, 7).toString("base64"),
    });
    expect(attachmentsOf(toolResults(hub).at(-1)?.params)).toEqual([
      {
        id: expect.stringMatching(/^att_/),
        mediaType: "image/png",
        size,
        name: "shot.png",
      },
    ]);
  });

  test("an image over the cap is never uploaded, and the result carries none", async () => {
    const { hub } = await setupImageTool(LIMITS.attachmentBytes + 1);
    await callTool(hub, { tool: "shot", args: {} });
    expect(
      hub.received.filter((c) => c.method === "attachment.put"),
    ).toHaveLength(0);
    expect(attachmentsOf(toolResults(hub).at(-1)?.params)).toBeUndefined();
  });
});

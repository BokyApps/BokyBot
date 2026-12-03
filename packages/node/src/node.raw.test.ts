/**
 * The node against a hand-driven Hub (`RawHub`): the node-side call rules, cancel and
 * timeout, output limits, ack/resend behaviour and the connection lifecycle's edge cases.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ErrorCode, LIMITS, type ToolResultParams } from "@bokybot/protocol";
import { fixtures, tools as sampleTools } from "@bokybot/protocol/testing";
import { echoHandler, echoTool } from "./echo.ts";
import { Node, type NodeOptions } from "./node.ts";
import { holdBackLength } from "./redact.ts";
import { captureLogger } from "./testing/log.ts";
import {
  RAW_DEVICE,
  RAW_TOKEN,
  type RawConn,
  RawHub,
  type RawHubOptions,
} from "./testing/raw-hub.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

const FAST = { initialDelayMs: 20, maxDelayMs: 100, jitter: 0, stableMs: 0 };

interface SetupOptions {
  hub?: RawHubOptions;
  node?: Partial<NodeOptions>;
  /** Registers more tools, before the node starts. */
  register?: (node: Node) => void;
  /** False to leave the node unstarted. */
  start?: boolean;
}

async function setup({
  hub: hubOptions,
  node: nodeOptions,
  register,
  start = true,
}: SetupOptions = {}) {
  const hub = RawHub.start(hubOptions);
  const logs = captureLogger();
  const node = new Node({
    hubUrl: hub.url,
    token: RAW_TOKEN,
    logger: logs.logger,
    reconnect: FAST,
    minHeartbeatMs: 10,
    // A fixed report, not the host's: real detection runs `--version` on whatever this machine
    // has installed on every handshake (`playwright --version` alone can take over a second),
    // which made the backoff tests depend on the machine (AGENTS.md §5).
    deviceInfo: () => fixtures.vmInfo,
    ...nodeOptions,
  });
  /** The call ids whose `echo` handler actually ran. */
  const runs: string[] = [];
  node.registerTool(
    echoTool,
    (args, ctx) => {
      runs.push(ctx.callId);
      return echoHandler(args, ctx);
    },
    { advertise: false },
  );
  register?.(node);
  cleanups.push(async () => {
    await node.stop();
    await hub.stop();
  });
  let conn: RawConn | undefined;
  if (start) {
    node.start();
    await node.whenReady(5000);
    conn = await hub.waitForAuthed(0);
  }
  return { hub, node, logs, runs, conn: conn as RawConn };
}

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error("timed out waiting for a condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The error a reply carried, or fails the test. */
async function errorOf(reply: ReturnType<RawConn["call"]>) {
  const r = await reply;
  if (r.ok)
    throw new Error(`expected an error, got ${JSON.stringify(r.result)}`);
  return r.error;
}

async function accepted(reply: ReturnType<RawConn["call"]>) {
  const r = await reply;
  if (!r.ok) throw new Error(`expected accepted, got error ${r.error.code}`);
  expect(r.result).toEqual({ accepted: true });
}

const resultFor = (conn: RawConn, callId: string) =>
  conn
    .waitFor("tool.result", (p: ToolResultParams) => p.callId === callId)
    .then((f) => f.params as ToolResultParams);

describe("node-side rules for tool.call", () => {
  test("a call for another device is refused (WrongDevice) and never runs", async () => {
    const { conn, node, runs } = await setup();
    const err = await errorOf(
      conn.call({ deviceId: "dev_someoneelse1" as never }),
    );
    expect(err.code).toBe(ErrorCode.WrongDevice);
    await sleep(100);
    expect(runs).toEqual([]);
    expect(node.runningCalls).toBe(0);
    expect(conn.results).toEqual([]);
    // Its own id still works.
    await accepted(conn.call({ deviceId: RAW_DEVICE }));
  });

  test("an expired call is refused, with 5 minutes of clock skew allowed", async () => {
    const { conn, runs } = await setup();
    const now = Date.now();
    const err = await errorOf(conn.call({ expiresAt: now - 10 * 60_000 }));
    expect(err.code).toBe(ErrorCode.InvalidRequest);
    expect(err.message).toContain("expired");
    expect(runs).toEqual([]);

    // Expired 4 minutes ago: inside the tolerance, so it runs.
    const call = conn.callParams({ expiresAt: now - 4 * 60_000 });
    await accepted(conn.request("tool.call", call));
    await resultFor(conn, call.callId);
    expect(runs).toEqual([call.callId]);
  });

  test("a reused callId is a Conflict, whether the first call is running or finished", async () => {
    const { conn, runs } = await setup();
    const slow = conn.callParams({ args: { text: "x", delayMs: 5000 } });
    await accepted(conn.request("tool.call", slow));
    expect((await errorOf(conn.request("tool.call", slow))).code).toBe(
      ErrorCode.Conflict,
    );
    await conn.cancel(slow.callId);
    await resultFor(conn, slow.callId);
    // Finished (cancelled) now, and still not allowed to run again.
    expect((await errorOf(conn.request("tool.call", slow))).code).toBe(
      ErrorCode.Conflict,
    );
    expect(runs).toEqual([slow.callId]);
  });

  test("a replayed call is refused even after a reconnect", async () => {
    const { hub, conn, node, runs } = await setup();
    const call = conn.callParams();
    await accepted(conn.request("tool.call", call));
    await resultFor(conn, call.callId);
    conn.close();
    const second = await hub.waitForAuthed(1);
    await node.whenReady();
    expect((await errorOf(second.request("tool.call", call))).code).toBe(
      ErrorCode.Conflict,
    );
    expect(runs).toEqual([call.callId]);
  });

  test("an unknown tool is UnknownTool", async () => {
    const { conn, runs } = await setup();
    const err = await errorOf(conn.call({ tool: "no_such_tool", args: {} }));
    expect(err.code).toBe(ErrorCode.UnknownTool);
    expect(runs).toEqual([]);
  });

  test("a tool the OS can't run is UnknownTool, even though it is registered", async () => {
    const { conn } = await setup({
      node: { deviceInfo: () => ({ ...fixtures.vmInfo, os: "linux" }) },
      register: (node) =>
        node.registerTool(sampleTools.launchctl, () => ({
          status: "ok",
          output: "",
        })),
    });
    const err = await errorOf(
      conn.call({ tool: "launchctl", args: { args: [] } }),
    );
    expect(err.code).toBe(ErrorCode.UnknownTool);
  });

  test("invalid arguments are InvalidParams, and the error never echoes values", async () => {
    const { conn, runs } = await setup();
    const err = await errorOf(
      conn.call({ args: { text: "fine", repeat: "SECRET-VALUE-XYZ" } }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(JSON.stringify(err)).not.toContain("SECRET-VALUE-XYZ");
    expect(err.data).toEqual([expect.objectContaining({ path: "repeat" })]);

    const missing = await errorOf(conn.call({ args: {} }));
    expect(missing.code).toBe(ErrorCode.InvalidParams);
    expect(runs).toEqual([]);
  });

  test("the handler gets the validated args and a context", async () => {
    let seen: unknown;
    const { conn } = await setup({
      register: (node) =>
        node.registerTool(sampleTools.filesList, (args, ctx) => {
          seen = {
            path: args.path,
            callId: ctx.callId,
            deviceId: ctx.deviceId,
            risk: ctx.risk,
            aborted: ctx.signal.aborted,
          };
          return { status: "ok", output: args.path };
        }),
    });
    const call = conn.callParams({
      tool: "files_list",
      args: { path: "/tmp", unknown: "stripped" },
      risk: "write",
    });
    await accepted(conn.request("tool.call", call));
    const result = await resultFor(conn, call.callId);
    expect(result).toMatchObject({
      status: "ok",
      output: "/tmp",
      truncated: false,
    });
    expect(seen).toEqual({
      path: "/tmp",
      callId: call.callId,
      deviceId: RAW_DEVICE,
      risk: "write",
      aborted: false,
    });
  });

  test("replies `accepted` before any progress or result", async () => {
    const { conn } = await setup();
    const call = conn.callParams({ args: { text: "p", repeat: 3 } });
    await accepted(conn.request("tool.call", call));
    await resultFor(conn, call.callId);
    const order = conn.timeline.filter((e) => !e.startsWith("frame:node."));
    expect(order[0]).toBe("reply:tool.call");
    expect(order.at(-1)).toBe("frame:tool.result");
  });

  test("bounds concurrent calls", async () => {
    const { conn } = await setup({
      node: { calls: { maxConcurrentCalls: 2 } },
    });
    const a = conn.callParams({ args: { text: "x", delayMs: 5000 } });
    const b = conn.callParams({ args: { text: "x", delayMs: 5000 } });
    await accepted(conn.request("tool.call", a));
    await accepted(conn.request("tool.call", b));
    const err = await errorOf(
      conn.call({ args: { text: "x", delayMs: 5000 } }),
    );
    expect(err.code).toBe(ErrorCode.RateLimited);
    // Freeing a slot lets a new call in.
    await conn.cancel(a.callId);
    await resultFor(conn, a.callId);
    await accepted(conn.call());
  });

  test("a tool.call before authentication is refused", async () => {
    const hub = RawHub.start({ silentHello: true });
    const node = new Node({
      hubUrl: hub.url,
      token: RAW_TOKEN,
      logger: captureLogger().logger,
      reconnect: FAST,
      handshakeTimeoutMs: 400,
    });
    cleanups.push(async () => {
      await node.stop();
      await hub.stop();
    });
    node.start();
    await until(() => hub.conns.length > 0);
    const conn = hub.conns[0] as RawConn;
    const err = await errorOf(conn.request("tool.call", conn.callParams()));
    expect(err.code).toBe(ErrorCode.Unauthenticated);
  });

  test("answers Hub pings", async () => {
    const { conn } = await setup();
    expect(await conn.request("ping", { t: 123 })).toEqual({
      ok: true,
      result: { t: 123 },
    });
    const bare = await conn.request("ping", {});
    expect(bare.ok && typeof (bare.result as { t: unknown }).t).toBe("number");
  });

  test("never replies to notifications or garbage, and survives them", async () => {
    const { conn, node } = await setup();
    conn.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "tool.cancel",
        params: { callId: "call_notify0001" },
      }),
    );
    conn.send(JSON.stringify({ jsonrpc: "2.0", method: "no.such.method" }));
    conn.send("this is not json");
    conn.send(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
    expect(await conn.request("ping", {})).toMatchObject({ ok: true });
    expect(conn.stray).toEqual([]);
    expect(node.state).toBe("ready");
  });

  test("drops a Hub that keeps sending invalid frames", async () => {
    const { hub, conn } = await setup({ node: { maxInvalidFrames: 3 } });
    for (let i = 0; i < 3; i++) conn.send("garbage");
    await until(() => hub.conns.length >= 2);
    expect(conn.closeInfo?.code).toBe(4000);
  });
});

describe("handlers", () => {
  test("a handler that throws gives a generic error with no details", async () => {
    const { conn, logs } = await setup({
      register: (node) =>
        node.registerTool(sampleTools.filesList, () => {
          throw new Error("secret detail: /etc/shadow");
        }),
    });
    const call = conn.callParams({ tool: "files_list", args: { path: "~" } });
    await accepted(conn.request("tool.call", call));
    const result = await resultFor(conn, call.callId);
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("handler_error");
    expect(JSON.stringify(result)).not.toContain("shadow");
    expect(logs.text()).not.toContain("shadow");
  });

  test("a handler returning garbage is an error result", async () => {
    const { conn } = await setup({
      register: (node) =>
        node.registerTool(sampleTools.filesList, (() => ({
          nope: true,
        })) as never),
    });
    const call = conn.callParams({ tool: "files_list", args: { path: "~" } });
    await accepted(conn.request("tool.call", call));
    expect((await resultFor(conn, call.callId)).error?.code).toBe(
      "invalid_tool_output",
    );
  });

  test("exitCode and error from the handler are passed on", async () => {
    const { conn } = await setup({
      register: (node) =>
        node.registerTool(sampleTools.shell, () => ({
          status: "error",
          output: "boom",
          exitCode: 2,
          error: { code: "exit_nonzero", message: "exited with 2" },
        })),
    });
    const call = conn.callParams({ tool: "shell", args: { command: "false" } });
    await accepted(conn.request("tool.call", call));
    expect(await resultFor(conn, call.callId)).toMatchObject({
      status: "error",
      output: "boom",
      exitCode: 2,
      error: { code: "exit_nonzero", message: "exited with 2" },
    });
  });

  test("tools can only be registered before start, and only once", async () => {
    const { node } = await setup({ start: false });
    expect(() => node.registerTool(echoTool, echoHandler)).toThrow(
      "already registered",
    );
    node.start();
    expect(() =>
      node.registerTool(sampleTools.filesList, () => ({
        status: "ok",
        output: "",
      })),
    ).toThrow("before start");
  });
});

describe("cancel and timeout", () => {
  test("cancel stops the call, still sends a cancelled result, and is idempotent", async () => {
    const { conn, node } = await setup();
    const call = conn.callParams({ args: { text: "x", delayMs: 10_000 } });
    await accepted(conn.request("tool.call", call));
    expect(node.runningCalls).toBe(1);

    expect(await conn.cancel(call.callId, "user")).toEqual({
      ok: true,
      result: { running: true },
    });
    expect(await resultFor(conn, call.callId)).toMatchObject({
      status: "cancelled",
      error: { code: "cancelled" },
    });
    // Idempotent: nothing left to stop, and unknown ids are fine too.
    expect(await conn.cancel(call.callId)).toEqual({
      ok: true,
      result: { running: false },
    });
    expect(await conn.cancel("call_neverexisted1")).toEqual({
      ok: true,
      result: { running: false },
    });
    expect(conn.results.filter((r) => r.callId === call.callId)).toHaveLength(
      1,
    );
    expect(node.runningCalls).toBe(0);
  });

  test("a second cancel while it winds down is still `running`, and still one result", async () => {
    const { conn } = await setup({
      register: (node) =>
        node.registerTool(sampleTools.shell, async (_args, ctx) => {
          await new Promise<void>((r) =>
            ctx.signal.addEventListener("abort", () => r()),
          );
          await sleep(100); // slow to stop
          return { status: "ok", output: "stopped" };
        }),
    });
    const call = conn.callParams({ tool: "shell", args: { command: "x" } });
    await accepted(conn.request("tool.call", call));
    expect(await conn.cancel(call.callId, "user")).toMatchObject({
      result: { running: true },
    });
    expect(await conn.cancel(call.callId, "run_cancelled")).toMatchObject({
      result: { running: true },
    });
    await resultFor(conn, call.callId);
    await sleep(100);
    expect(conn.results.filter((r) => r.callId === call.callId)).toHaveLength(
      1,
    );
  });

  test("timeoutMs is enforced with a timeout result", async () => {
    const { conn } = await setup();
    const call = conn.callParams({
      args: { text: "x", delayMs: 10_000 },
      timeoutMs: 100,
    });
    const started = Date.now();
    await accepted(conn.request("tool.call", call));
    const result = await resultFor(conn, call.callId);
    expect(result.status).toBe("timeout");
    expect(result.error?.code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.durationMs).toBeGreaterThanOrEqual(90);
  });

  test("a cancel with reason `timeout` is reported as a timeout", async () => {
    const { conn } = await setup();
    const call = conn.callParams({ args: { text: "x", delayMs: 10_000 } });
    await accepted(conn.request("tool.call", call));
    await conn.cancel(call.callId, "timeout");
    expect((await resultFor(conn, call.callId)).status).toBe("timeout");
  });

  test("output produced before the abort is kept, whatever status the handler returns", async () => {
    const { conn } = await setup({
      register: (node) =>
        node.registerTool(sampleTools.shell, async (_args, ctx) => {
          await new Promise<void>((r) =>
            ctx.signal.addEventListener("abort", () => r()),
          );
          return { status: "ok", output: "partial output", exitCode: 137 };
        }),
    });
    const call = conn.callParams({ tool: "shell", args: { command: "x" } });
    await accepted(conn.request("tool.call", call));
    await conn.cancel(call.callId);
    expect(await resultFor(conn, call.callId)).toMatchObject({
      status: "cancelled",
      output: "partial output",
      exitCode: 137,
    });
  });

  test("a handler that ignores the abort doesn't hold the result hostage", async () => {
    const { conn, node } = await setup({
      node: { calls: { abortGraceMs: 50 } },
      register: (n) =>
        n.registerTool(sampleTools.shell, () => new Promise(() => {})),
    });
    const call = conn.callParams({ tool: "shell", args: { command: "sleep" } });
    await accepted(conn.request("tool.call", call));
    await conn.cancel(call.callId);
    expect(await resultFor(conn, call.callId)).toMatchObject({
      status: "cancelled",
      output: "",
    });
    expect(node.runningCalls).toBe(0);
  });
});

describe("output and progress limits", () => {
  const bigOutput = (output: string, extra: Record<string, unknown> = {}) =>
    ({
      register: (node: Node) =>
        node.registerTool(sampleTools.shell, () => ({
          status: "ok",
          output,
          ...extra,
        })),
    }) satisfies SetupOptions;

  const runShell = async (conn: RawConn) => {
    const call = conn.callParams({ tool: "shell", args: { command: "x" } });
    await accepted(conn.request("tool.call", call));
    return resultFor(conn, call.callId);
  };

  test("output over the protocol limit is cut, with truncated: true", async () => {
    const { conn } = await setup(
      bigOutput("a".repeat(LIMITS.toolOutput + 5000)),
    );
    const result = await runShell(conn);
    expect(result.output).toHaveLength(LIMITS.toolOutput);
    expect(result.truncated).toBe(true);
  });

  test("output exactly at the limit is not marked truncated", async () => {
    const { conn } = await setup(bigOutput("a".repeat(LIMITS.toolOutput)));
    const result = await runShell(conn);
    expect(result.output).toHaveLength(LIMITS.toolOutput);
    expect(result.truncated).toBe(false);
  });

  test("the cut never splits a surrogate pair", async () => {
    // One char, then emoji (2 UTF-16 units each): the limit falls inside a pair.
    const { conn } = await setup(bigOutput(`a${"😀".repeat(100_000)}`));
    const result = await runShell(conn);
    expect(result.output.isWellFormed()).toBe(true);
    expect(result.output.length).toBe(LIMITS.toolOutput - 1);
    expect(result.truncated).toBe(true);
  });

  test("a handler's own truncated flag is passed on", async () => {
    const { conn } = await setup(bigOutput("short", { truncated: true }));
    expect(await runShell(conn)).toMatchObject({
      output: "short",
      truncated: true,
    });
  });

  test("progress is chunked to the limit, and chunk numbers increase from 0", async () => {
    const { conn } = await setup({
      register: (node) =>
        node.registerTool(sampleTools.shell, (_a, ctx) => {
          ctx.progress("stdout", "o".repeat(40_000));
          ctx.progress("stderr", "e");
          ctx.progress("status", "s");
          return { status: "ok", output: "" };
        }),
    });
    const call = conn.callParams({ tool: "shell", args: { command: "x" } });
    await accepted(conn.request("tool.call", call));
    await resultFor(conn, call.callId);
    const progress = conn.progress;
    expect(progress.map((p) => p.chunk)).toEqual(progress.map((_, i) => i));
    expect(progress.every((p) => p.data.length <= LIMITS.progressChunk)).toBe(
      true,
    );
    // The longest spelling of the token minus one is held back until the next write,
    // in case a spelling of the token straddles two chunks (redact.ts); they still go
    // out before stderr, so the order is the order the tool wrote in.
    const hold = holdBackLength([RAW_TOKEN]);
    expect(progress.map((p) => [p.stream, p.data.length])).toEqual([
      ["stdout", 16_000],
      ["stdout", 16_000],
      ["stdout", 8000 - hold],
      ["stdout", hold],
      ["stderr", 1],
      ["status", 1],
    ]);
  });

  test("the held-back tail of one stream never lets a later write on another stream overtake it", async () => {
    const { conn } = await setup({
      register: (node) =>
        node.registerTool(sampleTools.shell, (_a, ctx) => {
          ctx.progress("stdout", "o".repeat(100));
          ctx.progress("stderr", "e".repeat(100));
          return { status: "ok", output: "" };
        }),
    });
    const call = conn.callParams({ tool: "shell", args: { command: "x" } });
    await accepted(conn.request("tool.call", call));
    await resultFor(conn, call.callId);
    const order = conn.progress.map((p) => p.data).join("");
    expect(order).toBe(`${"o".repeat(100)}${"e".repeat(100)}`);
  });

  test("progress stops at 8 MiB per call and the result says truncated", async () => {
    const { conn } = await setup({
      register: (node) =>
        node.registerTool(sampleTools.shell, async (_a, ctx) => {
          for (let i = 0; i < 10; i++) {
            ctx.progress("stdout", "x".repeat(1_000_000));
            await sleep(5); // let the socket drain, so nothing is dropped as backpressure
          }
          return { status: "ok", output: "done" };
        }),
    });
    const call = conn.callParams({ tool: "shell", args: { command: "x" } });
    await accepted(conn.request("tool.call", call));
    const result = await resultFor(conn, call.callId);
    const sent = conn.progress.reduce((n, p) => n + p.data.length, 0);
    expect(sent).toBeLessThanOrEqual(LIMITS.progressBytesPerCall);
    expect(sent).toBeGreaterThan(
      LIMITS.progressBytesPerCall - LIMITS.progressChunk,
    );
    expect(conn.progress.map((p) => p.chunk)).toEqual(
      conn.progress.map((_, i) => i),
    );
    expect(result).toMatchObject({
      status: "ok",
      output: "done",
      truncated: true,
    });
  });

  test("many tiny writes are coalesced into few frames", async () => {
    const { conn } = await setup({
      register: (node) =>
        node.registerTool(sampleTools.shell, (_a, ctx) => {
          for (let i = 0; i < 1000; i++) ctx.progress("stdout", "line\n");
          return { status: "ok", output: "" };
        }),
    });
    const call = conn.callParams({ tool: "shell", args: { command: "x" } });
    await accepted(conn.request("tool.call", call));
    await resultFor(conn, call.callId);
    expect(conn.progress.length).toBeLessThanOrEqual(2);
    expect(conn.progress.map((p) => p.data).join("")).toBe(
      "line\n".repeat(1000),
    );
  });
});

describe("results are acknowledged, resent, and forgotten", () => {
  test("an unacknowledged result is resent after a reconnect, then dropped once acked", async () => {
    const { hub, conn, node } = await setup({ hub: { ackResults: false } });
    const call = conn.callParams({ args: { text: "keep me" } });
    await accepted(conn.request("tool.call", call));
    await resultFor(conn, call.callId);
    expect(node.unackedResults).toBe(1);

    hub.ackResults = true; // from the next connection on
    conn.close();
    const second = await hub.waitForAuthed(1);
    const resent = await resultFor(second, call.callId);
    expect(resent).toMatchObject({ status: "ok", output: "keep me" });
    await until(() => node.unackedResults === 0);
    // And it isn't sent a third time.
    await sleep(100);
    expect(second.results.filter((r) => r.callId === call.callId)).toHaveLength(
      1,
    );
  });

  test("an ack that never comes is retried on the live connection", async () => {
    const { conn, node } = await setup({
      hub: { ackResults: false },
      node: { resultAckTimeoutMs: 60, calls: { resultRetryMs: 60 } },
    });
    const call = conn.callParams();
    await accepted(conn.request("tool.call", call));
    await until(
      () => conn.results.filter((r) => r.callId === call.callId).length >= 3,
    );
    conn.ackResults = true;
    await until(() => node.unackedResults === 0);
  });

  test("a result the Hub refuses is dropped, not resent forever", async () => {
    const { conn, node } = await setup({
      hub: { resultErrorCode: ErrorCode.NotFound },
    });
    const call = conn.callParams();
    await accepted(conn.request("tool.call", call));
    await until(() => node.unackedResults === 0 && conn.results.length === 1);
    await sleep(150);
    expect(conn.results).toHaveLength(1);
  });

  test("keeps at most maxPendingResults, dropping the oldest", async () => {
    const { conn, node } = await setup({
      hub: { ackResults: false },
      node: { calls: { maxPendingResults: 3 } },
    });
    for (let i = 0; i < 5; i++) {
      const call = conn.callParams({ args: { text: String(i) } });
      await accepted(conn.request("tool.call", call));
      await resultFor(conn, call.callId);
    }
    expect(node.unackedResults).toBe(3);
  });
});

describe("connection lifecycle", () => {
  test("stop() cancels running calls, delivers their results, and closes cleanly", async () => {
    const { hub, conn, node } = await setup();
    const call = conn.callParams({ args: { text: "x", delayMs: 10_000 } });
    await accepted(conn.request("tool.call", call));
    await node.stop();
    expect(node.state).toBe("stopped");
    expect(await node.finished).toEqual({ reason: "stopped" });
    expect(await resultFor(conn, call.callId)).toMatchObject({
      status: "cancelled",
      error: { message: expect.stringContaining("shutdown") },
    });
    await until(() => conn.closeInfo !== undefined);
    expect(conn.closeInfo?.code).toBe(1000);
    await sleep(150);
    expect(hub.conns).toHaveLength(1);
    // Calling stop() again is harmless, and a stopped node refuses new calls.
    await node.stop();
  });

  test("stop() works while the node is waiting to reconnect", async () => {
    const { hub, node } = await setup({
      node: { reconnect: { ...FAST, initialDelayMs: 60_000 } },
    });
    (await hub.waitForAuthed(0)).close();
    await until(() => node.state === "backoff");
    const started = Date.now();
    await node.stop();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await node.finished).toEqual({ reason: "stopped" });
  });

  test("stop() before start() is fine", async () => {
    const { node } = await setup({ start: false });
    await node.stop();
    expect(await node.finished).toEqual({ reason: "stopped" });
  });

  test("a protocol version mismatch is fatal", async () => {
    const { hub, node } = await setup({
      hub: { protocolVersion: 99 },
      start: false,
    });
    node.start();
    const exit = await node.finished;
    expect(exit).toMatchObject({
      reason: "fatal",
      error: { reason: "unsupported_version" },
    });
    await sleep(150);
    expect(hub.conns).toHaveLength(1);
  });

  test("an UnsupportedVersion error from the Hub is fatal too", async () => {
    const { node } = await setup({
      hub: { helloError: ErrorCode.UnsupportedVersion },
      start: false,
    });
    node.start();
    expect(await node.finished).toMatchObject({
      reason: "fatal",
      error: { reason: "unsupported_version" },
    });
  });

  test("every kind of auth rejection looks the same and is final", async () => {
    const messages: string[] = [];
    for (const code of [ErrorCode.Unauthenticated, ErrorCode.Forbidden]) {
      const { hub, node, logs } = await setup({
        hub: { token: "hub-wants-this", authErrorCode: code },
        node: { token: "node-has-that-12345" },
        start: false,
      });
      node.start();
      const exit = await node.finished;
      if (exit.reason !== "fatal") throw new Error("expected a fatal exit");
      expect(exit.error.reason).toBe("auth_rejected");
      messages.push(exit.error.message);
      await sleep(150);
      expect(hub.conns).toHaveLength(1);
      expect(logs.text()).not.toContain("node-has-that-12345");
      expect(logs.text()).not.toContain("hub-wants-this");
    }
    expect(messages[0]).toBe(messages[1] as string);
  });

  test("a transient auth failure is retried, not fatal", async () => {
    const { hub, node } = await setup({
      hub: { token: "other", authErrorCode: ErrorCode.Internal },
      start: false,
    });
    node.start();
    await until(() => hub.conns.length >= 3);
    expect(node.state).not.toBe("failed");
    await node.stop();
  });

  test("a handshake that never completes is abandoned and retried", async () => {
    const hub = RawHub.start({ silentHello: true });
    const node = new Node({
      hubUrl: hub.url,
      token: RAW_TOKEN,
      logger: captureLogger().logger,
      reconnect: FAST,
      handshakeTimeoutMs: 100,
    });
    cleanups.push(async () => {
      await node.stop();
      await hub.stop();
    });
    node.start();
    await until(() => hub.conns.length >= 2);
    expect(hub.conns[0]?.closeInfo?.code).toBe(4000);
  });

  test("a Hub that stops answering pings is dropped and reconnected to", async () => {
    const { hub, node } = await setup({
      hub: { heartbeatMs: 60, ignorePings: true },
    });
    await until(() => hub.conns.length >= 2, 4000);
    expect(hub.conns[0]?.closeInfo?.code).toBe(4000);
    expect(node.state).not.toBe("failed");
  });

  test("an invalid device report is a clear, final error", async () => {
    const { node } = await setup({
      node: {
        deviceInfo: () => ({ ...fixtures.vmInfo, hostname: "bad\nhost" }),
      },
      start: false,
    });
    node.start();
    expect(await node.finished).toMatchObject({
      reason: "fatal",
      error: { reason: "bad_device_info" },
    });
  });

  test("a custom auth provider gets the connection's nonce", async () => {
    let nonce = "";
    const hub = RawHub.start();
    const node = new Node({
      hubUrl: hub.url,
      auth: (hello) => {
        nonce = hello.nonce;
        return { method: "token", token: RAW_TOKEN };
      },
      logger: captureLogger().logger,
    });
    cleanups.push(async () => {
      await node.stop();
      await hub.stop();
    });
    node.start();
    await node.whenReady();
    expect(nonce).toHaveLength(32);
  });

  test("needs exactly one way to authenticate, and a sane token", () => {
    const hubUrl = "ws://127.0.0.1:1";
    expect(() => new Node({ hubUrl })).toThrow(TypeError);
    expect(
      () =>
        new Node({
          hubUrl,
          token: "t",
          auth: () => ({ method: "token", token: "t" }),
        }),
    ).toThrow(TypeError);
    expect(() => new Node({ hubUrl, token: "" })).toThrow(TypeError);
    expect(
      () => new Node({ hubUrl, token: "x".repeat(LIMITS.token + 1) }),
    ).toThrow(TypeError);
  });
});

describe("backoff", () => {
  /** Reconnect delays the node chose, in order. */
  const delays = (node: Node): number[] => {
    const out: number[] = [];
    node.on("reconnecting", (e) => out.push(e.delayMs));
    return out;
  };

  test("grows while the Hub is unreachable, up to the cap", async () => {
    const hub = RawHub.start();
    const url = hub.url;
    await hub.stop(); // nothing is listening any more
    const node = new Node({
      hubUrl: url,
      token: RAW_TOKEN,
      logger: captureLogger().logger,
      reconnect: {
        initialDelayMs: 10,
        maxDelayMs: 80,
        factor: 2,
        jitter: 0,
        stableMs: 0,
      },
      random: () => 0,
    });
    cleanups.push(() => node.stop());
    const seen = delays(node);
    node.start();
    await until(() => seen.length >= 6, 5000);
    expect(seen.slice(0, 6)).toEqual([10, 20, 40, 80, 80, 80]);
  });

  test("a connection that stays up resets it", async () => {
    const { hub, node } = await setup({
      node: {
        reconnect: {
          initialDelayMs: 10,
          maxDelayMs: 80,
          factor: 2,
          jitter: 0,
          stableMs: 0,
        },
      },
      start: false,
    });
    const seen = delays(node);
    node.on("ready", () => hub.last?.close());
    node.start();
    await until(() => seen.length >= 4, 5000);
    // Each connection authenticated, so every retry starts from the initial delay again.
    expect(seen.slice(0, 4)).toEqual([10, 10, 10, 10]);
  });

  test("a Hub that accepts and then drops immediately keeps being backed off from", async () => {
    const { hub, node } = await setup({
      node: {
        reconnect: {
          initialDelayMs: 10,
          maxDelayMs: 80,
          factor: 2,
          jitter: 0,
          stableMs: 60_000,
        },
      },
      start: false,
    });
    const seen = delays(node);
    node.on("ready", () => hub.last?.close());
    node.start();
    await until(() => seen.length >= 5, 5000);
    expect(seen.slice(0, 5)).toEqual([10, 20, 40, 80, 80]);
  });
});

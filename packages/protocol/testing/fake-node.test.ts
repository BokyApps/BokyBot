import { afterEach, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type {
  BrowserHelpId,
  DeviceId,
  ParamsIn,
  RequestMethods,
  RpcErrorBody,
  RpcId,
  ToolCallId,
  ToolCallParams,
  ToolProgressParams,
  ToolResultParams,
} from "../src/index.ts";
import {
  ClientToHub,
  decodeFrame,
  ErrorCode,
  encodeError,
  encodeRequest,
  encodeResult,
  HubToNode,
  LIMITS,
  NodeToHub,
  newId,
  PROTOCOL_VERSION,
  parseInbound,
  RpcError,
} from "../src/index.ts";
import {
  FakeHub,
  type FakeHubOptions,
  type ScriptedToolCall,
  type ToolOutcome,
} from "./fake-hub.ts";
import { FakeNode, type FakeNodeOptions } from "./fake-node.ts";
import * as fixtures from "./fixtures.ts";

// ── Helpers ─────────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Polls `check` until it is truthy. */
async function eventually(check: () => unknown, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("eventually: timed out");
    await sleep(5);
  }
}

type Reply = { ok: true; result: unknown } | { ok: false; error: RpcErrorBody };

const hubs: FakeHub[] = [];
const probes: ProbeHub[] = [];
const nodes: FakeNode[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  await Promise.all(nodes.splice(0).map((n) => n.disconnect()));
  for (const ws of sockets.splice(0)) ws.close();
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
  await Promise.all(probes.splice(0).map((p) => p.stop()));
});

async function startHub(options: FakeHubOptions = {}): Promise<FakeHub> {
  const hub = await FakeHub.start(options);
  hubs.push(hub);
  return hub;
}

type NodeOptions = Omit<FakeNodeOptions, "url" | "token">;

async function startNode(
  hub: FakeHub,
  options: NodeOptions = {},
): Promise<FakeNode> {
  const node = await FakeNode.connect({
    url: hub.nodeUrl,
    token: hub.nodeToken,
    ...options,
  });
  nodes.push(node);
  return node;
}

async function startProbe(
  options: ProbeOptions = {},
  node: NodeOptions = {},
): Promise<{ probe: ProbeHub; node: FakeNode }> {
  const probe = await ProbeHub.start(options);
  probes.push(probe);
  const n = await FakeNode.connect({ url: probe.url, ...node });
  nodes.push(n);
  return { probe, node: n };
}

/** Runs one tool call through the hub (as a script would) and returns what it came back with. */
async function callTool(
  hub: FakeHub,
  call: ScriptedToolCall,
): Promise<ToolOutcome> {
  let outcome: ToolOutcome | undefined;
  await hub.play(async function* (ctx) {
    outcome = await ctx.callTool(call);
    yield* []; // a script with nothing to emit
  });
  if (!outcome) throw new Error("the call produced no outcome");
  return outcome;
}

const onVm = { deviceId: fixtures.ids.vm, risk: "exec" } as const;
const shell = (command: string, extra: Record<string, unknown> = {}) => ({
  tool: "shell",
  args: { command },
  ...onVm,
  ...extra,
});

/**
 * A bare-bones hub that speaks the real protocol and does exactly what a test says. The
 * `FakeHub` only routes well-formed calls for the node's own device, so refusals, cancels,
 * missing acks and a flaky server are driven from here.
 */
interface ProbeOptions {
  heartbeatMs?: number;
  ackResults?: boolean;
  deviceId?: DeviceId;
}

interface Seen {
  n: number;
  connection: number;
  kind: "request" | "notification";
  method: string;
  params: unknown;
}

type ProbeSocket = ServerWebSocket<{ connection: number }>;

class ProbeHub {
  static async start(options: ProbeOptions = {}): Promise<ProbeHub> {
    return new ProbeHub(options);
  }

  readonly url: string;
  readonly received: Seen[] = [];
  /** `Date.now()` of every WebSocket upgrade attempt. */
  readonly attempts: number[] = [];
  readonly deviceId: DeviceId;
  ackResults: boolean;
  /** Answer `tool.result` with an error instead of an ack. */
  rejectResults = false;
  refuseUpgrades = false;
  /** Runs right after the auth reply, in the same tick (what a hub with work queued does). */
  onAuth: (() => void) | undefined;
  connections = 0;

  private readonly server: Bun.Server<{ connection: number }>;
  private readonly open = new Set<ProbeSocket>();
  private current: ProbeSocket | undefined;
  private nextId = 1;
  private readonly waiting = new Map<RpcId, (r: Reply) => void>();
  private readonly replies = new Map<RpcId, Reply>();
  private readonly wakers = new Set<() => void>();

  private constructor(options: ProbeOptions) {
    this.ackResults = options.ackResults ?? true;
    this.deviceId = options.deviceId ?? fixtures.ids.vm;
    const heartbeatMs = options.heartbeatMs ?? 30_000;
    this.server = Bun.serve<{ connection: number }>({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, server) => {
        this.attempts.push(Date.now());
        if (this.refuseUpgrades) return new Response("no", { status: 503 });
        const connection = ++this.connections;
        if (server.upgrade(req, { data: { connection } })) return undefined;
        return new Response("expected a WebSocket upgrade", { status: 426 });
      },
      websocket: {
        open: (ws) => {
          this.open.add(ws);
          this.current = ws;
          this.wake();
        },
        close: (ws) => {
          this.open.delete(ws);
          this.wake();
        },
        message: (ws, data) => this.onMessage(ws, data, heartbeatMs),
      },
    });
    this.url = `ws://127.0.0.1:${this.server.port}/ws/node`;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  private wake() {
    for (const w of [...this.wakers]) w();
  }

  waitFor<T>(find: () => T | undefined, ms = 3000): Promise<T> {
    return new Promise((resolve, reject) => {
      const attempt = () => {
        const v = find();
        if (v === undefined) return;
        clearTimeout(timer);
        this.wakers.delete(attempt);
        resolve(v);
      };
      const timer = setTimeout(() => {
        this.wakers.delete(attempt);
        reject(new Error("ProbeHub: timed out waiting"));
      }, ms);
      this.wakers.add(attempt);
      attempt();
    });
  }

  private reply(ws: ProbeSocket, text: string) {
    ws.send(text);
  }

  private onMessage(
    ws: ProbeSocket,
    data: string | Buffer,
    heartbeatMs: number,
  ): void {
    const frame = decodeFrame(data);
    if (frame.kind === "result" || frame.kind === "error") {
      if (frame.id === null) return;
      const reply: Reply =
        frame.kind === "result"
          ? { ok: true, result: frame.result }
          : { ok: false, error: frame.error };
      const resolve = this.waiting.get(frame.id);
      this.waiting.delete(frame.id);
      if (resolve) resolve(reply);
      else this.replies.set(frame.id, reply);
      this.wake();
      return;
    }
    if (frame.kind === "invalid") return;
    const parsed = parseInbound(NodeToHub, frame);
    if (!parsed.ok) return;
    const msg = parsed.msg;
    this.received.push({
      n: this.received.length + 1,
      connection: ws.data.connection,
      kind: msg.kind,
      method: msg.method,
      params: msg.params,
    });
    if (msg.kind === "request") {
      switch (msg.method) {
        case "node.hello":
          this.reply(
            ws,
            encodeResult(NodeToHub, "node.hello", msg.id, {
              protocolVersion: PROTOCOL_VERSION,
              hubVersion: "probe/0",
              nonce: "n".repeat(32),
              heartbeatMs,
              maxFrameBytes: LIMITS.frameBytes,
            }),
          );
          break;
        case "node.auth":
          this.reply(
            ws,
            encodeResult(NodeToHub, "node.auth", msg.id, {
              deviceId: this.deviceId,
              userId: fixtures.ids.owner,
              deviceName: "Probe",
            }),
          );
          this.onAuth?.();
          break;
        case "tool.result":
          if (this.rejectResults) {
            this.reply(
              ws,
              encodeError(
                msg.id,
                new RpcError(ErrorCode.NotFound, "no such call"),
              ),
            );
          } else if (this.ackResults) {
            this.reply(
              ws,
              encodeResult(NodeToHub, "tool.result", msg.id, { ok: true }),
            );
          }
          break;
        case "ping":
          this.reply(
            ws,
            encodeResult(NodeToHub, "ping", msg.id, { t: msg.params.t ?? 0 }),
          );
          break;
      }
    }
    this.wake();
  }

  /** A valid call for the node's device, with fresh ids. */
  toolCall(overrides: Partial<ToolCallParams> = {}): ToolCallParams {
    const now = Date.now();
    return {
      callId: newId("toolCall"),
      deviceId: this.deviceId,
      tool: "shell",
      args: { command: "echo hi" },
      risk: "exec",
      issuedAt: now,
      expiresAt: now + 5 * 60_000,
      timeoutMs: 5000,
      ...overrides,
    };
  }

  private request(text: (id: number) => string): Promise<Reply> {
    const ws = this.current;
    if (!ws) throw new Error("ProbeHub: no node connected");
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      ws.send(text(id));
    });
  }

  call(params: ToolCallParams): Promise<Reply> {
    return this.request((id) =>
      encodeRequest(HubToNode, "tool.call", id, params),
    );
  }

  cancel(
    callId: ToolCallId,
    reason?: "user" | "run_cancelled" | "timeout" | "shutdown",
  ): Promise<Reply> {
    return this.request((id) =>
      encodeRequest(HubToNode, "tool.cancel", id, {
        callId,
        ...(reason ? { reason } : {}),
      }),
    );
  }

  ping(): Promise<Reply> {
    return this.request((id) =>
      encodeRequest(HubToNode, "ping", id, { t: Date.now() }),
    );
  }

  sendRaw(text: string): void {
    this.current?.send(text);
  }

  /** Kills the current connection without a close handshake. */
  drop(): void {
    this.current?.terminate();
  }

  /** The reply to a raw request the test sent itself (by id). */
  replyTo(id: RpcId): Promise<Reply> {
    return this.waitFor(() => this.replies.get(id));
  }

  results(callId: ToolCallId): Seen[] {
    return this.received.filter(
      (r) =>
        r.method === "tool.result" &&
        (r.params as ToolResultParams).callId === callId,
    );
  }

  progress(callId: ToolCallId): ToolProgressParams[] {
    return this.received
      .filter(
        (r) =>
          r.method === "tool.progress" &&
          (r.params as ToolProgressParams).callId === callId,
      )
      .map((r) => r.params as ToolProgressParams);
  }

  waitForResult(callId: ToolCallId, ms?: number): Promise<ToolResultParams> {
    return this.waitFor(() => {
      const r = this.results(callId)[0];
      return r ? (r.params as ToolResultParams) : undefined;
    }, ms);
  }
}

function expectRefused(reply: Reply, code: number, reason: string) {
  expect(reply.ok).toBe(false);
  if (reply.ok) return;
  expect(reply.error.code).toBe(code);
  expect((reply.error.data as { reason: string }).reason).toBe(reason);
}

function expectAccepted(reply: Reply) {
  expect(reply).toEqual({ ok: true, result: { accepted: true } });
}

// ── Handshake and lifecycle ─────────────────────────────────────────────────────

describe("handshake and lifecycle", () => {
  test("says hello with its device and tools, then authenticates with the token", async () => {
    const hub = await startHub();
    const node = await startNode(hub);

    expect(node.state).toBe("connected");
    expect(node.connected).toBe(true);
    expect(node.connections).toBe(1);
    expect(node.deviceId).toBe(fixtures.ids.vm);
    expect(node.userId).toBe(fixtures.owner.id);
    expect(node.deviceName).toBe(fixtures.vm.name);
    expect(node.hello?.protocolVersion).toBe(PROTOCOL_VERSION);
    // Every targetable sample tool the VM's OS supports, and no more.
    expect(node.tools).toEqual(["shell", "files_list", "files_write"]);

    const hello = hub.received.find((c) => c.method === "node.hello");
    expect(hello?.params).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      device: fixtures.vmInfo,
      tools: ["shell", "files_list", "files_write"],
    });
    expect(hub.received.map((c) => c.method).slice(0, 2)).toEqual([
      "node.hello",
      "node.auth",
    ]);
    expect(hub.connectedDevices).toEqual([fixtures.ids.vm]);
    // Another device's info binds to another device.
    const pc = await startNode(hub, { device: fixtures.pcInfo });
    expect(pc.deviceId).toBe(fixtures.ids.pc);
  });

  test("advertises what it is told to, plus every tool with a fixture", async () => {
    const hub = await startHub();
    const node = await startNode(hub, {
      tools: ["shell"],
      fixtures: { files_read: "x" },
    });
    expect(node.tools).toEqual(["shell"]);
    const darwin = await startNode(hub, {
      device: { ...fixtures.pcInfo, os: "darwin" },
      fixtures: { files_read: "x" },
    });
    expect(darwin.tools).toEqual([
      "shell",
      "files_list",
      "files_write",
      "launchctl",
      "files_read",
    ]);
  });

  test("rejects with the hub's error when auth is refused", async () => {
    const hub = await startHub();
    const error = await FakeNode.connect({
      url: hub.nodeUrl,
      token: "wrong-token",
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).code).toBe(ErrorCode.Unauthenticated);
    await eventually(() => hub.connectionCount("node") === 0);
  });

  test("rejects with UnsupportedVersion when it speaks another protocol version", async () => {
    const hub = await startHub();
    const error = await FakeNode.connect({
      url: hub.nodeUrl,
      token: hub.nodeToken,
      protocolVersion: PROTOCOL_VERSION + 1,
    }).catch((e: unknown) => e);
    expect((error as RpcError).code).toBe(ErrorCode.UnsupportedVersion);
  });

  test("rejects when the hub can't be reached", async () => {
    const hub = await startHub();
    const url = hub.nodeUrl;
    await hub.stop();
    await expect(FakeNode.connect({ url })).rejects.toThrow();
  });

  test("answers hub pings and rejects what it can't parse", async () => {
    const { probe, node } = await startProbe();
    const pong = await probe.ping();
    expect(pong.ok).toBe(true);
    if (pong.ok) expect(pong.result).toMatchObject({ t: expect.any(Number) });

    // A request with bad params gets an error; a notification never gets a reply.
    probe.sendRaw(
      '{"jsonrpc":"2.0","id":901,"method":"tool.call","params":{}}',
    );
    const bad = await probe.replyTo(901);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe(ErrorCode.InvalidParams);
    probe.sendRaw('{"jsonrpc":"2.0","id":902,"method":"nope"}');
    const unknown = await probe.replyTo(902);
    if (!unknown.ok) expect(unknown.error.code).toBe(ErrorCode.MethodNotFound);
    probe.sendRaw('{"jsonrpc":"2.0","method":"tool.call","params":{}}');
    probe.sendRaw("not json");
    await eventually(() => node.protocolErrors.length >= 4);
    expect(node.protocolErrors.map((e) => e.code)).toEqual([
      ErrorCode.InvalidParams,
      ErrorCode.MethodNotFound,
      ErrorCode.InvalidRequest, // tool.call must be a request, not a notification
      ErrorCode.ParseError,
    ]);
    // Still alive and answering.
    expect((await probe.ping()).ok).toBe(true);
  });

  test("sends its own ping when it has been silent for heartbeatMs", async () => {
    const hub = await startHub({ heartbeatMs: 40 });
    const node = await startNode(hub);
    const ping = await hub.waitForCall("ping", { role: "node" });
    expect(ping.kind).toBe("request");
    expect(ping.deviceId).toBe(node.deviceId);
    expect(node.connected).toBe(true);
  });

  test("disconnects cleanly, once, and disposes", async () => {
    const hub = await startHub();
    const node = await startNode(hub, { reconnect: true });
    await node.disconnect();
    expect(node.state).toBe("closed");
    expect(node.connected).toBe(false);
    await eventually(() => hub.connectionCount("node") === 0);
    const last = hub.log.at(-1);
    expect(last?.type).toBe("device.status");
    expect(last?.data).toMatchObject({
      deviceId: fixtures.ids.vm,
      status: "offline",
    });
    await node.disconnect(); // idempotent
    await sleep(100);
    expect(node.connections).toBe(1); // reconnect doesn't kick in after a clean disconnect
    expect(hub.connectionCount("node")).toBe(0);

    {
      await using scoped = await FakeNode.connect({
        url: hub.nodeUrl,
        token: hub.nodeToken,
      });
      expect(hub.connectionCount("node")).toBe(1);
      expect(scoped.connected).toBe(true);
    }
    await eventually(() => hub.connectionCount("node") === 0);
  });

  test("a clean disconnect aborts running calls without reporting them", async () => {
    const { probe, node } = await startProbe(
      {},
      {
        fixtures: { shell: (_, ctx) => ctx.sleep(30_000).then(() => "never") },
      },
    );
    const call = probe.toolCall();
    expectAccepted(await probe.call(call));
    expect(node.running).toEqual([call.callId]);
    await node.disconnect();
    expect(node.running).toEqual([]);
    expect(probe.results(call.callId)).toEqual([]);
    expect(node.results).toEqual([]);
  });

  test("waitForCall, waitForResult and waitForConnection time out", async () => {
    const hub = await startHub();
    const node = await startNode(hub);
    await expect(node.waitForCall("shell", { timeoutMs: 30 })).rejects.toThrow(
      "timed out",
    );
    await expect(node.waitForResult("nope", { timeoutMs: 30 })).rejects.toThrow(
      "timed out",
    );
    await expect(node.waitForConnection(2, { timeoutMs: 30 })).rejects.toThrow(
      "timed out",
    );
  });
});

// ── Tool calls through the FakeHub ──────────────────────────────────────────────

describe("a tool call through the fake hub", () => {
  test("works with zero config: accepted, progress, then the authoritative result", async () => {
    const hub = await startHub();
    const node = await startNode(hub);

    const outcome = await callTool(hub, shell("echo hello"));
    expect(outcome).toMatchObject({
      via: "node",
      status: "ok",
      output: "hello\n",
      exitCode: 0,
      truncated: false,
    });

    const call = await node.waitForCall("shell");
    expect(call.accepted).toBe(true);
    expect(call.connection).toBe(1);
    expect(call.params).toMatchObject({
      callId: outcome.callId,
      deviceId: fixtures.ids.vm,
      tool: "shell",
      args: { command: "echo hello" },
      risk: "exec",
    });
    const result = await node.waitForResult(outcome.callId, { acked: true });
    expect(result).toMatchObject({
      callId: outcome.callId,
      status: "ok",
      output: "hello\n",
      exitCode: 0,
      truncated: false,
    });
    expect(call.result).toEqual(result);
    expect(node.unacked).toEqual([]);

    // On the wire: one stdout chunk, then the result.
    const toolFrames = hub.received.filter((c) => c.method.startsWith("tool."));
    expect(toolFrames.map((c) => c.method)).toEqual([
      "tool.progress",
      "tool.result",
    ]);
    expect(toolFrames[0]?.params).toEqual({
      callId: outcome.callId,
      chunk: 0,
      stream: "stdout",
      data: "hello\n",
    });
    expect(toolFrames[0]?.deviceId).toBe(fixtures.ids.vm);
  });

  test("the hub's default scripted run (3 calls on 2 devices) works end to end with zero config", async () => {
    const hub = await startHub();
    const vm = await startNode(hub);
    const pc = await startNode(hub, { device: fixtures.pcInfo });
    const client = await openClient(hub);
    const chat = await client.request("chat.send", {
      clientMessageId: "default-run-0001",
      botId: fixtures.ids.boss,
      text: fixtures.userMessage.text,
    });
    expect(chat.ok).toBe(true);
    await hub.whenIdle();

    const results = hub.log.flatMap((e) =>
      e.type === "trace.step" && e.data.step.kind === "tool_result"
        ? [e.data.step]
        : [],
    );
    expect(results.map((r) => [r.deviceId, r.status, r.output])).toEqual([
      [fixtures.ids.vm, "ok", "notes/\nbackup.sh\n"],
      [fixtures.ids.pc, "ok", "wrote 6 bytes to ~/hello.txt\n"],
      [fixtures.ids.pc, "ok", "notes/\nbackup.sh\nhello.txt\n"],
    ]);
    expect(vm.calls.map((c) => c.params.tool)).toEqual(["files_list"]);
    expect(pc.calls.map((c) => c.params.tool)).toEqual([
      "files_write",
      "files_list",
    ]);
    // The hub acks every result.
    await eventually(() => vm.unacked.length + pc.unacked.length === 0);
  });

  test("default fixtures: a pretend shell and a small in-memory file tree", async () => {
    const hub = await startHub();
    const vm = await startNode(hub);
    await startNode(hub, { device: fixtures.pcInfo });
    const onPc = { deviceId: fixtures.ids.pc, risk: "read" } as const;

    // What the fake hub's simulation would say about the VM's home.
    expect(
      await callTool(hub, {
        tool: "files_list",
        args: { path: "~" },
        deviceId: fixtures.ids.vm,
        risk: "read",
      }),
    ).toMatchObject({
      via: "node",
      status: "ok",
      output: "notes/\nbackup.sh\n",
    });

    const write = await callTool(hub, {
      tool: "files_write",
      args: { path: "~/hello.txt", content: "hello\n" },
      deviceId: fixtures.ids.pc,
      risk: "write",
    });
    expect(write).toMatchObject({
      status: "ok",
      output: "wrote 6 bytes to ~/hello.txt\n",
    });
    // Each node has its own files; absolute home paths mean the same file.
    expect(
      (
        await callTool(hub, {
          tool: "files_list",
          args: { path: "~" },
          ...onPc,
        })
      ).output,
    ).toBe("notes/\nbackup.sh\nhello.txt\n");
    expect(
      (
        await callTool(hub, {
          tool: "files_list",
          args: { path: "C:\\Users\\sarel" },
          ...onPc,
        })
      ).output,
    ).toBe("notes/\nbackup.sh\nhello.txt\n");
    expect(vm.files.has("~/hello.txt")).toBe(false);
    expect(
      (
        await callTool(hub, {
          tool: "files_list",
          args: { path: "~/notes" },
          ...onPc,
        })
      ).output,
    ).toBe("todo.md\n");
    const missing = await callTool(hub, {
      tool: "files_list",
      args: { path: "~/nope" },
      ...onPc,
    });
    expect(missing).toMatchObject({
      status: "error",
      error: { code: "ENOENT" },
    });

    expect((await callTool(hub, shell("pwd"))).output).toBe("/home/boky\n");
    expect((await callTool(hub, shell("whoami"))).output).toBe("boky\n");
    expect((await callTool(hub, shell("echo 'a  b'"))).output).toBe("a  b\n");
    expect(await callTool(hub, shell("false"))).toMatchObject({
      status: "error",
      exitCode: 1,
      error: { code: "nonzero_exit" },
    });
    expect(await callTool(hub, shell("exit 3"))).toMatchObject({
      status: "error",
      exitCode: 3,
    });
    expect((await callTool(hub, shell("make all"))).output).toBe(
      "fake-node: ran make all\n",
    );
  });

  test("default fixtures: the GUI tools answer in the node's words and never echo typed text", async () => {
    const hub = await startHub();
    await startNode(hub, {
      device: fixtures.pcInfo,
      tools: ["gui_screenshot", "gui_mouse", "gui_keyboard", "gui_windows"],
    });
    const gui = (tool: string, args: Record<string, unknown> = {}) =>
      callTool(hub, { tool, args, deviceId: fixtures.ids.pc, risk: "exec" });
    expect((await gui("gui_screenshot")).output).toContain("screenshot of");
    expect(
      (await gui("gui_mouse", { action: "click", x: 5, y: 6 })).output,
    ).toContain("(5, 6)");
    const typed = await gui("gui_keyboard", {
      action: "type",
      text: "hunter2",
    });
    expect(typed.output).toBe("typed 7 characters\n");
    expect((await gui("gui_windows")).output).toContain("Windows:");
  });

  test("default fixture: app_open names what it would open, with no screen behind it", async () => {
    const hub = await startHub();
    await startNode(hub, { tools: ["app_open"] });
    const open = (args: Record<string, unknown>) =>
      callTool(hub, { tool: "app_open", args, ...onVm });
    expect((await open({ app: "firefox" })).output).toBe(
      "Opened firefox on the desktop (GNOME on Wayland).\n",
    );
    expect(
      (await open({ command: ["htop"], terminal: true })).output,
    ).toContain("in a terminal window");
  });

  test("streams chunks of every kind, numbered from 0 per call, before the result", async () => {
    const hub = await startHub();
    const node = await startNode(hub, {
      fixtures: {
        shell: {
          output: "done\n",
          progress: [
            { stream: "status", data: "starting" },
            { stream: "stdout", data: "line 1\n", delayMs: 5 },
            { stream: "stderr", data: "warning\n" },
          ],
        },
      },
    });
    const first = await callTool(hub, shell("build"));
    const second = await callTool(hub, shell("build"));
    await node.waitForResult(second.callId, { acked: true });

    for (const outcome of [first, second]) {
      const chunks = hub.received.filter(
        (c) =>
          c.method === "tool.progress" &&
          (c.params as ToolProgressParams).callId === outcome.callId,
      );
      expect(chunks.map((c) => c.params)).toEqual([
        {
          callId: outcome.callId,
          chunk: 0,
          stream: "status",
          data: "starting",
        },
        {
          callId: outcome.callId,
          chunk: 1,
          stream: "stdout",
          data: "line 1\n",
        },
        {
          callId: outcome.callId,
          chunk: 2,
          stream: "stderr",
          data: "warning\n",
        },
      ]);
      const result = hub.received.find(
        (c) =>
          c.method === "tool.result" &&
          (c.params as ToolResultParams).callId === outcome.callId,
      );
      expect(result?.n).toBeGreaterThan(chunks.at(-1)?.n ?? Infinity);
      expect(outcome).toMatchObject({ status: "ok", output: "done\n" });
    }
  });

  test("responders can be functions of the validated args and a context", async () => {
    const hub = await startHub();
    const seen: unknown[] = [];
    const node = await startNode(hub, {
      fixtures: {
        shell: async (args, ctx) => {
          seen.push(args, ctx.call.tool, ctx.deviceId, ctx.device.hostname);
          ctx.progress("stdout", "working...\n");
          await ctx.sleep(10);
          return { output: `ran ${String(args.command)}`, exitCode: 7 };
        },
        // No schema for it in testing/tools.ts: advertised because it has a fixture.
        files_read: (args) => `contents of ${String(args.path)}`,
        web_fetch: "<html>",
      },
    });
    expect(node.tools).toContain("files_read");
    const outcome = await callTool(
      hub,
      shell("whoami", { args: { command: "whoami" } }),
    );
    expect(outcome).toMatchObject({ output: "ran whoami", exitCode: 7 });
    expect(seen).toEqual([
      { command: "whoami" },
      "shell",
      fixtures.ids.vm,
      "boky-vm",
    ]);
    const read = await callTool(hub, {
      tool: "files_read",
      args: { path: "~/x" },
      deviceId: fixtures.ids.vm,
      risk: "read",
    });
    expect(read.output).toBe("contents of ~/x");
    // Fixtures can be swapped between calls.
    node.fixtures.shell = "swapped\n";
    expect((await callTool(hub, shell("anything"))).output).toBe("swapped\n");
  });

  test("honours per-tool and per-reply latency", async () => {
    const hub = await startHub();
    const node = await startNode(hub, {
      latencyMs: { shell: 120, "*": 0 },
      fixtures: { files_write: { output: "slow write\n", latencyMs: 90 } },
    });
    const slow = await callTool(hub, shell("echo a"));
    expect(slow.durationMs).toBeGreaterThanOrEqual(100);
    const quick = await callTool(hub, {
      tool: "files_list",
      args: { path: "~" },
      deviceId: fixtures.ids.vm,
      risk: "read",
    });
    expect(quick.durationMs).toBeLessThan(80);
    const write = await callTool(hub, {
      tool: "files_write",
      args: { path: "~/a", content: "" },
      deviceId: fixtures.ids.vm,
      risk: "write",
    });
    expect(write.durationMs).toBeGreaterThanOrEqual(75);

    node.latencyMs = 100; // one number for every tool, changed on the fly
    const all = await callTool(hub, {
      tool: "files_list",
      args: { path: "~" },
      deviceId: fixtures.ids.vm,
      risk: "read",
    });
    expect(all.durationMs).toBeGreaterThanOrEqual(85);
    const result = node.results.at(-1)?.result;
    expect(result?.durationMs).toBeGreaterThanOrEqual(85);
  });

  test("runs calls concurrently", async () => {
    const { probe, node } = await startProbe(
      {},
      { latencyMs: { shell: 150, files_list: 20 } },
    );
    const a = probe.toolCall({ tool: "shell", args: { command: "slow" } });
    const b = probe.toolCall({ tool: "files_list", args: { path: "~" } });
    expectAccepted(await probe.call(a));
    expectAccepted(await probe.call(b));
    expect(node.running.length).toBe(2);
    await probe.waitForResult(b.callId);
    expect(probe.results(a.callId)).toEqual([]); // still running
    await probe.waitForResult(a.callId);
    expect(node.running).toEqual([]);
    expect(node.results.map((r) => r.result.callId)).toEqual([
      b.callId,
      a.callId,
    ]);
  });

  test("cancelling the run cancels the call on the node, which still reports it", async () => {
    const callId = newId("toolCall");
    const hub = await startHub({
      scripts: {
        rules: [
          {
            match: "slow",
            script: async function* (ctx) {
              yield { type: "run.started", data: { run: ctx.run } };
              await ctx.callTool({ ...shell("sleep 60"), callId });
            },
          },
        ],
      },
    });
    const node = await startNode(hub, {
      fixtures: { shell: (_, ctx) => ctx.sleep(30_000).then(() => "never") },
    });
    const client = await openClient(hub);
    const chat = await client.request("chat.send", {
      clientMessageId: "cancel-test-0001",
      botId: fixtures.ids.boss,
      text: "slow",
    });
    expect(chat.ok).toBe(true);
    if (!chat.ok) return;
    await node.waitForCall("shell");

    const cancel = await client.request("run.cancel", {
      runId: (chat.result as { runId: never }).runId,
    });
    expect(cancel).toEqual({ ok: true, result: { cancelled: true } });
    const result = await node.waitForResult(callId, { acked: true });
    expect(result.status).toBe("cancelled");
    expect(node.cancels).toEqual([
      { callId, reason: "run_cancelled", running: true },
    ]);
    await hub.whenIdle();
  });

  test("the refusals reach the hub as the call's error", async () => {
    const hub = await startHub();
    await startNode(hub);
    const unknown = await callTool(hub, {
      tool: "launchctl",
      args: { args: ["list"] },
      deviceId: fixtures.ids.vm,
      risk: "exec",
    });
    expect(unknown).toMatchObject({
      status: "error",
      error: { code: "UnknownTool" },
    });
    const invalid = await callTool(hub, {
      tool: "shell",
      args: { cmd: "oops" },
      ...onVm,
    });
    expect(invalid).toMatchObject({
      status: "error",
      error: { code: "InvalidParams" },
    });
  });

  test("refuses a call that expired (the hub's clock is 20 minutes behind)", async () => {
    const hub = await startHub({ now: () => Date.now() - 20 * 60_000 });
    const node = await startNode(hub);
    const outcome = await callTool(hub, shell("echo late"));
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "Forbidden" },
    });
    expect(node.calls[0]?.accepted).toBe(false);
    expect(node.calls[0]?.refusal?.reason).toBe("expired");
    expect(node.results).toEqual([]);
  });
});

// ── The node-side rules, driven by a probe hub ──────────────────────────────────

describe("refusing calls", () => {
  test("a call addressed to another device is WrongDevice and never runs", async () => {
    let ran = 0;
    const { probe, node } = await startProbe(
      {},
      {
        fixtures: {
          shell: () => {
            ran++;
            return "ran";
          },
        },
      },
    );
    const call = probe.toolCall({ deviceId: fixtures.ids.pc });
    expectRefused(
      await probe.call(call),
      ErrorCode.WrongDevice,
      "wrong_device",
    );
    expect(ran).toBe(0);
    expect(node.calls).toHaveLength(1);
    expect(node.calls[0]).toMatchObject({
      accepted: false,
      refusal: { code: ErrorCode.WrongDevice, reason: "wrong_device" },
    });
    expect(node.running).toEqual([]);
    await sleep(30);
    expect(probe.results(call.callId)).toEqual([]);

    // The same callId, addressed correctly, is fine: a refusal doesn't burn the id.
    expectAccepted(await probe.call({ ...call, deviceId: probe.deviceId }));
    await probe.waitForResult(call.callId);
    expect(ran).toBe(1);
  });

  test("refuses expired calls but allows 5 minutes of clock skew", async () => {
    const { probe, node } = await startProbe();
    const ago = (ms: number) => Date.now() - ms;

    expectRefused(
      await probe.call(probe.toolCall({ expiresAt: ago(10 * 60_000) })),
      ErrorCode.Forbidden,
      "expired",
    );
    expectAccepted(
      await probe.call(probe.toolCall({ expiresAt: ago(2 * 60_000) })),
    );
    expect(node.calls.map((c) => c.accepted)).toEqual([false, true]);

    // The node's clock and tolerance are configurable.
    const strict = await startProbe({}, { clockSkewMs: 0 });
    expectRefused(
      await strict.probe.call(strict.probe.toolCall({ expiresAt: ago(1000) })),
      ErrorCode.Forbidden,
      "expired",
    );
    const skewed = await startProbe({}, { now: () => Date.now() + 3_600_000 });
    expectRefused(
      await skewed.probe.call(skewed.probe.toolCall()),
      ErrorCode.Forbidden,
      "expired",
    );
  });

  test("refuses a reused callId, running or finished, even after a reconnect", async () => {
    let ran = 0;
    const { probe, node } = await startProbe(
      {},
      {
        reconnect: { initialMs: 5, maxMs: 20 },
        fixtures: {
          shell: async (_, ctx) => {
            ran++;
            await ctx.sleep(60);
            return "done";
          },
        },
      },
    );
    const call = probe.toolCall();
    expectAccepted(await probe.call(call));
    expectRefused(await probe.call(call), ErrorCode.Conflict, "replayed"); // still running
    await probe.waitForResult(call.callId);
    expectRefused(await probe.call(call), ErrorCode.Conflict, "replayed"); // finished

    probe.drop();
    await node.waitForConnection(2);
    expectRefused(await probe.call(call), ErrorCode.Conflict, "replayed");
    expect(ran).toBe(1);
    expect(probe.results(call.callId)).toHaveLength(1);
    expect(node.calls.map((c) => c.accepted)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  test("answers UnknownTool for a tool it didn't advertise", async () => {
    const { probe, node } = await startProbe({}, { tools: ["shell"] });
    expectRefused(
      await probe.call(
        probe.toolCall({ tool: "files_list", args: { path: "~" } }),
      ),
      ErrorCode.UnknownTool,
      "unknown_tool",
    );
    expectRefused(
      await probe.call(probe.toolCall({ tool: "web_fetch", args: {} })),
      ErrorCode.UnknownTool,
      "unknown_tool",
    );
    // Names that are on Object.prototype are just unknown tools.
    expectRefused(
      await probe.call(probe.toolCall({ tool: "constructor", args: {} })),
      ErrorCode.UnknownTool,
      "unknown_tool",
    );
    expectAccepted(await probe.call(probe.toolCall()));
    expect(node.calls.filter((c) => c.accepted)).toHaveLength(1);
  });

  test("validates args with the tool's schema and never echoes the values", async () => {
    let ran = 0;
    const { probe } = await startProbe(
      {},
      {
        fixtures: {
          shell: () => {
            ran++;
            return "ran";
          },
        },
      },
    );
    const missing = await probe.call(probe.toolCall({ args: {} }));
    expectRefused(missing, ErrorCode.InvalidParams, "invalid_args");
    if (!missing.ok) {
      expect(missing.error.data).toMatchObject({
        issues: [{ path: "command" }],
      });
    }
    const wrongType = await probe.call(
      probe.toolCall({ args: { command: 12345678 } }),
    );
    expectRefused(wrongType, ErrorCode.InvalidParams, "invalid_args");
    const extra = await probe.call(
      probe.toolCall({ args: { command: "ls", hallucinated: "s3cr3t-value" } }),
    );
    expectRefused(extra, ErrorCode.InvalidParams, "invalid_args");
    for (const reply of [missing, wrongType, extra]) {
      expect(JSON.stringify(reply)).not.toContain("s3cr3t-value");
      expect(JSON.stringify(reply)).not.toContain("12345678");
    }
    expect(ran).toBe(0);
    expectAccepted(
      await probe.call(probe.toolCall({ args: { command: "ls", cwd: "~" } })),
    );
  });
});

// ── Timeout, cancel, progress limits and results ────────────────────────────────

describe("running a call", () => {
  test("serves a call the hub sends right behind the auth reply", async () => {
    const probe = await ProbeHub.start();
    probes.push(probe);
    const call = probe.toolCall();
    const replies: Promise<Reply>[] = [];
    probe.onAuth = () => {
      replies.push(probe.call(call));
      probe.onAuth = undefined;
    };
    const node = await FakeNode.connect({ url: probe.url });
    nodes.push(node);
    expect(await replies[0]).toEqual({ ok: true, result: { accepted: true } });
    expect(node.calls[0]).toMatchObject({ accepted: true, connection: 1 });
    await probe.waitForResult(call.callId);
  });

  test("a result that can't be encoded is marked rejected, not resent forever", async () => {
    const { probe, node } = await startProbe(
      {},
      { fixtures: { shell: { output: "x", exitCode: 1.5 } } },
    );
    const call = probe.toolCall();
    await probe.call(call);
    await eventually(() => node.results[0]?.rejected);
    expect(node.results[0]?.acked).toBe(false);
    expect(node.unacked).toEqual([]);
    expect(probe.results(call.callId)).toEqual([]);
  });

  test("a call that reaches timeoutMs ends with a timeout result", async () => {
    const { probe, node } = await startProbe(
      {},
      { fixtures: { shell: (_, ctx) => ctx.sleep(30_000).then(() => "late") } },
    );
    const call = probe.toolCall({ timeoutMs: 60 });
    expectAccepted(await probe.call(call));
    const result = await probe.waitForResult(call.callId);
    expect(result).toMatchObject({
      status: "timeout",
      output: "",
      truncated: false,
      error: { code: "timeout" },
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(50);
    expect(node.running).toEqual([]);
    // Cancelling it afterwards finds nothing to stop.
    expect(await probe.cancel(call.callId)).toEqual({
      ok: true,
      result: { running: false },
    });
  });

  test("tool.cancel is idempotent and the call still reports `cancelled`", async () => {
    let late = 0;
    const { probe, node } = await startProbe(
      {},
      {
        fixtures: {
          shell: async (_, ctx) => {
            ctx.progress("stdout", "started\n");
            await new Promise((r) => setTimeout(r, 80)); // ignores the signal
            ctx.progress("stdout", "too late\n");
            late++;
            return "late result";
          },
        },
      },
    );
    const call = probe.toolCall();
    expectAccepted(await probe.call(call));
    await probe.waitFor(() =>
      probe.progress(call.callId).length > 0 ? true : undefined,
    );

    expect(await probe.cancel(call.callId, "user")).toEqual({
      ok: true,
      result: { running: true },
    });
    const result = await probe.waitForResult(call.callId);
    expect(result).toMatchObject({ status: "cancelled", output: "" });
    expect(await probe.cancel(call.callId)).toEqual({
      ok: true,
      result: { running: false },
    });
    expect(
      await probe.cancel(newId("toolCall")), // never heard of it
    ).toEqual({ ok: true, result: { running: false } });
    expect(node.cancels.map((c) => c.running)).toEqual([true, false, false]);
    expect(node.cancels[0]?.reason).toBe("user");

    await sleep(120);
    expect(late).toBe(1); // the tool ran on, but nothing more reached the hub
    expect(probe.results(call.callId)).toHaveLength(1);
    expect(probe.progress(call.callId).map((p) => p.data)).toEqual([
      "started\n",
    ]);
  });

  test("splits long progress into chunks and stops streaming at the per-call cap", async () => {
    const { probe } = await startProbe(
      {},
      {
        fixtures: {
          shell: (args, ctx) => {
            if (args.command === "split") {
              ctx.progress("stdout", "a".repeat(40_000));
              return "split";
            }
            for (let i = 0; i < 600; i++)
              ctx.progress("stderr", "x".repeat(16_000));
            return "flood";
          },
        },
      },
    );
    const split = probe.toolCall({ args: { command: "split" } });
    await probe.call(split);
    const splitResult = await probe.waitForResult(split.callId);
    const chunks = probe.progress(split.callId);
    expect(chunks.map((c) => [c.chunk, c.data.length])).toEqual([
      [0, 16_000],
      [1, 16_000],
      [2, 8_000],
    ]);
    expect(splitResult.truncated).toBe(false);

    const flood = probe.toolCall({ args: { command: "flood" } });
    await probe.call(flood);
    const result = await probe.waitForResult(flood.callId);
    const flooded = probe.progress(flood.callId);
    const bytes = flooded.reduce((n, c) => n + c.data.length, 0);
    expect(bytes).toBeLessThanOrEqual(LIMITS.progressBytesPerCall);
    expect(bytes).toBeGreaterThan(LIMITS.progressBytesPerCall - 16_000);
    expect(flooded.every((c) => c.data.length <= LIMITS.progressChunk)).toBe(
      true,
    );
    expect(flooded.map((c) => c.chunk)).toEqual(flooded.map((_, i) => i));
    expect(result).toMatchObject({
      status: "ok",
      output: "flood",
      truncated: true,
    });
  });

  test("cuts output to the protocol limit and flags it truncated", async () => {
    const hub = await startHub();
    await startNode(hub, {
      fixtures: {
        shell: (args) => {
          switch (args.command) {
            case "exact":
              return "y".repeat(LIMITS.toolOutput);
            case "pairs":
              return `a${"😀".repeat(LIMITS.toolOutput)}`; // never cut inside a pair
            case "flagged":
              return { output: "short", truncated: true };
            default:
              return "x".repeat(LIMITS.toolOutput + 5000);
          }
        },
      },
    });
    const big = await callTool(hub, shell("big"));
    expect(big.output).toHaveLength(LIMITS.toolOutput);
    expect(big.truncated).toBe(true);
    const exact = await callTool(hub, shell("exact"));
    expect(exact.output).toHaveLength(LIMITS.toolOutput);
    expect(exact.truncated).toBe(false);
    const pairs = await callTool(hub, shell("pairs"));
    expect(pairs.output).toHaveLength(LIMITS.toolOutput - 1);
    expect(pairs.output.isWellFormed()).toBe(true);
    expect(pairs.truncated).toBe(true);
    const flagged = await callTool(hub, shell("flagged"));
    expect(flagged).toMatchObject({ output: "short", truncated: true });
  });
});

// ── Injected errors ─────────────────────────────────────────────────────────────

describe("injected errors", () => {
  test("error_result: an error result, optionally only the first N times", async () => {
    const hub = await startHub();
    const node = await startNode(hub, {
      errors: {
        shell: {
          kind: "error_result",
          code: "boom",
          message: "it broke",
          exitCode: 2,
          output: "partial\n",
          times: 1,
        },
      },
    });
    expect(await callTool(hub, shell("echo a"))).toMatchObject({
      status: "error",
      output: "partial\n",
      exitCode: 2,
      error: { code: "boom", message: "it broke" },
    });
    expect(await callTool(hub, shell("echo b"))).toMatchObject({
      status: "ok",
      output: "b\n",
    });
    // Errors can be set later, for every tool, for the calls that match.
    node.errors["*"] = {
      kind: "error_result",
      when: (call) => call.args.command === "echo c",
    };
    expect((await callTool(hub, shell("echo c"))).status).toBe("error");
    expect((await callTool(hub, shell("echo d"))).status).toBe("ok");
  });

  test("throw: the node blows up while running the tool", async () => {
    const hub = await startHub();
    await startNode(hub, {
      errors: { shell: { kind: "throw", message: "kaboom" } },
      fixtures: {
        files_list: () => {
          throw new Error("responder threw");
        },
      },
    });
    expect(await callTool(hub, shell("echo a"))).toMatchObject({
      status: "error",
      error: { code: "internal", message: "kaboom" },
    });
    expect(
      await callTool(hub, {
        tool: "files_list",
        args: { path: "~" },
        deviceId: fixtures.ids.vm,
        risk: "read",
      }),
    ).toMatchObject({
      status: "error",
      error: { code: "internal", message: "responder threw" },
    });
  });

  test("rpc_error: tool.call itself fails", async () => {
    const { probe, node } = await startProbe(
      {},
      { errors: { shell: { kind: "rpc_error", message: "nope", times: 1 } } },
    );
    const reply = await probe.call(probe.toolCall());
    expectRefused(reply, ErrorCode.Internal, "injected");
    expect(node.calls[0]?.accepted).toBe(false);
    expectAccepted(await probe.call(probe.toolCall())); // times: 1
  });

  test("never_answer: a wedged node ignores timeouts and cancels", async () => {
    const { probe, node } = await startProbe(
      {},
      { errors: { shell: { kind: "never_answer" } } },
    );
    const call = probe.toolCall({ timeoutMs: 40 });
    expectAccepted(await probe.call(call));
    expect(await probe.cancel(call.callId)).toEqual({
      ok: true,
      result: { running: true },
    });
    await sleep(120);
    expect(probe.results(call.callId)).toEqual([]);
    expect(probe.progress(call.callId)).toEqual([]);
    expect(node.running).toEqual([call.callId]);
    await node.disconnect();
    expect(node.running).toEqual([]);
  });

  test("never_answer at accept: tool.call gets no answer at all", async () => {
    const { probe, node } = await startProbe(
      {},
      { errors: { shell: { kind: "never_answer", at: "accept" } } },
    );
    const pending = probe.call(probe.toolCall());
    const winner = await Promise.race([
      pending,
      sleep(150).then(() => "silence"),
    ]);
    expect(winner).toBe("silence");
    expect(node.calls).toHaveLength(1);
    expect(node.calls[0]?.accepted).toBe(false);
    expect(node.calls[0]?.refusal).toBeUndefined();
  });

  test("drop_connection mid-call: the result waits and is resent after reconnecting", async () => {
    const hub = await startHub();
    const node = await startNode(hub, {
      reconnect: { initialMs: 10, maxMs: 40 },
      latencyMs: 40,
      errors: { shell: { kind: "drop_connection", times: 1 } },
    });
    const outcome = await callTool(hub, shell("echo survived"));
    // The hub lost the node, so it reported the call as failed...
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "node_disconnected" },
    });
    // ...but the node finished the call, kept the result and resent it on the new connection.
    const result = await node.waitForResult(outcome.callId, { acked: true });
    expect(result).toMatchObject({ status: "ok", output: "survived\n" });
    expect(node.connections).toBe(2);
    const sent = hub.received.filter(
      (c) =>
        c.method === "tool.result" &&
        (c.params as ToolResultParams).callId === outcome.callId,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.connectionId).toBe(
      hub.received.filter((c) => c.method === "node.hello")[1]?.connectionId,
    );
    expect(node.results[0]?.sends).toBe(1);
    expect(node.unacked).toEqual([]);
  });

  // Skipped on Windows: `at: "after_result"` drops the socket in the same tick as the write, so
  // whether the frame reaches the hub before the teardown is a race. Linux flushes first and the
  // scenario runs as intended; Windows discards the buffered frame, so the hub reports
  // `node_disconnected` and a *different* scenario is being tested. Modelling "the result arrived
  // and the ack was lost" needs a deterministic way to suppress the ack — the fixture already has
  // `ackResults: false` — which is a decision for the fake node's owner (P-05), not a portability
  // fix. Found by the D-01 matrix; recorded on P-05.
  test.skipIf(process.platform === "win32")(
    "drop_connection after the result: the lost ack means a duplicate the hub acks anyway",
    async () => {
      const hub = await startHub();
      const node = await startNode(hub, {
        reconnect: { initialMs: 10, maxMs: 40 },
        errors: {
          shell: { kind: "drop_connection", at: "after_result", times: 1 },
        },
      });
      const outcome = await callTool(hub, shell("echo twice"));
      expect(outcome).toMatchObject({
        via: "node",
        status: "ok",
        output: "twice\n",
      });
      await node.waitForResult(outcome.callId, { acked: true });
      const sent = hub.received.filter(
        (c) =>
          c.method === "tool.result" &&
          (c.params as ToolResultParams).callId === outcome.callId,
      );
      expect(sent).toHaveLength(2);
      expect(sent[0]?.params).toEqual(sent[1]?.params);
      expect(sent[0]?.connectionId).not.toBe(sent[1]?.connectionId);
      expect(node.results[0]?.sends).toBe(2);
    },
  );
});

// ── Reconnect and resend ────────────────────────────────────────────────────────

describe("reconnecting", () => {
  test("resends results the hub never acked, in order, after re-authenticating", async () => {
    const { probe, node } = await startProbe(
      { ackResults: false },
      { reconnect: { initialMs: 10, maxMs: 40 } },
    );
    const a = probe.toolCall({ args: { command: "echo a" } });
    const b = probe.toolCall({ args: { command: "echo b" } });
    await probe.call(a);
    await probe.call(b);
    await probe.waitForResult(a.callId);
    await probe.waitForResult(b.callId);
    expect(node.unacked.map((r) => r.callId)).toEqual([a.callId, b.callId]);
    expect(node.results.map((r) => [r.sends, r.acked])).toEqual([
      [1, false],
      [1, false],
    ]);

    probe.ackResults = true;
    probe.drop();
    await node.waitForConnection(2);
    await node.waitForResult(b.callId, { acked: true });
    await node.waitForResult(a.callId, { acked: true });

    // The same results again, in the same order, on the second connection.
    const resent = probe.received.filter(
      (r) => r.method === "tool.result" && r.connection === 2,
    );
    expect(resent.map((r) => (r.params as ToolResultParams).callId)).toEqual([
      a.callId,
      b.callId,
    ]);
    expect(resent.map((r) => r.params)).toEqual(
      probe.received
        .filter((r) => r.method === "tool.result" && r.connection === 1)
        .map((r) => r.params),
    );
    expect(node.results.map((r) => [r.sends, r.acked])).toEqual([
      [2, true],
      [2, true],
    ]);
    expect(node.unacked).toEqual([]);
    // Re-authenticated before resending.
    const methods = probe.received
      .filter((r) => r.connection === 2)
      .map((r) => r.method);
    expect(methods.slice(0, 2)).toEqual(["node.hello", "node.auth"]);
  });

  test("an unacked result is not resent while the connection stays up", async () => {
    const { probe, node } = await startProbe({ ackResults: false });
    const call = probe.toolCall();
    await probe.call(call);
    await probe.waitForResult(call.callId);
    await sleep(60);
    expect(probe.results(call.callId)).toHaveLength(1);
    expect(node.unacked).toHaveLength(1);
  });

  test("stops resending a result the hub rejects with an error", async () => {
    const { probe, node } = await startProbe(
      { ackResults: false },
      { reconnect: { initialMs: 5 } },
    );
    probe.rejectResults = true;
    const call = probe.toolCall();
    await probe.call(call);
    await eventually(() => node.results[0]?.rejected);
    expect(node.results[0]?.rejected?.code).toBe(ErrorCode.NotFound);
    expect(node.unacked).toEqual([]);

    probe.rejectResults = false;
    probe.ackResults = true;
    probe.drop();
    await node.waitForConnection(2);
    await sleep(40);
    expect(probe.results(call.callId)).toHaveLength(1); // not resent
  });

  test("reconnects with hello and auth after the hub drops it, if asked to", async () => {
    const hub = await startHub();
    const node = await startNode(hub, { reconnect: true });
    expect(hub.disconnectNodes()).toBe(1);
    await node.waitForConnection(2);
    expect(node.state).toBe("connected");
    expect(node.deviceId).toBe(fixtures.ids.vm);
    expect(hub.connectedDevices).toEqual([fixtures.ids.vm]);
    expect(hub.received.filter((c) => c.method === "node.hello")).toHaveLength(
      2,
    );
    // Abrupt drops too, and the node still works afterwards.
    hub.disconnectNodes({ abrupt: true });
    await node.waitForConnection(3);
    expect((await callTool(hub, shell("echo back"))).output).toBe("back\n");
    expect(node.calls.at(-1)?.connection).toBe(3);
  });

  test("dropConnection() simulates a network failure from the node's side", async () => {
    const hub = await startHub();
    const node = await startNode(hub, { reconnect: { initialMs: 5 } });
    node.dropConnection();
    await eventually(
      () => node.state === "reconnecting" || node.connections > 1,
    );
    await node.waitForConnection(2);
    expect(node.connected).toBe(true);
    expect(node.lastClose).toBeDefined();
  });

  test("does not reconnect unless asked to", async () => {
    const hub = await startHub();
    const node = await startNode(hub);
    hub.disconnectNodes();
    await node.waitForState("closed");
    await sleep(60);
    expect(node.connections).toBe(1);
    expect(hub.connectionCount("node")).toBe(0);
    expect(node.lastClose?.code).toBe(1001);
  });

  test("backs off exponentially up to a cap, then gives up after maxAttempts", async () => {
    const { probe, node } = await startProbe(
      {},
      { reconnect: { initialMs: 30, maxMs: 90, factor: 2, maxAttempts: 4 } },
    );
    probe.refuseUpgrades = true;
    probe.drop();
    await node.waitForState("closed");
    // attempt 0 was the initial connection, then four failed retries.
    expect(probe.attempts).toHaveLength(5);
    const gaps = probe.attempts
      .slice(1)
      .map((t, i) => t - (probe.attempts[i] ?? t));
    expect(gaps[0]).toBeGreaterThanOrEqual(24); // 30 (from the drop)
    expect(gaps[1]).toBeGreaterThanOrEqual(48); // 60
    expect(gaps[2]).toBeGreaterThanOrEqual(72); // 90 (capped, not 120)
    expect(gaps[3]).toBeGreaterThanOrEqual(72);
    expect(gaps[3]).toBeLessThan(400);
    expect(node.lastError).toBeInstanceOf(Error);
    expect(node.connections).toBe(1);
  });

  test("keeps retrying until the hub is back", async () => {
    const { probe, node } = await startProbe(
      {},
      { reconnect: { initialMs: 10, maxMs: 30 } },
    );
    probe.refuseUpgrades = true;
    probe.drop();
    await eventually(() => probe.attempts.length >= 4);
    expect(node.state).toBe("reconnecting");
    probe.refuseUpgrades = false;
    await node.waitForConnection(2);
    expect(node.state).toBe("connected");
  });

  test("a close with 1008 (replaced by a newer connection) is final", async () => {
    const hub = await startHub();
    const first = await startNode(hub, { reconnect: { initialMs: 5 } });
    const second = await startNode(hub, { reconnect: { initialMs: 5 } });
    expect(second.deviceId).toBe(first.deviceId);
    await first.waitForState("closed");
    expect(first.lastClose?.code).toBe(1008);
    await sleep(80);
    // No ping-pong: the older node stays gone and the newer one is undisturbed.
    expect(first.connections).toBe(1);
    expect(second.connections).toBe(1);
    expect(second.connected).toBe(true);
  });

  test("disconnect() during a backoff stops the reconnect loop", async () => {
    const hub = await startHub();
    const node = await startNode(hub, { reconnect: { initialMs: 5_000 } });
    hub.disconnectNodes();
    await node.waitForState("reconnecting");
    const started = Date.now();
    await node.disconnect();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(node.state).toBe("closed");
  });
});

// ── A client for the cancel test ────────────────────────────────────────────────

async function openClient(hub: FakeHub) {
  const ws = new WebSocket(hub.clientUrl);
  sockets.push(ws);
  const waiting = new Map<RpcId, (r: Reply) => void>();
  ws.addEventListener("message", (e) => {
    const frame = decodeFrame(e.data as string);
    if (frame.kind !== "result" && frame.kind !== "error") return;
    if (frame.id === null) return;
    waiting.get(frame.id)?.(
      frame.kind === "result"
        ? { ok: true, result: frame.result }
        : { ok: false, error: frame.error },
    );
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("client failed")), {
      once: true,
    });
  });
  let nextId = 1;
  const request = <M extends RequestMethods<typeof ClientToHub>>(
    method: M,
    params: ParamsIn<typeof ClientToHub, M>,
  ) =>
    new Promise<Reply>((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      ws.send(encodeRequest(ClientToHub, method, id, params));
    });
  await request("client.hello", {
    protocolVersion: PROTOCOL_VERSION,
    client: { name: "fake-node.test", version: "0.0.0" },
  });
  await request("client.auth", { method: "token", token: hub.clientToken });
  return { request };
}

// ── RD-01: a browser handover ───────────────────────────────────────────────────

describe("RD-01 a fake browser handover", () => {
  test("ask_person asks the hub, records the person's events, and returns the page on Done", async () => {
    const hub = await startHub();
    await startNode(hub, { tools: ["browser"] });
    const callId = "call_fakeover01" as ToolCallId;
    const playing = callTool(hub, {
      tool: "browser",
      args: {
        action: "ask_person",
        reason: "a CAPTCHA is in the way",
        url: "https://example.test/login",
      },
      deviceId: fixtures.ids.vm,
      risk: "exec",
      callId,
    });

    // The node only answers once the Hub mints the help; retry until it did.
    let helpId: BrowserHelpId | undefined;
    const until = Date.now() + 3000;
    while (helpId === undefined && Date.now() < until) {
      try {
        helpId = await hub.takeover(callId, {
          kind: "watch",
          viewport: { width: 390, height: 844 },
        });
      } catch {
        await sleep(10);
      }
    }
    if (!helpId) throw new Error("the fake node never opened a handover");

    const node = nodes.at(-1);
    if (!node) throw new Error("no node");
    node.sendTakeoverFrame(callId, helpId, 0);
    await hub.takeover(callId, {
      kind: "input",
      event: { kind: "text", text: "hunter2-SECRET" },
    });
    await hub.takeover(callId, { kind: "finish", outcome: "done" });

    const outcome = await playing;
    expect(outcome.via).toBe("node");
    expect(outcome.output).toContain(
      "The person finished; here is the page now:",
    );
    const inbound = node.takeoverFor(callId);
    expect(inbound.map((e) => e.kind)).toEqual(["watch", "input", "finish"]);
    expect(inbound.find((e) => e.kind === "input")).toMatchObject({
      event: { kind: "text", text: "hunter2-SECRET" },
    });
    // The result never carries what was typed; only the page.
    expect(JSON.stringify(outcome)).not.toContain("hunter2-SECRET");
  });
});

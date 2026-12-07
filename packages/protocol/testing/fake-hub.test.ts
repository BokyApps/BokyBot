import { afterEach, describe, expect, test } from "bun:test";
import type {
  DecodedFrame,
  EventOf,
  MethodTable,
  ParamsIn,
  Project,
  RequestMethods,
  Routine,
  RpcErrorBody,
  RpcId,
  Run,
  ToolCallParams,
  TraceStep,
} from "../src/index.ts";
import {
  AttachmentId,
  ClientToHub,
  type DeviceCertificate,
  type DeviceId,
  decodeFrame,
  deriveSessionId,
  deviceCertificateSigningInput,
  deviceCheckCode,
  deviceRegisterSigningInput,
  ErrorCode,
  Event,
  encodeRequest,
  encodeResult,
  exportPublicKey,
  generateSigningKeyPair,
  HubToNode,
  keyFingerprint,
  LIMITS,
  NodeToHub,
  newNonce,
  nodeAuthSigningInput,
  PROTOCOL_VERSION,
  parseInbound,
  parseResult,
  RoutineId,
  RunId,
  sign,
  toolCallSigningInput,
  verify,
} from "../src/index.ts";
import {
  DEFAULT_CLIENT_TOKEN,
  DEFAULT_NODE_TOKEN,
  FakeHub,
  type FakeHubOptions,
  type NewEvent,
  type ScriptItem,
} from "./fake-hub.ts";
import * as fixtures from "./fixtures.ts";

// ── Test peers: real WebSockets, real codec ─────────────────────────────────────

type Reply = { ok: true; result: unknown } | { ok: false; error: RpcErrorBody };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class Peer<Out extends MethodTable> {
  readonly frames: DecodedFrame[] = [];
  closeInfo: { code: number; reason: string } | undefined;
  /** Called for every frame as it arrives (to answer requests from the hub). */
  onFrame: ((frame: DecodedFrame) => void) | undefined;
  private requestId = 1;
  private consumed = 0;
  private readonly issued = new Set<RpcId>();
  private readonly wakers = new Set<() => void>();

  private constructor(
    readonly ws: WebSocket,
    private readonly out: Out,
  ) {}

  static async open<Out extends MethodTable>(
    url: string,
    out: Out,
  ): Promise<Peer<Out>> {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    const peer = new Peer(ws, out);
    ws.addEventListener("message", (e) => {
      const data = typeof e.data === "string" ? e.data : new Uint8Array(e.data);
      const frame = decodeFrame(data);
      peer.frames.push(frame);
      peer.onFrame?.(frame);
      peer.wake();
    });
    ws.addEventListener("close", (e) => {
      peer.closeInfo = { code: e.code, reason: e.reason };
      peer.wake();
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("connect failed")), {
        once: true,
      });
    });
    return peer;
  }

  private wake() {
    for (const w of [...this.wakers]) w();
  }

  nextId(): number {
    return this.requestId++;
  }

  /** Polls `find` whenever something happens on the socket. */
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
        reject(new Error("timed out waiting on the socket"));
      }, ms);
      this.wakers.add(attempt);
      attempt();
    });
  }

  /** Sends a request built with the real codec and waits for its reply. */
  async request<M extends RequestMethods<Out>>(
    method: M,
    params: ParamsIn<Out, M>,
  ): Promise<Reply> {
    const id = this.nextId();
    this.issued.add(id);
    this.ws.send(encodeRequest(this.out, method, id, params));
    return this.reply(id);
  }

  async reply(id: RpcId): Promise<Reply> {
    const frame = await this.waitFor(() =>
      this.frames.find(
        (f) => (f.kind === "result" || f.kind === "error") && f.id === id,
      ),
    );
    return frame.kind === "result"
      ? { ok: true, result: frame.result }
      : frame.kind === "error"
        ? { ok: false, error: frame.error }
        : { ok: false, error: { code: 0, message: "unreachable" } };
  }

  /** The next frame that isn't a reply to a `request()`, in arrival order. */
  async next(): Promise<DecodedFrame> {
    const mine = (f: DecodedFrame) =>
      (f.kind === "result" || f.kind === "error") &&
      f.id !== null &&
      this.issued.has(f.id);
    const frame = await this.waitFor(() =>
      this.frames.slice(this.consumed).find((f) => !mine(f)),
    );
    this.consumed = this.frames.indexOf(frame) + 1;
    return frame;
  }

  sendRaw(data: string | Uint8Array): void {
    this.ws.send(data);
  }

  /** The `event` notifications received so far, parsed with the real schema. */
  get events(): Event[] {
    return this.frames.flatMap((f) =>
      f.kind === "notification" && f.method === "event"
        ? [Event.parse(f.params)]
        : [],
    );
  }

  waitForEvent<T extends Event>(
    find: (e: Event) => e is T,
    ms?: number,
  ): Promise<T> {
    return this.waitFor(() => this.events.find(find), ms);
  }

  get closed(): Promise<{ code: number; reason: string }> {
    return this.waitFor(() => this.closeInfo);
  }

  close() {
    this.ws.close();
  }
}

type ClientPeer = Peer<typeof ClientToHub>;
type NodePeer = Peer<typeof NodeToHub>;

const hubs: FakeHub[] = [];
const peers: Peer<MethodTable>[] = [];

afterEach(async () => {
  for (const p of peers.splice(0)) p.close();
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

async function startHub(options: FakeHubOptions = {}): Promise<FakeHub> {
  const hub = await FakeHub.start(options);
  hubs.push(hub);
  return hub;
}

async function openClient(hub: FakeHub): Promise<ClientPeer> {
  const peer = await Peer.open(hub.clientUrl, ClientToHub);
  peers.push(peer as Peer<MethodTable>);
  return peer;
}

async function openNode(hub: FakeHub): Promise<NodePeer> {
  const peer = await Peer.open(hub.nodeUrl, NodeToHub);
  peers.push(peer as Peer<MethodTable>);
  return peer;
}

const hello = {
  protocolVersion: PROTOCOL_VERSION,
  client: { name: "fake-hub.test", version: "0.0.0" },
};

/** Connects, says hello, authenticates and (optionally) subscribes from `cursor`. */
async function connectClient(
  hub: FakeHub,
  cursor?: number,
): Promise<ClientPeer> {
  const peer = await openClient(hub);
  expect((await peer.request("client.hello", hello)).ok).toBe(true);
  const auth = await peer.request("client.auth", {
    method: "token",
    token: hub.clientToken,
  });
  expect(auth.ok).toBe(true);
  if (cursor !== undefined) {
    const sub = await peer.request("client.subscribe", { cursor });
    expect(sub.ok).toBe(true);
  }
  return peer;
}

/** Connects a node as the device `info` belongs to. */
async function connectNode(
  hub: FakeHub,
  info: typeof fixtures.vmInfo = fixtures.vmInfo,
): Promise<NodePeer> {
  const peer = await openNode(hub);
  const h = await peer.request("node.hello", {
    protocolVersion: PROTOCOL_VERSION,
    device: info,
    tools: ["files_list", "files_write"],
  });
  expect(h.ok).toBe(true);
  const auth = await peer.request("node.auth", {
    method: "token",
    token: hub.nodeToken,
  });
  expect(auth.ok).toBe(true);
  return peer;
}

let chatCounter = 0;

/** `chat.send` to a new conversation with the sample bot. */
async function chat(
  peer: ClientPeer,
  extra: { text?: string; clientMessageId?: string } = {},
) {
  const r = await peer.request("chat.send", {
    clientMessageId: extra.clientMessageId ?? `client-msg-${++chatCounter}`,
    botId: fixtures.ids.boss,
    text: extra.text ?? fixtures.userMessage.text,
  });
  expect(r.ok).toBe(true);
  if (!r.ok) throw new Error("chat.send failed");
  return r.result as {
    conversationId: string;
    messageId: string;
    runId: string;
  };
}

function expectError(reply: Reply, code: number) {
  expect(reply.ok).toBe(false);
  if (!reply.ok) expect(reply.error.code).toBe(code);
}

const isRunFinished = (e: Event): e is EventOf<"run.finished"> =>
  e.type === "run.finished";

const traceSteps = (events: Event[]): TraceStep[] =>
  events.flatMap((e) => (e.type === "trace.step" ? [e.data.step] : []));

const types = (events: Event[]) => events.map((e) => e.type);

const deviceEvent = (n: number): NewEvent => ({
  type: "device.status",
  data: { deviceId: fixtures.ids.vm, status: "online", lastSeenAt: n },
});

/** Answers every `tool.call` with `accepted` and then a `tool.result`. */
function answerToolCalls(
  peer: NodePeer,
  output: (params: { tool: string; args: Record<string, unknown> }) => string,
) {
  const calls: ToolCallParams[] = [];
  peer.onFrame = (frame) => {
    if (frame.kind !== "request") return;
    const parsed = parseInbound(HubToNode, frame);
    if (!parsed.ok || parsed.msg.method !== "tool.call") return;
    calls.push(parsed.msg.params);
    const p = parsed.msg.params;
    peer.sendRaw(
      encodeResult(HubToNode, "tool.call", frame.id, { accepted: true }),
    );
    peer.sendRaw(
      encodeRequest(NodeToHub, "tool.result", peer.nextId(), {
        callId: p.callId,
        status: "ok",
        output: output(p),
        durationMs: 5,
      }),
    );
  };
  return calls;
}

// ── Handshake and auth ──────────────────────────────────────────────────────────

describe("handshake and auth", () => {
  test("binds loopback on a random port and serves both endpoints", async () => {
    const hub = await startHub();
    expect(hub.port).toBeGreaterThan(0);
    expect(hub.url).toBe(`ws://127.0.0.1:${hub.port}`);
    expect(hub.clientUrl).toBe(`${hub.url}/ws/client`);
    expect(hub.nodeUrl).toBe(`${hub.url}/ws/node`);
    expect(hub.clientToken).toBe(DEFAULT_CLIENT_TOKEN);
    expect(hub.nodeToken).toBe(DEFAULT_NODE_TOKEN);
    await openClient(hub);
    await openNode(hub);
    expect(hub.connectionCount("client")).toBe(1);
    expect(hub.connectionCount("node")).toBe(1);
    const other = await startHub();
    expect(other.port).not.toBe(hub.port);
  });

  test("other paths and plain HTTP are refused", async () => {
    const hub = await startHub();
    const http = hub.url.replace("ws:", "http:");
    expect((await fetch(`${http}/nope`)).status).toBe(404);
    expect((await fetch(`${http}/ws/client`)).status).toBe(426);
    expect(Peer.open(`${hub.url}/ws/other`, ClientToHub)).rejects.toThrow();
  });

  test("hello, auth and subscribe, with results the real schemas accept", async () => {
    const hub = await startHub();
    const peer = await openClient(hub);

    const h = await peer.request("client.hello", hello);
    expect(h.ok && parseResult(ClientToHub, "client.hello", h.result).ok).toBe(
      true,
    );
    if (!h.ok) throw new Error("hello failed");
    expect(h.result).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      maxFrameBytes: LIMITS.frameBytes,
    });
    expect((h.result as { nonce: string }).nonce.length).toBeGreaterThanOrEqual(
      16,
    );

    const auth = await peer.request("client.auth", {
      method: "token",
      token: hub.clientToken,
    });
    expect(
      auth.ok && parseResult(ClientToHub, "client.auth", auth.result).ok,
    ).toBe(true);
    expect(auth).toMatchObject({
      ok: true,
      result: { user: { id: fixtures.owner.id } },
    });

    expect(await peer.request("client.subscribe", { cursor: 0 })).toEqual({
      ok: true,
      result: { headSeq: 0 },
    });
  });

  test("the nonce is fresh per connection", async () => {
    const hub = await startHub();
    const nonce = async () => {
      const r = await (await openClient(hub)).request("client.hello", hello);
      return r.ok ? (r.result as { nonce: string }).nonce : "";
    };
    expect(await nonce()).not.toBe(await nonce());
  });

  test("a wrong token gets Unauthenticated and the connection closes", async () => {
    const hub = await startHub();
    const peer = await openClient(hub);
    await peer.request("client.hello", hello);
    const r = await peer.request("client.auth", {
      method: "token",
      token: "not-the-token",
    });
    expectError(r, ErrorCode.Unauthenticated);
    expect((await peer.closed).code).toBe(1008);
    expect(hub.connectionCount()).toBe(0);
  });

  test("tokens are per role", async () => {
    const hub = await startHub();
    const client = await openClient(hub);
    await client.request("client.hello", hello);
    expectError(
      await client.request("client.auth", {
        method: "token",
        token: hub.nodeToken,
      }),
      ErrorCode.Unauthenticated,
    );

    const node = await openNode(hub);
    await node.request("node.hello", {
      protocolVersion: PROTOCOL_VERSION,
      device: fixtures.vmInfo,
    });
    expectError(
      await node.request("node.auth", {
        method: "token",
        token: hub.clientToken,
      }),
      ErrorCode.Unauthenticated,
    );
    expect((await node.closed).code).toBe(1008);
  });

  test("tokens are configurable", async () => {
    const hub = await startHub({
      clientToken: "my-client",
      nodeToken: "my-node",
    });
    const peer = await openClient(hub);
    await peer.request("client.hello", hello);
    expectError(
      await peer.request("client.auth", {
        method: "token",
        token: DEFAULT_CLIENT_TOKEN,
      }),
      ErrorCode.Unauthenticated,
    );
    const good = await openClient(hub);
    await good.request("client.hello", hello);
    expect(
      (
        await good.request("client.auth", {
          method: "token",
          token: "my-client",
        })
      ).ok,
    ).toBe(true);
  });

  test("anything but hello, auth and ping before auth gets Unauthenticated and a close", async () => {
    const hub = await startHub();
    const peer = await openClient(hub);
    expectError(
      await peer.request("client.subscribe", { cursor: 0 }),
      ErrorCode.Unauthenticated,
    );
    expect((await peer.closed).code).toBe(1008);
    expect(hub.received).toEqual([]);
  });

  test("an unauthenticated notification is not answered, but closes the connection", async () => {
    const hub = await startHub();
    const peer = await openClient(hub);
    peer.sendRaw(
      JSON.stringify({ jsonrpc: "2.0", method: "chat.send", params: {} }),
    );
    expect((await peer.closed).code).toBe(1008);
    expect(peer.frames).toEqual([]);
  });

  test("ping works before auth", async () => {
    const hub = await startHub();
    const peer = await openClient(hub);
    expect(await peer.request("ping", { t: 42 })).toEqual({
      ok: true,
      result: { t: 42 },
    });
    expect(peer.closeInfo).toBeUndefined();
  });

  test("auth before hello, and a second hello, are rejected without closing", async () => {
    const hub = await startHub();
    const peer = await openClient(hub);
    expectError(
      await peer.request("client.auth", {
        method: "token",
        token: hub.clientToken,
      }),
      ErrorCode.InvalidRequest,
    );
    expect((await peer.request("client.hello", hello)).ok).toBe(true);
    expectError(
      await peer.request("client.hello", hello),
      ErrorCode.InvalidRequest,
    );
    expect(
      (
        await peer.request("client.auth", {
          method: "token",
          token: hub.clientToken,
        })
      ).ok,
    ).toBe(true);
    expectError(
      await peer.request("client.auth", {
        method: "token",
        token: hub.clientToken,
      }),
      ErrorCode.InvalidRequest,
    );
    expect(peer.closeInfo).toBeUndefined();
  });

  test("a protocol version mismatch fails with UnsupportedVersion and closes", async () => {
    const hub = await startHub();
    const peer = await openClient(hub);
    const r = await peer.request("client.hello", {
      ...hello,
      protocolVersion: PROTOCOL_VERSION + 1,
    });
    expectError(r, ErrorCode.UnsupportedVersion);
    expect((await peer.closed).code).toBe(1008);
  });

  test("a connection that never authenticates is closed", async () => {
    const hub = await startHub({ authTimeoutMs: 40 });
    const peer = await openClient(hub);
    expect(await peer.closed).toMatchObject({
      code: 1008,
      reason: "auth timeout",
    });
  });

  test("auth tokens are redacted in `received`", async () => {
    const hub = await startHub();
    await connectClient(hub);
    const auth = hub.received.find((c) => c.method === "client.auth");
    expect(JSON.stringify(auth)).not.toContain(hub.clientToken);
    expect(hub.received.map((c) => c.method)).toEqual([
      "client.hello",
      "client.auth",
    ]);
  });

  test("a node with an unknown hostname gets the first free device, then Forbidden", async () => {
    const hub = await startHub();
    const stranger = { ...fixtures.vmInfo, hostname: "stranger" };
    const deviceOf = async () => {
      const node = await openNode(hub);
      await node.request("node.hello", {
        protocolVersion: PROTOCOL_VERSION,
        device: stranger,
      });
      return {
        node,
        auth: await node.request("node.auth", {
          method: "token",
          token: hub.nodeToken,
        }),
      };
    };
    const ids: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const { auth } = await deviceOf();
      ids.push(auth.ok ? (auth.result as { deviceId: string }).deviceId : auth);
    }
    expect(ids).toEqual([fixtures.ids.vm, fixtures.ids.pc, fixtures.ids.phone]);
    const { node, auth } = await deviceOf();
    expectError(auth, ErrorCode.Forbidden);
    expect((await node.closed).code).toBe(1008);
  });
});

// ── Event stream ────────────────────────────────────────────────────────────────

describe("event stream", () => {
  test("subscribe replays from the cursor, answers headSeq first, then goes live", async () => {
    const hub = await startHub();
    for (let n = 1; n <= 5; n++) hub.emit(deviceEvent(n));
    const peer = await connectClient(hub);

    const sub = await peer.request("client.subscribe", { cursor: 2 });
    expect(sub).toEqual({ ok: true, result: { headSeq: 5 } });
    await peer.waitFor(() => (peer.events.length >= 3 ? true : undefined));
    expect(peer.events.map((e) => e.seq)).toEqual([3, 4, 5]);

    // the reply came before the replay, and live events follow
    const firstEvent = peer.frames.findIndex((f) => f.kind === "notification");
    expect(peer.frames[firstEvent - 1]).toMatchObject({ kind: "result" });
    hub.emit(deviceEvent(6));
    await peer.waitFor(() => (peer.events.length >= 4 ? true : undefined));
    expect(peer.events.map((e) => e.seq)).toEqual([3, 4, 5, 6]);
  });

  test("a caught-up cursor replays nothing; events before subscribing are not pushed", async () => {
    const hub = await startHub();
    hub.emit(deviceEvent(1));
    const peer = await connectClient(hub);
    hub.emit(deviceEvent(2)); // not subscribed yet
    expect(await peer.request("client.subscribe", { cursor: 2 })).toEqual({
      ok: true,
      result: { headSeq: 2 },
    });
    hub.emit(deviceEvent(3));
    await peer.waitFor(() => (peer.events.length >= 1 ? true : undefined));
    expect(peer.events.map((e) => e.seq)).toEqual([3]);
  });

  test("the hub assigns seq and ts; explicit seq may leave gaps but never go backwards", async () => {
    const hub = await startHub({ now: () => 1234 });
    const a = hub.emit(deviceEvent(1));
    expect(a).toMatchObject({ seq: 1, ts: 1234 });
    expect(hub.emit({ ...deviceEvent(2), seq: 10 }).seq).toBe(10);
    expect(hub.emit(deviceEvent(3)).seq).toBe(11);
    expect(() => hub.emit({ ...deviceEvent(4), seq: 11 })).toThrow();
    expect(hub.headSeq).toBe(11);

    const peer = await connectClient(hub, 1);
    await peer.waitFor(() => (peer.events.length >= 2 ? true : undefined));
    expect(peer.events.map((e) => e.seq)).toEqual([10, 11]);
  });

  test("emit refuses an invalid event instead of logging it", async () => {
    const hub = await startHub();
    expect(() =>
      hub.emit({
        type: "device.status",
        data: { deviceId: "nope", status: "online" },
      } as unknown as NewEvent),
    ).toThrow();
    expect(hub.headSeq).toBe(0);
    expect(hub.log).toEqual([]);
  });

  test("a cursor older than the log gets CursorExpired", async () => {
    const hub = await startHub();
    for (let n = 1; n <= 5; n++) hub.emit(deviceEvent(n));
    hub.truncateLog(2); // keeps seq 4 and 5
    const peer = await connectClient(hub);

    expectError(
      await peer.request("client.subscribe", { cursor: 0 }),
      ErrorCode.CursorExpired,
    );
    expectError(
      await peer.request("client.subscribe", { cursor: 2 }),
      ErrorCode.CursorExpired,
    );
    // a failed subscribe doesn't subscribe
    hub.emit(deviceEvent(6));
    await sleep(30);
    expect(peer.events).toEqual([]);

    // the oldest cursor that still works is the last dropped seq
    expect(await peer.request("client.subscribe", { cursor: 3 })).toEqual({
      ok: true,
      result: { headSeq: 6 },
    });
    await peer.waitFor(() => (peer.events.length >= 3 ? true : undefined));
    expect(peer.events.map((e) => e.seq)).toEqual([4, 5, 6]);
  });

  test("a cursor ahead of the log also gets CursorExpired (restart from 0)", async () => {
    const hub = await startHub();
    hub.emit(deviceEvent(1));
    const peer = await connectClient(hub);
    expectError(
      await peer.request("client.subscribe", { cursor: 57 }),
      ErrorCode.CursorExpired,
    );
    expect((await peer.request("client.subscribe", { cursor: 0 })).ok).toBe(
      true,
    );
  });

  test("maxLogEvents makes old cursors expire", async () => {
    const hub = await startHub({ maxLogEvents: 3 });
    for (let n = 1; n <= 6; n++) hub.emit(deviceEvent(n));
    expect(hub.log.map((e) => e.seq)).toEqual([4, 5, 6]);
    const peer = await connectClient(hub);
    expectError(
      await peer.request("client.subscribe", { cursor: 1 }),
      ErrorCode.CursorExpired,
    );
    expect((await peer.request("client.subscribe", { cursor: 3 })).ok).toBe(
      true,
    );
  });

  test("initialEvents seed the log", async () => {
    const hub = await startHub({
      initialEvents: [deviceEvent(1), deviceEvent(2)],
    });
    expect(hub.headSeq).toBe(2);
    const peer = await connectClient(hub, 0);
    await peer.waitFor(() => (peer.events.length >= 2 ? true : undefined));
    expect(peer.events.map((e) => e.seq)).toEqual([1, 2]);
  });

  test("hub.play pushes a script of events and delays to subscribed clients", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub, 0);
    const script: ScriptItem[] = [
      deviceEvent(1),
      { delayMs: 30 },
      deviceEvent(2),
    ];
    const started = Date.now();
    await hub.play(script);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    await peer.waitFor(() => (peer.events.length >= 2 ? true : undefined));
    expect(peer.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(hub.headSeq).toBe(2);
  });

  test("replaying the fixture stream reproduces the fixture events", async () => {
    const hub = await startHub();
    for (const e of fixtures.events) hub.emit(e);
    expect(hub.log).toEqual(fixtures.events);
    const peer = await connectClient(hub, 0);
    await peer.waitFor(() =>
      peer.events.length >= fixtures.events.length ? true : undefined,
    );
    expect(peer.events).toEqual(fixtures.events);
  });
});

// ── The scripted run ────────────────────────────────────────────────────────────

describe("scripted run", () => {
  test("chat.send plays the default script in order", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub, 0);
    const sent = await chat(peer);
    await peer.waitForEvent(isRunFinished);
    const events = peer.events;

    expect(types(events)).toEqual([
      "conversation.created",
      "message.created", // the user's message
      "run.started",
      "trace.step", // reasoning, open
      "trace.step", // reasoning, ended
      ...Array(3).fill(["trace.step", "trace.step", "trace.step"]).flat(),
      "message.created", // the final answer, streaming
      "message.updated", // the final answer, complete
      "run.finished",
    ]);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(hub.log).toEqual(events);

    // ids from chat.send tie everything together
    const [conversation, userMessage, started] = events;
    expect(conversation?.type === "conversation.created").toBe(true);
    if (
      conversation?.type !== "conversation.created" ||
      userMessage?.type !== "message.created" ||
      started?.type !== "run.started"
    ) {
      throw new Error("unexpected order");
    }
    expect(conversation.data.conversation.id).toBe(
      sent.conversationId as never,
    );
    expect(conversation.data.conversation.botId).toBe(fixtures.ids.boss);
    expect(userMessage.data.message).toMatchObject({
      id: sent.messageId,
      role: "user",
      final: true,
      text: fixtures.userMessage.text,
    });
    expect(started.data.run).toMatchObject({
      id: sent.runId,
      status: "running",
      triggerMessageId: sent.messageId,
      conversationId: sent.conversationId,
    });
    const finished = events.at(-1);
    expect(
      finished?.type === "run.finished" && finished.data.run,
    ).toMatchObject({
      id: sent.runId,
      status: "succeeded",
    });
  });

  test("the trace has reasoning and 3 tool calls on 2 devices, and every step ends", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub, 0);
    await chat(peer);
    await peer.waitForEvent(isRunFinished);
    const sent = traceSteps(peer.events);

    // reasoning and tool_call are sent twice (open, then with endedAt); tool_result once, ended
    const byId = Map.groupBy(sent, (s) => s.id);
    expect(byId.size).toBe(7);
    for (const versions of byId.values()) {
      const [first] = versions;
      if (first?.kind === "tool_result") {
        expect(versions).toHaveLength(1);
        expect(first.endedAt).toBeGreaterThanOrEqual(first.startedAt);
      } else {
        expect(versions).toHaveLength(2);
        expect(versions[0]?.endedAt).toBeUndefined();
        expect(versions[1]?.endedAt).toBeGreaterThanOrEqual(
          versions[1]?.startedAt ?? Number.POSITIVE_INFINITY,
        );
      }
    }

    const finalSteps = [...byId.values()].map((v) => v.at(-1) as TraceStep);
    expect(finalSteps.map((s) => s.kind)).toEqual([
      "reasoning",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
    ]);
    expect(finalSteps.map((s) => s.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(finalSteps.every((s) => s.endedAt !== undefined)).toBe(true);

    const calls = finalSteps.filter((s) => s.kind === "tool_call");
    expect(calls.map((c) => c.tool)).toEqual([
      "files_list",
      "files_write",
      "files_list",
    ]);
    expect(calls.map((c) => c.deviceId)).toEqual([
      fixtures.ids.vm,
      fixtures.ids.pc,
      fixtures.ids.pc,
    ]);
    expect(new Set(calls.map((c) => c.deviceId)).size).toBe(2);

    // each result answers its call, on the same device, and is untrusted
    const results = finalSteps.filter((s) => s.kind === "tool_result");
    expect(results.map((r) => r.callId)).toEqual(calls.map((c) => c.callId));
    expect(results.map((r) => r.deviceId)).toEqual(
      calls.map((c) => c.deviceId),
    );
    expect(
      results.every((r) => r.status === "ok" && r.trust === "untrusted"),
    ).toBe(true);
    // simulated output reuses the fixtures' sample
    expect(results[0]?.output).toBe("notes/\nbackup.sh\n");
  });

  test("only the final answer is a message", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub, 0);
    const sent = await chat(peer);
    await peer.waitForEvent(isRunFinished);
    const events = peer.events;

    const messages = events.filter(
      (e) => e.type === "message.created" || e.type === "message.updated",
    );
    expect(messages).toHaveLength(3);
    const [user, created, updated] = messages.map((e) =>
      e.type === "message.created" || e.type === "message.updated"
        ? e.data.message
        : undefined,
    );
    expect(user).toMatchObject({ role: "user", final: true });
    expect(created).toMatchObject({
      role: "assistant",
      final: false,
      runId: sent.runId,
    });
    expect(updated).toMatchObject({
      id: created?.id,
      role: "assistant",
      final: true,
      text: fixtures.answer.text,
      runId: sent.runId,
    });
    expect(fixtures.answer.text.startsWith(created?.text ?? "x")).toBe(true);
    expect(created?.text.length).toBeLessThan(updated?.text.length ?? 0);

    // the answer is the last thing before run.finished, after every trace step
    const lastStep = events.findLastIndex((e) => e.type === "trace.step");
    const createdAt = events.findIndex(
      (e) =>
        e.type === "message.created" && e.data.message.role === "assistant",
    );
    expect(createdAt).toBeGreaterThan(lastStep);
    expect(types(events).slice(createdAt)).toEqual([
      "message.created",
      "message.updated",
      "run.finished",
    ]);

    // nothing from the trace leaked into a message
    const texts = messages.map((m) =>
      m.type === "message.created" || m.type === "message.updated"
        ? m.data.message.text
        : "",
    );
    for (const step of traceSteps(events)) {
      if (step.kind === "reasoning") {
        expect(texts.some((t) => t.includes(step.text))).toBe(false);
      }
    }
  });

  test("a follow-up in the same conversation starts a new run without a new conversation", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub, 0);
    const first = await chat(peer);
    await peer.waitForEvent(isRunFinished);

    const second = await peer.request("chat.send", {
      clientMessageId: "follow-up-1",
      conversationId: first.conversationId as never,
      text: "and again",
    });
    expect(second.ok).toBe(true);
    await peer.waitFor(() =>
      peer.events.filter(isRunFinished).length >= 2 ? true : undefined,
    );
    const events = peer.events;
    expect(
      events.filter((e) => e.type === "conversation.created"),
    ).toHaveLength(1);
    expect(events.filter(isRunFinished)).toHaveLength(2);
    expect(second.ok && (second.result as { runId: string }).runId).not.toBe(
      first.runId,
    );
  });

  test("chat.send errors: unknown bot and unknown conversation are NotFound", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub, 0);
    expectError(
      await peer.request("chat.send", {
        clientMessageId: "client-msg-bot",
        botId: "bot_nobody01" as never,
        text: "hi",
      }),
      ErrorCode.NotFound,
    );
    expectError(
      await peer.request("chat.send", {
        clientMessageId: "client-msg-cnv",
        conversationId: "cnv_nothing01" as never,
        text: "hi",
      }),
      ErrorCode.NotFound,
    );
    expect(peer.events).toEqual([]);
  });

  test("chat.send is idempotent by clientMessageId", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub, 0);
    const a = await chat(peer, { clientMessageId: "same-key-1" });
    await hub.whenIdle();
    const head = hub.headSeq;
    const b = await chat(peer, { clientMessageId: "same-key-1" });
    expect(b).toEqual(a);
    await sleep(20);
    expect(hub.headSeq).toBe(head);
  });

  test("a script can be an array with delays, chosen by a rule", async () => {
    const hub = await startHub({
      scripts: {
        rules: [
          {
            match: /^custom/,
            script: [deviceEvent(1), { delayMs: 40 }, deviceEvent(2)],
          },
        ],
      },
    });
    const peer = await connectClient(hub, 0);
    await chat(peer, { text: "custom please" });
    await peer.waitFor(() =>
      peer.events.filter((e) => e.type === "device.status").length >= 2
        ? true
        : undefined,
    );
    const [, , a, b] = peer.events;
    expect(a?.type).toBe("device.status");
    expect((b?.ts ?? 0) - (a?.ts ?? 0)).toBeGreaterThanOrEqual(30);
    // no run events: the script owns them
    expect(peer.events.some((e) => e.type === "run.started")).toBe(false);

    // other text still gets the default script
    await chat(peer, { text: "something else" });
    await peer.waitForEvent(isRunFinished);
  });

  test("a script can be an async generator that uses the run context", async () => {
    const hub = await startHub();
    hub.scripts.default = async function* (ctx) {
      yield { type: "run.started", data: { run: ctx.run } };
      const outcome = await ctx.callTool({
        tool: "shell",
        args: { command: "ls" },
        deviceId: fixtures.ids.vm,
        risk: "exec",
      });
      yield {
        type: "run.finished",
        data: {
          run: {
            ...ctx.run,
            status: outcome.status === "ok" ? "succeeded" : "failed",
            finishedAt: ctx.now(),
          },
        },
      };
    };
    const peer = await connectClient(hub, 0);
    const sent = await chat(peer);
    const finished = await peer.waitForEvent(isRunFinished);
    expect(finished.data.run).toMatchObject({
      id: sent.runId,
      status: "succeeded",
    });
  });

  test("a script that throws fails the run and is recorded", async () => {
    const hub = await startHub();
    hub.scripts.default = async function* (ctx) {
      yield { type: "run.started", data: { run: ctx.run } };
      throw new Error("boom");
    };
    const peer = await connectClient(hub, 0);
    await chat(peer);
    const finished = await peer.waitForEvent(isRunFinished);
    expect(finished.data.run.status).toBe("failed");
    expect(finished.data.run.error).toMatchObject({
      code: "script_error",
      message: "boom",
    });
    expect(hub.scriptErrors).toHaveLength(1);
  });

  test("run.cancel stops the script and finishes the run as cancelled", async () => {
    const hub = await startHub();
    const gate = Promise.withResolvers<void>();
    hub.scripts.default = async function* (ctx) {
      yield { type: "run.started", data: { run: ctx.run } };
      await gate.promise;
      yield { type: "run.updated", data: { run: ctx.run } }; // must never be sent
    };
    const peer = await connectClient(hub, 0);
    const sent = await chat(peer);
    await peer.waitForEvent(
      (e): e is EventOf<"run.started"> => e.type === "run.started",
    );

    expect(
      await peer.request("run.cancel", { runId: sent.runId as never }),
    ).toEqual({ ok: true, result: { cancelled: true } });
    const finished = await peer.waitForEvent(isRunFinished);
    expect(finished.data.run).toMatchObject({
      id: sent.runId,
      status: "cancelled",
    });
    expect(finished.data.run.finishedAt).toBeDefined();

    expect(
      await peer.request("run.cancel", { runId: sent.runId as never }),
    ).toEqual({ ok: true, result: { cancelled: false } });
    expectError(
      await peer.request("run.cancel", { runId: "run_unknown01" as never }),
      ErrorCode.NotFound,
    );

    gate.resolve();
    await hub.whenIdle();
    await sleep(20);
    expect(types(peer.events).at(-1)).toBe("run.finished");
    expect(types(peer.events)).not.toContain("run.updated");
  });

  test("approval.respond resolves a pending approval emitted by the hub", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub, 0);
    hub.emit({
      type: "approval.requested",
      data: { approval: fixtures.approval },
    });
    const params = {
      approvalId: fixtures.approval.id,
      decision: "approve",
      argsHash: fixtures.approval.argsHash,
      scope: "once",
    } as const;

    expectError(
      await peer.request("approval.respond", {
        ...params,
        argsHash: `sha256:${"0".repeat(64)}`,
      }),
      ErrorCode.Conflict,
    );
    expectError(
      await peer.request("approval.respond", {
        ...params,
        approvalId: "apr_nothing01" as never,
      }),
      ErrorCode.NotFound,
    );
    expect(await peer.request("approval.respond", params)).toEqual({
      ok: true,
      result: { status: "approved" },
    });
    const resolved = await peer.waitForEvent(
      (e): e is EventOf<"approval.resolved"> => e.type === "approval.resolved",
    );
    expect(resolved.data.approval).toMatchObject({
      status: "approved",
      decidedBy: fixtures.owner.id,
      scope: "once",
    });
    // single use
    expectError(
      await peer.request("approval.respond", params),
      ErrorCode.Conflict,
    );
  });

  test("approval.respond with decision self_entry settles a vault card approval (RD-06)", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub, 0);
    // The fake hub mirrors the real gate's shape: `self_entry` is a decision any pending
    // approval accepts, as the real Hub does for `vault_fill_card`'s.
    const approval = {
      ...fixtures.approval,
      id: "apr_selfentry01" as typeof fixtures.approval.id,
      tool: "vault_fill_card",
    };
    hub.emit({ type: "approval.requested", data: { approval } });
    const out = await peer.request("approval.respond", {
      approvalId: approval.id,
      decision: "self_entry",
      argsHash: approval.argsHash,
      scope: "once",
    });
    expect(out).toEqual({ ok: true, result: { status: "self_entry" } });
    const resolved = await peer.waitForEvent(
      (e): e is EventOf<"approval.resolved"> => e.type === "approval.resolved",
    );
    expect(resolved.data.approval).toMatchObject({
      status: "self_entry",
      scope: "once",
    });
  });

  test("P-08: secret.submit delivers the value once, and it is in no event, replay or record of what was sent", async () => {
    // Before the fixture request expires.
    const hub = await startHub({ now: () => fixtures.secretRequest.createdAt });
    const peer = await connectClient(hub, 0);
    const VALUE = "sk-or-v1-fake0123456789";
    hub.emit({
      type: "secret.requested",
      data: { request: fixtures.secretRequest },
    });
    const requestId = fixtures.secretRequest.id;
    expectError(
      await peer.request("secret.submit", {
        requestId: "srq_nothing001" as never,
        secret: VALUE,
      }),
      ErrorCode.NotFound,
    );
    expect(
      await peer.request("secret.submit", { requestId, secret: VALUE }),
    ).toEqual({ ok: true, result: { status: "submitted" } });
    const resolved = await peer.waitForEvent(
      (e): e is EventOf<"secret.resolved"> => e.type === "secret.resolved",
    );
    expect(resolved.data.request.status).toBe("submitted");
    expect(hub.secretValues.get(requestId)).toBe(VALUE);
    // Answered once: a second value, or a cancel, changes nothing.
    expect(
      await peer.request("secret.submit", { requestId, secret: "other" }),
    ).toEqual({ ok: true, result: { status: "submitted" } });
    expect(await peer.request("secret.cancel", { requestId })).toEqual({
      ok: true,
      result: { status: "submitted" },
    });
    expect(hub.secretValues.get(requestId)).toBe(VALUE);

    expect(JSON.stringify(hub.log)).not.toContain(VALUE);
    expect(JSON.stringify(hub.received)).not.toContain(VALUE);
    const later = await connectClient(hub, 0);
    await later.waitForEvent(
      (e): e is EventOf<"secret.resolved"> => e.type === "secret.resolved",
    );
    expect(JSON.stringify(later.events)).not.toContain(VALUE);
  });

  test("P-08: secret.cancel declines a pending request and takes no value", async () => {
    const hub = await startHub({ now: () => fixtures.secretRequest.createdAt });
    const peer = await connectClient(hub, 0);
    hub.emit({
      type: "secret.requested",
      data: { request: fixtures.secretRequest },
    });
    const requestId = fixtures.secretRequest.id;
    expect(await peer.request("secret.cancel", { requestId })).toEqual({
      ok: true,
      result: { status: "cancelled" },
    });
    expect(
      await peer.request("secret.submit", { requestId, secret: "late" }),
    ).toEqual({ ok: true, result: { status: "cancelled" } });
    expect(hub.secretValues.size).toBe(0);
  });

  test("P-08: another user's request reads as absent and takes no value", async () => {
    const hub = await startHub({ now: () => fixtures.secretRequest.createdAt });
    const peer = await connectClient(hub, 0);
    const request = { ...fixtures.secretRequest, userId: fixtures.member.id };
    hub.emit({ type: "secret.requested", data: { request } });
    for (const method of ["secret.submit", "secret.cancel"] as const) {
      expectError(
        await peer.request(method, { requestId: request.id, secret: "x" }),
        ErrorCode.NotFound,
      );
    }
    expect(hub.secretValues.size).toBe(0);
  });

  test("P-08: a request past its expiry takes no value and resolves as expired", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub, 0);
    const request = { ...fixtures.secretRequest, expiresAt: 1 };
    hub.emit({ type: "secret.requested", data: { request } });
    expect(
      await peer.request("secret.submit", {
        requestId: request.id,
        secret: "too late",
      }),
    ).toEqual({ ok: true, result: { status: "expired" } });
    expect(hub.secretValues.size).toBe(0);
  });

  test("received records what peers sent", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub, 0);
    await chat(peer, { clientMessageId: "recorded-1", text: "hello there" });
    const call = await hub.waitForCall("chat.send");
    expect(call).toMatchObject({
      role: "client",
      kind: "request",
      params: { clientMessageId: "recorded-1", text: "hello there" },
    });
    expect(hub.received.map((c) => c.method)).toEqual([
      "client.hello",
      "client.auth",
      "client.subscribe",
      "chat.send",
    ]);
    expect(hub.received.map((c) => c.n)).toEqual([1, 2, 3, 4]);
    hub.clearReceived();
    expect(hub.received).toEqual([]);
    await peer.request("ping", {});
    expect((await hub.waitForCall("ping")).n).toBe(5);
  });
});

// ── Routines (P-10, H-30) ───────────────────────────────────────────────────────

describe("projects and tasks", () => {
  test("creates an active project and emits project.updated", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub);
    const reply = await peer.request("project.create", {
      name: "Todoist clone",
      description: "Track subtasks and blockers.",
    });
    expect(reply.ok).toBe(true);
    if (!reply.ok) throw new Error("project.create failed");
    const { project } = reply.result as { project: Project };
    expect(project.name).toBe("Todoist clone");
    expect(project.description).toBe("Track subtasks and blockers.");
    expect(project.status).toBe("active");
    expect(hub.log.some((e) => e.type === "project.updated")).toBe(true);
  });

  test("creates subtasks with blockers, comments, and emits events", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub);
    const created = await peer.request("task.create", {
      projectId: fixtures.ids.project,
      parentTaskId: fixtures.ids.task1,
      title: "Verify blockers",
      assigneeBotId: fixtures.ids.boss,
      blockedBy: [fixtures.ids.task1],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("task.create failed");
    const { task } = created.result as {
      task: { id: string; parentTaskId?: string };
    };
    expect(task.parentTaskId).toBe(fixtures.ids.task1);

    const commented = await peer.request("task.comment.add", {
      taskId: task.id as typeof fixtures.ids.task1,
      body: "Ready once auth middleware lands.",
    });
    expect(commented.ok).toBe(true);
    expect(hub.log.some((e) => e.type === "task.updated")).toBe(true);
    expect(hub.log.some((e) => e.type === "task.comment.created")).toBe(true);
  });
});

describe("routines", () => {
  const routineId = (n: number) =>
    RoutineId.parse(`rtn_${String(n).padStart(8, "0")}`);

  test("routine.list is soonest next run first, paused last", async () => {
    const later: Routine = {
      ...fixtures.routine,
      id: routineId(2),
      title: "Later check",
      nextRunAt: (fixtures.routine.nextRunAt ?? 0) + 60_000,
      createdAt: fixtures.routine.createdAt + 2,
    };
    const paused: Routine = {
      ...fixtures.routine,
      id: routineId(3),
      title: "Paused",
      enabled: false,
      nextRunAt: undefined,
      createdAt: fixtures.routine.createdAt + 3,
    };
    const hub = await startHub({
      routines: [paused, later, fixtures.routine],
    });
    const peer = await connectClient(hub);
    const reply = await peer.request("routine.list", {});
    expect(reply.ok).toBe(true);
    if (!reply.ok) throw new Error("routine.list failed");
    const { routines } = reply.result as { routines: Routine[] };
    expect(routines.map((r) => r.title)).toEqual([
      fixtures.routine.title,
      "Later check",
      "Paused",
    ]);
  });

  test("routine.runs is newest first, capped by limit, and NotFound for another's", async () => {
    const newer: Run = {
      ...fixtures.routineRun,
      id: RunId.parse("run_routine02"),
      startedAt: fixtures.routineRun.startedAt + 60_000,
      finishedAt: fixtures.routineRun.startedAt + 61_000,
    };
    const hub = await startHub({
      routineRuns: new Map([
        [fixtures.ids.routine, [fixtures.routineRun, newer]],
      ]),
    });
    const peer = await connectClient(hub);

    const all = await peer.request("routine.runs", {
      routineId: fixtures.ids.routine,
    });
    expect(all.ok).toBe(true);
    if (!all.ok) throw new Error("routine.runs failed");
    expect((all.result as { runs: Run[] }).runs.map((r) => r.id)).toEqual([
      newer.id,
      fixtures.routineRun.id,
    ]);

    const one = await peer.request("routine.runs", {
      routineId: fixtures.ids.routine,
      limit: 1,
    });
    expect(one.ok).toBe(true);
    if (!one.ok) throw new Error("routine.runs failed");
    expect((one.result as { runs: Run[] }).runs.map((r) => r.id)).toEqual([
      newer.id,
    ]);

    expectError(
      await peer.request("routine.runs", { routineId: routineId(9) }),
      ErrorCode.NotFound,
    );
  });

  test("routine.update merges only what was sent, clears nextRunAt on pause, resumes it, and NotFound for another's", async () => {
    const now = fixtures.routine.createdAt + 1_000_000;
    const hub = await startHub({ now: () => now });
    const peer = await connectClient(hub);

    const paused = await peer.request("routine.update", {
      routineId: fixtures.routine.id,
      enabled: false,
    });
    expect(paused.ok).toBe(true);
    if (!paused.ok) throw new Error("routine.update failed");
    const stopped = (paused.result as { routine: Routine }).routine;
    expect(stopped).toMatchObject({
      id: fixtures.routine.id,
      enabled: false,
      title: fixtures.routine.title,
      prompt: fixtures.routine.prompt,
      cron: fixtures.routine.cron,
      updatedAt: now,
    });
    expect(stopped.nextRunAt).toBeUndefined();

    const resumed = await peer.request("routine.update", {
      routineId: fixtures.routine.id,
      enabled: true,
      title: "Later check",
    });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) throw new Error("routine.update failed");
    const running = (resumed.result as { routine: Routine }).routine;
    expect(running.title).toBe("Later check");
    // Omitted fields stay; a resumed routine has a next run again.
    expect(running.prompt).toBe(fixtures.routine.prompt);
    expect(running.enabled).toBe(true);
    expect(running.nextRunAt).toBe(now + 86_400_000);

    // The change is visible to the next list, not a fresh copy of the fixtures.
    const listed = await peer.request("routine.list", {});
    if (!listed.ok) throw new Error("routine.list failed");
    expect((listed.result as { routines: Routine[] }).routines).toEqual([
      running,
    ]);

    expectError(
      await peer.request("routine.update", { routineId: routineId(9) }),
      ErrorCode.NotFound,
    );
  });
});

// ── Resume after a disconnect ───────────────────────────────────────────────────

describe("resume after disconnect", () => {
  for (const abrupt of [false, true]) {
    test(`a client that reconnects with its cursor misses nothing (${abrupt ? "abrupt" : "clean"} drop)`, async () => {
      const hub = await startHub();
      const gate = Promise.withResolvers<void>();
      hub.scripts.default = async function* (ctx) {
        yield { type: "run.started", data: { run: ctx.run } };
        yield { type: "run.updated", data: { run: ctx.run } };
        await gate.promise;
        yield { type: "run.updated", data: { run: ctx.run } };
        yield {
          type: "run.finished",
          data: {
            run: { ...ctx.run, status: "succeeded", finishedAt: ctx.now() },
          },
        };
      };

      const first = await connectClient(hub, 0);
      const sent = await chat(first, { clientMessageId: "resume-key-1" });
      await first.waitFor(() =>
        first.events.some((e) => e.type === "run.updated") ? true : undefined,
      );
      const seen = first.events;
      const cursor = seen.at(-1)?.seq ?? 0;
      expect(cursor).toBe(4);

      expect(hub.disconnectClients({ abrupt })).toBe(1);
      expect((await first.closed).code).toBe(abrupt ? 1006 : 1001);
      expect(hub.connectionCount("client")).toBe(0);

      // the run goes on without anyone listening
      gate.resolve();
      await hub.whenIdle();
      expect(hub.headSeq).toBe(6);

      const second = await connectClient(hub);
      expect(await second.request("client.subscribe", { cursor })).toEqual({
        ok: true,
        result: { headSeq: 6 },
      });
      await second.waitForEvent(isRunFinished);
      expect(second.events.map((e) => e.seq)).toEqual([5, 6]);
      expect(types(second.events)).toEqual(["run.updated", "run.finished"]);

      // together the two connections saw the whole log, once
      expect([...first.events, ...second.events]).toEqual([...hub.log]);

      // resending the same chat.send after the reconnect doesn't post twice
      const again = await chat(second, { clientMessageId: "resume-key-1" });
      expect(again).toEqual(sent);
      expect(hub.headSeq).toBe(6);
    });
  }

  test("clients reconnect repeatedly and still catch up", async () => {
    const hub = await startHub();
    let cursor = 0;
    for (let round = 1; round <= 3; round++) {
      hub.emit(deviceEvent(round));
      const peer = await connectClient(hub, cursor);
      await peer.waitFor(() => (peer.events.length >= 1 ? true : undefined));
      cursor = peer.events.at(-1)?.seq ?? cursor;
      expect(cursor).toBe(round);
      hub.disconnectClients();
      await peer.closed;
    }
  });
});

// ── Nodes ───────────────────────────────────────────────────────────────────────

describe("nodes", () => {
  test("node.hello then node.auth binds the connection to a device", async () => {
    const hub = await startHub();
    const client = await connectClient(hub, 0);
    const node = await openNode(hub);

    const h = await node.request("node.hello", {
      protocolVersion: PROTOCOL_VERSION,
      device: fixtures.vmInfo,
      tools: ["files_list"],
    });
    expect(h.ok && parseResult(NodeToHub, "node.hello", h.result).ok).toBe(
      true,
    );
    const auth = await node.request("node.auth", {
      method: "token",
      token: hub.nodeToken,
    });
    expect(auth).toEqual({
      ok: true,
      result: {
        deviceId: fixtures.ids.vm,
        userId: fixtures.owner.id,
        deviceName: fixtures.vm.name,
      },
    });
    expect(hub.connectedDevices).toEqual([fixtures.ids.vm]);
    expect(await hub.waitForNode()).toBe(fixtures.ids.vm);

    // clients see the device come online, and go offline
    const online = await client.waitForEvent(
      (e): e is EventOf<"device.status"> => e.type === "device.status",
    );
    expect(online.data).toMatchObject({
      deviceId: fixtures.ids.vm,
      status: "online",
    });
    node.close();
    await client.waitFor(() =>
      client.events.some(
        (e) => e.type === "device.status" && e.data.status === "offline",
      )
        ? true
        : undefined,
    );
    expect(hub.connectedDevices).toEqual([]);

    // node calls are recorded with the device they came from
    expect(
      hub.received.filter((c) => c.role === "node").map((c) => c.method),
    ).toEqual(["node.hello", "node.auth"]);
  });

  test("the node's hostname picks the device", async () => {
    const hub = await startHub();
    await connectNode(hub, fixtures.pcInfo);
    expect(hub.connectedDevices).toEqual([fixtures.ids.pc]);
  });

  test("a newer connection for a device replaces the older one", async () => {
    const hub = await startHub();
    const client = await connectClient(hub, 0);
    const old = await connectNode(hub);
    await connectNode(hub);
    expect((await old.closed).code).toBe(1008);
    expect(hub.connectedDevices).toEqual([fixtures.ids.vm]);
    await sleep(20);
    const statuses = client.events.flatMap((e) =>
      e.type === "device.status" ? [e.data.status] : [],
    );
    expect(statuses).toEqual(["online", "online"]);
  });

  test("node pings are answered, and the hub pings idle connections", async () => {
    const hub = await startHub({ heartbeatMs: 40 });
    const node = await connectNode(hub);
    expect(await node.request("ping", { t: 7 })).toEqual({
      ok: true,
      result: { t: 7 },
    });

    const client = await connectClient(hub);
    client.onFrame = (f) => {
      if (f.kind === "request" && f.method === "ping") {
        client.sendRaw(
          JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { t: 1 } }),
        );
      }
    };
    const ping = await client.waitFor(() =>
      client.frames.find((f) => f.kind === "request" && f.method === "ping"),
    );
    expect(ping.kind).toBe("request");
    // answering didn't upset the hub
    expect((await client.request("ping", {})).ok).toBe(true);
    expect(client.closeInfo).toBeUndefined();
  });

  test("tool.call roundtrip: the node's output reaches the trace", async () => {
    const hub = await startHub();
    const client = await connectClient(hub, 0);
    const node = await connectNode(hub); // the VM
    const calls = answerToolCalls(
      node,
      (p) => `from the node: ${p.tool} ${JSON.stringify(p.args)}\n`,
    );

    const sent = await chat(client);
    await client.waitForEvent(isRunFinished);

    // only the VM call went over the wire; the two PC calls were simulated
    expect(calls).toHaveLength(1);
    const params = calls[0];
    expect(params).toMatchObject({
      deviceId: fixtures.ids.vm,
      tool: "files_list",
      args: { path: "~" },
      risk: "read",
    });
    expect(params && params.expiresAt > params.issuedAt).toBe(true);
    expect(params?.timeoutMs).toBeGreaterThan(0);

    const results = traceSteps(client.events).filter(
      (s) => s.kind === "tool_result",
    );
    expect(results.map((r) => r.output)).toEqual([
      'from the node: files_list {"path":"~"}\n',
      "wrote 6 bytes to ~/hello.txt\n",
      "hello.txt\n",
    ]);
    expect(results[0]?.callId).toBe(params?.callId as never);

    // the hub saw the result as a request from that node
    const received = hub.received.find((c) => c.method === "tool.result");
    expect(received).toMatchObject({
      role: "node",
      kind: "request",
      deviceId: fixtures.ids.vm,
      params: { callId: params?.callId, status: "ok" },
    });
    expect(client.events.at(-1)).toMatchObject({
      type: "run.finished",
      data: { run: { id: sent.runId, status: "succeeded" } },
    });
  });

  test("U-23: a tool's image reaches the trace and the answer as a typed reference", async () => {
    const hub = await startHub();
    const client = await connectClient(hub, 0);
    const node = await connectNode(hub); // the VM
    const image = {
      id: AttachmentId.parse("att_0123456789abcdefghijklmn"),
      mediaType: "image/png" as const,
      size: 2048,
      name: "screenshot.png",
    };
    node.onFrame = (frame) => {
      if (frame.kind !== "request") return;
      const parsed = parseInbound(HubToNode, frame);
      if (!parsed.ok || parsed.msg.method !== "tool.call") return;
      const p = parsed.msg.params;
      node.sendRaw(
        encodeResult(HubToNode, "tool.call", frame.id, { accepted: true }),
      );
      node.sendRaw(
        encodeRequest(NodeToHub, "tool.result", node.nextId(), {
          callId: p.callId,
          status: "ok",
          output: "screenshot saved\n",
          durationMs: 5,
          attachments: [image],
        }),
      );
    };

    await chat(client);
    await client.waitForEvent(isRunFinished);

    // The image is a reference on the trace step, never bytes in the output text.
    const results = traceSteps(client.events).filter(
      (s) => s.kind === "tool_result",
    );
    expect(results[0]?.attachments).toEqual([image]);
    expect(results[0]?.output).toBe("screenshot saved\n");
    // The answer carries the run's images, as the real Hub's does.
    const messages = client.events.flatMap((e) =>
      e.type === "message.created" ? [e.data.message] : [],
    );
    expect(messages.at(-1)?.attachments).toEqual([image]);
  });

  test("with a node for each device, each gets its own calls", async () => {
    const hub = await startHub();
    const client = await connectClient(hub, 0);
    const vm = await connectNode(hub, fixtures.vmInfo);
    const pc = await connectNode(hub, fixtures.pcInfo);
    const vmCalls = answerToolCalls(vm, () => "vm\n");
    const pcCalls = answerToolCalls(pc, () => "pc\n");
    await chat(client);
    await client.waitForEvent(isRunFinished);
    expect(vmCalls.map((c) => c.tool)).toEqual(["files_list"]);
    expect(pcCalls.map((c) => c.tool)).toEqual(["files_write", "files_list"]);
    expect(
      traceSteps(client.events).flatMap((s) =>
        s.kind === "tool_result" ? [s.output] : [],
      ),
    ).toEqual(["vm\n", "pc\n", "pc\n"]);
  });

  test("routeToNodes: false simulates every call even with nodes connected", async () => {
    const hub = await startHub({ routeToNodes: false });
    const client = await connectClient(hub, 0);
    const node = await connectNode(hub);
    const calls = answerToolCalls(node, () => "from the node\n");
    await chat(client);
    await client.waitForEvent(isRunFinished);
    expect(calls).toEqual([]);
    expect(
      traceSteps(client.events).find((s) => s.kind === "tool_result")?.output,
    ).toBe("notes/\nbackup.sh\n");
  });

  test("tool.progress is recorded and needs no reply", async () => {
    const hub = await startHub();
    const node = await connectNode(hub);
    node.sendRaw(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "tool.progress",
        params: {
          callId: "call_progress1",
          chunk: 0,
          stream: "stdout",
          data: "hi",
        },
      }),
    );
    const call = await hub.waitForCall("tool.progress");
    expect(call).toMatchObject({
      role: "node",
      kind: "notification",
      deviceId: fixtures.ids.vm,
    });
    // an invalid progress notification isn't answered either
    node.sendRaw(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "tool.progress",
        params: { chunk: -1 },
      }),
    );
    expect((await node.request("ping", {})).ok).toBe(true);
    expect(node.frames.filter((f) => f.kind === "error")).toEqual([]);
  });

  test("run.cancel sends tool.cancel to the node and drops its late result", async () => {
    const hub = await startHub();
    const client = await connectClient(hub, 0);
    const node = await connectNode(hub);
    // the node accepts calls and never finishes them
    const cancels: unknown[] = [];
    const accepted: string[] = [];
    node.onFrame = (frame) => {
      if (frame.kind !== "request") return;
      const parsed = parseInbound(HubToNode, frame);
      if (!parsed.ok) return;
      if (parsed.msg.method === "tool.call") {
        accepted.push(parsed.msg.params.callId);
        node.sendRaw(
          encodeResult(HubToNode, "tool.call", frame.id, { accepted: true }),
        );
      } else if (parsed.msg.method === "tool.cancel") {
        cancels.push(parsed.msg.params);
        node.sendRaw(
          encodeResult(HubToNode, "tool.cancel", frame.id, { running: true }),
        );
      }
    };

    const sent = await chat(client);
    // the first call is now in flight on the node
    await node.waitFor(() => (accepted.length >= 1 ? true : undefined));
    expect(
      await client.request("run.cancel", { runId: sent.runId as never }),
    ).toEqual({
      ok: true,
      result: { cancelled: true },
    });
    const finished = await client.waitForEvent(isRunFinished);
    expect(finished.data.run.status).toBe("cancelled");
    expect(cancels).toEqual([{ callId: accepted[0], reason: "run_cancelled" }]);

    // the node's cancelled result arrives late: acked, nothing more happens
    const head = hub.headSeq;
    const late = await node.request("tool.result", {
      callId: accepted[0] as never,
      status: "cancelled",
      output: "",
      durationMs: 1,
    });
    expect(late).toEqual({ ok: true, result: { ok: true } });
    await sleep(20);
    expect(hub.headSeq).toBe(head);
  });

  test("a result from a node the call didn't go to is ignored", async () => {
    const hub = await startHub();
    const client = await connectClient(hub, 0);
    const vm = await connectNode(hub, fixtures.vmInfo);
    const pc = await connectNode(hub, fixtures.pcInfo);
    pc.onFrame = (f) => {
      if (f.kind === "request") {
        pc.sendRaw(
          encodeResult(HubToNode, "tool.call", f.id, { accepted: true }),
        );
      }
    };
    let vmCall: { callId: string } | undefined;
    vm.onFrame = (f) => {
      if (f.kind !== "request") return;
      const parsed = parseInbound(HubToNode, f);
      if (!parsed.ok || parsed.msg.method !== "tool.call") return;
      vmCall = parsed.msg.params;
      vm.sendRaw(
        encodeResult(HubToNode, "tool.call", f.id, { accepted: true }),
      );
    };

    await chat(client);
    await vm.waitFor(() => vmCall);
    // the PC node forges a result for the VM's call
    const forged = await pc.request("tool.result", {
      callId: vmCall?.callId as never,
      status: "ok",
      output: "forged\n",
      durationMs: 1,
    });
    expect(forged).toEqual({ ok: true, result: { ok: true } }); // acked, as for any duplicate
    await sleep(30);
    expect(types(client.events)).not.toContain("run.finished");
    expect(
      traceSteps(client.events).filter((s) => s.kind === "tool_result"),
    ).toEqual([]);

    // the real answer from the VM node settles it
    await vm.request("tool.result", {
      callId: vmCall?.callId as never,
      status: "ok",
      output: "genuine\n",
      durationMs: 1,
    });
    await client.waitFor(() =>
      traceSteps(client.events).find((s) => s.kind === "tool_result"),
    );
    const first = traceSteps(client.events).find(
      (s) => s.kind === "tool_result",
    );
    expect(first?.kind === "tool_result" && first.output).toBe("genuine\n");
  });

  test("a node that disconnects mid-call fails the call; the run goes on", async () => {
    const hub = await startHub();
    const client = await connectClient(hub, 0);
    const node = await connectNode(hub);
    node.onFrame = (f) => {
      if (f.kind === "request") {
        node.sendRaw(
          encodeResult(HubToNode, "tool.call", f.id, { accepted: true }),
        );
        node.close();
      }
    };
    await chat(client);
    await client.waitForEvent(isRunFinished);
    const first = traceSteps(client.events).find(
      (s) => s.kind === "tool_result",
    );
    expect(first).toMatchObject({
      kind: "tool_result",
      status: "error",
      error: { code: "node_disconnected" },
    });
  });

  test("a call the node never answers times out and is cancelled", async () => {
    const hub = await startHub({ toolTimeoutMs: 60 });
    const client = await connectClient(hub, 0);
    const node = await connectNode(hub);
    const cancels: unknown[] = [];
    node.onFrame = (frame) => {
      if (frame.kind !== "request") return;
      const parsed = parseInbound(HubToNode, frame);
      if (!parsed.ok) return;
      if (parsed.msg.method === "tool.call") {
        node.sendRaw(
          encodeResult(HubToNode, "tool.call", frame.id, { accepted: true }),
        );
      } else if (parsed.msg.method === "tool.cancel") {
        cancels.push(parsed.msg.params.reason);
        node.sendRaw(
          encodeResult(HubToNode, "tool.cancel", frame.id, { running: true }),
        );
      }
    };
    await chat(client);
    await client.waitForEvent(isRunFinished);
    const first = traceSteps(client.events).find(
      (s) => s.kind === "tool_result",
    );
    expect(first).toMatchObject({
      status: "timeout",
      error: { code: "timeout" },
    });
    expect(cancels).toEqual(["timeout"]);
  });

  test("a node that rejects the call makes an error result carrying its error name", async () => {
    const hub = await startHub();
    const client = await connectClient(hub, 0);
    const node = await connectNode(hub);
    node.onFrame = (f) => {
      if (f.kind === "request") {
        node.sendRaw(
          JSON.stringify({
            jsonrpc: "2.0",
            id: f.id,
            error: { code: ErrorCode.UnknownTool, message: "no such tool" },
          }),
        );
      }
    };
    await chat(client);
    await client.waitForEvent(isRunFinished);
    const first = traceSteps(client.events).find(
      (s) => s.kind === "tool_result",
    );
    expect(first).toMatchObject({
      status: "error",
      error: { code: "UnknownTool" },
    });
  });
});

// ── Oversized and invalid frames ────────────────────────────────────────────────

describe("oversized and invalid frames", () => {
  const ping = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      params: { t: 1, ...extra },
    });

  test("before auth a frame is capped at 16 KiB; after auth at 1 MiB", async () => {
    const hub = await startHub();
    const peer = await openClient(hub);

    // pre-auth: 20 KiB is too big, even though the frame is otherwise fine
    peer.sendRaw(ping({ pad: "x".repeat(20 * 1024) }));
    expect(await peer.next()).toMatchObject({
      kind: "error",
      id: null,
      error: { code: ErrorCode.PayloadTooLarge },
    });
    expect(peer.closeInfo).toBeUndefined();

    await peer.request("client.hello", hello);
    await peer.request("client.auth", {
      method: "token",
      token: hub.clientToken,
    });

    // post-auth: the same 20 KiB is fine (unknown params are stripped)
    peer.sendRaw(
      ping({ pad: "x".repeat(20 * 1024) }).replace('"id":1', '"id":900'),
    );
    expect(await peer.reply(900)).toEqual({ ok: true, result: { t: 1 } });

    // the 1 MiB limit is inclusive: exactly LIMITS.frameBytes passes, one byte more doesn't
    const sized = (id: number, bytes: number) => {
      const bare = ping({ pad: "" }).replace('"id":1', `"id":${id}`);
      return ping({ pad: "x".repeat(bytes - bare.length) }).replace(
        '"id":1',
        `"id":${id}`,
      );
    };
    expect(sized(901, LIMITS.frameBytes).length).toBe(LIMITS.frameBytes);
    peer.sendRaw(sized(901, LIMITS.frameBytes));
    expect(await peer.reply(901)).toEqual({ ok: true, result: { t: 1 } });
    await peer.next(); // the reply to 900
    await peer.next(); // ... and to 901
    peer.sendRaw(sized(902, LIMITS.frameBytes + 1));
    expect(await peer.next()).toMatchObject({
      kind: "error",
      id: null,
      error: { code: ErrorCode.PayloadTooLarge },
    });
    expect(peer.closeInfo).toBeUndefined();
  });

  test("garbage gets the right error code and no value is echoed back", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub);

    peer.sendRaw("this is not json");
    expect(await peer.next()).toMatchObject({
      kind: "error",
      id: null,
      error: { code: ErrorCode.ParseError },
    });
    peer.sendRaw(new Uint8Array([0xc3, 0x28])); // invalid UTF-8, as a binary frame
    expect(await peer.next()).toMatchObject({
      kind: "error",
      error: { code: ErrorCode.ParseError },
    });
    expect(peer.closeInfo).toBeUndefined();
  });

  test("batches, unknown methods, wrong call kinds and bad params are rejected", async () => {
    const hub = await startHub({ maxInvalidFrames: 100 });
    const peer = await connectClient(hub);

    peer.sendRaw("[]");
    expect(await peer.next()).toMatchObject({
      kind: "error",
      error: { code: ErrorCode.InvalidRequest },
    });

    peer.sendRaw(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1005,
        method: "tool.call",
        params: {},
      }),
    );
    expect(await peer.reply(1005)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.MethodNotFound }, // a hub→node method: not in the client table
    });
    peer.sendRaw(
      JSON.stringify({ jsonrpc: "2.0", id: 1006, method: "toString" }),
    );
    expect(await peer.reply(1006)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.MethodNotFound },
    });
    // chat.send is a request, not a notification
    peer.sendRaw(JSON.stringify({ jsonrpc: "2.0", method: "ping" }));
    peer.sendRaw(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1007,
        method: "ping",
        params: { t: -1 },
      }),
    );
    expect(await peer.reply(1007)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.InvalidParams },
    });

    const secret = "super-secret-value";
    peer.sendRaw(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1008,
        method: "client.subscribe",
        params: { cursor: secret },
      }),
    );
    const bad = await peer.reply(1008);
    expect(bad).toMatchObject({
      ok: false,
      error: { code: ErrorCode.InvalidParams },
    });
    expect(JSON.stringify(bad)).not.toContain(secret);

    // only the notification got no reply: its error count is the one we expect
    expect(
      peer.frames
        .filter((f) => f.kind === "error")
        .map((f) => f.kind === "error" && f.id),
    ).toEqual([null, 1005, 1006, 1007, 1008]);
  });

  test("__proto__ keys and excessive nesting are rejected", async () => {
    const hub = await startHub({ maxInvalidFrames: 100 });
    const peer = await connectClient(hub);
    peer.sendRaw(
      '{"jsonrpc":"2.0","id":1001,"method":"ping","params":{"__proto__":{"x":1}}}',
    );
    expect(await peer.reply(1001)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.InvalidRequest },
    });
    const deep = `${"[".repeat(LIMITS.jsonDepth + 1)}${"]".repeat(LIMITS.jsonDepth + 1)}`;
    peer.sendRaw(
      `{"jsonrpc":"2.0","id":1002,"method":"ping","params":{"t":1,"deep":${deep}}}`,
    );
    expect(await peer.reply(1002)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.InvalidRequest },
    });
  });

  test("an invalid notification is never answered", async () => {
    const hub = await startHub();
    const peer = await connectClient(hub);
    peer.sendRaw(JSON.stringify({ jsonrpc: "2.0", method: "does.not.exist" }));
    peer.sendRaw(
      JSON.stringify({ jsonrpc: "2.0", method: "ping", params: { t: "x" } }),
    );
    expect((await peer.request("ping", { t: 3 })).ok).toBe(true);
    expect(peer.frames.filter((f) => f.kind === "error")).toEqual([]);
  });

  test("repeated invalid frames close the connection", async () => {
    const hub = await startHub();
    const peer = await openClient(hub);
    peer.sendRaw("nope 1");
    peer.sendRaw("nope 2");
    expect((await peer.next()).kind).toBe("error");
    expect((await peer.next()).kind).toBe("error");
    expect(peer.closeInfo).toBeUndefined();
    peer.sendRaw("nope 3");
    expect(await peer.closed).toMatchObject({
      code: 1008,
      reason: "too many invalid frames",
    });
    expect(peer.frames.filter((f) => f.kind === "error")).toHaveLength(3);
    expect(hub.connectionCount()).toBe(0);
  });

  test("maxInvalidFrames is configurable and counts per connection", async () => {
    const hub = await startHub({ maxInvalidFrames: 1 });
    const strict = await openClient(hub);
    strict.sendRaw("nope");
    expect((await strict.closed).code).toBe(1008);
    const other = await openClient(hub);
    expect((await other.request("ping", {})).ok).toBe(true);
  });

  test("a node that sends invalid frames is closed the same way", async () => {
    const hub = await startHub({ maxInvalidFrames: 2 });
    const node = await connectNode(hub);
    // a hub→node method, and a request where a notification belongs
    node.sendRaw(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tool.call",
        params: {},
      }),
    );
    node.sendRaw(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tool.progress",
        params: {
          callId: "call_progress1",
          chunk: 0,
          stream: "stdout",
          data: "x",
        },
      }),
    );
    expect((await node.closed).code).toBe(1008);
    expect(hub.connectedDevices).toEqual([]);
  });
});

// ── Housekeeping ────────────────────────────────────────────────────────────────

describe("lifecycle of the hub itself", () => {
  test("stop() closes connections and aborts running scripts", async () => {
    const hub = await FakeHub.start();
    const gate = Promise.withResolvers<void>();
    hub.scripts.default = async function* (ctx) {
      yield { type: "run.started", data: { run: ctx.run } };
      await gate.promise;
    };
    const peer = await connectClient(hub, 0);
    await chat(peer);
    await peer.waitForEvent(
      (e): e is EventOf<"run.started"> => e.type === "run.started",
    );
    await hub.stop();
    expect((await peer.closed).code).toBeGreaterThan(0);
    expect(hub.connectionCount()).toBe(0);
    await hub.stop(); // idempotent
    gate.resolve();
  });

  test("whenIdle and waitForCall time out with a clear message", async () => {
    const hub = await startHub();
    expect(hub.waitForCall("chat.send", { timeoutMs: 20 })).rejects.toThrow(
      /timed out/,
    );
    expect(hub.waitForNode(undefined, 20)).rejects.toThrow(/timed out/);
  });

  test("the hub works as an async-disposable resource", async () => {
    let port = 0;
    {
      await using hub = await FakeHub.start();
      port = hub.port;
      expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(404);
    }
    expect(fetch(`http://127.0.0.1:${port}/nope`)).rejects.toThrow();
  });
});

// ── Pairing (P-07) ──────────────────────────────────────────────────────────────

interface Paired {
  keys: CryptoKeyPair;
  deviceId: DeviceId;
  certificate: DeviceCertificate;
  hubPublicKey: string;
}

async function helloNode(peer: NodePeer): Promise<string> {
  const h = await peer.request("node.hello", {
    protocolVersion: PROTOCOL_VERSION,
    device: fixtures.pcInfo,
    tools: ["shell"],
  });
  if (!h.ok) throw new Error("hello failed");
  return (h.result as { nonce: string }).nonce;
}

/**
 * Runs the join-by-sign-in exchange on a fresh connection, as N-05 will: register, let the
 * "user" approve (`approve` decides how), then poll for the certificate.
 */
async function pairNode(
  hub: FakeHub,
  options: {
    signWith?: CryptoKeyPair;
    approve?: (
      userCode: string,
      checkCode: string,
      fingerprint: string,
    ) => Promise<unknown>;
  } = {},
): Promise<{
  peer: NodePeer;
  paired?: Paired;
  reply: Reply;
  userCode?: string;
}> {
  const keys = await generateSigningKeyPair();
  const publicKey = await exportPublicKey(keys.publicKey);
  const fingerprint = (await keyFingerprint(publicKey)) as string;
  const checkCode = await deviceCheckCode(publicKey);
  const peer = await openNode(hub);
  const hubNonce = await helloNode(peer);
  const nodeNonce = newNonce();
  const name = "sarel-pc";
  const sig = await sign(
    (options.signWith ?? keys).privateKey,
    deviceRegisterSigningInput({
      hubNonce,
      nodeNonce,
      hubKeyId: hub.hubKeyId,
      publicKey,
      name,
    }),
  );
  const reg = await peer.request("device.register", {
    publicKey,
    nodeNonce,
    name,
    sig,
  });
  if (!reg.ok) return { peer, reply: reg };
  const r1 = reg.result as { userCode: string; hub: { publicKey: string } };
  await (options.approve ?? ((code, check) => hub.approveDevice(code, check)))(
    r1.userCode,
    checkCode,
    fingerprint,
  );
  const done = await peer.request("device.poll", {});
  if (!done.ok) return { peer, reply: done, userCode: r1.userCode };
  const r = done.result as {
    status: string;
    deviceId: DeviceId;
    certificate: DeviceCertificate;
  };
  if (r.status !== "approved")
    return { peer, reply: done, userCode: r1.userCode };
  return {
    peer,
    reply: done,
    userCode: r1.userCode,
    paired: {
      keys,
      deviceId: r.deviceId,
      certificate: r.certificate,
      hubPublicKey: r1.hub.publicKey,
    },
  };
}

/** Authenticates a paired device by signature. Returns the session id it should expect. */
async function authBySig(
  peer: NodePeer,
  hub: FakeHub,
  paired: Paired,
  hubNonce: string,
  overrides: { deviceId?: DeviceId; key?: CryptoKeyPair } = {},
): Promise<{ reply: Reply; sessionId: string }> {
  const nodeNonce = newNonce();
  const deviceId = overrides.deviceId ?? paired.deviceId;
  const sig = await sign(
    (overrides.key ?? paired.keys).privateKey,
    nodeAuthSigningInput({
      hubNonce,
      nodeNonce,
      hubKeyId: hub.hubKeyId,
      deviceId,
      protocolVersion: PROTOCOL_VERSION,
    }),
  );
  const reply = await peer.request("node.auth", {
    method: "device-sig",
    deviceId,
    nodeNonce,
    sig,
  });
  return { reply, sessionId: await deriveSessionId(hubNonce, nodeNonce) };
}

describe("pairing", () => {
  test("a node registers, a user approves it, and it gets a certificate signed by the hub key it was shown", async () => {
    const hub = await startHub();
    const { paired, reply } = await pairNode(hub);
    expect(reply.ok).toBe(true);
    if (!paired) throw new Error("not paired");
    expect(paired.hubPublicKey).toBe(hub.hubPublicKey);
    const cert = paired.certificate;
    expect(cert.deviceId).toBe(paired.deviceId);
    expect(cert.hubKeyId).toBe(hub.hubKeyId);
    expect(cert.publicKey).toBe(await exportPublicKey(paired.keys.publicKey));
    expect(
      await verify(
        hub.hubPublicKey,
        deviceCertificateSigningInput(cert),
        cert.sig,
      ),
    ).toBe(true);
    expect(hub.pairedDevices.map((d) => d.id)).toEqual([paired.deviceId]);
    expect(hub.pairedDevices[0]?.publicKey).toBe(cert.publicKey);
    expect(hub.pendingJoins).toEqual([]);
  });

  test("joining alone doesn't authenticate: anything but auth is still refused", async () => {
    const hub = await startHub();
    const { peer } = await pairNode(hub);
    const r = await peer.request("tool.result", {
      callId: fixtures.ids.call1,
      status: "ok",
      output: "",
      durationMs: 1,
    });
    expectError(r, ErrorCode.Unauthenticated);
    await peer.closed;
  });

  test("the paired node then authenticates by signature, and its tool calls are signed for that session", async () => {
    const hub = await startHub();
    const { paired } = await pairNode(hub);
    if (!paired) throw new Error("not paired");

    const peer = await openNode(hub);
    const hubNonce = await helloNode(peer);
    const { reply, sessionId } = await authBySig(peer, hub, paired, hubNonce);
    expect(reply.ok).toBe(true);
    expect(hub.connectedDevices).toContain(paired.deviceId);

    const calls = answerToolCalls(peer, () => "ok");
    hub.scripts.default = async function* (ctx) {
      yield { type: "run.started", data: { run: ctx.run } };
      await ctx.callTool({
        tool: "shell",
        args: { command: "ls" },
        deviceId: paired.deviceId,
        risk: "exec",
      });
      yield {
        type: "run.finished",
        data: {
          run: { ...ctx.run, status: "succeeded", finishedAt: ctx.now() },
        },
      };
    };
    const client = await connectClient(hub, 0);
    await chat(client);
    await client.waitForEvent(isRunFinished);

    const call = calls[0];
    if (!call?.sig) throw new Error("expected a signed tool.call");
    expect(
      await verify(
        paired.hubPublicKey,
        toolCallSigningInput(call, sessionId),
        call.sig,
      ),
    ).toBe(true);
    // The same signature is worthless on any other session (T2.04).
    const other = await deriveSessionId("another-hub-nonce", newNonce());
    expect(
      await verify(
        paired.hubPublicKey,
        toolCallSigningInput(call, other),
        call.sig,
      ),
    ).toBe(false);
  });

  test("a token-authenticated node gets unsigned calls, as before", async () => {
    const hub = await startHub();
    const peer = await connectNode(hub);
    const calls = answerToolCalls(peer, () => "ok");
    const client = await connectClient(hub, 0);
    await chat(client);
    await client.waitForEvent(isRunFinished);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.sig === undefined)).toBe(true);
  });

  test("a signed-in client approves through device.lookup and device.approve, and must type the device's check code", async () => {
    const hub = await startHub();
    const client = await connectClient(hub, 0);
    const { paired } = await pairNode(hub, {
      approve: async (userCode, checkCode, fingerprint) => {
        const looked = await client.request("device.lookup", { userCode });
        if (!looked.ok) throw new Error("lookup failed");
        expect(
          (
            looked.result as {
              request: { keyFingerprint: string; name: string };
            }
          ).request,
        ).toMatchObject({
          keyFingerprint: fingerprint,
          name: "sarel-pc",
        });
        // Nothing the Hub sends a client holds the check code (P-07 review M3).
        expect(JSON.stringify(looked.result)).not.toContain(checkCode);
        const wrong = await client.request("device.approve", {
          userCode,
          checkCode: "0000-0000",
        });
        expectError(wrong, ErrorCode.InvalidParams);
        const right = await client.request("device.approve", {
          userCode,
          checkCode,
          name: "Sarel's PC",
        });
        expect(right.ok).toBe(true);
      },
    });
    if (!paired) throw new Error("not paired");
    expect(hub.pairedDevices[0]?.name).toBe("Sarel's PC");
  });

  test("a denied request polls as denied, and nothing is registered", async () => {
    const hub = await startHub();
    const { reply, paired } = await pairNode(hub, {
      approve: async (userCode) => {
        expect(hub.denyDevice(userCode)).toBe(true);
      },
    });
    expect(paired).toBeUndefined();
    expect(reply.ok && (reply.result as { status: string }).status).toBe(
      "denied",
    );
    expect(hub.pairedDevices).toEqual([]);
  });

  test("a registration signed with a different key than it presents is refused", async () => {
    const hub = await startHub();
    const { reply } = await pairNode(hub, {
      signWith: await generateSigningKeyPair(),
    });
    expectError(reply, ErrorCode.Unauthenticated);
    expect(hub.pendingJoins).toEqual([]);
  });

  test("polling faster than the interval is told to slow down; a pending request polls as pending", async () => {
    const hub = await startHub({ devicePollIntervalMs: 60_000 });
    const { peer, reply } = await pairNode(hub, { approve: async () => {} });
    expect(reply.ok).toBe(true);
    expect(reply.ok && (reply.result as { status: string }).status).toBe(
      "pending",
    );
    expectError(await peer.request("device.poll", {}), ErrorCode.RateLimited);
  });
});

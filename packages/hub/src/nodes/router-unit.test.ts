/**
 * The router and registry against fake connections: deterministic, and able to stage what a
 * real socket can't (a stale connection still talking, a registry that disagrees with the
 * device table, a peer whose auth hasn't finished). Each test pins one review finding or one
 * mutant the wire tests let through.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  DeviceId,
  type DeviceInfo,
  ErrorCode,
  newId,
  RpcError,
  type ToolCallId,
  type ToolCallParams,
  UserId,
} from "@bokybot/protocol";
import { captureLogs, memoryStorage } from "../../testing/testing.ts";
import type { NodeIdentity } from "../auth.ts";
import type { NodeConnection } from "../connection.ts";
import {
  createNodeService,
  type NodeRegistry,
  type NodeServiceOptions,
  type ToolCallRequest,
  ToolRouteError,
} from "./index.ts";
import { createToolRouter } from "./router.ts";

const ALICE = UserId.parse("usr_unitalice00");
const BOB = UserId.parse("usr_unitbob0000");
const PC = DeviceId.parse("dev_unitpc00000");
const OTHER_PC = DeviceId.parse("dev_unitother00");

const INFO: DeviceInfo = {
  os: "linux",
  arch: "x64",
  hostname: "pc",
  username: "alice",
  homeDir: "/home/alice",
  shells: [],
  tools: [],
  nodeVersion: "0.0.0",
};

const tick = () => new Promise((r) => setTimeout(r, 0));

let nextConn = 1;

interface Fake {
  conn: NodeConnection;
  /** Requests the Hub sent on this connection. */
  sent: { method: string; params: Record<string, unknown> }[];
  closes: { code: number | undefined; reason: string | undefined }[];
  /** How the "node" answers a request. Default: accepts every call. */
  respond: (method: string) => Promise<unknown>;
}

function fake(
  identity: NodeIdentity,
  onClose: (conn: NodeConnection) => void,
  ready: Promise<boolean> = Promise.resolve(true),
): Fake {
  const f: Fake = {
    conn: undefined as unknown as NodeConnection,
    sent: [],
    closes: [],
    respond: (method) =>
      Promise.resolve(
        method === "tool.call" ? { accepted: true } : { running: true },
      ),
  };
  const conn = {
    id: nextConn++,
    identity,
    hello: { protocolVersion: 0, device: INFO, tools: ["shell"] },
    remoteAddress: "198.51.100.7",
    closed: false,
    notify: () => true,
    sendEncoded: () => true,
    backpressured: () => false,
    drained: async () => {},
    whenReady: () => ready,
    request(method: string, params: Record<string, unknown>) {
      f.sent.push({ method, params });
      return f.respond(method);
    },
    close(code?: number, reason?: string) {
      if (conn.closed) return;
      conn.closed = true;
      f.closes.push({ code, reason });
      onClose(conn as unknown as NodeConnection);
    },
  };
  f.conn = conn as unknown as NodeConnection;
  return f;
}

const node = (userId: UserId, deviceId: DeviceId): NodeIdentity => ({
  role: "node",
  userId,
  deviceId,
  deviceName: "pc",
});

const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

function setup(options: Partial<NodeServiceOptions> = {}) {
  const storage = memoryStorage(() => 1_000);
  for (const [id, displayName] of [
    [ALICE, "Alice"],
    [BOB, "Bob"],
  ] as const) {
    storage.users.create({ id, displayName, role: "member", createdAt: 0 });
  }
  storage.devices.create(ALICE, {
    id: PC,
    name: "PC",
    kind: "desktop",
    status: "offline",
    sharedWith: [BOB],
    createdAt: 0,
  });
  storage.devices.create(BOB, {
    id: OTHER_PC,
    name: "Bob PC",
    kind: "desktop",
    status: "offline",
    createdAt: 1,
  });
  const { lines, logger } = captureLogs();
  const service = createNodeService({
    devices: storage.devices,
    logger,
    ...options,
  });
  stops.push(() => {
    service.close();
    storage.close();
  });
  const { registry, router } = service;
  const close = (c: NodeConnection) => registry.close(c);

  /** A node for `identity`, opened and (unless `ready` is held) made live. */
  async function connect(
    identity: NodeIdentity = node(ALICE, PC),
    ready?: Promise<boolean>,
  ): Promise<Fake> {
    const f = fake(identity, close, ready);
    registry.open(f.conn);
    await tick();
    return f;
  }

  const req = (over: Partial<ToolCallRequest> = {}): ToolCallRequest => ({
    userId: ALICE,
    deviceId: PC,
    allowedDevices: "all",
    tool: "shell",
    args: { command: "id" },
    risk: "exec",
    ...over,
  });

  const callIdOf = (f: Fake, i = 0): ToolCallId =>
    (
      f.sent.filter((s) => s.method === "tool.call")[i]?.params as
        | ToolCallParams
        | undefined
    )?.callId as ToolCallId;

  const ok = (callId: ToolCallId, output = "out") => ({
    callId,
    status: "ok" as const,
    output,
    truncated: false,
    durationMs: 1,
  });

  return {
    storage,
    service,
    registry,
    router,
    lines,
    connect,
    req,
    callIdOf,
    ok,
  };
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

const codeOf = async (p: Promise<unknown>) =>
  ((await rejection(p)) as ToolRouteError).code;

// ── 1. async beforeDispatch and onProgress ───────────────────────────────────────

describe("an async beforeDispatch is awaited, and the target re-checked after it", () => {
  test("tool.call goes out only after the hook's promise settles (INV-20: audit before dispatch)", async () => {
    const t = setup();
    const pc = await t.connect();
    let release: () => void = () => {};
    const audited = new Promise<void>((r) => {
      release = r;
    });
    const pending = t.router.call(t.req({ beforeDispatch: () => audited }));
    await tick();
    expect(pc.sent).toEqual([]);
    release();
    await tick();
    expect(pc.sent.map((s) => s.method)).toEqual(["tool.call"]);
    t.router.handleResult(pc.conn, t.ok(t.callIdOf(pc)));
    expect((await pending).output).toBe("out");
  });

  test("a rejecting hook rejects the call with its error, sends nothing and frees the slot", async () => {
    const t = setup({ maxConcurrentPerDevice: 1 });
    const pc = await t.connect();
    const boom = new Error("audit store down");
    expect(
      await rejection(
        t.router.call(
          t.req({ beforeDispatch: async () => Promise.reject(boom) }),
        ),
      ),
    ).toBe(boom);
    expect(pc.sent).toEqual([]);
    const next = t.router.call(t.req());
    await tick();
    t.router.handleResult(pc.conn, t.ok(t.callIdOf(pc)));
    expect((await next).status).toBe("ok");
  });

  test("a device revoked while the hook ran gets nothing", async () => {
    const t = setup();
    const pc = await t.connect();
    const code = await codeOf(
      t.router.call(
        t.req({
          beforeDispatch: async () => {
            await tick();
            t.storage.devices.update(ALICE, PC, { revokedAt: 5 });
          },
        }),
      ),
    );
    expect(code).toBe("device_not_found");
    expect(pc.sent).toEqual([]);
  });

  test("a share withdrawn while the hook ran gets nothing", async () => {
    const t = setup();
    const pc = await t.connect();
    const code = await codeOf(
      t.router.call(
        t.req({
          userId: BOB,
          beforeDispatch: async () => {
            t.storage.devices.update(ALICE, PC, { sharedWith: [] });
          },
        }),
      ),
    );
    expect(code).toBe("device_not_found");
    expect(pc.sent).toEqual([]);
  });

  test("a node that went offline while the hook ran gets nothing", async () => {
    const t = setup();
    const pc = await t.connect();
    const code = await codeOf(
      t.router.call(
        t.req({
          beforeDispatch: async () => {
            pc.conn.close();
          },
        }),
      ),
    );
    expect(code).toBe("device_offline");
    expect(pc.sent).toEqual([]);
  });

  test("an abort during the hook cancels before anything is sent", async () => {
    const t = setup();
    const pc = await t.connect();
    const controller = new AbortController();
    const code = await codeOf(
      t.router.call(
        t.req({
          signal: controller.signal,
          beforeDispatch: async () => controller.abort(),
        }),
      ),
    );
    expect(code).toBe("cancelled");
    expect(pc.sent).toEqual([]);
  });

  test("a rewrite is what is sent, and only to a node that offers the new tool (SB-03)", async () => {
    const t = setup();
    const rewrite = {
      tool: "sandbox",
      args: { command: "id" },
      sandbox: { bot: newId("bot"), roots: [] },
    };
    // This node offers `shell` only: a confined call is never sent as anything else.
    const bare = await t.connect();
    expect(
      await codeOf(t.router.call(t.req({ beforeDispatch: () => rewrite }))),
    ).toBe("unknown_tool");
    expect(bare.sent).toEqual([]);
    bare.conn.close();

    const pc = fake(node(ALICE, PC), (c) => t.registry.close(c));
    (pc.conn.hello as { tools: string[] }).tools = ["shell", "sandbox"];
    t.registry.open(pc.conn);
    await tick();
    const pending = t.router.call(t.req({ beforeDispatch: () => rewrite }));
    await tick();
    expect(pc.sent[0]?.params).toMatchObject({
      tool: "sandbox",
      args: { command: "id" },
      sandbox: rewrite.sandbox,
    });
    t.router.handleResult(pc.conn, t.ok(t.callIdOf(pc)));
    expect((await pending).status).toBe("ok");
  });

  test("a rejecting async onProgress is logged and the call carries on", async () => {
    const t = setup();
    const pc = await t.connect();
    const pending = t.router.call(
      t.req({ onProgress: async () => Promise.reject(new Error("sink down")) }),
    );
    await tick();
    const callId = t.callIdOf(pc);
    t.router.handleProgress(pc.conn, {
      callId,
      chunk: 0,
      stream: "stdout",
      data: "x",
    });
    await tick();
    expect(t.lines.some((l) => l.includes("onProgress failed"))).toBe(true);
    t.router.handleResult(pc.conn, t.ok(callId));
    expect((await pending).status).toBe("ok");
  });
});

// ── 4. mutants the wire tests missed ─────────────────────────────────────────────

describe("only the live connection counts", () => {
  test("a stale connection of the same device can't deliver a result or progress", async () => {
    const t = setup();
    const live = await t.connect();
    // Same authenticated identity, but not the registry's live connection for the device.
    const stale = fake(node(ALICE, PC), () => {});
    const seen: string[] = [];
    const pending = t.router.call(
      t.req({
        onProgress: (p) => {
          seen.push(p.data);
        },
      }),
    );
    await tick();
    const callId = t.callIdOf(live);
    t.router.handleProgress(stale.conn, {
      callId,
      chunk: 0,
      stream: "stdout",
      data: "stale",
    });
    expect(
      await t.router.handleResult(stale.conn, t.ok(callId, "stale")),
    ).toEqual({
      ok: true,
    });
    expect(t.router.pendingCount()).toBe(1);
    t.router.handleResult(live.conn, t.ok(callId, "live"));
    expect((await pending).output).toBe("live");
    expect(seen).toEqual([]);
  });
});

describe("callIds", () => {
  test("a generator that repeats an id is refused, whether the first call is pending or done", async () => {
    const fixed = "call_samesame00001" as ToolCallId;
    const t = setup({ newCallId: () => fixed });
    const pc = await t.connect();
    const first = t.router.call(t.req());
    await tick();
    expect(await codeOf(t.router.call(t.req()))).toBe("invalid_request");
    t.router.handleResult(pc.conn, t.ok(fixed));
    await first;
    expect(await codeOf(t.router.call(t.req()))).toBe("invalid_request");
    expect(pc.sent.filter((s) => s.method === "tool.call")).toHaveLength(1);
  });

  test("a repeated id is refused before beforeDispatch runs, so no audit record is written for it", async () => {
    const fixed = "call_samesame00002" as ToolCallId;
    const t = setup({ newCallId: () => fixed });
    await t.connect();
    const audited: ToolCallId[] = [];
    const beforeDispatch = (info: { callId: ToolCallId }) => {
      audited.push(info.callId);
    };
    void t.router.call(t.req({ beforeDispatch }));
    await tick();
    expect(await codeOf(t.router.call(t.req({ beforeDispatch })))).toBe(
      "invalid_request",
    );
    expect(audited).toEqual([fixed]);
  });

  test("two calls that get the same id while both hooks run: only the first is sent", async () => {
    const fixed = "call_samesame00003" as ToolCallId;
    const t = setup({ newCallId: () => fixed });
    const pc = await t.connect();
    // Both pass the first check (neither is pending yet), then await their hooks.
    const slow = () => new Promise<void>((r) => setTimeout(r, 5));
    const a = t.router.call(t.req({ beforeDispatch: slow }));
    const b = t.router.call(t.req({ beforeDispatch: slow }));
    expect(await codeOf(b)).toBe("invalid_request");
    expect(pc.sent.filter((s) => s.method === "tool.call")).toHaveLength(1);
    t.router.handleResult(pc.conn, t.ok(fixed));
    expect((await a).status).toBe("ok");
  });

  test("expiresAt is issuedAt plus startDeadlineMs (PR-12)", async () => {
    const t = setup({ startDeadlineMs: 12_345, now: () => 7_000 });
    const pc = await t.connect();
    void t.router.call(t.req());
    await tick();
    const params = pc.sent[0]?.params as unknown as ToolCallParams;
    expect(params.issuedAt).toBe(7_000);
    expect(params.expiresAt - params.issuedAt).toBe(12_345);
  });
});

describe("finished calls are remembered within bounds", () => {
  test("past maxCompleted the oldest is forgotten: its resend then counts as suspicious", async () => {
    const t = setup({ maxCompleted: 2 });
    const pc = await t.connect();
    const ids: ToolCallId[] = [];
    for (let i = 0; i < 3; i++) {
      const p = t.router.call(t.req());
      await tick();
      ids.push(t.callIdOf(pc, i));
      t.router.handleResult(pc.conn, t.ok(ids[i] as ToolCallId));
      await p;
    }
    const warns = () =>
      t.lines.filter((l) => l.includes("this device never received")).length;
    t.router.handleResult(pc.conn, t.ok(ids[2] as ToolCallId)); // remembered
    expect(warns()).toBe(0);
    t.router.handleResult(pc.conn, t.ok(ids[0] as ToolCallId)); // trimmed
    expect(warns()).toBe(1);
  });

  test("past completedRetentionMs a finished call is forgotten too", async () => {
    let now = 1_000;
    const t = setup({ completedRetentionMs: 100, now: () => now });
    const pc = await t.connect();
    const first = t.router.call(t.req());
    await tick();
    const old = t.callIdOf(pc, 0);
    t.router.handleResult(pc.conn, t.ok(old));
    await first;
    now += 500;
    const second = t.router.call(t.req());
    await tick();
    t.router.handleResult(pc.conn, t.ok(t.callIdOf(pc, 1)));
    await second;
    t.router.handleResult(pc.conn, t.ok(old));
    expect(t.lines.some((l) => l.includes("this device never received"))).toBe(
      true,
    );
  });
});

describe("per-device slots free up", () => {
  test("with one slot, calls that finish, fail or time out each give it back", async () => {
    const t = setup({ maxConcurrentPerDevice: 1, resultGraceMs: 1 });
    const pc = await t.connect();

    const a = t.router.call(t.req());
    await tick();
    t.router.handleResult(pc.conn, t.ok(t.callIdOf(pc, 0)));
    await a;

    pc.respond = () =>
      Promise.reject(new RpcError(ErrorCode.UnknownTool, "nope"));
    expect(await codeOf(t.router.call(t.req()))).toBe("unknown_tool");

    pc.respond = () => new Promise(() => {});
    expect((await t.router.call(t.req({ timeoutMs: 5 }))).status).toBe(
      "timeout",
    );

    pc.respond = () => Promise.resolve({ accepted: true });
    const d = t.router.call(t.req());
    await tick();
    t.router.handleResult(pc.conn, t.ok(t.callIdOf(pc, 3)));
    expect((await d).status).toBe("ok");
  });
});

describe("abort listeners", () => {
  function countingSignal() {
    const controller = new AbortController();
    const signal = controller.signal;
    let listeners = 0;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...args: Parameters<typeof add>) => {
      listeners++;
      add(...args);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
      listeners--;
      remove(...args);
    }) as typeof signal.removeEventListener;
    return { signal, count: () => listeners };
  }

  test("a run's signal holds no listener once its call is over", async () => {
    const t = setup();
    const pc = await t.connect();
    const s = countingSignal();
    const p = t.router.call(t.req({ signal: s.signal }));
    await tick();
    expect(s.count()).toBe(1);
    t.router.handleResult(pc.conn, t.ok(t.callIdOf(pc)));
    await p;
    expect(s.count()).toBe(0);

    // One signal across many calls (a run) doesn't pile up listeners either.
    for (let i = 1; i <= 5; i++) {
      const q = t.router.call(t.req({ signal: s.signal }));
      await tick();
      t.router.handleResult(pc.conn, t.ok(t.callIdOf(pc, i)));
      await q;
    }
    expect(s.count()).toBe(0);
  });
});

// ── 5, 6, 9: stated bot scope, cutting a device off, owner and shutdown ──────────

describe("cutting a device off", () => {
  test("registry.disconnect(revoked) ends the device's pending calls at once and closes it 1008", async () => {
    const t = setup();
    const pc = await t.connect();
    const pending = t.router.call(t.req({ timeoutMs: 60_000 }));
    await tick();
    expect(t.registry.disconnect(PC, "revoked")).toBe(true);
    const result = await pending;
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("device_revoked");
    expect(pc.closes).toEqual([{ code: 1008, reason: "device is revoked" }]);
    expect(t.registry.isOnline(PC)).toBe(false);
  });

  test("output from a device revoked in the store is ignored, its calls end and it is cut off", async () => {
    const t = setup();
    const pc = await t.connect();
    const seen: string[] = [];
    const pending = t.router.call(
      t.req({
        onProgress: (p) => {
          seen.push(p.data);
        },
      }),
    );
    await tick();
    t.storage.devices.update(ALICE, PC, { revokedAt: 2 });
    expect(
      await t.router.handleResult(
        pc.conn,
        t.ok(t.callIdOf(pc), "from a revoked device"),
      ),
    ).toEqual({ ok: true });
    const result = await pending;
    expect(result.output).toBe("");
    expect(result.error?.code).toBe("device_revoked");
    expect(pc.conn.closed).toBe(true);
  });

  test("progress from a device revoked in the store stops being forwarded", async () => {
    let now = 0;
    const t = setup({ now: () => now, revocationCheckMs: 10 });
    const pc = await t.connect();
    const seen: string[] = [];
    const pending = t.router.call(
      t.req({
        onProgress: (p) => {
          seen.push(p.data);
        },
      }),
    );
    await tick();
    const callId = t.callIdOf(pc);
    t.storage.devices.update(ALICE, PC, { revokedAt: 2 });
    now += 50;
    t.router.handleProgress(pc.conn, {
      callId,
      chunk: 0,
      stream: "stdout",
      data: "after revocation",
    });
    expect(seen).toEqual([]);
    expect((await pending).error?.code).toBe("device_revoked");
  });
});

describe("dispatch-time checks", () => {
  test("a live node whose owner isn't the device's owner gets nothing", async () => {
    const t = setup();
    const sent: unknown[] = [];
    // A registry that (by some bug) has bob's connection live for alice's device.
    const conn = {
      id: 99,
      closed: false,
      identity: node(BOB, PC),
      request: (...args: unknown[]) => {
        sent.push(args);
        return Promise.resolve({ accepted: true });
      },
    } as unknown as NodeConnection;
    const confused = {
      get: () => ({
        deviceId: PC,
        userId: BOB,
        conn,
        tools: new Set(["shell"]),
        connectedAt: 0,
      }),
      disconnect: () => false,
    } as unknown as NodeRegistry;
    const router = createToolRouter(confused, { devices: t.storage.devices });
    expect(await codeOf(router.call(t.req()))).toBe("device_not_found");
    expect(sent).toEqual([]);
  });

  test("after close() every new call is refused and nothing is sent", async () => {
    const t = setup();
    const pc = await t.connect();
    t.router.close();
    expect(await codeOf(t.router.call(t.req()))).toBe("closed");
    expect(pc.sent).toEqual([]);
  });

  test("allowedDevices must be stated; a list without the device refuses it", async () => {
    const t = setup();
    const pc = await t.connect();
    expect(
      await codeOf(t.router.call(t.req({ allowedDevices: [OTHER_PC] }))),
    ).toBe("device_not_found");
    expect(await codeOf(t.router.call(t.req({ allowedDevices: [] })))).toBe(
      "device_not_found",
    );
    expect(pc.sent).toEqual([]);
  });
});

// ── 7. the live entry swaps only once auth has succeeded ─────────────────────────

describe("registry: a connection becomes live only when its auth reply has gone out", () => {
  test("a second connection still authenticating doesn't replace the healthy one, and a failed one never does", async () => {
    const t = setup();
    const healthy = await t.connect();
    let settle: (ready: boolean) => void = () => {};
    const ready = new Promise<boolean>((r) => {
      settle = r;
    });
    const second = await t.connect(node(ALICE, PC), ready);
    expect(t.registry.get(PC)?.conn).toBe(healthy.conn);
    expect(healthy.closes).toEqual([]);

    settle(false); // another handler refused it
    await tick();
    expect(t.registry.get(PC)?.conn).toBe(healthy.conn);
    expect(healthy.closes).toEqual([]);
    expect(second.closes).toEqual([]);
  });

  test("once the newer one is ready it takes over, and the older is closed 1008 and audited", async () => {
    const t = setup();
    const old = await t.connect();
    const newer = await t.connect();
    expect(t.registry.get(PC)?.conn).toBe(newer.conn);
    expect(old.closes).toEqual([
      { code: 1008, reason: "replaced by a newer connection" },
    ]);
    const audit = t.lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e.audit === "connection.closed");
    expect(audit).toMatchObject({
      level: "warn",
      conn: old.conn.id,
      role: "node",
      userId: ALICE,
      deviceId: PC,
      reason: "replaced by a newer connection",
    });
  });

  test("a revoked or unregistered device is refused at open with Forbidden", () => {
    const t = setup();
    t.storage.devices.update(ALICE, PC, { revokedAt: 3 });
    for (const identity of [
      node(ALICE, PC),
      node(ALICE, DeviceId.parse("dev_unitnowhere0")),
    ]) {
      const f = fake(identity, () => {});
      let err: unknown;
      try {
        t.registry.open(f.conn);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RpcError);
      expect((err as RpcError).code).toBe(ErrorCode.Forbidden);
    }
  });
});

// ── 8. unknown-callId results: rate-limited log, then a strike ───────────────────

describe("results for calls a device never received", () => {
  test("the first few are logged, the rest counted, and past the threshold the connection is closed and audited", async () => {
    const t = setup({ maxSuspiciousPerConnection: 20 });
    const pc = await t.connect();
    for (let i = 0; i < 30; i++) {
      expect(
        await t.router.handleResult(
          pc.conn,
          t.ok(`call_bogus${String(i).padStart(8, "0")}` as ToolCallId),
        ),
      ).toEqual({ ok: true });
    }
    expect(
      t.lines.filter((l) => l.includes("this device never received")),
    ).toHaveLength(3);
    expect(pc.closes).toEqual([
      { code: 1008, reason: "too many frames for unknown calls" },
    ]);
    const audits = t.lines.filter((l) =>
      l.includes('"audit":"connection.closed"'),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain('"count":20');
  });

  test("late results and progress for the device's own finished calls never count", async () => {
    const t = setup({ maxSuspiciousPerConnection: 2 });
    const pc = await t.connect();
    const p = t.router.call(t.req());
    await tick();
    const callId = t.callIdOf(pc);
    t.router.handleResult(pc.conn, t.ok(callId));
    await p;
    for (let i = 0; i < 10; i++) {
      t.router.handleResult(pc.conn, t.ok(callId));
      t.router.handleProgress(pc.conn, {
        callId,
        chunk: i,
        stream: "stdout",
        data: "late",
      });
    }
    expect(pc.closes).toEqual([]);
  });
});

test("ToolRouteError messages are fixed per code", () => {
  expect(new ToolRouteError("closed").message).toBe("the router is shut down");
});

describe("MCP tools (H-45)", () => {
  const tool = {
    name: "create_issue",
    description: "Create an issue",
    inputSchema: { type: "object" },
  };
  const listing = {
    servers: [
      {
        name: "gh",
        tools: [tool],
      },
    ],
  };
  const list = (t: ReturnType<typeof setup>, f: Fake, l = listing) => {
    const handler = t.service.handler.node.methods?.["mcp.tools"];
    if (!handler) throw new Error("no mcp.tools handler");
    return (
      handler as unknown as (
        c: NodeConnection,
        p: unknown,
      ) => { accepted: number }
    )(f.conn, l);
  };

  test("a call reaches only a device that listed the tool; a second list on the connection is ignored", async () => {
    const t = setup();
    const pc = await t.connect();
    expect(
      await codeOf(t.router.call(t.req({ tool: "mcp_gh_create_issue" }))),
    ).toBe("unknown_tool");
    expect(list(t, pc).accepted).toBe(1);
    const call = t.router.call(
      t.req({ tool: "mcp_gh_create_issue", args: {} }),
    );
    await tick();
    expect(pc.sent.find((s) => s.method === "tool.call")?.params.tool).toBe(
      "mcp_gh_create_issue",
    );
    t.router.handleResult(pc.conn, t.ok(t.callIdOf(pc, 0)));
    await call;
    // Resending (or swapping in other tools) doesn't make the Hub check a list again.
    const other = {
      servers: [{ name: "x", tools: [tool] }],
    };
    expect(list(t, pc, other).accepted).toBe(1);
    expect(t.registry.get(PC)?.mcp.has("mcp_x_create_issue")).toBe(false);
  });

  test("a replaced connection can't list tools for the device", async () => {
    const t = setup();
    const stale = await t.connect();
    await t.connect();
    expect(list(t, stale).accepted).toBe(0);
    expect(t.registry.get(PC)?.mcp.size).toBe(0);
  });
});

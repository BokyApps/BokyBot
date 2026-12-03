/**
 * RD-01: the Hub's browser-handover broker. These tests cover the rules a node, a viewer and
 * a stranger meet: only the bot's owner may be asked and only they may watch or drive, a
 * session ends at its ten-minute window or with its call, frames only reach the one viewer
 * while they watch, and nothing typed is ever kept.
 */
import { describe, expect, test } from "bun:test";
import {
  type BotId,
  type BrowserHelp,
  type BrowserHelpCall,
  type BrowserHelpId,
  type ConversationId,
  type DeviceId,
  ErrorCode,
  RpcError,
  type RunId,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection, NodeConnection } from "../connection.ts";
import { createLogger } from "../log.ts";
import type { LiveNode } from "../nodes/registry.ts";
import { createBrowserHelp } from "./help.ts";

const OWNER = "usr_owner0001" as UserId;
const MEMBER = "usr_member0001" as UserId;
const OTHER = "usr_other0001" as UserId;
const BOT = "bot_boss0001" as BotId;
const DEVICE = "dev_pc000001" as DeviceId;
const RUN = "run_run00001" as RunId;
const CHAT = "cnv_conv0001" as ConversationId;
const CALL = "call_call0001" as ToolCallId;

interface Harness {
  service: ReturnType<typeof createBrowserHelp>;
  events: BrowserHelp[];
  requests: { method: string; params: Record<string, unknown> }[];
  frames: unknown[];
  ends: unknown[];
  logs: string[];
  setPending(value: boolean): void;
  setBotOwner(userId: UserId): void;
  node: NodeConnection;
  viewer: (userId?: UserId) => ClientConnection;
  call: () => BrowserHelpCall;
  open(
    call?: BrowserHelpCall,
  ): Promise<{ helpId: BrowserHelpId; expiresAt: number }>;
}

function harness(options: { ttlMs?: number } = {}): Harness {
  const events: BrowserHelp[] = [];
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const frames: unknown[] = [];
  const ends: unknown[] = [];
  const logs: string[] = [];
  let pending = true;
  let botOwner: UserId = OWNER;
  const log = createLogger({
    level: "debug",
    sink: (line: string) => logs.push(line),
  });
  const node = {
    identity: { role: "node", userId: OWNER, deviceId: DEVICE },
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      return method === "takeover.finish" ? { ok: true } : { ok: true };
    },
  } as unknown as NodeConnection;
  const viewerConn = (userId: UserId = OWNER): ClientConnection =>
    ({
      identity: { role: "client", userId },
      notify: (method: string, params: unknown) => {
        if (method === "takeover.frame") frames.push(params);
        if (method === "takeover.ended") ends.push(params);
        return true;
      },
    }) as unknown as ClientConnection;
  const service = createBrowserHelp({
    storage: {
      bots: {
        getVisible: () => ({ id: BOT, userId: botOwner }),
      },
      runs: {},
    } as unknown as Parameters<typeof createBrowserHelp>[0]["storage"],
    stream: {
      publish: (_userId: UserId, event: { type: string; data: unknown }) => {
        const e = event as {
          type: string;
          data: { help?: BrowserHelp };
        };
        if (e.type === "browser.help" && e.data.help) events.push(e.data.help);
        return event as never;
      },
    } as unknown as Parameters<typeof createBrowserHelp>[0]["stream"],
    router: { isPendingCall: () => pending },
    registry: {
      get: (id) =>
        id === DEVICE ? ({ conn: node } as unknown as LiveNode) : undefined,
    },
    logger: log,
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
  });
  const call = (): BrowserHelpCall => ({
    callId: CALL,
    userId: OWNER,
    runId: RUN,
    conversationId: CHAT,
    botId: BOT,
    deviceId: DEVICE,
    unattended: false,
  });
  const open = async (over: BrowserHelpCall = call()) => {
    service.registerCall(over);
    const methods = service.handler.node?.methods as Record<
      string,
      (c: NodeConnection, p: unknown) => Promise<unknown>
    >;
    const openMethod = methods["takeover.open"];
    if (!openMethod) throw new Error("no takeover.open");
    return (await openMethod(node, {
      callId: over.callId,
      reason: "a CAPTCHA is in the way",
      host: "example.com",
    })) as { helpId: BrowserHelpId; expiresAt: number };
  };
  return {
    service,
    events,
    requests,
    frames,
    ends,
    logs,
    setPending: (value: boolean) => {
      pending = value;
    },
    setBotOwner: (userId: UserId) => {
      botOwner = userId;
    },
    node,
    viewer: viewerConn,
    call,
    open,
  };
}

async function callMethod<T>(
  fn: ((c: never, p: unknown) => Promise<T>) | undefined,
  conn: ClientConnection,
  params: unknown,
): Promise<T> {
  if (!fn) throw new Error("no method");
  return fn(conn as never, params);
}

function clientMethods(
  service: ReturnType<typeof createBrowserHelp>,
): Record<string, (c: ClientConnection, p: unknown) => Promise<unknown>> {
  return service.handler.client?.methods as unknown as Record<
    string,
    (c: ClientConnection, p: unknown) => Promise<unknown>
  >;
}

async function errorOf(work: Promise<unknown>): Promise<RpcError | undefined> {
  try {
    await work;
    return undefined;
  } catch (e) {
    return e instanceof RpcError ? e : undefined;
  }
}

describe("RD-01 the Hub broker", () => {
  test("a live ask_person on the bot owner's device opens one card, published to them", async () => {
    const h = harness();
    const opened = await h.open();
    expect(opened.helpId).toMatch(/^bhp_/);
    expect(opened.expiresAt).toBeGreaterThan(Date.now());
    expect(h.events.map((e) => e.status)).toEqual(["waiting"]);
    expect(h.events[0]).toMatchObject({
      userId: OWNER,
      deviceId: DEVICE,
      botId: BOT,
      host: "example.com",
      reason: "a CAPTCHA is in the way",
    });
    // A node retry gets the same help, not a second card.
    const again = await h.open();
    expect(again.helpId).toBe(opened.helpId);
    expect(h.events).toHaveLength(1);
    h.service.close();
  });

  test("a shared bot's run and a routine are refused before any card exists", async () => {
    const h = harness();
    h.setBotOwner(OTHER);
    expect(await errorOf(h.open())).toBeInstanceOf(RpcError);
    h.setBotOwner(OWNER);
    const unattended = { ...h.call(), unattended: true };
    const err = await errorOf(h.open(unattended));
    expect(err?.code).toBe(ErrorCode.Forbidden);
    expect(h.events).toEqual([]);
    h.service.close();
  });

  test("a call that is not registered, or no longer running, cannot open a help", async () => {
    const h = harness();
    h.setPending(false);
    // Registered but the router says it is not pending.
    expect(await errorOf(h.open())).toBeInstanceOf(RpcError);
    expect(h.events).toEqual([]);
    h.service.close();
  });

  test("only the bot's owner can start, drive, leave or finish; another user is NotFound", async () => {
    const h = harness();
    const { helpId } = await h.open();
    const methods = clientMethods(h.service);
    const member = h.viewer(MEMBER);
    for (const [method, params] of [
      ["takeover.start", { helpId, viewport: { width: 390, height: 844 } }],
      ["takeover.input", { helpId, event: { kind: "text", text: "hello" } }],
      ["takeover.leave", { helpId }],
      ["takeover.finish", { helpId, outcome: "done" as const }],
    ] as const) {
      const err = await errorOf(callMethod(methods[method], member, params));
      expect(err?.code).toBe(ErrorCode.NotFound);
    }
    // Nothing reached the node, and the card is still waiting.
    expect(h.requests).toEqual([]);
    expect(h.events.at(-1)?.status).toBe("waiting");
    h.service.close();
  });

  test("the owner's live view starts the screencast, sees frames, and leaving stops it", async () => {
    const h = harness();
    const { helpId } = await h.open();
    const methods = clientMethods(h.service);
    const owner = h.viewer();
    const started = await callMethod(methods["takeover.start"], owner, {
      helpId,
      viewport: { width: 390, height: 844 },
    });
    expect((started as { help: BrowserHelp }).help.status).toBe("watching");
    expect(h.requests.map((r) => r.method)).toEqual(["takeover.watch"]);
    expect(h.events.at(-1)?.status).toBe("watching");

    const frame = {
      callId: CALL,
      helpId,
      seq: 0,
      data: "aGVsbG8=",
      width: 390,
      height: 844,
    };
    const nodeMethods = h.service.handler.node?.methods as Record<
      string,
      (c: NodeConnection, p: unknown) => void
    >;
    nodeMethods["takeover.frame"]?.(h.node, frame);
    expect(h.frames).toEqual([
      { helpId, seq: 0, data: "aGVsbG8=", width: 390, height: 844 },
    ]);
    // A duplicate or older frame is dropped.
    nodeMethods["takeover.frame"]?.(h.node, { ...frame, seq: 0 });
    expect(h.frames).toHaveLength(1);

    await callMethod(methods["takeover.leave"], owner, { helpId });
    expect(h.requests.map((r) => r.method)).toEqual([
      "takeover.watch",
      "takeover.unwatch",
    ]);
    nodeMethods["takeover.frame"]?.(h.node, { ...frame, seq: 1 });
    expect(h.frames).toHaveLength(1);
    expect(h.events.at(-1)?.status).toBe("waiting");
    h.service.close();
  });

  test("input is forwarded to the node, and a frame from another device is dropped", async () => {
    const h = harness();
    const { helpId } = await h.open();
    const methods = clientMethods(h.service);
    const owner = h.viewer();
    await callMethod(methods["takeover.start"], owner, {
      helpId,
      viewport: { width: 390, height: 844 },
    });
    const event = { kind: "text", text: "hunter2-SECRET" };
    expect(
      await callMethod(methods["takeover.input"], owner, { helpId, event }),
    ).toEqual({ ok: true });
    expect(h.requests.at(-1)).toMatchObject({
      method: "takeover.input",
      params: { callId: CALL, helpId, event },
    });
    // No log line carries the typed value.
    expect(h.logs.join("\n")).not.toContain("hunter2-SECRET");

    const stranger = {
      ...h.node,
      identity: { role: "node", userId: OWNER, deviceId: "dev_other0001" },
    } as unknown as NodeConnection;
    const nodeMethods = h.service.handler.node?.methods as Record<
      string,
      (c: NodeConnection, p: unknown) => void
    >;
    nodeMethods["takeover.frame"]?.(stranger, {
      callId: CALL,
      helpId,
      seq: 1,
      data: "aGVsbG8=",
      width: 1,
      height: 1,
    });
    expect(h.frames).toEqual([]);
    h.service.close();
  });

  test("Done ends the card, tells the node and the viewer, and the tool result follows", async () => {
    const h = harness();
    const { helpId } = await h.open();
    const methods = clientMethods(h.service);
    const owner = h.viewer();
    await callMethod(methods["takeover.start"], owner, {
      helpId,
      viewport: { width: 390, height: 844 },
    });
    expect(
      await callMethod(methods["takeover.finish"], owner, {
        helpId,
        outcome: "done",
      }),
    ).toEqual({ ok: true });
    expect(h.requests.at(-1)).toMatchObject({
      method: "takeover.finish",
      params: { callId: CALL, helpId, outcome: "done" },
    });
    expect(h.events.at(-1)?.status).toBe("done");
    expect(h.ends).toEqual([{ helpId, reason: "done" }]);
    // The session is gone: a late frame has nowhere to go.
    const nodeMethods = h.service.handler.node?.methods as Record<
      string,
      (c: NodeConnection, p: unknown) => void
    >;
    nodeMethods["takeover.frame"]?.(h.node, {
      callId: CALL,
      helpId,
      seq: 0,
      data: "aGVsbG8=",
      width: 1,
      height: 1,
    });
    expect(h.frames).toEqual([]);
    h.service.close();
  });

  test("the ten-minute window expires it: the node is told, the viewer is told, the card goes", async () => {
    const h = harness({ ttlMs: 20 });
    const { helpId } = await h.open();
    const methods = clientMethods(h.service);
    const owner = h.viewer();
    await callMethod(methods["takeover.start"], owner, {
      helpId,
      viewport: { width: 390, height: 844 },
    });
    await Bun.sleep(60);
    expect(h.requests.at(-1)).toMatchObject({
      method: "takeover.finish",
      params: { helpId, outcome: "expired" },
    });
    expect(h.ends).toEqual([{ helpId, reason: "expired" }]);
    expect(h.events.at(-1)?.status).toBe("expired");
    // An expired session is gone: further input is refused, and there is no oracle that it
    // ever existed.
    const err = await errorOf(
      callMethod(methods["takeover.input"], owner, {
        helpId,
        event: { kind: "text", text: "late" },
      }),
    );
    expect(err?.code).toBe(ErrorCode.NotFound);
    h.service.close();
  });

  test("the call ending, or its device going away, closes the card", async () => {
    const first = harness({ ttlMs: 60_000 });
    const a = await first.open();
    const firstMethods = clientMethods(first.service);
    await callMethod(firstMethods["takeover.start"], first.viewer(), {
      helpId: a.helpId,
      viewport: { width: 390, height: 844 },
    });
    first.service.endCall(CALL);
    expect(first.events.at(-1)?.status).toBe("cancelled");
    expect(first.ends).toEqual([{ helpId: a.helpId, reason: "run_ended" }]);
    first.service.close();

    const second = harness({ ttlMs: 60_000 });
    const b = await second.open();
    const secondMethods = clientMethods(second.service);
    await callMethod(secondMethods["takeover.start"], second.viewer(), {
      helpId: b.helpId,
      viewport: { width: 390, height: 844 },
    });
    second.service.deviceGone(DEVICE);
    expect(second.events.at(-1)?.status).toBe("expired");
    expect(second.ends).toEqual([{ helpId: b.helpId, reason: "device_gone" }]);
    second.service.close();
  });

  test("a second viewer replaces the first, and the first is told", async () => {
    const h = harness();
    const { helpId } = await h.open();
    const methods = clientMethods(h.service);
    const one = h.viewer();
    const two = h.viewer();
    await callMethod(methods["takeover.start"], one, {
      helpId,
      viewport: { width: 390, height: 844 },
    });
    await callMethod(methods["takeover.start"], two, {
      helpId,
      viewport: { width: 1280, height: 800 },
    });
    expect(h.ends).toEqual([{ helpId, reason: "replaced" }]);
    h.service.close();
  });

  test("a viewer's connection closing stops the screencast without ending the card", async () => {
    const h = harness();
    const { helpId } = await h.open();
    const methods = clientMethods(h.service);
    const owner = h.viewer();
    await callMethod(methods["takeover.start"], owner, {
      helpId,
      viewport: { width: 390, height: 844 },
    });
    await h.service.handler.client?.onClose?.(owner);
    expect(h.requests.map((r) => r.method)).toEqual([
      "takeover.watch",
      "takeover.unwatch",
    ]);
    expect(h.events.at(-1)?.status).toBe("waiting");
    h.service.close();
  });
});

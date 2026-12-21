/**
 * RD-05: the Hub's desktop hand-off broker. These tests cover the rules a node, the
 * owner and a stranger meet: the run's user must own both the bot and the device, only
 * that user may answer, a hand-off ends at its ten-minute window (injected short here)
 * or with its call, and the card never carries anything but the bot's one line.
 */
import { describe, expect, test } from "bun:test";
import {
  type BotId,
  type ConversationId,
  type DesktopBoxId,
  type DesktopHelp,
  type DesktopHelpCall,
  type DesktopHelpId,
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
import { createDesktopHelp } from "./help.ts";

const OWNER = "usr_owner0001" as UserId;
const MEMBER = "usr_member0001" as UserId;
const OTHER = "usr_other0001" as UserId;
const BOT = "bot_boss0001" as BotId;
const DEVICE = "dev_pc000001" as DeviceId;
const RUN = "run_run00001" as RunId;
const CHAT = "cnv_conv0001" as ConversationId;
const CALL = "call_call0001" as ToolCallId;
const BOX = "dsb_desk0000001" as DesktopBoxId;

interface Harness {
  service: ReturnType<typeof createDesktopHelp>;
  events: DesktopHelp[];
  requests: { method: string; params: Record<string, unknown> }[];
  logs: string[];
  setPending(value: boolean): void;
  setBotOwner(userId: UserId): void;
  setDeviceOwner(userId: UserId | null): void;
  node: NodeConnection;
  ownerConn: () => ClientConnection;
  memberConn: () => ClientConnection;
  call: () => DesktopHelpCall;
  open(
    call?: DesktopHelpCall,
  ): Promise<{ helpId: DesktopHelpId; expiresAt: number }>;
}

function harness(options: { ttlMs?: number } = {}): Harness {
  const events: DesktopHelp[] = [];
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const logs: string[] = [];
  let pending = true;
  let botOwner: UserId = OWNER;
  let deviceOwner: UserId | null = OWNER;
  const log = createLogger({
    level: "debug",
    sink: (line: string) => logs.push(line),
  });
  const node = {
    identity: { role: "node", userId: OWNER, deviceId: DEVICE },
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      return { ok: true };
    },
  } as unknown as NodeConnection;
  const conn = (userId: UserId): ClientConnection =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;
  const service = createDesktopHelp({
    storage: {
      bots: {
        getVisible: () => ({ id: BOT, userId: botOwner }),
      },
      devices: {
        get: (userId: UserId, id: DeviceId) =>
          deviceOwner === userId && id === DEVICE
            ? { id: DEVICE, revokedAt: undefined }
            : null,
      },
    } as unknown as Parameters<typeof createDesktopHelp>[0]["storage"],
    stream: {
      publish: (_userId: UserId, event: { type: string; data: unknown }) => {
        const e = event as {
          type: string;
          data: { help?: DesktopHelp };
        };
        if (e.type === "desktop.help" && e.data.help) events.push(e.data.help);
        return event as never;
      },
    } as unknown as Parameters<typeof createDesktopHelp>[0]["stream"],
    router: { isPendingCall: () => pending },
    registry: {
      get: (id) =>
        id === DEVICE ? ({ conn: node } as unknown as LiveNode) : undefined,
    },
    logger: log,
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
  });
  const call = (): DesktopHelpCall => ({
    callId: CALL,
    userId: OWNER,
    runId: RUN,
    conversationId: CHAT,
    botId: BOT,
    deviceId: DEVICE,
    unattended: false,
  });
  const open = async (over: DesktopHelpCall = call()) => {
    service.registerCall(over);
    const methods = service.handler.node?.methods as Record<
      string,
      (c: NodeConnection, p: unknown) => Promise<unknown>
    >;
    const openMethod = methods["desktophelp.open"];
    if (!openMethod) throw new Error("no desktophelp.open");
    return (await openMethod(node, {
      callId: over.callId,
      boxId: BOX,
      reason: "the site wants a 2FA code",
    })) as { helpId: DesktopHelpId; expiresAt: number };
  };
  return {
    service,
    events,
    requests,
    logs,
    setPending: (value: boolean) => {
      pending = value;
    },
    setBotOwner: (userId: UserId) => {
      botOwner = userId;
    },
    setDeviceOwner: (userId: UserId | null) => {
      deviceOwner = userId;
    },
    node,
    ownerConn: () => conn(OWNER),
    memberConn: () => conn(MEMBER),
    call,
    open,
  };
}

async function errorOf(work: Promise<unknown>): Promise<RpcError | undefined> {
  try {
    await work;
    return undefined;
  } catch (e) {
    return e instanceof RpcError ? e : undefined;
  }
}

function clientMethods(
  service: ReturnType<typeof createDesktopHelp>,
): Record<string, (c: ClientConnection, p: unknown) => Promise<unknown>> {
  return service.handler.client?.methods as unknown as Record<
    string,
    (c: ClientConnection, p: unknown) => Promise<unknown>
  >;
}

async function callMethod<T>(
  fn: ((c: never, p: unknown) => Promise<T>) | undefined,
  conn: ClientConnection,
  params: unknown,
): Promise<T> {
  if (!fn) throw new Error("no method");
  return fn(conn as never, params);
}

describe("RD-05 the Hub broker", () => {
  test("a live ask_person on the owner's device opens one card, published to them", async () => {
    const h = harness();
    const opened = await h.open();
    expect(opened.helpId).toMatch(/^dhf_/);
    expect(opened.expiresAt).toBeGreaterThan(Date.now());
    expect(h.events.map((e) => e.status)).toEqual(["waiting"]);
    expect(h.events[0]).toMatchObject({
      userId: OWNER,
      deviceId: DEVICE,
      botId: BOT,
      boxId: BOX,
      reason: "the site wants a 2FA code",
    });
    // A node retry gets the same hand-off, not a second card.
    const again = await h.open();
    expect(again.helpId).toBe(opened.helpId);
    expect(h.events).toHaveLength(1);
    h.service.close();
  });

  test("a shared bot's run, a routine, a stranger's device and a stale call are refused before any card exists", async () => {
    const h = harness();
    h.setBotOwner(OTHER);
    expect(await errorOf(h.open())).toBeInstanceOf(RpcError);
    h.setBotOwner(OWNER);
    // The run's user does not own the device (the desktop routes' rule).
    h.setDeviceOwner(OTHER);
    const foreign = await errorOf(h.open());
    expect(foreign?.code).toBe(ErrorCode.Forbidden);
    h.setDeviceOwner(null);
    expect((await errorOf(h.open()))?.code).toBe(ErrorCode.Forbidden);
    h.setDeviceOwner(OWNER);
    const unattended = { ...h.call(), unattended: true };
    expect((await errorOf(h.open(unattended)))?.code).toBe(ErrorCode.Forbidden);
    h.setPending(false);
    // Registered but the router says it is not running.
    expect(await errorOf(h.open())).toBeInstanceOf(RpcError);
    expect(h.events).toEqual([]);
    h.service.close();
  });

  test("only the owner may answer; another user is NotFound and nothing reaches the node", async () => {
    const h = harness();
    const { helpId } = await h.open();
    const methods = clientMethods(h.service);
    const err = await errorOf(
      callMethod(methods["desktophelp.finish"], h.memberConn(), {
        helpId,
        outcome: "done",
      }),
    );
    expect(err?.code).toBe(ErrorCode.NotFound);
    expect(h.requests).toEqual([]);
    expect(h.events.at(-1)?.status).toBe("waiting");
    h.service.close();
  });

  test("Done ends the card and tells the node, so the run resumes with the fixed sentence", async () => {
    const h = harness();
    const { helpId } = await h.open();
    const methods = clientMethods(h.service);
    expect(
      await callMethod(methods["desktophelp.finish"], h.ownerConn(), {
        helpId,
        outcome: "done",
      }),
    ).toEqual({ ok: true });
    expect(h.requests.at(-1)).toMatchObject({
      method: "desktophelp.finish",
      params: { callId: CALL, helpId, outcome: "done" },
    });
    expect(h.events.at(-1)?.status).toBe("done");
    // The session is gone: a second Done (another tab) is Conflict, not a second answer.
    const again = await errorOf(
      callMethod(methods["desktophelp.finish"], h.ownerConn(), {
        helpId,
        outcome: "done",
      }),
    );
    expect(again?.code).toBe(ErrorCode.NotFound);
    h.service.close();
  });

  test("the ten-minute window expires it: the node is told and the card goes", async () => {
    const h = harness({ ttlMs: 20 });
    const { helpId } = await h.open();
    await Bun.sleep(60);
    expect(h.requests.at(-1)).toMatchObject({
      method: "desktophelp.finish",
      params: { helpId, outcome: "expired" },
    });
    expect(h.events.at(-1)?.status).toBe("expired");
    // An expired hand-off is refused, and there is no oracle that it ever existed.
    const methods = clientMethods(h.service);
    const err = await errorOf(
      callMethod(methods["desktophelp.finish"], h.ownerConn(), {
        helpId,
        outcome: "done",
      }),
    );
    expect(err?.code).toBe(ErrorCode.NotFound);
    h.service.close();
  });

  test("the call ending, or its device going away, closes the card", async () => {
    const h = harness({ ttlMs: 60_000 });
    const a = await h.open();
    h.service.endCall(CALL);
    expect(h.events.at(-1)?.status).toBe("cancelled");
    // No node request: the call's own result is the answer, and the node's wait ends by
    // its own window or abort.
    expect(h.requests).toEqual([]);

    const b = harness({ ttlMs: 60_000 });
    await b.open();
    const onClose = b.service.handler.node?.onClose;
    if (!onClose) throw new Error("no node onClose");
    await onClose(b.node);
    expect(b.events.at(-1)?.status).toBe("expired");
    b.service.close();
    h.service.close();
  });

  test("the node's own close resolves the card without telling it twice", async () => {
    const h = harness();
    const { helpId } = await h.open();
    const nodeMethods = h.service.handler.node?.methods as Record<
      string,
      (c: NodeConnection, p: unknown) => Promise<unknown>
    >;
    const closed = nodeMethods["desktophelp.closed"];
    if (!closed) throw new Error("no desktophelp.closed");
    // A close from another device's connection is ignored, idempotent.
    const stranger = {
      ...h.node,
      identity: { role: "node", userId: OWNER, deviceId: "dev_other0001" },
    } as unknown as NodeConnection;
    await closed(stranger, { callId: CALL, helpId, outcome: "done" });
    expect(h.events.at(-1)?.status).toBe("waiting");
    await closed(h.node, { callId: CALL, helpId, outcome: "done" });
    expect(h.events.at(-1)?.status).toBe("done");
    expect(h.requests).toEqual([]);
    h.service.close();
  });

  test("listForConversation returns active waiting sessions scoped to user and conversation", async () => {
    const h = harness({ ttlMs: 60_000 });
    expect(h.service.listForConversation(OWNER, CHAT)).toEqual([]);
    const { helpId } = await h.open();
    const active = h.service.listForConversation(OWNER, CHAT);
    expect(active).toHaveLength(1);
    expect(active[0]?.id).toBe(helpId);
    expect(h.service.listForConversation(MEMBER, CHAT)).toEqual([]);
    expect(
      h.service.listForConversation(OWNER, "cnv_other0001" as ConversationId),
    ).toEqual([]);
    h.service.endCall(CALL);
    expect(h.service.listForConversation(OWNER, CHAT)).toEqual([]);
    h.service.close();
  });
});

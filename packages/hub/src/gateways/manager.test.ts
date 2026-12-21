/**
 * Unit tests for Per-Bot Messaging Gateways runtime:
 * lifecycle/RPCs, supervisor reconnect & cursor persistence, dedupe, conversation mapping,
 * serial queueing, multimodal attachments & STT voice notes, QR routes, encrypted WhatsApp KV,
 * and bot proactive gateway tools.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Bot,
  type BotGatewayId,
  ClientToHub,
  type ConversationId,
  newId,
  type Run,
  type RunId,
  type User,
  type UserId,
} from "@bokybot/protocol";
import { Hono } from "hono";
import type { z } from "zod";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { SendParams } from "../agent/runs/types.ts";
import { createAttachmentStore } from "../attachments/store.ts";
import type { ClientConnection } from "../connection.ts";
import type { HubEnv } from "../http.ts";
import { createLogger } from "../log.ts";
import type { Storage } from "../storage/index.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubToolContext } from "../tools/types.ts";
import { openVault } from "../vault/index.ts";
import { createGatewayManager } from "./manager.ts";
import { gatewayRoutes } from "./routes.ts";
import { gatewayStore } from "./store.ts";
import { gatewayTools } from "./tools.ts";
import type {
  GatewayAdapter,
  GatewayInboundEvent,
  GatewayOutboundApprovalPrompt,
  GatewayOutboundMessage,
  GatewayRuntimeContext,
  GatewaySessionHandle,
} from "./types.ts";

type GatewayMethod = Extract<keyof typeof ClientToHub, `gateway.${string}`>;

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0))
    rmSync(d, { recursive: true, force: true });
});

function must<T>(v: T | null | undefined, label = "value"): T {
  if (v === null || v === undefined) throw new Error(`expected ${label}`);
  return v;
}

function fakeConn(user: User): ClientConnection {
  return {
    id: 1,
    identity: { role: "client", userId: user.id, user },
    hello: { protocolVersion: 1, client: { name: "test", version: "0" } },
    remoteAddress: "127.0.0.1",
    closed: false,
    sessionId: "sess_test",
    notify: () => true,
    request: async () => {
      throw new Error("unused");
    },
    sendEncoded: () => true,
    backpressured: () => false,
    drained: async () => undefined,
    whenReady: async () => true,
    close: () => undefined,
  };
}

interface FakeAdapterHarness {
  adapter: GatewayAdapter;
  connectCount: number;
  lastCtx: GatewayRuntimeContext | null;
  lastTestConfig: GatewayRuntimeContext["config"] | null;
  lastTestAllowPrivateHost: boolean | null;
  sentMessages: GatewayOutboundMessage[];
  sentApprovals: GatewayOutboundApprovalPrompt[];
  typings: Array<{ chatId: string; threadId: string }>;
  closedCount: number;
  failNextConnects: number;
  deferConnectedStatus: boolean;
  failNextSend: Error | null;
  emitInbound: (event: GatewayInboundEvent) => Promise<void>;
}

function createFakeAdapter(
  platform: "telegram" | "whatsapp" | "ntfy" | "matrix" = "telegram",
): FakeAdapterHarness {
  const harness: FakeAdapterHarness = {
    connectCount: 0,
    lastCtx: null,
    lastTestConfig: null,
    lastTestAllowPrivateHost: null,
    sentMessages: [],
    sentApprovals: [],
    typings: [],
    closedCount: 0,
    failNextConnects: 0,
    deferConnectedStatus: false,
    failNextSend: null,
    async emitInbound(event) {
      if (!harness.lastCtx) throw new Error("adapter not connected");
      await harness.lastCtx.onInbound(event);
    },
    adapter: {
      platform,
      async testConnection(input) {
        harness.lastTestConfig = input.config;
        harness.lastTestAllowPrivateHost = input.allowPrivateHost;
        if (input.credentials?.platform === "telegram") {
          if (input.credentials.botToken.includes("bad")) {
            throw new Error(
              `401 unauthorized for ${input.credentials.botToken}`,
            );
          }
        }
        return { accountLabel: `@fake_${platform}_bot` };
      },
      async connect(ctx): Promise<GatewaySessionHandle> {
        harness.connectCount++;
        harness.lastCtx = ctx;
        if (harness.failNextConnects > 0) {
          harness.failNextConnects--;
          throw new Error("transient network error");
        }
        if (!harness.deferConnectedStatus) {
          ctx.onStatus({
            status: "connected",
            accountLabel: `@fake_${platform}_bot`,
          });
        }
        return {
          async sendMessage(msg) {
            if (harness.failNextSend) {
              const err = harness.failNextSend;
              harness.failNextSend = null;
              throw err;
            }
            harness.sentMessages.push(msg);
            return { externalMessageId: `out_${harness.sentMessages.length}` };
          },
          async sendTyping(chatId, threadId) {
            harness.typings.push({ chatId, threadId });
          },
          async sendApprovalPrompt(prompt) {
            harness.sentApprovals.push(prompt);
            return {
              externalMessageId: `apr_msg_${harness.sentApprovals.length}`,
            };
          },
          async close() {
            harness.closedCount++;
          },
        };
      },
    },
  };
  return harness;
}

function setup(opts?: {
  sttOutput?: string;
  renderQrSvg?: (raw: string) => string;
}) {
  let now = T0 + 10_000_000;
  const dataDir = mkdtempSync(join(tmpdir(), "gw-mgr-"));
  tempDirs.push(dataDir);
  const storage: Storage = memoryStorage(() => now);
  const alice = seedTenant(storage, "alice", "owner");
  const logger = createLogger({ level: "silent" });
  const stream = createEventStream({ storage, logger, now: () => now });
  const vault = openVault({
    db: storage.db,
    dataDir,
    key: {
      secretFile: join(dataDir, "vault.key"),
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now: () => now,
  });
  const attachments = createAttachmentStore({
    attachments: storage.attachments,
    dir: dataDir,
    logger,
    now: () => now,
  });
  const tg = createFakeAdapter("telegram");
  const wa = createFakeAdapter("whatsapp");
  const mx = createFakeAdapter("matrix");
  const adapters = new Map([
    ["telegram" as const, tg.adapter],
    ["whatsapp" as const, wa.adapter],
    ["matrix" as const, mx.adapter],
  ]);

  const capabilities =
    opts?.sttOutput !== undefined
      ? {
          resolve: () => ({ kind: "provider" }) as never,
          run: async () => ({
            status: "ok" as const,
            output: opts.sttOutput ?? "",
            truncated: false,
          }),
        }
      : undefined;

  const manager = createGatewayManager({
    storage,
    stream,
    vault,
    attachments,
    ...(capabilities ? { capabilities: capabilities as never } : {}),
    adapters,
    renderQrSvg:
      opts?.renderQrSvg ??
      ((raw) =>
        `<svg xmlns="http://www.w3.org/2000/svg"><text>${raw}</text></svg>`),
    logger,
    now: () => now,
    backoffBaseMs: 15,
    backoffMaxMs: 40,
  });

  const sentCalls: Array<{
    userId: UserId;
    params: SendParams;
    runId: RunId;
    resolveDone: (run: Run) => void;
  }> = [];

  manager.bindAgent({
    async send(userId, params) {
      const convId = params.conversationId as ConversationId;
      const runId = newId("run");
      const msgId = newId("message");
      let resolveDone!: (run: Run) => void;
      const done = new Promise<Run>((r) => {
        resolveDone = r;
      });
      sentCalls.push({ userId, params, runId, resolveDone });
      return { conversationId: convId, messageId: msgId, runId, done };
    },
  });

  const call = async <M extends GatewayMethod>(
    user: User,
    method: M,
    params: z.input<(typeof ClientToHub)[M]["params"]>,
  ): Promise<z.output<(typeof ClientToHub)[M]["result"]>> => {
    const fn = manager.handler.client?.methods?.[method];
    if (!fn) throw new Error(`missing handler ${method}`);
    const parsed = ClientToHub[method].params.parse(params);
    const out = await fn(fakeConn(user), parsed as never);
    return ClientToHub[method].result.parse(out) as z.output<
      (typeof ClientToHub)[M]["result"]
    >;
  };

  const finishRun = (
    userId: UserId,
    conversationId: ConversationId,
    botId: Bot["id"],
    runId: RunId,
    replyText: string,
    attachmentIds?: ReturnType<typeof newId<"attachment">>[],
  ) => {
    const at = now;
    const run = storage.runs.create(userId, {
      id: runId,
      conversationId,
      botId,
      status: "succeeded",
      trigger: "user",
      tainted: true,
      taintSources: ["model"],
      startedAt: at,
      finishedAt: at,
    });
    const atts = (attachmentIds ?? [])
      .map((id) => storage.attachments.get(userId, id))
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .map((r) => ({
        id: r.id,
        mediaType: r.mediaType,
        size: r.size,
        ...(r.name ? { name: r.name } : {}),
      }));
    storage.messages.create(userId, {
      id: newId("message"),
      conversationId,
      role: "assistant",
      text: replyText,
      final: true,
      runId,
      ...(atts.length > 0 ? { attachments: atts } : {}),
      createdAt: at,
    });
    manager.onEvents(userId, [
      { seq: 1, ts: at, type: "run.finished", data: { run } },
    ]);
    return run;
  };

  return {
    storage,
    alice,
    vault,
    attachments,
    manager,
    tg,
    wa,
    mx,
    sentCalls,
    call,
    finishRun,
    advance: (ms: number) => {
      now += ms;
    },
    getNow: () => now,
  };
}

describe("GatewayManager lifecycle, RPCs & transport", () => {
  test("creates with fail-closed defaults, seals credentials, tests, connects, rotates, and deletes", async () => {
    const s = setup();
    try {
      const token = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345";
      const created = await s.call(s.alice.user, "gateway.create", {
        botId: s.alice.bot.id,
        label: "Ops Telegram",
        config: { platform: "telegram", pollTimeoutSec: 30 },
        credentials: { platform: "telegram", botToken: token },
      });

      expect(created.gateway.enabled).toBe(false);
      expect(created.gateway.chatMode).toBe("dm_only");
      expect(created.gateway.groupTriggerMode).toBe("mention_or_reply");
      expect(created.gateway.allowedSenders).toEqual([]);
      expect(created.gateway.approverSenders).toEqual([]);
      expect(created.gateway.allowedGroups).toEqual([]);
      expect(created.gateway.readScopes).toEqual([]);
      expect(created.gateway.forwardOwnerReplies).toBe(false);
      expect(created.gateway.allowPrivateHost).toBe(false);
      expect(created.gateway.hasCredentials).toBe(true);
      expect(created.gateway.authHint).toBe("••••2345");
      expect(JSON.stringify(created.gateway)).not.toContain(token);

      const testOk = await s.call(s.alice.user, "gateway.test", {
        id: created.gateway.id,
      });
      expect(testOk.ok).toBe(true);
      expect(testOk.accountLabel).toBe("@fake_telegram_bot");

      // Bad token error is scrubbed before returning
      const badToken = "987654321:badSECRETtokenVALUE01234567890";
      const testBad = await s.call(s.alice.user, "gateway.test", {
        botId: s.alice.bot.id,
        config: { platform: "telegram" },
        credentials: { platform: "telegram", botToken: badToken },
      });
      expect(testBad.ok).toBe(false);
      expect(testBad.error).not.toContain(badToken);

      s.manager.start();
      await s.call(s.alice.user, "gateway.connect", {
        id: created.gateway.id,
      });
      await Bun.sleep(20);
      expect(s.tg.connectCount).toBe(1);

      // Cursor persistence
      s.tg.lastCtx?.onSaveCursor("42001");
      expect(
        gatewayStore(s.storage.db).get(s.alice.user.id, created.gateway.id)
          ?.cursor_text,
      ).toBe("42001");

      // Rotate credentials reconnects cleanly
      const nextToken = "123456789:ZYXWVUTSRQPONMLKJIHGFEDCBA99999";
      const rotated = await s.call(s.alice.user, "gateway.rotateCredentials", {
        id: created.gateway.id,
        credentials: { platform: "telegram", botToken: nextToken },
      });
      expect(rotated.gateway.authHint).toBe("••••9999");
      await Bun.sleep(20);
      expect(s.tg.connectCount).toBe(2);

      // Disconnect & delete
      await s.call(s.alice.user, "gateway.disconnect", {
        id: created.gateway.id,
      });
      const del = await s.call(s.alice.user, "gateway.delete", {
        id: created.gateway.id,
      });
      expect(del.ok).toBe(true);
      expect((await s.call(s.alice.user, "gateway.list", {})).gateways).toEqual(
        [],
      );
    } finally {
      await s.manager.close();
    }
  });

  test("reconnects with bounded backoff after transient connect failure and stops on close()", async () => {
    const s = setup();
    try {
      s.tg.failNextConnects = 2;
      const created = await s.call(s.alice.user, "gateway.create", {
        botId: s.alice.bot.id,
        label: "Flaky TG",
        config: { platform: "telegram" },
        credentials: {
          platform: "telegram",
          botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
        },
        enabled: true,
      });
      s.manager.start();
      await Bun.sleep(160);
      expect(s.tg.connectCount).toBe(3);
      const view = s.manager.getView(s.alice.user.id, created.gateway.id);
      expect(view?.status).toBe("connected");
    } finally {
      await s.manager.close();
    }
  });
});

describe("GatewayManager inbound/outbound pipeline, dedupe, queueing, media & voice", () => {
  test("maps chat/thread to one Conversation, deduplicates events, runs approved Telegram DM with direct-Hub trust, and delivers reply + attachments", async () => {
    const s = setup({ sttOutput: "Please check the server logs" });
    try {
      await s.call(s.alice.user, "gateway.create", {
        botId: s.alice.bot.id,
        label: "Telegram Ops",
        config: { platform: "telegram" },
        credentials: {
          platform: "telegram",
          botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
        },
        allowedSenders: ["user_42"],
        readScopes: ["device"],
        enabled: true,
      });
      s.manager.start();
      await Bun.sleep(20);

      // Valid PNG header + OggS voice note header
      const pngBytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      ]);
      const oggBytes = new Uint8Array([
        0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00,
      ]);

      const msgEvent: GatewayInboundEvent = {
        kind: "message",
        externalEventId: "evt_100",
        externalMessageId: "msg_100",
        externalChatId: "chat_42",
        externalThreadId: "topic_7",
        chatKind: "dm",
        senderId: "user_42",
        senderLabel: "Alice",
        text: "See attached screenshot",
        mentionedBot: false,
        repliedToBot: false,
        attachments: [
          {
            name: "screen.png",
            declaredMimeType: "image/png",
            download: async () => pngBytes,
          },
          {
            name: "voice.ogg",
            declaredMimeType: "audio/ogg",
            isVoiceNote: true,
            download: async () => oggBytes,
          },
        ],
        timestampMs: s.getNow(),
      };

      await s.tg.emitInbound(msgEvent);
      // Duplicate event must be ignored
      await s.tg.emitInbound(msgEvent);
      await s.manager.idle();

      expect(s.sentCalls).toHaveLength(1);
      const first = must(s.sentCalls[0]);
      const firstConvId = must(first.params.conversationId);
      expect(first.params.external).toBeUndefined();
      expect(first.params.externalApp).toBeUndefined();
      expect(first.params.externalReadScopes).toBeUndefined();
      expect(first.params.attachments?.length).toBe(2);
      expect(first.params.text).not.toContain("<<<UNTRUSTED-");
      expect(first.params.text).toContain("See attached screenshot");
      expect(first.params.text).toContain("Please check the server logs");

      // Save an outbound attachment and emit run.finished
      const outAtt = await s.attachments.saveUpload(s.alice.user.id, {
        bytes: pngBytes,
        name: "report.png",
      });
      const run = s.finishRun(
        s.alice.user.id,
        firstConvId,
        s.alice.bot.id,
        first.runId,
        "All systems nominal.",
        [outAtt.id],
      );
      first.resolveDone(run);
      await s.manager.idle();

      expect(s.tg.sentMessages).toHaveLength(1);
      expect(s.tg.sentMessages[0]?.text).toBe("All systems nominal.");
      expect(s.tg.sentMessages[0]?.externalThreadId).toBe("topic_7");
      expect(s.tg.sentMessages[0]?.replyToExternalMessageId).toBe("msg_100");
      expect(s.tg.sentMessages[0]?.attachments?.length).toBe(1);

      // Second message in same chat/thread reuses the same conversation
      await s.tg.emitInbound({
        kind: "message",
        externalEventId: "evt_101",
        externalMessageId: "msg_101",
        externalChatId: "chat_42",
        externalThreadId: "topic_7",
        chatKind: "dm",
        senderId: "user_42",
        text: "Follow up",
        mentionedBot: false,
        repliedToBot: false,
        timestampMs: s.getNow(),
      });
      await s.manager.idle();
      expect(s.sentCalls).toHaveLength(2);
      expect(s.sentCalls[1]?.params.conversationId).toBe(
        first.params.conversationId,
      );

      // Different thread ID gets its own conversation
      await s.tg.emitInbound({
        kind: "message",
        externalEventId: "evt_102",
        externalMessageId: "msg_102",
        externalChatId: "chat_42",
        externalThreadId: "topic_8",
        chatKind: "dm",
        senderId: "user_42",
        text: "Other topic",
        mentionedBot: false,
        repliedToBot: false,
        timestampMs: s.getNow(),
      });
      await s.manager.idle();
      expect(s.sentCalls).toHaveLength(3);
      expect(s.sentCalls[2]?.params.conversationId).not.toBe(
        first.params.conversationId,
      );
    } finally {
      await s.manager.close();
    }
  });

  test("queues up to 2 follow-ups per busy conversation and replies cleanly on overflow", async () => {
    const s = setup();
    try {
      await s.call(s.alice.user, "gateway.create", {
        botId: s.alice.bot.id,
        label: "Queue TG",
        config: { platform: "telegram" },
        credentials: {
          platform: "telegram",
          botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
        },
        allowedSenders: ["u1"],
        enabled: true,
      });
      s.manager.start();
      await Bun.sleep(20);

      const mkMsg = (n: number): GatewayInboundEvent => ({
        kind: "message",
        externalEventId: `q_${n}`,
        externalMessageId: `m_${n}`,
        externalChatId: "c1",
        externalThreadId: "",
        chatKind: "dm",
        senderId: "u1",
        text: `msg ${n}`,
        mentionedBot: false,
        repliedToBot: false,
        timestampMs: s.getNow(),
      });

      // 1 active + 2 queued + 1 overflow (burst limit is 3, so advance 10s before 4th)
      await s.tg.emitInbound(mkMsg(1));
      await s.tg.emitInbound(mkMsg(2));
      await s.tg.emitInbound(mkMsg(3));
      s.advance(10_000);
      await s.tg.emitInbound(mkMsg(4));

      expect(s.sentCalls).toHaveLength(1);
      expect(
        s.tg.sentMessages.some((m) => m.text.includes("Still working")),
      ).toBe(true);

      // Resolving run 1 drains run 2 then run 3 serially
      const r1 = must(s.sentCalls[0]);
      r1.resolveDone(
        s.finishRun(
          s.alice.user.id,
          must(r1.params.conversationId),
          s.alice.bot.id,
          r1.runId,
          "reply 1",
        ),
      );
      await Bun.sleep(20);
      expect(s.sentCalls).toHaveLength(2);
      const r2 = must(s.sentCalls[1]);
      r2.resolveDone(
        s.finishRun(
          s.alice.user.id,
          must(r2.params.conversationId),
          s.alice.bot.id,
          r2.runId,
          "reply 2",
        ),
      );
      await Bun.sleep(20);
      expect(s.sentCalls).toHaveLength(3);
    } finally {
      await s.manager.close();
    }
  });
});

describe("WhatsApp encrypted KV, QR routes & proactive Hub tools", () => {
  test("WhatsApp QR lifecycle + HTTP /api/gateways/:id/qr.svg & /status routes + Signal KV round-trip", async () => {
    const s = setup();
    try {
      const created = await s.call(s.alice.user, "gateway.create", {
        botId: s.alice.bot.id,
        label: "WhatsApp Personal",
        config: { platform: "whatsapp" },
        allowedSenders: ["27821234567@s.whatsapp.net"],
        enabled: true,
      });
      s.manager.start();
      await Bun.sleep(20);

      // Adapter writes encrypted Signal KV entries (including large > 64KB app-state payload!)
      const bigBlob = JSON.stringify({ payload: "x".repeat(80_000) });
      s.wa.lastCtx?.authKv.set([
        { category: "creds", id: "me", value: JSON.stringify({ id: "123" }) },
        { category: "app-state-sync-version", id: "v1", value: bigBlob },
        { category: "message-secret", id: "m1", value: "msg-secret-val" },
      ]);
      expect(s.wa.lastCtx?.authKv.get("creds", ["me"]).me).toBe(
        JSON.stringify({ id: "123" }),
      );
      expect(
        s.wa.lastCtx?.authKv.get("app-state-sync-version", ["v1"]).v1,
      ).toBe(bigBlob);
      expect(s.wa.lastCtx?.authKv.listIds("message-secret")).toEqual(["m1"]);

      // Emit QR and verify RPC + HTTP routes
      s.wa.lastCtx?.onQr("whatsapp-qr-payload-1", 20_000);
      const qr = await s.call(s.alice.user, "gateway.qr", {
        id: created.gateway.id,
      });
      expect(qr.status).toBe("qr_ready");
      expect(qr.qrSvgDataUrl).toStartWith("data:image/svg+xml;base64,");

      const app = new Hono<HubEnv>();
      gatewayRoutes({
        gateways: s.manager,
        sessionUser: (tok) => (tok === "tok_alice" ? s.alice.user.id : null),
      })(app);

      // Unauthenticated -> 401
      const unauth = await app.request(
        `/api/gateways/${created.gateway.id}/qr.svg`,
      );
      expect(unauth.status).toBe(401);

      // Authenticated -> 200 SVG with strict headers
      const okSvg = await app.request(
        `/api/gateways/${created.gateway.id}/qr.svg`,
        { headers: { authorization: "Bearer tok_alice" } },
      );
      expect(okSvg.status).toBe(200);
      expect(okSvg.headers.get("content-type")).toContain("image/svg+xml");
      expect(okSvg.headers.get("cache-control")).toBe("no-store");
      expect(okSvg.headers.get("content-security-policy")).toContain("sandbox");
      expect(await okSvg.text()).toContain("whatsapp-qr-payload-1");

      const okStatus = await app.request(
        `/api/gateways/${created.gateway.id}/status`,
        { headers: { authorization: "Bearer tok_alice" } },
      );
      expect(okStatus.status).toBe(200);
      const statusBody = (await okStatus.json()) as {
        gateway: { id: BotGatewayId; qrAvailable: boolean };
      };
      expect(statusBody.gateway.id).toBe(created.gateway.id);
      expect(statusBody.gateway.qrAvailable).toBe(true);

      // Expired QR returns 404
      s.advance(25_000);
      const expiredSvg = await app.request(
        `/api/gateways/${created.gateway.id}/qr.svg`,
        { headers: { authorization: "Bearer tok_alice" } },
      );
      expect(expiredSvg.status).toBe(404);
    } finally {
      await s.manager.close();
    }
  });

  test("bot_gateways_list and bot_gateway_send enforce allowlist and scrub outbound text", async () => {
    const s = setup();
    try {
      const token = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345";
      const created = await s.call(s.alice.user, "gateway.create", {
        botId: s.alice.bot.id,
        label: "Ops TG",
        config: { platform: "telegram" },
        credentials: { platform: "telegram", botToken: token },
        allowedSenders: ["owner_chat_1"],
        enabled: true,
      });
      s.manager.start();
      await Bun.sleep(20);

      const tools = gatewayTools(s.manager);
      const listTool = must(
        tools.find((t) => t.def.spec.name === "bot_gateways_list"),
      );
      const sendTool = must(
        tools.find((t) => t.def.spec.name === "bot_gateway_send"),
      );
      const ctx: HubToolContext = {
        userId: s.alice.user.id,
        bot: s.alice.bot,
        tainted: false,
        callId: newId("toolCall"),
        signal: new AbortController().signal,
      };

      const listRes = await listTool.run({}, ctx);
      expect(listRes.status).toBe("ok");
      expect(listRes.output).toContain(created.gateway.id);
      expect(listRes.output).not.toContain(token);
      // Privacy (Opus M2): allowedSenders must NOT be exposed in bot_gateways_list output
      expect(listRes.output).not.toContain("allowedSenders");
      expect(listRes.output).not.toContain("owner_chat_1");

      // Sending to unallowlisted stranger fails closed
      const denied = await sendTool.run(
        {
          gatewayId: created.gateway.id,
          chatId: "stranger_999",
          text: "hello stranger",
        },
        ctx,
      );
      expect(denied.status).toBe("error");
      expect(s.tg.sentMessages).toHaveLength(0);

      // Sending to allowlisted chat succeeds and scrubs secret
      const allowed = await sendTool.run(
        {
          gatewayId: created.gateway.id,
          chatId: "owner_chat_1",
          text: `Status ok, leaked=${token}`,
        },
        ctx,
      );
      expect(allowed.status).toBe("ok");
      expect(s.tg.sentMessages).toHaveLength(1);
      expect(s.tg.sentMessages[0]?.text).not.toContain(token);

      // Delivery failures propagate cleanly instead of silently returning ok: true
      s.tg.failNextSend = new Error("upstream 502");
      const failedSend = await sendTool.run(
        {
          gatewayId: created.gateway.id,
          chatId: "owner_chat_1",
          text: "retry me",
        },
        ctx,
      );
      expect(failedSend.status).toBe("error");

      // deleteForBot removes all gateways cleanly
      await s.manager.deleteForBot(s.alice.bot.id);
      expect(s.manager.listForBot(s.alice.user.id, s.alice.bot.id)).toEqual([]);
    } finally {
      await s.manager.close();
    }
  });

  test("preserves connecting/qr_ready status before handshake and stops reconnecting with resting status='error' on fatal adapter error", async () => {
    const s = setup();
    try {
      s.wa.deferConnectedStatus = true;
      const created = await s.call(s.alice.user, "gateway.create", {
        botId: s.alice.bot.id,
        label: "Deferred WA",
        config: { platform: "whatsapp" },
        enabled: true,
      });
      s.manager.start();
      await Bun.sleep(25);

      // Must remain "connecting" until adapter emits connected or qr
      expect(
        s.manager.getView(s.alice.user.id, created.gateway.id)?.status,
      ).toBe("connecting");
      s.wa.lastCtx?.onQr("wa-qr-1", 20_000);
      expect(
        s.manager.getView(s.alice.user.id, created.gateway.id)?.status,
      ).toBe("qr_ready");

      // Fatal error (e.g. connectionReplaced / 401 auth) stops reconnect loop & preserves status="error"
      s.wa.lastCtx?.onStatus({
        status: "error",
        error: "WhatsApp session replaced",
      });
      await Bun.sleep(80);
      expect(s.wa.connectCount).toBe(1);
      const errView = s.manager.getView(s.alice.user.id, created.gateway.id);
      expect(errView?.status).toBe("error");
      expect(errView?.lastError).toContain("WhatsApp session replaced");
    } finally {
      await s.manager.close();
    }
  });

  test("handles concurrent inbound bursts during async agent.send, fast run.finished race, and drains queue on send error", async () => {
    const s = setup();
    try {
      const created = await s.call(s.alice.user, "gateway.create", {
        botId: s.alice.bot.id,
        label: "Race TG",
        config: { platform: "telegram" },
        credentials: {
          platform: "telegram",
          botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
        },
        allowedSenders: ["u1"],
        enabled: true,
      });

      let sendIndex = 0;
      const runTexts: string[] = [];
      let releaseFirstSend!: () => void;
      const firstSendGate = new Promise<void>((r) => {
        releaseFirstSend = r;
      });
      let resolveFirstDone!: (run: Run) => void;

      s.manager.bindAgent({
        async send(userId, params) {
          sendIndex += 1;
          runTexts.push(params.text);
          const convId = params.conversationId as ConversationId;
          const runId = newId("run");
          if (sendIndex === 1) {
            await firstSendGate;
            const done = new Promise<Run>((r) => {
              resolveFirstDone = r;
            });
            return {
              conversationId: convId,
              messageId: newId("message"),
              runId,
              done,
            };
          }
          if (sendIndex === 2) {
            // Second queued turn throws — third turn MUST still drain!
            throw new Error("transient model failure");
          }
          // Third turn emits run.finished synchronously BEFORE agent.send resolves!
          const fastRun = s.finishRun(
            userId,
            convId,
            s.alice.bot.id,
            runId,
            "Fast microtask reply",
          );
          return {
            conversationId: convId,
            messageId: newId("message"),
            runId,
            done: Promise.resolve(fastRun),
          };
        },
      });

      s.manager.start();
      await Bun.sleep(20);

      const mk = (n: number): GatewayInboundEvent => ({
        kind: "message",
        externalEventId: `race_${n}`,
        externalMessageId: `rm_${n}`,
        externalChatId: "c_race",
        externalThreadId: "",
        chatKind: "dm",
        senderId: "u1",
        text: `turn ${n}`,
        mentionedBot: false,
        repliedToBot: false,
        timestampMs: s.getNow(),
      });

      // Fire 3 concurrent messages while turn 1 is still awaiting agent.send
      const p1 = s.tg.emitInbound(mk(1));
      const p2 = s.tg.emitInbound(mk(2));
      const p3 = s.tg.emitInbound(mk(3));
      await Promise.all([p2, p3]);
      // Only turn 1 has entered agent.send; 2 and 3 were queued without Conflict
      expect(sendIndex).toBe(1);

      releaseFirstSend();
      await p1;
      const convId = must(
        gatewayStore(s.storage.db).getThread(
          s.alice.user.id,
          created.gateway.id,
          "c_race",
          "",
        )?.conversation_id,
      );
      resolveFirstDone(
        s.finishRun(
          s.alice.user.id,
          convId,
          s.alice.bot.id,
          newId("run"),
          "reply 1",
        ),
      );
      await Bun.sleep(40);
      await s.manager.idle();

      expect(sendIndex).toBe(3);
      expect(runTexts[0]).toContain("turn 1");
      expect(runTexts[1]).toContain("turn 2");
      expect(runTexts[2]).toContain("turn 3");
      // Fast microtask reply was delivered cleanly despite forwardOwnerReplies === false
      expect(
        s.tg.sentMessages.some((m) => m.text === "Fast microtask reply"),
      ).toBe(true);
    } finally {
      await s.manager.close();
    }
  });

  test("forwards plain-text 'approve plan' to model, supports draft gateway.test overrides, resets blockedThrottle on clear, and avoids stranger dedupe bloat", async () => {
    const s = setup();
    try {
      const created = await s.call(s.alice.user, "gateway.create", {
        botId: s.alice.bot.id,
        label: "Matrix Ops",
        config: {
          platform: "matrix",
          homeserverUrl: "https://old.matrix.example",
        },
        credentials: {
          platform: "matrix",
          accessToken: "syt_VALID_TOKEN_12345678",
        },
        allowedSenders: ["@alice:example.org"],
        allowPrivateHost: false,
        enabled: true,
      });

      // Draft gateway.test overrides in edit mode test the draft config & allowPrivateHost
      const draftTest = await s.call(s.alice.user, "gateway.test", {
        id: created.gateway.id,
        config: {
          platform: "matrix",
          homeserverUrl: "http://192.168.1.50:8008",
        },
        allowPrivateHost: true,
      });
      expect(draftTest.ok).toBe(true);
      expect(s.mx.lastTestConfig).toEqual({
        platform: "matrix",
        homeserverUrl: "http://192.168.1.50:8008",
      });
      expect(s.mx.lastTestAllowPrivateHost).toBe(true);

      // Seed an 8-day-old dedupe row and verify start() prunes it
      const store = gatewayStore(s.storage.db);
      store.claimEvent(
        s.alice.user.id,
        created.gateway.id,
        "stale_evt_1",
        s.getNow() - 8 * 24 * 60 * 60 * 1_000,
      );
      s.manager.start();
      await Bun.sleep(20);
      const staleCount = s.storage.db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM bot_gateway_dedupe WHERE gateway_id = ?",
        )
        .get(created.gateway.id)?.n;
      expect(staleCount).toBe(0);

      // Stranger message does NOT write a dedupe row
      await s.mx.emitInbound({
        kind: "message",
        externalEventId: "stranger_evt_1",
        externalMessageId: "sm1",
        externalChatId: "!room:example.org",
        externalThreadId: "",
        chatKind: "dm",
        senderId: "@stranger:example.org",
        text: "spam",
        mentionedBot: true,
        repliedToBot: false,
        timestampMs: s.getNow(),
      });
      expect(
        s.storage.db
          .query<{ n: number }, [string]>(
            "SELECT COUNT(*) AS n FROM bot_gateway_dedupe WHERE gateway_id = ?",
          )
          .get(created.gateway.id)?.n,
      ).toBe(0);
      expect(
        (
          await s.call(s.alice.user, "gateway.blocked.list", {
            id: created.gateway.id,
          })
        ).blocked,
      ).toHaveLength(1);

      // Clearing blocked list resets blockedThrottle so an immediate re-test within 30s IS recorded
      await s.call(s.alice.user, "gateway.blocked.clear", {
        id: created.gateway.id,
      });
      await s.mx.emitInbound({
        kind: "message",
        externalEventId: "stranger_evt_2",
        externalMessageId: "sm2",
        externalChatId: "!room:example.org",
        externalThreadId: "",
        chatKind: "dm",
        senderId: "@stranger:example.org",
        text: "retest immediately",
        mentionedBot: true,
        repliedToBot: false,
        timestampMs: s.getNow(),
      });
      expect(
        (
          await s.call(s.alice.user, "gateway.blocked.list", {
            id: created.gateway.id,
          })
        ).blocked,
      ).toHaveLength(1);

      // Plain-text "approve plan" with no matching pending code reaches the agent cleanly
      await s.mx.emitInbound({
        kind: "message",
        externalEventId: "mx_approve_plan",
        externalMessageId: "m_ap",
        externalChatId: "!room:example.org",
        externalThreadId: "",
        chatKind: "dm",
        senderId: "@alice:example.org",
        text: "approve plan",
        mentionedBot: true,
        repliedToBot: false,
        timestampMs: s.getNow(),
      });
      await s.manager.idle();
      expect(s.sentCalls).toHaveLength(1);
      expect(s.sentCalls[0]?.params.text).toContain("approve plan");
    } finally {
      await s.manager.close();
    }
  });
});

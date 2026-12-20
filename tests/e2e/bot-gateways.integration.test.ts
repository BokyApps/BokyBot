/**
 * End-to-end integration test for Per-Bot Messaging Gateways against the assembled Hub
 * (`assembleHub` + `startHub`), real `HubClient` WebSocket RPCs, scripted `MockLlm`,
 * real `Approvals` service, and an in-memory `FakeGatewayAdapter`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient } from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  ensureDefaultBot,
  type GatewayAdapter,
  type GatewayAdapterRegistry,
  type GatewayApprovalCardUpdate,
  type GatewayOutboundApprovalPrompt,
  type GatewayOutboundMessage,
  type GatewayRuntimeContext,
  type ResolvedModel,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TEST_TOKEN,
  testConfig,
} from "@bokybot/hub/testing";
import type { Event, GatewayPlatform } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function eventually<T>(read: () => T | undefined, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

function createFakeAdapter() {
  let ctx: GatewayRuntimeContext | undefined;
  const sentMessages: GatewayOutboundMessage[] = [];
  const approvalPrompts: GatewayOutboundApprovalPrompt[] = [];
  const approvalUpdates: GatewayApprovalCardUpdate[] = [];
  let closed = false;

  const adapter: GatewayAdapter = {
    platform: "telegram",
    async testConnection() {
      return { accountLabel: "@fake_boky_bot" };
    },
    async connect(runtimeCtx) {
      ctx = runtimeCtx;
      closed = false;
      runtimeCtx.onStatus({
        status: "connected",
        accountLabel: "@fake_boky_bot",
        error: null,
      });
      return {
        async sendMessage(msg) {
          sentMessages.push(msg);
          return { externalMessageId: `ext_msg_${sentMessages.length}` };
        },
        async sendApprovalPrompt(prompt) {
          approvalPrompts.push(prompt);
          return { externalMessageId: `ext_apr_${approvalPrompts.length}` };
        },
        async updateApprovalPrompt(update) {
          approvalUpdates.push(update);
        },
        async close() {
          closed = true;
        },
      };
    },
  };

  const registry: GatewayAdapterRegistry = new Map<
    GatewayPlatform,
    GatewayAdapter
  >([["telegram", adapter]]);

  return {
    registry,
    sentMessages,
    approvalPrompts,
    approvalUpdates,
    isClosed: () => closed,
    ctx: () => {
      if (!ctx) throw new Error("adapter not connected");
      return ctx;
    },
  };
}

describe("Per-Bot Messaging Gateways E2E", () => {
  test("DM allowlist, blocked-ID quick-allow, tainted run + outbound secret scrub, group mention, and inline approval", async () => {
    const FAKE_BOT_TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef";
    let createdGatewayId = "";
    const llm = new mockLlm.MockLlm([
      // Turn 1 (allowed DM): echoes secret token that MUST be scrubbed before reaching adapter
      mockLlm.reply({
        text: `Here is your reply (token ${FAKE_BOT_TOKEN})`,
      }),
      // Turn 2 (allowed group mention): simple reply
      mockLlm.reply({
        text: "Group check complete.",
      }),
      // Turn 3 (DM triggering approval): invokes a write hub tool (bot_gateway_send)
      () =>
        mockLlm.reply({
          toolCalls: [
            {
              callId: "tc_1",
              name: "bot_gateway_send",
              args: {
                gatewayId: createdGatewayId,
                chatId: "owner_dm_1",
                text: "Proactive ping",
              },
            },
          ],
        }),
      mockLlm.reply({
        text: "Approved and sent.",
      }),
    ]);
    const model: ResolvedModel = { llm, model: "scripted" };
    const fake = createFakeAdapter();

    const config = testConfig({ dataDir: tempDir("gw-e2e-") });
    const assembled = await assembleHub(config, {
      logger: silentLogger,
      model,
      judge: null,
      gatewayAdapters: fake.registry,
    });
    enableAllFeatures(assembled.storage);
    const boss = ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
    if (!boss) throw new Error("no default bot");

    const hub = await startHub(config, {
      logger: silentLogger,
      handler: assembled.handler,
      routes: assembled.routes,
    });
    assembled.gateways.start();
    cleanups.push(async () => {
      await hub.stop();
      await assembled.close();
    });

    const client = new HubClient({
      url: hub.url.replace(/^http/, "ws"),
      token: TEST_TOKEN,
      cache: false,
    });
    cleanups.push(() => client.close());
    await client.connect();
    await eventually(() => (client.state === "live" ? true : undefined));

    const events: Event[] = [];
    const unsub = client.subscribeEvents((e) => {
      if (e.type === "gateway.changed" || e.type === "gateway.deleted") {
        events.push(e);
      }
    });
    cleanups.push(unsub);

    // 1. Create gateway with empty allowlists (fail-closed)
    const { gateway } = await client.gatewayCreate({
      botId: boss.id,
      label: "Family TG",
      config: { platform: "telegram", pollTimeoutSec: 30 },
      credentials: { platform: "telegram", botToken: FAKE_BOT_TOKEN },
      enabled: true,
    });
    createdGatewayId = gateway.id;
    expect(gateway.hasCredentials).toBe(true);
    expect(gateway.allowedSenders).toEqual([]);
    expect(gateway.approverSenders).toEqual([]);

    await eventually(() =>
      fake.ctx().gatewayId === gateway.id ? true : undefined,
    );

    // 2. Stranger DM -> rejected without calling LLM, recorded in blocked list
    await fake.ctx().onInbound({
      kind: "message",
      externalEventId: "evt_stranger_1",
      externalMessageId: "m_1",
      externalChatId: "owner_dm_1",
      externalThreadId: "",
      chatKind: "dm",
      senderId: "owner_tg_1",
      senderLabel: "Owner Phone",
      text: "Hello before allowlist",
      mentionedBot: false,
      repliedToBot: false,
      timestampMs: Date.now(),
    });
    const blockedRes = await client.gatewayBlockedList(gateway.id);
    expect(blockedRes.blocked.length).toBe(1);
    expect(blockedRes.blocked[0]?.senderId).toBe("owner_tg_1");
    expect(blockedRes.blocked[0]?.reason).toBe("sender_not_allowed");
    expect(fake.sentMessages.length).toBe(0);

    // 3. Quick-allow sender & approver, clear blocked list
    await client.gatewayUpdate({
      id: gateway.id,
      allowedSenders: ["owner_tg_1"],
      approverSenders: ["owner_tg_1"],
    });
    await client.gatewayBlockedClear(gateway.id);
    expect((await client.gatewayBlockedList(gateway.id)).blocked).toEqual([]);

    // 4. Allowed DM -> LLM runs & outbound token is scrubbed
    await fake.ctx().onInbound({
      kind: "message",
      externalEventId: "evt_dm_1",
      externalMessageId: "m_2",
      externalChatId: "owner_dm_1",
      externalThreadId: "",
      chatKind: "dm",
      senderId: "owner_tg_1",
      senderLabel: "Owner Phone",
      text: "Say hi",
      mentionedBot: false,
      repliedToBot: false,
      timestampMs: Date.now(),
    });
    await eventually(() =>
      fake.sentMessages.length >= 1 ? fake.sentMessages[0] : undefined,
    );
    expect(fake.sentMessages[0]?.text).not.toContain(FAKE_BOT_TOKEN);
    expect(fake.sentMessages[0]?.text).toContain("[redacted]");

    // 5. Group chat: blocked in dm_only, ignored without mention, runs on mention
    await fake.ctx().onInbound({
      kind: "message",
      externalEventId: "evt_grp_blocked",
      externalMessageId: "m_3",
      externalChatId: "grp_100",
      externalThreadId: "",
      chatKind: "group",
      chatTitle: "Home",
      senderId: "owner_tg_1",
      text: "@bot ping",
      mentionedBot: true,
      repliedToBot: false,
      timestampMs: Date.now(),
    });
    expect(
      (await client.gatewayBlockedList(gateway.id)).blocked[0]?.reason,
    ).toBe("groups_disabled");

    await client.gatewayUpdate({
      id: gateway.id,
      chatMode: "allowed_groups",
      groupTriggerMode: "mention_or_reply",
      allowedGroups: [{ chatId: "grp_100", label: "Home" }],
    });

    // Unmentioned message in allowed group is silently dropped
    await fake.ctx().onInbound({
      kind: "message",
      externalEventId: "evt_grp_unmentioned",
      externalMessageId: "m_4",
      externalChatId: "grp_100",
      externalThreadId: "",
      chatKind: "group",
      chatTitle: "Home",
      senderId: "owner_tg_1",
      text: "Just chatting",
      mentionedBot: false,
      repliedToBot: false,
      timestampMs: Date.now(),
    });
    expect(fake.sentMessages.length).toBe(1);

    // Mentioned message in allowed group runs and replies in grp_100
    await fake.ctx().onInbound({
      kind: "message",
      externalEventId: "evt_grp_mentioned",
      externalMessageId: "m_5",
      externalChatId: "grp_100",
      externalThreadId: "topic_7",
      chatKind: "group",
      chatTitle: "Home",
      senderId: "owner_tg_1",
      text: "Status?",
      mentionedBot: true,
      repliedToBot: false,
      timestampMs: Date.now(),
    });
    await eventually(() =>
      fake.sentMessages.length >= 2 ? fake.sentMessages[1] : undefined,
    );
    expect(fake.sentMessages[1]?.externalChatId).toBe("grp_100");
    expect(fake.sentMessages[1]?.externalThreadId).toBe("topic_7");
    expect(fake.sentMessages[1]?.text).toContain("Group check complete.");

    // 6. Inline approval flow: unauthorized clicker rejected, authorized approver resolves
    await fake.ctx().onInbound({
      kind: "message",
      externalEventId: "evt_dm_apr",
      externalMessageId: "m_6",
      externalChatId: "owner_dm_1",
      externalThreadId: "",
      chatKind: "dm",
      senderId: "owner_tg_1",
      text: "Send a ping",
      mentionedBot: false,
      repliedToBot: false,
      timestampMs: Date.now(),
    });
    const prompt = await eventually(() =>
      fake.approvalPrompts.length >= 1 ? fake.approvalPrompts[0] : undefined,
    );

    const toasts: string[] = [];
    await fake.ctx().onInbound({
      kind: "approval_action",
      externalEventId: "evt_apr_stranger",
      externalChatId: "owner_dm_1",
      externalThreadId: "",
      senderId: "stranger_99",
      decision: "approve",
      approvalId: prompt.approvalId,
      callbackMac: prompt.callbackMac,
      ack: async (t) => {
        toasts.push(t);
      },
    });
    expect(fake.approvalUpdates.length).toBe(0);

    await fake.ctx().onInbound({
      kind: "approval_action",
      externalEventId: "evt_apr_owner",
      externalChatId: "owner_dm_1",
      externalThreadId: "",
      senderId: "owner_tg_1",
      decision: "approve",
      approvalId: prompt.approvalId,
      callbackMac: prompt.callbackMac,
      ack: async (t) => {
        toasts.push(t);
      },
    });
    await eventually(() =>
      fake.approvalUpdates.length >= 1 ? fake.approvalUpdates[0] : undefined,
    );
    expect(fake.approvalUpdates[0]?.finalStatus).toBe("approved");
    await eventually(() =>
      fake.sentMessages.some((m) => m.text.includes("Approved and sent."))
        ? true
        : undefined,
    );

    // 7. Delete gateway cleanly closes session
    await client.gatewayDelete(gateway.id);
    await eventually(() => (fake.isClosed() ? true : undefined));
    await eventually(() =>
      events.some((e) => e.type === "gateway.deleted") ? true : undefined,
    );
  });

  test("wires STT capabilities through assembleHub for voice notes and synchronously shreds credentials on bot.delete", async () => {
    const FAKE_TOKEN_1 = "111222333:ABCDEFGHIJKLMNOPQRSTUVWXYZ111111";
    const FAKE_TOKEN_2 = "444555666:ABCDEFGHIJKLMNOPQRSTUVWXYZ222222";
    const seenPrompts: string[] = [];
    const llm = new mockLlm.MockLlm([
      (req) => {
        const last = req.messages.at(-1);
        seenPrompts.push(
          typeof last?.content === "string"
            ? last.content
            : JSON.stringify(last?.content ?? ""),
        );
        return mockLlm.reply({ text: "Heard your voice note!" });
      },
    ]);
    const model: ResolvedModel = { llm, model: "scripted" };

    const contexts = new Map<string, GatewayRuntimeContext>();
    let closeCount = 0;
    const sentMessages: GatewayOutboundMessage[] = [];
    const multiAdapter: GatewayAdapter = {
      platform: "telegram",
      async testConnection() {
        return { accountLabel: "@multi_bot" };
      },
      async connect(runtimeCtx) {
        contexts.set(runtimeCtx.gatewayId, runtimeCtx);
        runtimeCtx.onStatus({
          status: "connected",
          accountLabel: "@multi_bot",
          error: null,
        });
        return {
          async sendMessage(msg) {
            sentMessages.push(msg);
            return { externalMessageId: `m_${sentMessages.length}` };
          },
          async sendApprovalPrompt() {
            return { externalMessageId: "apr_1" };
          },
          async close() {
            await Bun.sleep(25);
            closeCount += 1;
          },
        };
      },
    };
    const registry: GatewayAdapterRegistry = new Map([
      ["telegram", multiAdapter],
    ]);

    const config = testConfig({ dataDir: tempDir("gw-e2e-stt-") });
    const assembled = await assembleHub(config, {
      logger: silentLogger,
      model,
      judge: null,
      gatewayAdapters: registry,
      capabilityAdapters: [
        {
          slot: "stt",
          providerMatch: () => true,
          models: () => ["whisper-1"],
          async run() {
            return {
              status: "ok",
              output: "Deploy the staging branch now",
              truncated: false,
            };
          },
        },
      ],
    });
    enableAllFeatures(assembled.storage);

    const hub = await startHub(config, {
      logger: silentLogger,
      handler: assembled.handler,
      routes: assembled.routes,
    });
    assembled.gateways.start();
    cleanups.push(async () => {
      await hub.stop();
      await assembled.close();
    });

    const client = new HubClient({
      url: hub.url.replace(/^http/, "ws"),
      token: TEST_TOKEN,
      cache: false,
    });
    cleanups.push(() => client.close());
    await client.connect();
    await eventually(() => (client.state === "live" ? true : undefined));

    const eventOrder: string[] = [];
    const unsub = client.subscribeEvents((e) => {
      if (e.type === "gateway.deleted" || e.type === "bot.deleted") {
        eventOrder.push(e.type);
      }
    });
    cleanups.push(unsub);

    // Configure an STT capability provider so capabilities.resolve("stt", bot) succeeds
    const { provider } = await client.providerAdd({
      name: "OpenAI",
      kind: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      apiKey: ["sk", "test", "fake", "openai", "key", "123456"].join("-"),
    });
    await client.capabilitySet({
      slot: "stt",
      selection: {
        providerId: provider.id,
        model: "whisper-1",
      },
    });
    const createdBot = await client.botCreate({
      name: "Voice Bot",
      instructions: "Help with voice notes",
    });
    const botId = createdBot.bot.id;

    const gw1 = (
      await client.gatewayCreate({
        botId,
        label: "TG 1",
        config: { platform: "telegram" },
        credentials: { platform: "telegram", botToken: FAKE_TOKEN_1 },
        allowedSenders: ["voice_user"],
        enabled: true,
      })
    ).gateway;
    const gw2 = (
      await client.gatewayCreate({
        botId,
        label: "TG 2",
        config: { platform: "telegram" },
        credentials: { platform: "telegram", botToken: FAKE_TOKEN_2 },
        allowedSenders: ["voice_user"],
        enabled: true,
      })
    ).gateway;

    await eventually(() =>
      contexts.has(gw1.id) && contexts.has(gw2.id) ? true : undefined,
    );

    // Send a real OggS voice note and verify STT transcript reaches the model via assembleHub
    const oggBytes = new Uint8Array([
      0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    await contexts.get(gw1.id)?.onInbound({
      kind: "message",
      externalEventId: "evt_voice_1",
      externalMessageId: "mv_1",
      externalChatId: "voice_chat",
      externalThreadId: "",
      chatKind: "dm",
      senderId: "voice_user",
      text: "",
      mentionedBot: false,
      repliedToBot: false,
      attachments: [
        {
          name: "note.ogg",
          declaredMimeType: "audio/ogg",
          isVoiceNote: true,
          download: async () => oggBytes,
        },
      ],
      timestampMs: Date.now(),
    });
    await eventually(() =>
      sentMessages.some((m) => m.text.includes("Heard your voice note!"))
        ? true
        : undefined,
    );
    expect(seenPrompts[0]).toContain("Deploy the staging branch now");

    // Capture Vault refs before deleting the bot
    const refs = assembled.storage.db
      .query<{ vault_ref: string | null }, [string]>(
        "SELECT vault_ref FROM bot_gateways WHERE bot_id = ?",
      )
      .all(botId)
      .map((r) => r.vault_ref)
      .filter((r): r is string => r !== null);
    expect(refs).toHaveLength(2);

    // Delete the bot: Vault credentials MUST be shredded synchronously and gateway.deleted emitted before bot.deleted
    await client.botDelete(botId);
    for (const ref of refs) {
      const present = assembled.storage.db
        .query<{ n: number }, [string, string]>(
          "SELECT COUNT(*) AS n FROM vault_entries WHERE id = ? AND user_id = ?",
        )
        .get(ref, BOOTSTRAP_USER_ID)?.n;
      expect(present).toBe(0);
    }
    await eventually(() =>
      eventOrder.includes("bot.deleted") ? true : undefined,
    );
    const botDelIdx = eventOrder.indexOf("bot.deleted");
    const gwDelIndices = eventOrder
      .map((t, i) => (t === "gateway.deleted" ? i : -1))
      .filter((i) => i >= 0);
    expect(gwDelIndices).toHaveLength(2);
    for (const idx of gwDelIndices) {
      expect(idx).toBeLessThan(botDelIdx);
    }
    await assembled.gateways.idle();
    expect(closeCount).toBe(2);
  });
});

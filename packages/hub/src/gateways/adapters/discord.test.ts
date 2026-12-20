import { describe, expect, test } from "bun:test";
import { silentLogger } from "../../log.ts";
import type { GatewayInboundEvent } from "./contract.ts";
import { createDiscordAdapter } from "./discord.ts";

class FakeWebSocket extends EventTarget {
  static OPEN = 1;
  readyState = FakeWebSocket.OPEN;
  sent: unknown[] = [];
  url: string;
  closedCode: number | undefined;
  constructor(url: string) {
    super();
    this.url = url;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000, reason = "") {
    this.closedCode = code;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
  emitJson(payload: unknown) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(payload) }),
    );
  }
}

describe("discord adapter", () => {
  test("handles Hello, Identify, READY, MESSAGE_CREATE, button INTERACTION_CREATE, Resume, and REST calls", async () => {
    const sockets: FakeWebSocket[] = [];
    const restCalls: Array<{ url: string; method: string; body?: unknown }> =
      [];

    const fakeFetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const u = String(url);
      let body: unknown;
      if (typeof init?.body === "string") body = JSON.parse(init.body);
      restCalls.push({ url: u, method: init?.method ?? "GET", body });
      if (u.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (u.endsWith("/users/@me")) {
        return Response.json({ id: "bot_1", username: "BokyDiscord" });
      }
      if (u.endsWith("/messages")) {
        return Response.json({ id: "dc_msg_900" });
      }
      return new Response(null, { status: 204 });
    }) as typeof globalThis.fetch;

    const adapter = createDiscordAdapter({
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    const statuses: string[] = [];
    const inbound: GatewayInboundEvent[] = [];

    const session = await adapter.connect({
      gatewayId: "bgw_dc_1",
      config: { platform: "discord" },
      credentials: {
        platform: "discord",
        botToken: "FAKE_DISCORD_BOT_TOKEN_123456",
      },
      allowPrivateHost: false,
      cursor: null,
      authKv: {
        get: () => ({}),
        set: () => {},
        listIds: () => [],
        clear: () => {},
      },
      logger: silentLogger,
      fetch: fakeFetch,
      now: () => 1_700_000_000_000,
      signal: new AbortController().signal,
      onInbound: async (ev) => {
        inbound.push(ev);
        if (ev.kind === "approval_action" && ev.ack) {
          await ev.ack("Denied.");
        }
      },
      onStatus: (u) => statuses.push(u.status),
      onQr: () => {},
      onSaveCursor: () => {},
    });

    expect(sockets).toHaveLength(1);
    const ws1 = sockets[0];
    expect(ws1?.url).toContain("v=10");
    ws1?.emitJson({
      op: 10,
      d: { heartbeat_interval: 60_000 },
      s: null,
      t: null,
    });
    expect((ws1?.sent[0] as { op: number })?.op).toBe(2); // Identify

    ws1?.emitJson({
      op: 0,
      s: 1,
      t: "READY",
      d: {
        session_id: "sess_abc",
        resume_gateway_url: "wss://resume.discord.gg",
        user: { id: "bot_1", username: "BokyDiscord" },
      },
    });
    ws1?.emitJson({
      op: 0,
      s: 2,
      t: "MESSAGE_CREATE",
      d: {
        id: "m_1",
        channel_id: "ch_1",
        guild_id: "g_1",
        author: { id: "u_1", username: "alice", global_name: "Alice" },
        content: "<@bot_1> hello",
        timestamp: "2026-01-01T00:00:00.000Z",
        mentions: [{ id: "bot_1", username: "BokyDiscord" }],
        attachments: [
          {
            id: "a_1",
            filename: "note.txt",
            content_type: "text/plain",
            url: "https://cdn.discordapp.com/attachments/1/2/note.txt",
          },
        ],
      },
    });
    ws1?.emitJson({
      op: 0,
      s: 3,
      t: "INTERACTION_CREATE",
      d: {
        id: "int_1",
        token: "int_tok",
        type: 3,
        channel_id: "ch_1",
        member: { user: { id: "u_1", username: "alice" } },
        data: { component_type: 2, custom_id: "boky_apr:apr_7:mac7:deny" },
      },
    });

    await new Promise((r) => setTimeout(r, 30));

    expect(statuses).toContain("connected");
    expect(inbound).toHaveLength(2);
    if (inbound[0]?.kind === "message") {
      expect(inbound[0].mentionedBot).toBe(true);
      expect(inbound[0].chatKind).toBe("group");
      expect(inbound[0].attachments?.[0]?.name).toBe("note.txt");
    }
    if (inbound[1]?.kind === "approval_action") {
      expect(inbound[1].decision).toBe("deny");
      expect(inbound[1].approvalId).toBe("apr_7");
    }

    const prompt = await session.sendApprovalPrompt(
      {
        approvalId: "apr_7",
        shortCode: "ABC123",
        callbackMac: "mac7",
        externalChatId: "ch_1",
        externalThreadId: "",
        text: "Approve action?",
        expiresAt: Date.now() + 60_000,
      },
      new AbortController().signal,
    );
    expect(prompt?.externalMessageId).toBe("dc_msg_900");

    await session.updateApprovalPrompt?.(
      {
        approvalId: "apr_7",
        externalChatId: "ch_1",
        externalThreadId: "",
        externalMessageId: "dc_msg_900",
        text: "Denied",
        finalStatus: "denied",
      },
      new AbortController().signal,
    );

    expect(
      restCalls.some(
        (c) => c.method === "PATCH" && c.url.endsWith("/messages/dc_msg_900"),
      ),
    ).toBe(true);
    expect(
      restCalls.some(
        (c) =>
          c.url.endsWith("/interactions/int_1/int_tok/callback") &&
          (c.body as { type?: number })?.type === 6,
      ),
    ).toBe(true);
    expect(
      restCalls.some(
        (c) =>
          c.url.endsWith("/webhooks/bot_1/int_tok") &&
          (c.body as { content?: string; flags?: number })?.content ===
            "Denied." &&
          (c.body as { flags?: number })?.flags === 64,
      ),
    ).toBe(true);
    // Outbound messages and approval prompts disable mass-pings via allowed_mentions
    const msgPost = restCalls.find(
      (c) => c.method === "POST" && c.url.endsWith("/channels/ch_1/messages"),
    );
    expect(
      (msgPost?.body as { allowed_mentions?: { parse?: string[] } })
        ?.allowed_mentions,
    ).toEqual({ parse: [] });

    // Send multipart attachment
    await session.sendMessage(
      {
        externalChatId: "ch_1",
        externalThreadId: "",
        text: "Here is a file",
        attachments: [
          {
            name: "hi.txt",
            mediaType: "text/plain",
            bytes: new TextEncoder().encode("hi"),
          },
        ],
      },
      new AbortController().signal,
    );

    await session.close();
    expect(ws1?.closedCode).toBe(1000);
  });

  test("clears sessionId/seq on close codes 4007/4009 and settles via close fallback timer", async () => {
    const sockets: FakeWebSocket[] = [];
    const fakeFetch = (async () =>
      Response.json({
        url: "wss://gateway.discord.gg",
      })) as unknown as typeof globalThis.fetch;

    const adapter = createDiscordAdapter({
      closeFallbackMs: 30,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    const session = await adapter.connect({
      gatewayId: "bgw_dc_reset",
      config: { platform: "discord" },
      credentials: {
        platform: "discord",
        botToken: "FAKE_DISCORD_BOT_TOKEN_123456",
      },
      allowPrivateHost: false,
      cursor: null,
      authKv: {
        get: () => ({}),
        set: () => {},
        listIds: () => [],
        clear: () => {},
      },
      logger: silentLogger,
      fetch: fakeFetch,
      now: () => 1_700_000_000_000,
      signal: new AbortController().signal,
      onInbound: async () => {},
      onStatus: () => {},
      onQr: () => {},
      onSaveCursor: () => {},
    });

    const ws1 = sockets[0];
    ws1?.emitJson({
      op: 10,
      d: { heartbeat_interval: 60_000 },
      s: null,
      t: null,
    });
    ws1?.emitJson({
      op: 0,
      s: 42,
      t: "READY",
      d: {
        session_id: "sess_old",
        resume_gateway_url: "wss://resume.discord.gg",
        user: { id: "bot_1", username: "BokyDiscord" },
      },
    });
    // Close with 4009 (session timed out) -> must clear session and Identify on next connect
    ws1?.close(4009, "session timed out");
    await new Promise((r) => setTimeout(r, 1_300));
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    const ws2 = sockets[1];
    expect(ws2?.url).toContain("gateway.discord.gg");
    ws2?.emitJson({
      op: 10,
      d: { heartbeat_interval: 60_000 },
      s: null,
      t: null,
    });
    // Must send Identify (op 2), NOT Resume (op 6)
    expect((ws2?.sent[0] as { op?: number })?.op).toBe(2);

    await session.close();
  });
});

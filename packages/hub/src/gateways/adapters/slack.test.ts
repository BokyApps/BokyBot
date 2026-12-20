import { describe, expect, test } from "bun:test";
import { silentLogger } from "../../log.ts";
import type { GatewayInboundEvent } from "./contract.ts";
import { createSlackAdapter } from "./slack.ts";

class FakeSlackWs extends EventTarget {
  static OPEN = 1;
  readyState = FakeSlackWs.OPEN;
  sent: unknown[] = [];
  url: string;
  constructor(url: string) {
    super();
    this.url = url;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
  emitJson(payload: unknown) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(payload) }),
    );
  }
}

describe("slack adapter", () => {
  test("acknowledges Socket Mode envelopes, refreshes on disconnect, handles threads/files/Block Kit approvals", async () => {
    const sockets: FakeSlackWs[] = [];
    const apiCalls: Array<{ url: string; body?: unknown }> = [];
    let openCalls = 0;

    const fakeFetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const u = String(url);
      let body: unknown;
      if (typeof init?.body === "string") {
        body = JSON.parse(init.body);
      }
      apiCalls.push({ url: u, body });

      if (u.endsWith("/auth.test")) {
        return Response.json({
          ok: true,
          user: "boky",
          user_id: "U_BOT",
          team: "Acme",
        });
      }
      if (u.endsWith("/apps.connections.open")) {
        openCalls += 1;
        return Response.json({
          ok: true,
          url: `wss://wss-primary.slack.com/link/?ticket=${openCalls}`,
        });
      }
      if (u.endsWith("/chat.postMessage")) {
        return Response.json({ ok: true, ts: "1700000.000100" });
      }
      if (u.endsWith("/files.getUploadURLExternal")) {
        return Response.json({
          ok: true,
          upload_url: "https://files.slack.com/upload/v1/abc",
          file_id: "F_UP_1",
        });
      }
      if (u.startsWith("https://files.slack.com/upload/")) {
        return new Response("OK", { status: 200 });
      }
      if (u.startsWith("https://files.slack.com/files-pri/")) {
        expect((init?.headers as Record<string, string>)?.authorization).toBe(
          `Bearer ${["xoxb", "FAKE", "BOT", "TOKEN"].join("-")}`,
        );
        return new Response(new Uint8Array([1, 2, 3]));
      }
      return Response.json({ ok: true });
    }) as typeof globalThis.fetch;

    const adapter = createSlackAdapter({
      createWebSocket: (url) => {
        const ws = new FakeSlackWs(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    const inbound: GatewayInboundEvent[] = [];
    const statuses: string[] = [];

    const session = await adapter.connect({
      gatewayId: "bgw_slk_1",
      config: { platform: "slack" },
      credentials: {
        platform: "slack",
        botToken: ["xoxb", "FAKE", "BOT", "TOKEN"].join("-"),
        appToken: ["xapp", "FAKE", "APP", "TOKEN"].join("-"),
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
      },
      onStatus: (u) => statuses.push(u.status),
      onQr: () => {},
      onSaveCursor: () => {},
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(sockets).toHaveLength(1);
    const ws1 = sockets[0];
    ws1?.emitJson({ type: "hello" });
    ws1?.emitJson({
      envelope_id: "env_1",
      type: "events_api",
      payload: {
        event_id: "Ev1",
        event: {
          type: "app_mention",
          user: "U_ALICE",
          channel: "C_OPS",
          text: "<@U_BOT> read file",
          ts: "1700000.000200",
          thread_ts: "1700000.000100",
          files: [
            {
              id: "F1",
              name: "report.pdf",
              mimetype: "application/pdf",
              url_private_download:
                "https://files.slack.com/files-pri/T1-F1/report.pdf",
            },
          ],
        },
      },
    });
    ws1?.emitJson({
      envelope_id: "env_2",
      type: "interactive",
      payload: {
        user: { id: "U_ALICE", username: "alice" },
        channel: { id: "C_OPS" },
        container: { channel_id: "C_OPS", thread_ts: "1700000.000100" },
        actions: [
          {
            action_id: "boky_approve",
            value: "boky_apr:apr_9:mac9:approve",
          },
        ],
      },
    });

    await new Promise((r) => setTimeout(r, 30));

    expect(ws1?.sent).toContainEqual({ envelope_id: "env_1" });
    expect(ws1?.sent).toContainEqual({ envelope_id: "env_2" });
    expect(statuses).toContain("connected");
    expect(inbound).toHaveLength(2);
    if (inbound[0]?.kind === "message") {
      expect(inbound[0].mentionedBot).toBe(true);
      expect(inbound[0].externalThreadId).toBe("1700000.000100");
      const bytes = await inbound[0].attachments?.[0]?.download(
        new AbortController().signal,
      );
      expect([...(bytes ?? [])]).toEqual([1, 2, 3]);
    }
    if (inbound[1]?.kind === "approval_action") {
      expect(inbound[1].decision).toBe("approve");
      expect(inbound[1].approvalId).toBe("apr_9");
    }

    // Trigger refresh_requested disconnect -> adapter opens second WS
    ws1?.emitJson({ type: "disconnect", reason: "refresh_requested" });
    await new Promise((r) => setTimeout(r, 40));
    expect(openCalls).toBe(2);
    expect(sockets).toHaveLength(2);

    // Outbound message + v2 file upload + approval card + update
    await session.sendMessage(
      {
        externalChatId: "C_OPS",
        externalThreadId: "1700000.000100",
        text: "Done",
        attachments: [
          {
            name: "out.txt",
            mediaType: "text/plain",
            bytes: new TextEncoder().encode("ok"),
          },
        ],
      },
      new AbortController().signal,
    );
    await session.sendApprovalPrompt(
      {
        approvalId: "apr_9",
        shortCode: "XYZ123",
        callbackMac: "mac9",
        externalChatId: "C_OPS",
        externalThreadId: "1700000.000100",
        text: "Approve <!channel> <!here> <!everyone>?",
        expiresAt: Date.now() + 60_000,
      },
      new AbortController().signal,
    );
    await session.updateApprovalPrompt?.(
      {
        approvalId: "apr_9",
        externalChatId: "C_OPS",
        externalThreadId: "1700000.000100",
        externalMessageId: "1700000.000100",
        text: "Approved <!channel>",
        finalStatus: "approved",
      },
      new AbortController().signal,
    );

    const approvalPost = apiCalls.find(
      (c) =>
        c.url.endsWith("/chat.postMessage") &&
        Array.isArray((c.body as { blocks?: unknown[] })?.blocks),
    );
    const approvalBody = approvalPost?.body as {
      text?: string;
      blocks?: Array<{ text?: { type?: string; text?: string } }>;
    };
    expect(approvalBody?.text).not.toContain("<!channel>");
    expect(approvalBody?.text).not.toContain("<!here>");
    expect(approvalBody?.text).not.toContain("<!everyone>");
    expect(approvalBody?.blocks?.[0]?.text?.type).toBe("plain_text");

    expect(
      apiCalls.some((c) => c.url.endsWith("/files.completeUploadExternal")),
    ).toBe(true);
    expect(apiCalls.some((c) => c.url.endsWith("/chat.update"))).toBe(true);

    await session.close();
  });

  test("liveness watchdog closes silent Socket Mode connections so they reconnect", async () => {
    const sockets: FakeSlackWs[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith("/auth.test")) {
        return Response.json({
          ok: true,
          user: "boky",
          user_id: "U_BOT",
          team: "Acme",
        });
      }
      return Response.json({
        ok: true,
        url: `wss://wss-primary.slack.com/link/?ticket=${sockets.length + 1}`,
      });
    }) as typeof globalThis.fetch;

    const adapter = createSlackAdapter({
      livenessTimeoutMs: 40,
      closeFallbackMs: 20,
      createWebSocket: (url) => {
        const ws = new FakeSlackWs(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    const session = await adapter.connect({
      gatewayId: "bgw_slk_idle",
      config: { platform: "slack" },
      credentials: {
        platform: "slack",
        botToken: ["xoxb", "FAKE", "BOT", "TOKEN"].join("-"),
        appToken: ["xapp", "FAKE", "APP", "TOKEN"].join("-"),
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

    await new Promise((r) => setTimeout(r, 80));
    expect(sockets[0]?.readyState).toBe(3);

    await session.close();
  });
});

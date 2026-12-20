import { describe, expect, test } from "bun:test";
import { silentLogger } from "../../log.ts";
import type { PinnedFetch } from "../../net/egress.ts";
import type { GatewayInboundEvent } from "./contract.ts";
import { createNtfyAdapter } from "./ntfy.ts";

describe("ntfy adapter", () => {
  test("enforces SSRF private host policy", async () => {
    const adapter = createNtfyAdapter();
    const fakePinned: PinnedFetch = async () =>
      new Response("", { status: 200 });
    await expect(
      adapter.testConnection({
        config: {
          platform: "ntfy",
          serverUrl: "http://ntfy.local",
          inboundTopic: "in",
          outboundTopic: "out",
        },
        credentials: { platform: "ntfy", accessToken: "tk_fake_123456" },
        allowPrivateHost: false,
        pinnedFetch: fakePinned,
        lookup: async () => ["10.0.0.5"],
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/private/i);

    const res = await adapter.testConnection({
      config: {
        platform: "ntfy",
        serverUrl: "http://ntfy.local",
        inboundTopic: "in",
        outboundTopic: "out",
      },
      credentials: { platform: "ntfy", accessToken: "tk_fake_123456" },
      allowPrivateHost: true,
      pinnedFetch: fakePinned,
      lookup: async () => ["10.0.0.5"],
      signal: new AbortController().signal,
    });
    expect(res.accountLabel).toBe("ntfy.local/in");
  });

  test("streams NDJSON events from current unix time, emits messages cleanly, and sends plain approval notifications without Actions", async () => {
    const adapter = createNtfyAdapter();
    const inbound: GatewayInboundEvent[] = [];
    const cursors: string[] = [];
    const statuses: string[] = [];
    const posts: Array<Record<string, unknown>> = [];
    const requestedUrls: string[] = [];
    let streamCount = 0;

    const ndjson = [
      JSON.stringify({ id: "o1", event: "open", topic: "boky-in" }),
      JSON.stringify({
        id: "m1",
        time: 1_700_000_000,
        event: "message",
        topic: "boky-in",
        user: "alice",
        message: "ping bot",
      }),
      JSON.stringify({
        id: "m2",
        time: 1_700_000_001,
        event: "message",
        topic: "boky-in",
        user: "alice",
        message: "approve this",
      }),
    ].join("\n");

    const fakePinned: PinnedFetch = async (url, init) => {
      requestedUrls.push(url);
      if (init.method === "GET" && url.includes("/json")) {
        streamCount += 1;
        if (streamCount === 1) {
          return new Response(`${ndjson}\n`, { status: 200 });
        }
        await new Promise<void>((resolve) => {
          init.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        throw new Error("aborted");
      }
      if (init.method === "POST") {
        if (typeof init.body === "string") {
          posts.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return Response.json({ id: `out_${posts.length}` });
      }
      return new Response(null, { status: 404 });
    };

    const session = await adapter.connect({
      gatewayId: "bgw_ntfy_1",
      config: {
        platform: "ntfy",
        serverUrl: "https://ntfy.example.org",
        inboundTopic: "boky-in",
        outboundTopic: "boky-out",
      },
      credentials: { platform: "ntfy", accessToken: "tk_SECRET_NTFY_TOKEN" },
      allowPrivateHost: false,
      cursor: null,
      authKv: {
        get: () => ({}),
        set: () => {},
        listIds: () => [],
        clear: () => {},
      },
      logger: silentLogger,
      pinnedFetch: fakePinned,
      lookup: async () => ["93.184.216.34"],
      now: () => 1_700_000_000_000,
      signal: new AbortController().signal,
      onInbound: async (ev) => {
        inbound.push(ev);
      },
      onStatus: (u) => statuses.push(u.status),
      onQr: () => {},
      onSaveCursor: (c) => cursors.push(c),
    });

    await new Promise((r) => setTimeout(r, 40));

    expect(requestedUrls[0]).toContain("since=1700000000");
    expect(requestedUrls[0]).not.toContain("since=latest");
    expect(statuses).toContain("connected");
    expect(cursors).toEqual(["m1", "m2"]);
    expect(inbound).toHaveLength(2);
    expect(inbound[0]?.kind).toBe("message");
    expect(inbound[1]?.kind).toBe("message");
    if (inbound[0]?.kind === "message") {
      expect(inbound[0].senderId).toBe("alice");
      expect(inbound[0].text).toBe("ping bot");
    }
    if (inbound[1]?.kind === "message") {
      expect(inbound[1].text).toBe("approve this");
    }

    await session.sendApprovalPrompt(
      {
        approvalId: "apr_1",
        shortCode: "",
        callbackMac: "",
        externalChatId: "boky-out",
        externalThreadId: "",
        text: "Approval needed: approve inside BokyBot",
        expiresAt: Date.now() + 60_000,
      },
      new AbortController().signal,
    );

    expect(posts[0]?.actions).toBeUndefined();
    expect(JSON.stringify(posts[0])).not.toContain("tk_SECRET_NTFY_TOKEN");

    await session.close();
  });

  test("refuses foreign-origin attachment URLs (no SSRF or bearer token leak) while allowing same-origin ntfy files", async () => {
    const adapter = createNtfyAdapter();
    const inbound: GatewayInboundEvent[] = [];
    const fetchedAttachments: Array<{
      url: string;
      auth: string | undefined;
    }> = [];
    let streamCount = 0;

    const ndjson = [
      JSON.stringify({ id: "o1", event: "open", topic: "boky-in" }),
      JSON.stringify({
        id: "m_foreign",
        time: 1_700_000_001,
        event: "message",
        topic: "boky-in",
        message: "click me",
        attachment: {
          name: "evil.txt",
          type: "text/plain",
          url: "https://evil.attacker.example/steal-token",
        },
      }),
      JSON.stringify({
        id: "m_local_ssrf",
        time: 1_700_000_002,
        event: "message",
        topic: "boky-in",
        message: "ssrf",
        attachment: {
          name: "secret.json",
          type: "application/json",
          url: "http://127.0.0.1:8080/healthz",
        },
      }),
      JSON.stringify({
        id: "m_same_origin",
        time: 1_700_000_003,
        event: "message",
        topic: "boky-in",
        message: "ok file",
        attachment: {
          name: "ok.bin",
          type: "application/octet-stream",
          url: "https://ntfy.example.org/file/ok.bin",
        },
      }),
    ].join("\n");

    const fakePinned: PinnedFetch = async (url, init) => {
      if (url.includes("/json")) {
        streamCount += 1;
        if (streamCount === 1)
          return new Response(`${ndjson}\n`, { status: 200 });
        await new Promise<void>((resolve) => {
          init.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        throw new Error("aborted");
      }
      fetchedAttachments.push({ url, auth: init.headers.authorization });
      return new Response(new Uint8Array([42, 43]), { status: 200 });
    };

    const session = await adapter.connect({
      gatewayId: "bgw_ntfy_ssrf",
      config: {
        platform: "ntfy",
        serverUrl: "https://ntfy.example.org",
        inboundTopic: "boky-in",
        outboundTopic: "boky-out",
      },
      credentials: { platform: "ntfy", accessToken: "tk_SECRET_NTFY_TOKEN" },
      allowPrivateHost: true,
      cursor: null,
      authKv: {
        get: () => ({}),
        set: () => {},
        listIds: () => [],
        clear: () => {},
      },
      logger: silentLogger,
      pinnedFetch: fakePinned,
      lookup: async () => ["93.184.216.34"],
      now: () => 1_700_000_000_000,
      signal: new AbortController().signal,
      onInbound: async (ev) => {
        inbound.push(ev);
      },
      onStatus: () => {},
      onQr: () => {},
      onSaveCursor: () => {},
    });

    await new Promise((r) => setTimeout(r, 40));

    expect(inbound).toHaveLength(3);
    // Foreign and loopback attachments are dropped completely before any downloader is created.
    if (inbound[0]?.kind === "message") {
      expect(inbound[0].attachments).toBeUndefined();
    }
    if (inbound[1]?.kind === "message") {
      expect(inbound[1].attachments).toBeUndefined();
    }
    // Same-origin attachment downloads cleanly with bearer token.
    if (inbound[2]?.kind === "message") {
      expect(inbound[2].attachments).toHaveLength(1);
      const bytes = await inbound[2].attachments?.[0]?.download(
        new AbortController().signal,
      );
      expect([...(bytes ?? [])]).toEqual([42, 43]);
    }
    expect(fetchedAttachments).toEqual([
      {
        url: "https://ntfy.example.org/file/ok.bin",
        auth: "Bearer tk_SECRET_NTFY_TOKEN",
      },
    ]);

    await session.close();
  });
});

import { describe, expect, test } from "bun:test";
import { silentLogger } from "../../log.ts";
import type { PinnedFetch } from "../../net/egress.ts";
import type { GatewayInboundEvent } from "./contract.ts";
import { createMatrixAdapter } from "./matrix.ts";

describe("matrix adapter", () => {
  test("blocks private homeserver IP unless allowPrivateHost is enabled", async () => {
    const adapter = createMatrixAdapter();
    const fakePinned: PinnedFetch = async () =>
      Response.json({ user_id: "@bot:local" });
    const privateLookup = async () => ["192.168.1.10"];

    await expect(
      adapter.testConnection({
        config: {
          platform: "matrix",
          homeserverUrl: "http://matrix.local:8008",
        },
        credentials: {
          platform: "matrix",
          accessToken: "syt_FAKE_MATRIX_TOKEN",
        },
        allowPrivateHost: false,
        pinnedFetch: fakePinned,
        lookup: privateLookup,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/private/i);

    const ok = await adapter.testConnection({
      config: { platform: "matrix", homeserverUrl: "http://matrix.local:8008" },
      credentials: { platform: "matrix", accessToken: "syt_FAKE_MATRIX_TOKEN" },
      allowPrivateHost: true,
      pinnedFetch: fakePinned,
      lookup: privateLookup,
      signal: new AbortController().signal,
    });
    expect(ok.accountLabel).toBe("@bot:local");
  });

  test("skips initial sync backlog, persists next_batch cursor, handles threads, mxc media, and approvals", async () => {
    const adapter = createMatrixAdapter();
    const inbound: GatewayInboundEvent[] = [];
    const cursors: string[] = [];
    const calls: Array<{
      url: string;
      method: string;
      body?: string | undefined;
    }> = [];
    let syncCount = 0;

    const fakePinned: PinnedFetch = async (url, init) => {
      calls.push({
        url,
        method: init.method,
        body: typeof init.body === "string" ? init.body : undefined,
      });
      if (url.endsWith("/account/whoami")) {
        return Response.json({ user_id: "@bot:example.org" });
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        syncCount += 1;
        if (syncCount === 1) {
          return Response.json({
            next_batch: "s1",
            rooms: {
              join: {
                "!room:example.org": {
                  timeline: {
                    events: [
                      {
                        event_id: "$old",
                        sender: "@alice:example.org",
                        type: "m.room.message",
                        content: { msgtype: "m.text", body: "old backlog" },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (syncCount === 2) {
          return Response.json({
            next_batch: "s2",
            rooms: {
              join: {
                "!room:example.org": {
                  summary: { "m.joined_member_count": 3 },
                  timeline: {
                    events: [
                      {
                        event_id: "$ev1",
                        sender: "@alice:example.org",
                        type: "m.room.message",
                        origin_server_ts: 1_700_000_000_000,
                        content: {
                          msgtype: "m.image",
                          body: "pic.png",
                          url: "mxc://example.org/abc123",
                          info: { mimetype: "image/png", size: 3 },
                          "m.mentions": { user_ids: ["@bot:example.org"] },
                          "m.relates_to": {
                            rel_type: "m.thread",
                            event_id: "$root1",
                          },
                        },
                      },
                      {
                        event_id: "$ev2",
                        sender: "@alice:example.org",
                        type: "m.room.message",
                        origin_server_ts: 1_700_000_001_000,
                        content: {
                          msgtype: "m.text",
                          body: "deny 9K2M4P",
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        await new Promise<void>((resolve) => {
          init.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        throw new Error("aborted");
      }
      if (
        url.includes("/_matrix/client/v1/media/download/example.org/abc123")
      ) {
        return new Response(new Uint8Array([9, 8, 7]));
      }
      if (url.includes("/send/m.room.message/")) {
        return Response.json({ event_id: "$sent_1" });
      }
      return Response.json({});
    };

    const session = await adapter.connect({
      gatewayId: "bgw_mx_1",
      config: {
        platform: "matrix",
        homeserverUrl: "https://matrix.example.org",
      },
      credentials: { platform: "matrix", accessToken: "syt_FAKE_MATRIX_TOKEN" },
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
      onStatus: () => {},
      onQr: () => {},
      onSaveCursor: (c) => cursors.push(c),
    });

    await new Promise((r) => setTimeout(r, 40));

    expect(cursors).toEqual(["s1", "s2"]);
    expect(inbound).toHaveLength(2); // $old skipped
    if (inbound[0]?.kind === "message") {
      expect(inbound[0].externalThreadId).toBe("$root1");
      expect(inbound[0].chatKind).toBe("group");
      expect(inbound[0].mentionedBot).toBe(true);
      const bytes = await inbound[0].attachments?.[0]?.download(
        new AbortController().signal,
      );
      expect([...(bytes ?? [])]).toEqual([9, 8, 7]);
    }
    expect(inbound[1]?.kind).toBe("message");
    if (inbound[1]?.kind === "message") {
      expect(inbound[1].text).toBe("deny 9K2M4P");
    }

    const sent = await session.sendMessage(
      {
        externalChatId: "!room:example.org",
        externalThreadId: "$root1",
        text: "Hello thread",
      },
      new AbortController().signal,
    );
    expect(sent?.externalMessageId).toBe("$sent_1");
    expect(
      calls.some((c) => c.method === "PUT" && c.url.includes("/send/")),
    ).toBe(true);

    await session.close();
  });
});

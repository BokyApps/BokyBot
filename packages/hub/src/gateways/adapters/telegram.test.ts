import { describe, expect, test } from "bun:test";
import { silentLogger } from "../../log.ts";
import type {
  GatewayEncryptedKvStore,
  GatewayInboundEvent,
  GatewayRuntimeContext,
} from "./contract.ts";
import { createTelegramAdapter } from "./telegram.ts";

function noopKv(): GatewayEncryptedKvStore {
  return { get: () => ({}), set: () => {}, listIds: () => [], clear: () => {} };
}

function makeCtx(
  fetchFn: typeof globalThis.fetch,
  onInbound: (ev: GatewayInboundEvent) => Promise<void>,
  onSaveCursor: (c: string) => void = () => {},
  signal?: AbortSignal,
): GatewayRuntimeContext {
  return {
    gatewayId: "bgw_tg_1",
    config: { platform: "telegram", pollTimeoutSec: 5 },
    credentials: {
      platform: "telegram",
      botToken: "123456:FAKE_TELEGRAM_TOKEN",
    },
    allowPrivateHost: false,
    cursor: null,
    authKv: noopKv(),
    logger: silentLogger,
    fetch: fetchFn,
    now: () => 1_700_000_000_000,
    signal: signal ?? new AbortController().signal,
    onInbound,
    onStatus: () => {},
    onQr: () => {},
    onSaveCursor,
  };
}

describe("telegram adapter", () => {
  test("testConnection calls getMe and redacts token on failure", async () => {
    const adapter = createTelegramAdapter();
    const okFetch = (async (url: string | URL | Request) => {
      expect(String(url)).toContain("/getMe");
      return Response.json({
        ok: true,
        result: {
          id: 99,
          is_bot: true,
          first_name: "Boky",
          username: "boky_bot",
        },
      });
    }) as typeof globalThis.fetch;

    const res = await adapter.testConnection({
      config: { platform: "telegram" },
      credentials: {
        platform: "telegram",
        botToken: "123456:FAKE_TELEGRAM_TOKEN",
      },
      allowPrivateHost: false,
      fetch: okFetch,
      signal: new AbortController().signal,
    });
    expect(res.accountLabel).toBe("@boky_bot (Boky)");

    const failFetch = (async () => {
      throw new Error(
        "boom https://api.telegram.org/bot123456:FAKE_TELEGRAM_TOKEN/getMe",
      );
    }) as unknown as typeof globalThis.fetch;
    await expect(
      adapter.testConnection({
        config: { platform: "telegram" },
        credentials: {
          platform: "telegram",
          botToken: "123456:FAKE_TELEGRAM_TOKEN",
        },
        allowPrivateHost: false,
        fetch: failFetch,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/\[redacted\]/);
  });

  test("receives forum topic message with mention/attachment, callback_query, and sends approval prompts", async () => {
    const adapter = createTelegramAdapter();
    const inbound: GatewayInboundEvent[] = [];
    const savedCursors: string[] = [];
    const calls: Array<{ url: string; body?: unknown }> = [];
    let pollCount = 0;

    const fakeFetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const u = String(url);
      let body: unknown;
      if (typeof init?.body === "string") {
        body = JSON.parse(init.body);
      }
      calls.push({ url: u, body });

      if (u.endsWith("/getMe")) {
        return Response.json({
          ok: true,
          result: {
            id: 777,
            is_bot: true,
            first_name: "Boky",
            username: "boky_bot",
          },
        });
      }
      if (u.endsWith("/getUpdates")) {
        pollCount += 1;
        if (pollCount === 1) {
          return Response.json({
            ok: true,
            result: [
              {
                update_id: 10,
                message: {
                  message_id: 42,
                  message_thread_id: 500,
                  from: { id: 1001, first_name: "Alice", username: "alice" },
                  chat: { id: -100123, type: "supergroup", title: "Ops" },
                  date: 1_700_000_000,
                  text: "@boky_bot check this voice note",
                  entities: [{ type: "mention", offset: 0, length: 9 }],
                  voice: {
                    file_id: "voice_1",
                    mime_type: "audio/ogg",
                    file_size: 4,
                  },
                },
              },
              {
                update_id: 11,
                callback_query: {
                  id: "cb_9",
                  from: { id: 1001, first_name: "Alice" },
                  message: {
                    message_id: 99,
                    message_thread_id: 500,
                    chat: { id: -100123, type: "supergroup" },
                    date: 1_700_000_001,
                  },
                  data: "boky_apr:apr_1:macXYZ:approve",
                },
              },
            ],
          });
        }
        await new Promise<void>((resolve) => {
          init?.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        throw new Error("aborted");
      }
      if (u.endsWith("/getFile")) {
        return Response.json({
          ok: true,
          result: { file_id: "voice_1", file_path: "voice/note.ogg" },
        });
      }
      if (u.includes("/file/bot") && u.endsWith("/voice/note.ogg")) {
        return new Response(new Uint8Array([79, 103, 103, 83]));
      }
      if (u.endsWith("/sendMessage")) {
        return Response.json({
          ok: true,
          result: {
            message_id: 201,
            chat: { id: -100123, type: "supergroup" },
            date: 1,
          },
        });
      }
      return Response.json({ ok: true, result: true });
    }) as typeof globalThis.fetch;

    const session = await adapter.connect(
      makeCtx(
        fakeFetch,
        async (ev) => {
          inbound.push(ev);
          if (ev.kind === "approval_action" && ev.ack) {
            await ev.ack("Approved!");
          }
        },
        (c) => savedCursors.push(c),
      ),
    );

    // Wait briefly for first getUpdates batch to be processed.
    await new Promise((r) => setTimeout(r, 40));

    expect(inbound).toHaveLength(2);
    const msg = inbound[0];
    expect(msg?.kind).toBe("message");
    if (msg?.kind === "message") {
      expect(msg.externalThreadId).toBe("500");
      expect(msg.chatKind).toBe("group");
      expect(msg.mentionedBot).toBe(true);
      expect(msg.attachments?.[0]?.isVoiceNote).toBe(true);
      const bytes = await msg.attachments?.[0]?.download(
        new AbortController().signal,
      );
      expect([...(bytes ?? [])]).toEqual([79, 103, 103, 83]);
    }

    const cb = inbound[1];
    expect(cb?.kind).toBe("approval_action");
    if (cb?.kind === "approval_action") {
      expect(cb.approvalId).toBe("apr_1");
      expect(cb.callbackMac).toBe("macXYZ");
      expect(cb.decision).toBe("approve");
    }

    expect(savedCursors).toEqual(["11", "12"]);
    expect(calls.some((c) => c.url.endsWith("/answerCallbackQuery"))).toBe(
      true,
    );

    const promptSent = await session.sendApprovalPrompt(
      {
        approvalId: "apr_0123456789012345678901234",
        shortCode: "7H4K2P",
        callbackMac: "1234567890123456789012",
        externalChatId: "-100123",
        externalThreadId: "500",
        text: "Approve tool?",
        expiresAt: Date.now() + 60_000,
      },
      new AbortController().signal,
    );
    expect(promptSent?.externalMessageId).toBe("201");

    await session.updateApprovalPrompt?.(
      {
        approvalId: "apr_1",
        externalChatId: "-100123",
        externalThreadId: "500",
        externalMessageId: "201",
        text: "Approved",
        finalStatus: "approved",
      },
      new AbortController().signal,
    );

    const sendCall = calls.find((c) => c.url.endsWith("/sendMessage"));
    const markup = (
      sendCall?.body as {
        reply_markup?: {
          inline_keyboard?: Array<Array<{ callback_data: string }>>;
        };
      }
    )?.reply_markup?.inline_keyboard?.[0];
    expect(markup).toHaveLength(2);
    expect(
      Buffer.byteLength(markup?.[0]?.callback_data ?? "", "utf8"),
    ).toBeLessThanOrEqual(64);
    expect(calls.some((c) => c.url.endsWith("/editMessageText"))).toBe(true);

    await session.close();
  });
});

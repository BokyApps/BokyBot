/** DF-28: explicit human voice actions, scoped to the session and visible bot. */
import {
  type Attachment,
  BotId,
  LIMITS,
  MessageId,
  newId,
  type UserId,
} from "@bokybot/protocol";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { authenticateSession } from "../accounts/session-auth.ts";
import { cleanUntrusted } from "../agent/untrusted.ts";
import {
  type AttachmentStore,
  validateVoiceAudioBytes,
} from "../attachments/store.ts";
import type { HubApp, HubEnv } from "../http.ts";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";
import { MAX_TRANSCRIBE_BYTES } from "../voice/routes.ts";
import type { createCapabilities } from "./service.ts";

const NO_STORE = { "cache-control": "no-store" };

export function chatVoiceRoutes(options: {
  sessionUser(token: string | undefined): UserId | null;
  storage: Pick<Storage, "bots" | "messages" | "conversations">;
  capabilities: ReturnType<typeof createCapabilities>;
  attachments: AttachmentStore;
  logger: Logger;
}) {
  const { storage, capabilities, attachments, logger } = options;
  // The attachment store bounds disk usage; this index is only a bounded cache of speech.
  const speech = new Map<
    string,
    { signature: string; attachment: Attachment }
  >();
  const busy = new Set<UserId>();
  const requestUsers = new WeakMap<Request, UserId>();
  return (app: HubApp) => {
    app.use("/api/chat/voice/*", async (c, next) => {
      c.header("cache-control", "no-store");
      const auth = authenticateSession(
        c.req.header("authorization"),
        c.req.header("cookie"),
        options.sessionUser,
      );
      if (!auth.ok) return c.json({ error: "signed_out" }, 401);
      if (auth.source !== "bearer") {
        // Cookies alone cannot authorize a cross-origin request that spends a provider key.
        let host = c.req.header("host");
        if (!host) {
          try {
            host = new URL(c.req.url).host;
          } catch {
            host = undefined;
          }
        }
        const origin = c.req.header("origin");
        let sameHost = c.req.method === "GET";
        if (origin !== undefined) {
          try {
            const parsed = new URL(origin);
            // Match accountRoutes: TLS may terminate before Bun sees the request.
            sameHost =
              ["https:", "http:"].includes(parsed.protocol) &&
              host !== undefined &&
              parsed.host === host;
          } catch {
            sameHost = false;
          }
        }
        if (!sameHost || c.req.header("sec-fetch-site") === "cross-site")
          return c.json({ error: "forbidden" }, 403);
      }
      const userId = auth.userId;
      requestUsers.set(c.req.raw, userId);
      if (c.req.method === "GET") return next();
      if (busy.has(userId)) return c.json({ error: "busy" }, 429);
      busy.add(userId);
      try {
        return await next();
      } finally {
        busy.delete(userId);
      }
    });
    const userOf = (c: Context<HubEnv>): UserId | null =>
      requestUsers.get(c.req.raw) ??
      authenticateSession(
        c.req.header("authorization"),
        c.req.header("cookie"),
        options.sessionUser,
      ).userId;
    const botOf = (userId: UserId | null, raw: string) => {
      const id = BotId.safeParse(raw);
      const bot =
        id.success && userId ? storage.bots.getVisible(userId, id.data) : null;
      return bot?.archivedAt === undefined ? bot : null;
    };

    app.get("/api/chat/voice/:botId", (c) => {
      const bot = botOf(userOf(c), c.req.param("botId"));
      if (!bot) return c.json({ error: "not_found" }, 404, NO_STORE);
      return c.json(
        {
          stt: !("error" in capabilities.resolve("stt", bot)),
          tts: !("error" in capabilities.resolve("tts", bot)),
        },
        200,
        NO_STORE,
      );
    });
    app.post(
      "/api/chat/voice/:botId/transcribe",
      bodyLimit({
        maxSize: MAX_TRANSCRIBE_BYTES,
        onError: (c) => c.json({ error: "too_large" }, 413, NO_STORE),
      }),
      async (c) => {
        const userId = userOf(c);
        if (!userId) return c.json({ error: "signed_out" }, 401, NO_STORE);
        const bot = botOf(userId, c.req.param("botId"));
        if (!bot) return c.json({ error: "not_found" }, 404, NO_STORE);
        const resolved = capabilities.resolve("stt", bot);
        if ("error" in resolved)
          return c.json({ error: "unavailable" }, 503, NO_STORE);
        const rawContentType = c.req.header("content-type");
        const baseType = rawContentType?.split(";")[0]?.trim().toLowerCase();
        if (!baseType?.startsWith("audio/"))
          return c.json({ error: "invalid_audio" }, 400, NO_STORE);
        try {
          const bytes = new Uint8Array(await c.req.arrayBuffer());
          const audioMime = validateVoiceAudioBytes(rawContentType, bytes);
          if (!audioMime)
            return c.json({ error: "invalid_audio" }, 400, NO_STORE);
          // OB-69: the same resolved source a bot uses: a provider, a brain or a vault key.
          const result = await capabilities.run(
            "stt",
            { text: "Transcribe the recording." },
            {
              bot,
              userId,
              tainted: false,
              signal: AbortSignal.any([
                c.req.raw.signal,
                AbortSignal.timeout(30_000),
              ]),
              attachment: new Blob([bytes], { type: audioMime }),
            },
          );
          if (result.status !== "ok")
            return c.json(
              {
                error:
                  result.error?.code === "xai_api_key_required"
                    ? "xai_api_key_required"
                    : "transcription_failed",
              },
              502,
              NO_STORE,
            );
          const text = logger.scrub(cleanUntrusted(result.output)).trim();
          if (!text || text.length > LIMITS.messageText || result.truncated)
            return c.json({ error: "invalid_transcript" }, 502, NO_STORE);
          return c.json({ text }, 200, NO_STORE);
        } catch {
          return c.json({ error: "transcription_failed" }, 502, NO_STORE);
        }
      },
    );
    app.post("/api/chat/voice/messages/:messageId/speak", async (c) => {
      const userId = userOf(c);
      if (!userId) return c.json({ error: "signed_out" }, 401, NO_STORE);
      const id = MessageId.safeParse(c.req.param("messageId"));
      const message = id.success ? storage.messages.get(userId, id.data) : null;
      const conversation = message
        ? storage.conversations.get(userId, message.conversationId)
        : null;
      const bot = conversation ? botOf(userId, conversation.botId) : null;
      if (message?.role !== "assistant" || !message.final || !bot)
        return c.json({ error: "not_found" }, 404, NO_STORE);
      if (!message.text.trim() || message.text.length > 16000)
        return c.json({ error: "speech_too_long" }, 400, NO_STORE);
      const resolved = capabilities.resolve("tts", bot);
      if ("error" in resolved)
        return c.json({ error: "unavailable" }, 503, NO_STORE);
      const key = `${userId}:${message.id}`;
      const signature = JSON.stringify([resolved.selection, message.text]);
      const cached = speech.get(key);
      if (
        cached?.signature === signature &&
        attachments.get(userId, cached.attachment.id)
      )
        return c.json({ attachment: cached.attachment }, 200, NO_STORE);
      const tool = capabilities.tools.find((t) => t.def.spec.name === "speak");
      if (!tool) return c.json({ error: "unavailable" }, 503, NO_STORE);
      const result = await tool.run(
        { text: message.text },
        {
          userId,
          bot,
          tainted: false,
          callId: newId("toolCall"),
          signal: AbortSignal.any([
            c.req.raw.signal,
            AbortSignal.timeout(30_000),
          ]),
        },
      );
      const attachment = result.attachments?.[0];
      if (result.status !== "ok" || !attachment?.mediaType.startsWith("audio/"))
        return c.json(
          {
            error:
              result.error?.code === "xai_api_key_required"
                ? "xai_api_key_required"
                : "speech_failed",
          },
          502,
          NO_STORE,
        );
      const oldest = speech.keys().next().value;
      if (speech.size >= 256 && oldest !== undefined) speech.delete(oldest);
      speech.set(key, { signature, attachment });
      return c.json({ attachment }, 200, NO_STORE);
    });
  };
}

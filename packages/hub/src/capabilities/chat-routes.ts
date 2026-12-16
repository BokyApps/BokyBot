/** DF-28: explicit human voice actions, scoped to the session and visible bot. */
import {
  type Attachment,
  BotId,
  dictationPromptFromVocabulary,
  LIMITS,
  MessageId,
  newId,
  STT_PROMPT_MAX,
  SttLanguage,
  type UiPreferences,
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
import type { createCapabilities } from "./service.ts";
import { MAX_TRANSCRIBE_BYTES } from "./transcribe-limits.ts";

const NO_STORE = { "cache-control": "no-store" };

export { MAX_TRANSCRIBE_BYTES, TRANSCRIBE_PATH } from "./transcribe-limits.ts";

/** How long a dictation may take at the provider (a five-minute clip on a slow server). */
export const STT_TIMEOUT_MS = 90_000;

/**
 * A clip this small that comes back as one of Whisper's well-known silence phrases is
 * almost certainly not speech (about 18 s of 28 kbit/s Opus, a few seconds of AAC).
 */
export const TINY_CLIP_BYTES = 64 * 1024;
/** Tighter cap for single-word "you" so normal multi-second utterances aren't dropped. */
const SINGLE_WORD_TINY_CLIP_BYTES = 16 * 1024;

/**
 * Whisper-family models invent these when a clip holds only silence or noise (from their
 * subtitle training data). Compared lowercase without punctuation. Deliberately short and
 * conservative: an everyday phrase a person might dictate ("thank you") is not here.
 */
const SILENCE_HALLUCINATIONS = new Set([
  "thanks for watching",
  "thank you for watching",
  "thank you so much for watching",
  "thank you very much for watching",
  "thanks for watching and see you next time",
  "please subscribe",
  "please like and subscribe",
  "like and subscribe",
  "dont forget to like and subscribe",
  "subscribe to my channel",
  "subtitles by the amaraorg community",
  "subtitles by the amara org community",
  "transcription by castingwords",
  "transcribed by",
  "ご視聴ありがとうございました",
  "字幕by索兰娅",
  "продолжение следует",
  "untertitel der amaraorg community",
  "sous-titres réalisés par la communauté damaraorg",
]);

/**
 * Whether a transcript is a model's silence hallucination rather than speech: a transcript
 * of only annotations (`[Music]`, `(silence)`, `[BLANK_AUDIO]`, `♪`) at any size, or a known
 * silence phrase from a tiny clip.
 */
export function isLikelySilenceHallucination(
  text: string,
  clipBytes: number,
): boolean {
  const stripped = text
    .replace(/\[[^\]]{0,40}\]|\([^)]{0,40}\)|[♪♫♬*]/gu, " ")
    .replace(/[\s.,!?;:…'"“”‘’-]+/gu, " ")
    .trim();
  if (stripped === "") return true;
  if (clipBytes > TINY_CLIP_BYTES) return false;
  const normalized = text
    .toLowerCase()
    .replace(/[.,!?;:…'"“”‘’]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (normalized === "you") return clipBytes <= SINGLE_WORD_TINY_CLIP_BYTES;
  return SILENCE_HALLUCINATIONS.has(normalized);
}

export interface DictationHints {
  language?: string;
  prompt?: string;
}

/** A free-text vocabulary hint made safe for a provider form field. */
export function sanitizeSttPrompt(raw: string): string {
  return raw
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, STT_PROMPT_MAX)
    .trim();
}

/**
 * The language and vocabulary for one dictation. A query parameter wins when it is present
 * (an empty value or `auto` means "no hint" and does not fall back); an absent one falls back
 * to the person's synced dictation preferences. An invalid language is an error, not a guess.
 */
export function dictationHints(
  query: { language?: string | undefined; prompt?: string | undefined },
  preferences: Pick<UiPreferences, "dictationLanguage" | "dictationVocabulary">,
): DictationHints | { error: "invalid_language" } {
  const hints: DictationHints = {};
  const rawLanguage =
    query.language === undefined
      ? preferences.dictationLanguage
      : query.language.trim();
  if (rawLanguage !== "" && rawLanguage.toLowerCase() !== "auto") {
    const parsed = SttLanguage.safeParse(rawLanguage);
    if (!parsed.success) return { error: "invalid_language" };
    hints.language = parsed.data;
  }
  const prompt = sanitizeSttPrompt(
    query.prompt === undefined
      ? dictationPromptFromVocabulary(preferences.dictationVocabulary)
      : query.prompt,
  );
  if (prompt !== "") hints.prompt = prompt;
  return hints;
}

export function chatVoiceRoutes(options: {
  sessionUser(token: string | undefined): UserId | null;
  storage: Pick<Storage, "bots" | "messages" | "conversations"> &
    Partial<Pick<Storage, "uiPreferences">>;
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
        const preferences = storage.uiPreferences?.get(userId);
        const hints = dictationHints(
          {
            language: c.req.query("language"),
            prompt: c.req.query("prompt"),
          },
          preferences ?? { dictationLanguage: "auto", dictationVocabulary: "" },
        );
        if ("error" in hints)
          return c.json({ error: hints.error }, 400, NO_STORE);
        try {
          const bytes = new Uint8Array(await c.req.arrayBuffer());
          const audioMime = validateVoiceAudioBytes(rawContentType, bytes);
          if (!audioMime)
            return c.json({ error: "invalid_audio" }, 400, NO_STORE);
          // OB-69: the same resolved source a bot uses: a provider, a brain or a vault key.
          // The clip lives only in this request's memory; nothing is written to disk.
          const result = await capabilities.run(
            "stt",
            {
              text: "Transcribe the recording.",
              ...(hints.language ? { language: hints.language } : {}),
              ...(hints.prompt ? { prompt: hints.prompt } : {}),
            },
            {
              bot,
              userId,
              tainted: false,
              signal: AbortSignal.any([
                c.req.raw.signal,
                AbortSignal.timeout(STT_TIMEOUT_MS),
              ]),
              attachment: new Blob([bytes], { type: audioMime }),
            },
          );
          if (result.status !== "ok") {
            const code = result.error?.code;
            if (code === "no_speech")
              return c.json({ error: "no_speech" }, 422, NO_STORE);
            return c.json(
              {
                error:
                  code === "xai_api_key_required"
                    ? "xai_api_key_required"
                    : code === "rate_limited" || code === "recipe_quota"
                      ? "rate_limited"
                      : code === "recipe_timeout"
                        ? "timeout"
                        : "transcription_failed",
              },
              502,
              NO_STORE,
            );
          }
          const text = logger.scrub(cleanUntrusted(result.output)).trim();
          if (!text || isLikelySilenceHallucination(text, bytes.byteLength))
            return c.json({ error: "no_speech" }, 422, NO_STORE);
          if (text.length > LIMITS.messageText || result.truncated)
            return c.json({ error: "invalid_transcript" }, 502, NO_STORE);
          return c.json({ text }, 200, NO_STORE);
        } catch {
          return c.json(
            {
              error: c.req.raw.signal.aborted
                ? "cancelled"
                : "transcription_failed",
            },
            502,
            NO_STORE,
          );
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

// DF-28: Explicit human voice actions (dictation STT and message TTS), scoped to session and visible bot.
import {
  type Attachment,
  type Bot,
  type BotBrain,
  BotId,
  ConversationId,
  dictationPromptFromVocabulary,
  LIMITS,
  MessageId,
  newId,
  STT_PROMPT_MAX,
  SttLanguage,
  type Task,
  type UiPreferences,
  type UserId,
} from "@bokybot/protocol";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { authenticateSession } from "../accounts/session-auth.ts";
import { AUDIO_ATTACHMENT_TYPES } from "../agent/attachments.ts";
import { cleanUntrusted } from "../agent/untrusted.ts";
import {
  type AttachmentStore,
  validateVoiceAudioBytes,
} from "../attachments/store.ts";
import type { HubApp, HubEnv } from "../http.ts";
import type { Logger } from "../log.ts";
import {
  type AudioInputCapability,
  NO_AUDIO_INPUT,
} from "../providers/audio.ts";
import type { Storage } from "../storage/index.ts";
import type { createCapabilities } from "./service.ts";
import { MAX_TRANSCRIBE_BYTES } from "./transcribe-limits.ts";

const NO_STORE = { "cache-control": "no-store" };

export { MAX_TRANSCRIBE_BYTES, TRANSCRIBE_PATH } from "./transcribe-limits.ts";
export const STT_TIMEOUT_MS = 90_000;
export const TINY_CLIP_BYTES = 64 * 1024;
const SINGLE_WORD_TINY_CLIP_BYTES = 16 * 1024;

const ANNOTATION_RE = /\[[^\]]{0,40}\]|\([^)]{0,40}\)|[♪♫♬*]/gu;
const STRIP_PUNCT_RE = /[\s.,!?;:…'"“”‘’-]+/gu;
const NORM_PUNCT_RE = /[.,!?;:…'"“”‘’]/gu;
const MULTI_SPACE_RE = /\s+/gu;
const INVISIBLE_PROMPT_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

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

const STT_ERROR_MAP: Readonly<Record<string, string>> = {
  xai_api_key_required: "xai_api_key_required",
  rate_limited: "rate_limited",
  recipe_quota: "rate_limited",
  recipe_timeout: "timeout",
};

export function isLikelySilenceHallucination(
  text: string,
  clipBytes: number,
): boolean {
  if (
    text.replace(ANNOTATION_RE, " ").replace(STRIP_PUNCT_RE, " ").trim() === ""
  )
    return true;
  if (clipBytes > TINY_CLIP_BYTES) return false;
  const normalized = text
    .toLowerCase()
    .replace(NORM_PUNCT_RE, "")
    .replace(MULTI_SPACE_RE, " ")
    .trim();
  return normalized === "you"
    ? clipBytes <= SINGLE_WORD_TINY_CLIP_BYTES
    : SILENCE_HALLUCINATIONS.has(normalized);
}

export interface DictationHints {
  language?: string;
  prompt?: string;
}

export const sanitizeSttPrompt = (raw: string) =>
  raw
    .replace(INVISIBLE_PROMPT_RE, " ")
    .replace(MULTI_SPACE_RE, " ")
    .trim()
    .slice(0, STT_PROMPT_MAX)
    .trim();

export function dictationHints(
  query: { language?: string | undefined; prompt?: string | undefined },
  preferences: Pick<UiPreferences, "dictationLanguage" | "dictationVocabulary">,
): DictationHints | { error: "invalid_language" } {
  const hints: DictationHints = {};
  const rawLang =
    query.language === undefined
      ? preferences.dictationLanguage
      : query.language.trim();
  if (rawLang !== "" && rawLang.toLowerCase() !== "auto") {
    const parsed = SttLanguage.safeParse(rawLang);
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
  /** Live native-audio capability resolver shared with the agent loop (no static model lists). */
  resolveAudioCapability?:
    | ((
        userId: UserId,
        bot: Bot,
        brainOverride?: BotBrain,
      ) => Promise<AudioInputCapability>)
    | undefined;
  /** Optional lookup for per-conversation background-task brain overrides. */
  taskForConversation?:
    | ((
        userId: UserId,
        conversationId: ConversationId,
      ) => Pick<Task, "brainOverride" | "activeBackupBrain"> | null | undefined)
    | undefined;
}) {
  const { storage, capabilities, attachments, logger } = options;
  const speech = new Map<
    string,
    { signature: string; attachment: Attachment }
  >();
  const busy = new Set<UserId>();
  const requestUsers = new WeakMap<Request, UserId>();
  const jsonErr = (
    c: Context<HubEnv>,
    error: string,
    status: 400 | 401 | 403 | 404 | 413 | 422 | 429 | 502 | 503,
  ) => c.json({ error }, status, NO_STORE);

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
            const p = new URL(origin);
            sameHost =
              (p.protocol === "https:" || p.protocol === "http:") &&
              host !== undefined &&
              p.host === host;
          } catch {
            sameHost = false;
          }
        }
        if (!sameHost || c.req.header("sec-fetch-site") === "cross-site")
          return c.json({ error: "forbidden" }, 403);
      }
      requestUsers.set(c.req.raw, auth.userId);
      if (c.req.method === "GET") return next();
      if (busy.has(auth.userId)) return c.json({ error: "busy" }, 429);
      busy.add(auth.userId);
      try {
        return await next();
      } finally {
        busy.delete(auth.userId);
      }
    });

    app.get("/api/chat/voice/:botId", async (c) => {
      const userId = userOf(c);
      if (!userId) return jsonErr(c, "signed_out", 401);
      const bot = botOf(userId, c.req.param("botId"));
      if (!bot) return jsonErr(c, "not_found", 404);
      let brainOverride: BotBrain | undefined;
      const rawConversationId = c.req.query("conversationId");
      if (rawConversationId) {
        const parsedConv = ConversationId.safeParse(rawConversationId);
        if (parsedConv.success) {
          const conv = storage.conversations.get(userId, parsedConv.data);
          if (conv && conv.botId === bot.id) {
            const task = options.taskForConversation?.(userId, conv.id);
            brainOverride = task?.activeBackupBrain ?? task?.brainOverride;
          }
        }
      }
      let audioCap: AudioInputCapability = NO_AUDIO_INPUT;
      if (options.resolveAudioCapability) {
        try {
          audioCap = await options.resolveAudioCapability(
            userId,
            bot,
            brainOverride,
          );
        } catch {
          audioCap = NO_AUDIO_INPUT;
        }
      }
      const nativeAudioMediaTypes = audioCap.supported
        ? [...audioCap.mediaTypes].filter((t) => AUDIO_ATTACHMENT_TYPES.has(t))
        : [];
      const nativeAudio =
        audioCap.supported &&
        nativeAudioMediaTypes.length > 0 &&
        audioCap.maxBytes > 0;
      return c.json(
        {
          stt: !("error" in capabilities.resolve("stt", bot)),
          tts: !("error" in capabilities.resolve("tts", bot)),
          nativeAudio,
          nativeAudioMediaTypes: nativeAudio ? nativeAudioMediaTypes : [],
          nativeAudioMaxBytes: nativeAudio ? audioCap.maxBytes : 0,
        },
        200,
        NO_STORE,
      );
    });

    app.post(
      "/api/chat/voice/:botId/transcribe",
      bodyLimit({
        maxSize: MAX_TRANSCRIBE_BYTES,
        onError: (c) => jsonErr(c, "too_large", 413),
      }),
      async (c) => {
        const userId = userOf(c);
        if (!userId) return jsonErr(c, "signed_out", 401);
        const bot = botOf(userId, c.req.param("botId"));
        if (!bot) return jsonErr(c, "not_found", 404);
        if ("error" in capabilities.resolve("stt", bot))
          return jsonErr(c, "unavailable", 503);
        const rawContentType = c.req.header("content-type");
        if (
          !rawContentType
            ?.split(";")[0]
            ?.trim()
            .toLowerCase()
            .startsWith("audio/")
        )
          return jsonErr(c, "invalid_audio", 400);
        const hints = dictationHints(
          { language: c.req.query("language"), prompt: c.req.query("prompt") },
          storage.uiPreferences?.get(userId) ?? {
            dictationLanguage: "auto",
            dictationVocabulary: "",
          },
        );
        if ("error" in hints) return jsonErr(c, hints.error, 400);
        try {
          const bytes = new Uint8Array(await c.req.arrayBuffer());
          const audioMime = validateVoiceAudioBytes(rawContentType, bytes);
          if (!audioMime) return jsonErr(c, "invalid_audio", 400);
          const result = await capabilities.run(
            "stt",
            {
              text: "Transcribe the recording.",
              ...(hints.language && { language: hints.language }),
              ...(hints.prompt && { prompt: hints.prompt }),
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
            return code === "no_speech"
              ? jsonErr(c, "no_speech", 422)
              : jsonErr(
                  c,
                  (code && STT_ERROR_MAP[code]) ?? "transcription_failed",
                  502,
                );
          }
          const text = logger.scrub(cleanUntrusted(result.output)).trim();
          if (!text || isLikelySilenceHallucination(text, bytes.byteLength))
            return jsonErr(c, "no_speech", 422);
          if (text.length > LIMITS.messageText || result.truncated)
            return jsonErr(c, "invalid_transcript", 502);
          return c.json({ text }, 200, NO_STORE);
        } catch {
          return jsonErr(
            c,
            c.req.raw.signal.aborted ? "cancelled" : "transcription_failed",
            502,
          );
        }
      },
    );

    app.post("/api/chat/voice/messages/:messageId/speak", async (c) => {
      const userId = userOf(c);
      if (!userId) return jsonErr(c, "signed_out", 401);
      const id = MessageId.safeParse(c.req.param("messageId"));
      const message = id.success ? storage.messages.get(userId, id.data) : null;
      const conv = message
        ? storage.conversations.get(userId, message.conversationId)
        : null;
      const bot = conv ? botOf(userId, conv.botId) : null;
      if (message?.role !== "assistant" || !message.final || !bot)
        return jsonErr(c, "not_found", 404);
      if (!message.text.trim() || message.text.length > 16000)
        return jsonErr(c, "speech_too_long", 400);
      const resolved = capabilities.resolve("tts", bot);
      if ("error" in resolved) return jsonErr(c, "unavailable", 503);
      const key = `${userId}:${message.id}`;
      const signature = JSON.stringify([resolved.selection, message.text]);
      const cached = speech.get(key);
      if (
        cached?.signature === signature &&
        attachments.get(userId, cached.attachment.id)
      )
        return c.json({ attachment: cached.attachment }, 200, NO_STORE);
      const tool = capabilities.tools.find((t) => t.def.spec.name === "speak");
      if (!tool) return jsonErr(c, "unavailable", 503);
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
        return jsonErr(
          c,
          result.error?.code === "xai_api_key_required"
            ? "xai_api_key_required"
            : "speech_failed",
          502,
        );
      const oldest = speech.keys().next().value;
      if (speech.size >= 256 && oldest !== undefined) speech.delete(oldest);
      speech.set(key, { signature, attachment });
      return c.json({ attachment }, 200, NO_STORE);
    });
  };
}

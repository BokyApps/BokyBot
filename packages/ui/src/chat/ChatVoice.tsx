/** DF-28: browser recording and speech use only the bot's configured Hub slots. */
import {
  Attachment,
  type BotId,
  type ConversationId,
  type MessageId,
} from "@bokybot/protocol";
import { useEffect, useRef, useState } from "react";
import { attachmentUrl } from "./AttachmentList.tsx";

export interface ChatVoice {
  botId: BotId;
  stt: boolean;
  tts: boolean;
  /** Active bot/model accepts raw audio natively (send voice notes directly without Whisper). */
  nativeAudio?: boolean | undefined;
  /** Canonical audio MIME types accepted natively by the active bot/model and upload store. */
  nativeAudioMediaTypes?: readonly string[] | undefined;
  /** Max raw audio bytes accepted inline by the active bot/model. */
  nativeAudioMaxBytes?: number | undefined;
}

/** Standard browser-recordable audio types accepted by native-audio models when a test omits the list. */
export const DEFAULT_NATIVE_AUDIO_MEDIA_TYPES = [
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
] as const;

/**
 * Candidate `MediaRecorder` MIME types probed in priority order:
 * Opus WebM/Ogg on Chromium & Firefox, followed by MP4/AAC on Safari & iOS WebKit.
 */
export const VOICE_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/aac",
] as const;

export interface NegotiatedAudioFormat {
  /** Exact MIME string to pass to `new MediaRecorder(stream, { mimeType })`, or `undefined` to let WebKit pick its default. */
  readonly recorderMimeType: string | undefined;
  /** Normalized base `Content-Type` sent to `/transcribe` (`audio/webm`, `audio/ogg`, `audio/mp4`, `audio/aac`). */
  readonly contentType: string;
  /** Matching file extension (`.webm`, `.ogg`, `.m4a`, `.aac`). */
  readonly extension: ".webm" | ".ogg" | ".m4a" | ".aac";
}

export function normalizeRecordedAudioMime(
  rawMimeType: string | undefined,
): Pick<NegotiatedAudioFormat, "contentType" | "extension"> {
  const base = rawMimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "audio/mp4" || base === "audio/x-m4a" || base === "audio/m4a") {
    return { contentType: "audio/mp4", extension: ".m4a" };
  }
  if (base === "audio/aac" || base === "audio/x-aac") {
    return { contentType: "audio/aac", extension: ".aac" };
  }
  if (base === "audio/ogg") {
    return { contentType: "audio/ogg", extension: ".ogg" };
  }
  if (base === "audio/webm") {
    return { contentType: "audio/webm", extension: ".webm" };
  }
  // Safari/iOS WebKit defaults `MediaRecorder` to MP4/AAC when `mimeType` is empty.
  return { contentType: "audio/mp4", extension: ".m4a" };
}

/**
 * Pure `MediaRecorder` MIME negotiation with graceful Safari/iOS `audio/mp4` fallback.
 * When `acceptedMediaTypes` is supplied (native audio mode), prefers a browser-supported format
 * whose canonical MIME type is accepted by the active model.
 */
export function negotiateVoiceRecordingFormat(
  isTypeSupported?: ((mimeType: string) => boolean) | undefined,
  acceptedMediaTypes?: readonly string[] | undefined,
): NegotiatedAudioFormat {
  if (typeof isTypeSupported === "function") {
    const allowed =
      acceptedMediaTypes && acceptedMediaTypes.length > 0
        ? new Set(acceptedMediaTypes)
        : undefined;
    let firstBrowserMatch: NegotiatedAudioFormat | undefined;
    for (const candidate of VOICE_MIME_CANDIDATES) {
      try {
        if (!isTypeSupported(candidate)) continue;
        const format: NegotiatedAudioFormat = {
          recorderMimeType: candidate,
          ...normalizeRecordedAudioMime(candidate),
        };
        if (!allowed || allowed.has(format.contentType)) return format;
        firstBrowserMatch ??= format;
      } catch {
        // Ignore non-standard browser throws on unknown codec strings.
      }
    }
    if (firstBrowserMatch) return firstBrowserMatch;
  }
  // Fallback for Safari/iOS versions where `isTypeSupported` is absent or rejects explicit strings
  // while default `new MediaRecorder(stream)` records native `audio/mp4`.
  return {
    recorderMimeType: undefined,
    contentType: "audio/mp4",
    extension: ".m4a",
  };
}

/**
 * Returns true iff the active bot/model accepts raw audio natively AND this browser can record
 * an audio container format in the model's supported media types.
 */
export function canRecordNativeAudio(
  voice: ChatVoice | undefined,
  isTypeSupported?: ((mimeType: string) => boolean) | undefined,
): boolean {
  if (!voice?.nativeAudio) return false;
  if (
    typeof voice.nativeAudioMaxBytes === "number" &&
    (!Number.isFinite(voice.nativeAudioMaxBytes) ||
      voice.nativeAudioMaxBytes <= 0)
  ) {
    return false;
  }
  const allowed = new Set(
    voice.nativeAudioMediaTypes ?? DEFAULT_NATIVE_AUDIO_MEDIA_TYPES,
  );
  if (allowed.size === 0) return false;
  if (typeof isTypeSupported === "function") {
    let anyBrowserSupport = false;
    for (const candidate of VOICE_MIME_CANDIDATES) {
      try {
        if (!isTypeSupported(candidate)) continue;
        anyBrowserSupport = true;
        if (allowed.has(normalizeRecordedAudioMime(candidate).contentType)) {
          return true;
        }
      } catch {
        // Ignore browser throws on unknown codec strings.
      }
    }
    // If the browser reported supported formats and none matched the model (for example,
    // an OpenAI chat-completions model that only accepts wav/mp3), fall back to Whisper.
    if (anyBrowserSupport) return false;
  }
  // Legacy Safari/iOS WebKit (or SSR) where `isTypeSupported` is absent or empty: default is `audio/mp4`.
  return allowed.has("audio/mp4");
}

export interface UseChatVoiceOptions {
  /** Active conversation id (allows the Hub to account for per-task brain overrides). */
  conversationId?: ConversationId | undefined;
  /** Changes whenever the active bot's brain/model/preset changes so capability refreshes live. */
  refreshKey?: string | undefined;
}

export function useChatVoice(
  botId: BotId | undefined,
  connected: boolean,
  options?: UseChatVoiceOptions,
) {
  const conversationId = options?.conversationId;
  const refreshKey = options?.refreshKey;
  const [voice, setVoice] = useState<ChatVoice>();
  const lastBotId = useRef<BotId | undefined>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey intentionally triggers a live capability re-fetch
  useEffect(() => {
    if (!botId || !connected) {
      lastBotId.current = undefined;
      setVoice(undefined);
      return;
    }
    // Clear immediately when switching bots; keep the button steady during same-bot model switches.
    if (lastBotId.current !== botId) {
      lastBotId.current = botId;
      setVoice(undefined);
    }
    const controller = new AbortController();
    const url = conversationId
      ? `/api/chat/voice/${botId}?conversationId=${encodeURIComponent(conversationId)}`
      : `/api/chat/voice/${botId}`;
    void fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const value = (await response.json()) as {
          stt?: unknown;
          tts?: unknown;
          nativeAudio?: unknown;
          nativeAudioMediaTypes?: unknown;
          nativeAudioMaxBytes?: unknown;
        };
        if (controller.signal.aborted) return;
        const nativeAudioMediaTypes = Array.isArray(value.nativeAudioMediaTypes)
          ? value.nativeAudioMediaTypes.filter(
              (t): t is string => typeof t === "string" && t.trim() !== "",
            )
          : undefined;
        const nativeAudioMaxBytes =
          typeof value.nativeAudioMaxBytes === "number" &&
          Number.isFinite(value.nativeAudioMaxBytes) &&
          value.nativeAudioMaxBytes > 0
            ? value.nativeAudioMaxBytes
            : undefined;
        setVoice({
          botId,
          stt: value.stt === true,
          tts: value.tts === true,
          nativeAudio: value.nativeAudio === true,
          ...(nativeAudioMediaTypes !== undefined
            ? { nativeAudioMediaTypes }
            : {}),
          ...(nativeAudioMaxBytes !== undefined ? { nativeAudioMaxBytes } : {}),
        });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [botId, connected, conversationId, refreshKey]);
  return connected && voice?.botId === botId ? voice : undefined;
}

const BUTTON =
  "min-h-11 shrink-0 rounded-card border border-border px-3 text-sm text-accent disabled:opacity-40";

export function SpeakMessage({ messageId }: { messageId: MessageId }) {
  const [source, setSource] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const audio = useRef<HTMLAudioElement>(null);
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );
  useEffect(() => {
    const player = audio.current;
    if (source)
      void player
        ?.play()
        .catch(() => setError("Press Play on the audio player to listen."));
    return () => player?.pause();
  }, [source]);
  return (
    <div className="mt-2 space-y-2">
      <button
        type="button"
        aria-label="Read reply aloud"
        disabled={busy}
        className={BUTTON}
        onClick={async () => {
          setError("");
          if (source) {
            if (audio.current) {
              audio.current.currentTime = 0;
              void audio.current
                .play()
                .catch(() =>
                  setError("Press Play on the audio player to listen."),
                );
            }
            return;
          }
          setBusy(true);
          const request = new AbortController();
          controller.current = request;
          try {
            const response = await fetch(
              `/api/chat/voice/messages/${messageId}/speak`,
              {
                method: "POST",
                signal: AbortSignal.any([
                  request.signal,
                  AbortSignal.timeout(35_000),
                ]),
              },
            );
            if (!response.ok) {
              if (response.status === 400)
                setError(
                  "This reply is too long to read aloud (16,000 characters maximum).",
                );
              else throw new Error("speech failed");
              return;
            }
            const result = (await response.json()) as { attachment?: unknown };
            const attachment = Attachment.parse(result.attachment);
            if (!attachment.mediaType.startsWith("audio/"))
              throw new Error("invalid speech");
            if (!request.signal.aborted)
              setSource(attachmentUrl(attachment.id));
          } catch {
            if (!request.signal.aborted)
              setError(
                "Could not play speech. Check the TTS capability in Settings and try again.",
              );
          } finally {
            if (!request.signal.aborted) setBusy(false);
          }
        }}
      >
        {busy ? "Preparing speech…" : "◖ Listen"}
      </button>
      {/* Speech is an authenticated attachment; remote URLs never become media sources. */}
      {source ? (
        // biome-ignore lint/a11y/useMediaCaption: The complete spoken transcript is the adjacent reply text.
        <audio
          ref={audio}
          aria-label="Spoken reply"
          controls
          preload="none"
          src={source}
          className="block w-full max-w-full"
          onError={() => {
            setSource(undefined);
            setError("Audio is unavailable. Try Listen again.");
          }}
        />
      ) : null}
      {error ? (
        <p role="status" className="text-sm text-muted">
          {error}
        </p>
      ) : null}
    </div>
  );
}

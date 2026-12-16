/** DF-28: browser recording and speech use only the bot's configured Hub slots. */
import { Attachment, type BotId, type MessageId } from "@bokybot/protocol";
import { useEffect, useRef, useState } from "react";
import { attachmentUrl } from "./AttachmentList.tsx";

export interface ChatVoice {
  botId: BotId;
  stt: boolean;
  tts: boolean;
}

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
 */
export function negotiateVoiceRecordingFormat(
  isTypeSupported?: ((mimeType: string) => boolean) | undefined,
): NegotiatedAudioFormat {
  if (typeof isTypeSupported === "function") {
    for (const candidate of VOICE_MIME_CANDIDATES) {
      try {
        if (isTypeSupported(candidate)) {
          return {
            recorderMimeType: candidate,
            ...normalizeRecordedAudioMime(candidate),
          };
        }
      } catch {
        // Ignore non-standard browser throws on unknown codec strings.
      }
    }
  }
  // Fallback for Safari/iOS versions where `isTypeSupported` is absent or rejects explicit strings
  // while default `new MediaRecorder(stream)` records native `audio/mp4`.
  return {
    recorderMimeType: undefined,
    contentType: "audio/mp4",
    extension: ".m4a",
  };
}

export function useChatVoice(botId: BotId | undefined, connected: boolean) {
  const [voice, setVoice] = useState<ChatVoice>();
  useEffect(() => {
    setVoice(undefined);
    if (!botId || !connected) return;
    const controller = new AbortController();
    void fetch(`/api/chat/voice/${botId}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const value = (await response.json()) as {
          stt?: unknown;
          tts?: unknown;
        };
        if (!controller.signal.aborted)
          setVoice({ botId, stt: value.stt === true, tts: value.tts === true });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [botId, connected]);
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

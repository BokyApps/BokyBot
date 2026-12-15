/** DF-28: browser recording and speech use only the bot's configured Hub slots. */
import {
  Attachment,
  type BotId,
  LIMITS,
  type MessageId,
} from "@bokybot/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { attachmentUrl } from "./AttachmentList.tsx";

export interface ChatVoice {
  botId: BotId;
  stt: boolean;
  tts: boolean;
}

export const VOICE_AUTOSEND_STORAGE_KEY = "bokybot:voice-autosend";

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

function voiceStorage(): Pick<Storage, "getItem" | "setItem"> | undefined {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    return typeof globalThis.localStorage === "undefined"
      ? undefined
      : globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function readAutoSendPreference(): boolean {
  try {
    return voiceStorage()?.getItem(VOICE_AUTOSEND_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeAutoSendPreference(enabled: boolean): void {
  try {
    voiceStorage()?.setItem(VOICE_AUTOSEND_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore private-mode storage errors.
  }
}

function formatSeconds(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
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
// Matches the existing voice route's cap; 60 seconds at 48 kbit/s fits beneath it.
const MAX_AUDIO = 512 * 1024;
const MAX_RECORDING_SECONDS = 60;
const PTT_HOLD_THRESHOLD_MS = 350;

export function VoiceInput({
  botId,
  disabled,
  onTranscript,
  onBusy,
}: {
  botId: BotId;
  disabled: boolean;
  onTranscript(text: string, options?: { autoSend?: boolean }): void;
  onBusy(busy: boolean): void;
}) {
  const [state, setState] = useState<
    "idle" | "permission" | "recording" | "transcribing"
  >("idle");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [autoSend, setAutoSend] = useState<boolean>(readAutoSendPreference);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const recording = useRef<MediaRecorder | undefined>(undefined);
  const stream = useRef<MediaStream | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const tickInterval = useRef<ReturnType<typeof setInterval> | undefined>(
    undefined,
  );
  const startedAtRef = useRef<number>(0);
  const holdStartedAtRef = useRef<number | undefined>(undefined);
  const ignoreNextClickRef = useRef(false);
  const request = useRef<AbortController | undefined>(undefined);
  const transcript = useRef(onTranscript);
  transcript.current = onTranscript;
  const autoSendRef = useRef(autoSend);
  autoSendRef.current = autoSend;

  useEffect(() => {
    onBusy(state !== "idle");
    return () => onBusy(false);
  }, [state, onBusy]);

  const cancel = useCallback(() => {
    request.current?.abort();
    clearTimeout(timer.current);
    clearInterval(tickInterval.current);
    if (recording.current?.state === "recording") recording.current.stop();
    stream.current?.getTracks().forEach((track) => {
      track.stop();
    });
  }, []);

  useEffect(() => () => cancel(), [cancel]);

  // Escape cancels an active recording immediately.
  useEffect(() => {
    if (state !== "recording" && state !== "permission") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancel();
        setState("idle");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cancel, state]);

  const start = async () => {
    setError("");
    setNotice("");
    if (
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      setError("Recording is unavailable. Use a supported browser over HTTPS.");
      return;
    }

    const negotiated = negotiateVoiceRecordingFormat(
      typeof MediaRecorder.isTypeSupported === "function"
        ? (t) => MediaRecorder.isTypeSupported(t)
        : undefined,
    );

    const controller = new AbortController();
    request.current = controller;
    setState("permission");
    try {
      const source = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (controller.signal.aborted) {
        source.getTracks().forEach((track) => {
          track.stop();
        });
        return;
      }
      stream.current = source;
      let recorder: MediaRecorder;
      try {
        recorder = negotiated.recorderMimeType
          ? new MediaRecorder(source, {
              mimeType: negotiated.recorderMimeType,
              audioBitsPerSecond: 48000,
            })
          : new MediaRecorder(source, { audioBitsPerSecond: 48000 });
      } catch {
        // Ultimate Safari/WebKit fallback when options bag is rejected.
        recorder = new MediaRecorder(source);
      }
      recording.current = recorder;

      const resolvedFormat = normalizeRecordedAudioMime(
        recorder.mimeType || negotiated.recorderMimeType,
      );

      const chunks: Blob[] = [];
      let size = 0;
      let tooLarge = false;
      recorder.ondataavailable = (event) => {
        size += event.data.size;
        if (size > MAX_AUDIO) {
          tooLarge = true;
          if (recorder.state === "recording") recorder.stop();
        } else if (event.data.size > 0) {
          chunks.push(event.data);
        }
      };
      recorder.onerror = () => {
        if (controller.signal.aborted) return;
        cancel();
        setState("idle");
        setError("Recording failed. Try again.");
      };
      recorder.onstop = async () => {
        if (request.current === controller) {
          clearTimeout(timer.current);
          clearInterval(tickInterval.current);
        }
        source.getTracks().forEach((track) => {
          track.stop();
        });
        if (controller.signal.aborted) return;
        if (tooLarge || size === 0) {
          setState("idle");
          setError(
            tooLarge
              ? "Recording is too large. Try a shorter clip."
              : "No audio was recorded. Try again.",
          );
          return;
        }
        setState("transcribing");
        try {
          const response = await fetch(`/api/chat/voice/${botId}/transcribe`, {
            method: "POST",
            headers: { "content-type": resolvedFormat.contentType },
            body: new Blob(chunks, { type: resolvedFormat.contentType }),
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(35_000),
            ]),
          });
          if (!response.ok) throw new Error("transcription failed");
          const result = (await response.json()) as { text?: unknown };
          if (
            typeof result.text !== "string" ||
            !result.text.trim() ||
            result.text.length > LIMITS.messageText
          )
            throw new Error("invalid transcript");
          if (controller.signal.aborted) return;
          const sendImmediately = autoSendRef.current;
          transcript.current(result.text, { autoSend: sendImmediately });
          setNotice(
            sendImmediately
              ? "Transcribed and sent."
              : "Transcribed. Edit your message before sending.",
          );
        } catch {
          if (!controller.signal.aborted)
            setError(
              "Could not transcribe. Check the STT capability in Settings and try again.",
            );
        } finally {
          if (!controller.signal.aborted) setState("idle");
        }
      };
      recorder.start(250);
      startedAtRef.current = Date.now();
      setElapsedSec(0);
      clearInterval(tickInterval.current);
      tickInterval.current = setInterval(() => {
        setElapsedSec(Math.floor((Date.now() - startedAtRef.current) / 1000));
      }, 250);
      timer.current = setTimeout(() => {
        if (recorder.state === "recording") recorder.stop();
      }, MAX_RECORDING_SECONDS * 1000);
      setState("recording");
    } catch (failure) {
      if (controller.signal.aborted) return;
      cancel();
      setState("idle");
      setError(
        failure instanceof DOMException && failure.name === "NotAllowedError"
          ? "Microphone permission was denied. Allow the microphone in your browser settings, then try again."
          : "Could not open the microphone. Check that it is connected and try again.",
      );
    }
  };

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button
        type="button"
        className={
          state === "recording"
            ? "min-h-11 shrink-0 rounded-card border border-danger/60 bg-danger/10 px-3 text-sm font-medium text-danger"
            : BUTTON
        }
        disabled={
          disabled || state === "permission" || state === "transcribing"
        }
        aria-label={
          state === "recording" ? "Stop recording" : "Record voice message"
        }
        aria-pressed={state === "recording"}
        title="Tap to toggle recording, or press and hold to talk"
        onPointerDown={() => {
          if (disabled || state !== "idle") return;
          holdStartedAtRef.current = Date.now();
        }}
        onPointerUp={() => {
          const started = holdStartedAtRef.current;
          holdStartedAtRef.current = undefined;
          if (
            started !== undefined &&
            state === "recording" &&
            Date.now() - started >= PTT_HOLD_THRESHOLD_MS
          ) {
            ignoreNextClickRef.current = true;
            recording.current?.stop();
          }
        }}
        onClick={() => {
          if (ignoreNextClickRef.current) {
            ignoreNextClickRef.current = false;
            return;
          }
          if (state === "recording") recording.current?.stop();
          else void start();
        }}
      >
        {state === "recording" ? "■ Stop" : "● Mic"}
      </button>

      {state !== "idle" ? (
        <>
          {state === "recording" ? (
            <span
              aria-hidden="true"
              data-testid="voice-waveform"
              className="bot-speaking-bars"
            >
              <span />
              <span />
              <span />
              <span />
            </span>
          ) : null}
          <span role="status" className="font-mono text-xs text-muted">
            {state === "permission"
              ? "Allow microphone access…"
              : state === "recording"
                ? `Listening ${formatSeconds(elapsedSec)} / ${formatSeconds(MAX_RECORDING_SECONDS)}`
                : "Transcribing…"}
          </span>
          <button
            type="button"
            className="min-h-9 rounded-card border border-border px-2.5 text-xs text-muted hover:bg-surface-2 hover:text-fg"
            onClick={() => {
              cancel();
              setState("idle");
            }}
          >
            Cancel
          </button>
        </>
      ) : null}

      <label
        title="Automatically send voice messages as soon as transcription completes"
        className="inline-flex cursor-pointer select-none items-center gap-1.5 rounded-full border border-border bg-surface-2/60 px-2.5 py-1 text-xs text-muted hover:text-fg"
      >
        <input
          type="checkbox"
          checked={autoSend}
          onChange={(e) => {
            const next = e.target.checked;
            setAutoSend(next);
            writeAutoSendPreference(next);
          }}
          className="accent-accent"
        />
        <span>Auto-send</span>
      </label>

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-sm text-muted">
          {notice}
        </p>
      ) : null}
    </div>
  );
}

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

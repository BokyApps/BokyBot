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

export function VoiceInput({
  botId,
  disabled,
  onTranscript,
  onBusy,
}: {
  botId: BotId;
  disabled: boolean;
  onTranscript(text: string): void;
  onBusy(busy: boolean): void;
}) {
  const [state, setState] = useState<
    "idle" | "permission" | "recording" | "transcribing"
  >("idle");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const recording = useRef<MediaRecorder | undefined>(undefined);
  const stream = useRef<MediaStream | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const request = useRef<AbortController | undefined>(undefined);
  const transcript = useRef(onTranscript);
  transcript.current = onTranscript;
  useEffect(() => {
    onBusy(state !== "idle");
    return () => onBusy(false);
  }, [state, onBusy]);
  const cancel = useCallback(() => {
    request.current?.abort();
    clearTimeout(timer.current);
    if (recording.current?.state === "recording") recording.current.stop();
    stream.current?.getTracks().forEach((track) => {
      track.stop();
    });
  }, []);
  useEffect(() => () => cancel(), [cancel]);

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
    const mimeType = [
      "audio/webm;codecs=opus",
      "audio/ogg;codecs=opus",
      "audio/webm",
      "audio/ogg",
    ].find((type) => MediaRecorder.isTypeSupported(type));
    if (!mimeType) {
      setError("This browser cannot record a supported audio format.");
      return;
    }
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
      const recorder = new MediaRecorder(source, {
        mimeType,
        audioBitsPerSecond: 48000,
      });
      recording.current = recorder;
      const chunks: Blob[] = [];
      let size = 0;
      let tooLarge = false;
      recorder.ondataavailable = (event) => {
        size += event.data.size;
        if (size > MAX_AUDIO) {
          tooLarge = true;
          if (recorder.state === "recording") recorder.stop();
        } else chunks.push(event.data);
      };
      recorder.onerror = () => {
        if (controller.signal.aborted) return;
        cancel();
        setState("idle");
        setError("Recording failed. Try again.");
      };
      recorder.onstop = async () => {
        if (request.current === controller) clearTimeout(timer.current);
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
            body: new Blob(chunks, { type: mimeType }),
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
          transcript.current(result.text);
          setNotice("Transcribed. Edit your message before sending.");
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
      timer.current = setTimeout(() => {
        if (recorder.state === "recording") recorder.stop();
      }, 60_000);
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
        className={BUTTON}
        disabled={
          disabled || state === "permission" || state === "transcribing"
        }
        aria-label={
          state === "recording" ? "Stop recording" : "Record voice message"
        }
        aria-pressed={state === "recording"}
        onClick={() =>
          state === "recording" ? recording.current?.stop() : void start()
        }
      >
        {state === "recording" ? "■ Stop" : "● Mic"}
      </button>
      {state !== "idle" ? (
        <>
          <span role="status" className="text-sm text-muted">
            {state === "permission"
              ? "Allow microphone access in your browser…"
              : state === "recording"
                ? "Recording… (up to 60 seconds)"
                : "Transcribing…"}
          </span>
          <button
            type="button"
            className={BUTTON}
            onClick={() => {
              cancel();
              setState("idle");
            }}
          >
            Cancel
          </button>
        </>
      ) : null}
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

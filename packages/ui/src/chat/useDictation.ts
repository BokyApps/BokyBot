/**
 * Voice dictation (Phase 1): one recording at a time from the composer's inline mic.
 *
 * - **Gestures.** A tap (< 300 ms) toggles hands-free recording; pressing and holding records
 *   from the moment the pointer goes down (a touch waits 150 ms so a brushing finger never
 *   starts one) and releasing stops and transcribes. While holding, sliding left 64 px arms
 *   cancel and sliding up 56 px locks hands-free recording. The keyboard toggles it with the
 *   synced shortcut (Ctrl+Shift+Space by default) and Escape cancels.
 * - **Capture.** Mono, echo-cancelled, noise-suppressed speech at 28 kbit/s for up to five
 *   minutes; a Web Audio analyser drives the waveform and the silence guard. Every track
 *   stops the moment a recording stops, is cancelled, or the composer goes away.
 * - **Never lose a dictation.** A hidden page finalizes the clip; a failed transcription keeps
 *   the clip in memory behind Retry.
 */
import { type BotId, LIMITS } from "@bokybot/protocol";
import {
  type MouseEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  negotiateVoiceRecordingFormat,
  normalizeRecordedAudioMime,
} from "./ChatVoice.tsx";
import {
  clipVerdict,
  DICTATION_AUDIO_CONSTRAINTS,
  DICTATION_BITRATE,
  MAX_CLIP_BYTES,
  MAX_RECORDING_SECONDS,
  matchesShortcut,
  NO_SPEECH_MESSAGE,
  releaseAction,
  rmsOfBytes,
  slideGesture,
  TOUCH_SLOP_PX,
  TOUCH_START_DELAY_MS,
  TRANSCRIBE_TIMEOUT_MS,
  transcribeFailureMessage,
  WAVEFORM_BARS,
} from "./dictation.ts";

export type DictationPhase =
  | "idle"
  | "permission"
  | "recording"
  | "transcribing"
  | "sending";

export type MicMode = "audio" | "dictation";

export interface RecordedAudioClip {
  blob: Blob;
  contentType: string;
  extension: ".webm" | ".ogg" | ".m4a" | ".aac";
  durationMs: number;
  signal: AbortSignal;
}

/** The parts of `MediaRecorder` a dictation uses (a test hands in a fake). */
export interface RecorderLike {
  readonly state: "inactive" | "recording" | "paused";
  readonly mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

export interface AnalyserLike {
  readonly fftSize: number;
  getByteTimeDomainData(samples: Uint8Array<ArrayBuffer>): void;
}

export interface AudioGraph {
  analyser: AnalyserLike;
  /** False while a suspended AudioContext has not started running yet. */
  isRunning?: () => boolean;
  close(): void;
}

/** Everything a dictation touches outside React; each piece defaults to the browser's own. */
/** Only the call the hook makes, so a test's stub needs no `preconnect`. */
export type DictationFetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export interface DictationEnv {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createRecorder?: (
    stream: MediaStream,
    mimeType: string | undefined,
  ) => RecorderLike;
  isTypeSupported?: (mimeType: string) => boolean;
  /** Undefined when Web Audio is unavailable: the strip shows a static meter. */
  createAudioGraph?: (stream: MediaStream) => AudioGraph | undefined;
  fetch?: DictationFetch;
  now?: () => number;
  vibrate?: (ms: number) => void;
  frame?: (callback: () => void) => number;
  cancelFrame?: (id: number) => void;
}

interface ResolvedEnv {
  getUserMedia:
    | ((constraints: MediaStreamConstraints) => Promise<MediaStream>)
    | undefined;
  createRecorder:
    | ((stream: MediaStream, mimeType: string | undefined) => RecorderLike)
    | undefined;
  isTypeSupported: ((mimeType: string) => boolean) | undefined;
  createAudioGraph: (stream: MediaStream) => AudioGraph | undefined;
  fetch: DictationFetch;
  now: () => number;
  vibrate: (ms: number) => void;
  frame: (callback: () => void) => number;
  cancelFrame: (id: number) => void;
}

function browserAudioGraph(stream: MediaStream): AudioGraph | undefined {
  const scope = globalThis as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = scope.AudioContext ?? scope.webkitAudioContext;
  if (typeof Ctor !== "function") return undefined;
  let context: AudioContext | undefined;
  try {
    context = new Ctor();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.2;
    source.connect(analyser);
    // WebKit/Safari only pulls samples through an AnalyserNode connected to a sink;
    // a 0-gain node keeps it silent while driving live readings.
    let sink: GainNode | undefined;
    if (typeof context.createGain === "function" && context.destination) {
      sink = context.createGain();
      sink.gain.value = 0;
      analyser.connect(sink);
      sink.connect(context.destination);
    }
    void context.resume?.().catch(() => {});
    const ctx = context;
    return {
      analyser,
      isRunning: () => ctx.state === "running",
      close: () => {
        try {
          source.disconnect();
          analyser.disconnect();
          sink?.disconnect();
        } catch {
          // Already disconnected.
        }
        void ctx.close().catch(() => {});
      },
    };
  } catch {
    void context?.close?.().catch(() => {});
    return undefined;
  }
}

function resolveEnv(env: DictationEnv | undefined): ResolvedEnv {
  const media =
    typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  const Recorder =
    typeof MediaRecorder === "undefined" ? undefined : MediaRecorder;
  return {
    getUserMedia:
      env?.getUserMedia ??
      (media?.getUserMedia ? (c) => media.getUserMedia(c) : undefined),
    createRecorder:
      env?.createRecorder ??
      (Recorder
        ? (stream, mimeType) => {
            try {
              return new Recorder(
                stream,
                mimeType
                  ? { mimeType, audioBitsPerSecond: DICTATION_BITRATE }
                  : { audioBitsPerSecond: DICTATION_BITRATE },
              ) as unknown as RecorderLike;
            } catch {
              // An older WebKit refuses the options bag; its default is AAC.
              return new Recorder(stream) as unknown as RecorderLike;
            }
          }
        : undefined),
    isTypeSupported:
      env?.isTypeSupported ??
      (Recorder && typeof Recorder.isTypeSupported === "function"
        ? (t) => Recorder.isTypeSupported(t)
        : undefined),
    createAudioGraph: env?.createAudioGraph ?? browserAudioGraph,
    fetch: env?.fetch ?? ((input, init) => fetch(input, init)),
    now: env?.now ?? (() => Date.now()),
    vibrate:
      env?.vibrate ??
      ((ms) => {
        try {
          navigator.vibrate?.(ms);
        } catch {
          // Haptics are a nicety.
        }
      }),
    frame:
      env?.frame ??
      ((cb) =>
        typeof requestAnimationFrame === "function"
          ? requestAnimationFrame(cb)
          : (setTimeout(cb, 33) as unknown as number)),
    cancelFrame:
      env?.cancelFrame ??
      ((id) => {
        if (typeof cancelAnimationFrame === "function")
          cancelAnimationFrame(id);
        else clearTimeout(id);
      }),
  };
}

interface Session {
  aborted: boolean;
  stopRequested: boolean;
  stream?: MediaStream;
  recorder?: RecorderLike;
  graph?: AudioGraph;
  chunks: Blob[];
  bytes: number;
  maxBytes: number;
  tooLarge: boolean;
  contentType: string;
  extension: ".webm" | ".ogg" | ".m4a" | ".aac";
  startedAt: number;
  peakRms: number;
  samples: number;
  levels: number[];
  lastFrame: number;
  frameId?: number;
  tick?: ReturnType<typeof setInterval>;
  limit?: ReturnType<typeof setTimeout>;
  env: ResolvedEnv;
  tornDown: boolean;
}

interface Press {
  pointerId: number;
  x: number;
  y: number;
  at: number;
  touch: boolean;
  rtl: boolean;
  started: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export interface DictationFailure {
  /** The recording, kept in memory so Retry never asks the person to speak again. */
  blob: Blob;
  contentType: string;
  extension: ".webm" | ".ogg" | ".m4a" | ".aac";
  durationMs: number;
  message: string;
}

export type LevelListener = (levels: readonly number[], level: number) => void;

// Only the newest mounted composer answers the shortcut, so two open composers never both
// start recording.
const shortcutOwners: symbol[] = [];

function stopTracks(stream: MediaStream | undefined): void {
  for (const track of stream?.getTracks() ?? []) {
    try {
      track.stop();
    } catch {
      // A track that already ended.
    }
  }
}

export function useDictation(options: {
  botId: BotId | undefined;
  /** Mic is usable (either native audio is supported or speech-to-text is configured). */
  available: boolean;
  /** `"audio"` sends raw audio directly without Whisper; `"dictation"` transcribes via Whisper. */
  micMode?: MicMode | undefined;
  /** Canonical audio MIME types accepted natively by the active model (used when `micMode === "audio"`). */
  acceptedAudioMediaTypes?: readonly string[] | undefined;
  /** Max raw audio bytes accepted natively by the active model (capped by `MAX_CLIP_BYTES`). */
  maxAudioBytes?: number | undefined;
  /** The synced shortcut (`""` turns it off). */
  shortcut: string;
  /** The shortcut is pressed while neither native audio nor dictation is available (open setup popover). */
  onUnavailableShortcut?: (() => void) | undefined;
  onTranscript: (text: string) => void;
  /** Sends a finished native-audio clip directly (zero Whisper call). */
  onAudioClip?: ((clip: RecordedAudioClip) => Promise<void>) | undefined;
  env?: DictationEnv | undefined;
}) {
  const micMode: MicMode = options.micMode ?? "dictation";
  const [phase, setPhaseState] = useState<DictationPhase>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [mode, setMode] = useState<"toggle" | "hold">("toggle");
  const [locked, setLocked] = useState(false);
  const [cancelArmed, setCancelArmed] = useState(false);
  const [analyserActive, setAnalyserActive] = useState(false);
  const [error, setError] = useState<string>();
  const [failure, setFailure] = useState<DictationFailure>();

  const phaseRef = useRef<DictationPhase>("idle");
  const session = useRef<Session | undefined>(undefined);
  const transcribing = useRef<AbortController | undefined>(undefined);
  const press = useRef<Press | undefined>(undefined);
  const suppressClickUntil = useRef(0);
  const lockedRef = useRef(false);
  const cancelArmedRef = useRef(false);
  const levelListeners = useRef(new Set<LevelListener>());
  const latest = useRef(options);
  latest.current = options;

  const setPhase = useCallback((next: DictationPhase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const teardown = useCallback((s: Session) => {
    if (s.tornDown) return;
    s.tornDown = true;
    clearInterval(s.tick);
    clearTimeout(s.limit);
    if (s.frameId !== undefined) s.env.cancelFrame(s.frameId);
    s.graph?.close();
    stopTracks(s.stream);
  }, []);

  const resetGesture = useCallback(() => {
    lockedRef.current = false;
    cancelArmedRef.current = false;
    setLocked(false);
    setCancelArmed(false);
  }, []);

  const cancel = useCallback(() => {
    const s = session.current;
    if (s) {
      s.aborted = true;
      session.current = undefined;
      try {
        if (s.recorder?.state === "recording") s.recorder.stop();
      } catch {
        // Stopping is best effort; the tracks below are what free the microphone.
      }
      teardown(s);
    }
    transcribing.current?.abort();
    transcribing.current = undefined;
    const p = press.current;
    if (p?.timer) clearTimeout(p.timer);
    press.current = undefined;
    resetGesture();
    setPhase("idle");
  }, [resetGesture, setPhase, teardown]);

  const deliverAudio = useCallback(
    async (clip: {
      blob: Blob;
      contentType: string;
      extension: ".webm" | ".ogg" | ".m4a" | ".aac";
      durationMs: number;
    }) => {
      const handler = latest.current.onAudioClip;
      if (!handler || !latest.current.botId) return;
      setFailure(undefined);
      setError(undefined);
      setPhase("sending");
      const controller = new AbortController();
      transcribing.current = controller;
      try {
        await handler({ ...clip, signal: controller.signal });
      } catch (err) {
        if (controller.signal.aborted) return;
        const message =
          err instanceof Error && err.message.trim() !== ""
            ? err.message
            : "Couldn't send your voice note. It's kept, so you can retry.";
        setFailure({ ...clip, message });
      } finally {
        if (transcribing.current === controller) {
          transcribing.current = undefined;
          setPhase("idle");
        }
      }
    },
    [setPhase],
  );

  const transcribe = useCallback(
    async (
      clip: {
        blob: Blob;
        contentType: string;
        extension: ".webm" | ".ogg" | ".m4a" | ".aac";
        durationMs: number;
      },
      env: ResolvedEnv,
    ) => {
      const botId = latest.current.botId;
      if (!botId) return;
      setFailure(undefined);
      setError(undefined);
      setPhase("transcribing");
      const controller = new AbortController();
      transcribing.current = controller;
      let status: number | undefined;
      let code: string | undefined;
      try {
        const response = await env.fetch(
          `/api/chat/voice/${botId}/transcribe`,
          {
            method: "POST",
            headers: {
              "content-type":
                clip.blob.type || clip.contentType || "audio/webm",
            },
            body: clip.blob,
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
            ]),
          },
        );
        status = response.status;
        const body = (await response.json().catch(() => ({}))) as {
          text?: unknown;
          error?: unknown;
        };
        if (controller.signal.aborted) return;
        if (
          response.ok &&
          typeof body.text === "string" &&
          body.text.trim() !== "" &&
          body.text.length <= LIMITS.messageText
        ) {
          try {
            latest.current.onTranscript(body.text);
          } catch {
            setError("The transcript doesn't fit in this message.");
          }
          return;
        }
        code = typeof body.error === "string" ? body.error : undefined;
        if (status === 422 || code === "no_speech") {
          setError(NO_SPEECH_MESSAGE);
          return;
        }
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (failure instanceof DOMException && failure.name === "TimeoutError")
          code = "timeout";
        if (code === "timeout") status = 504;
      } finally {
        if (transcribing.current === controller) {
          transcribing.current = undefined;
          setPhase("idle");
        }
      }
      setFailure({ ...clip, message: transcribeFailureMessage(status, code) });
    },
    [setPhase],
  );

  const finish = useCallback(
    async (s: Session) => {
      if (session.current === s) session.current = undefined;
      const durationMs = s.env.now() - s.startedAt;
      teardown(s);
      resetGesture();
      if (s.aborted) return;
      if (s.tooLarge) {
        setPhase("idle");
        setError("This recording is too large. Try a shorter one.");
        return;
      }
      const blob = new Blob(s.chunks, { type: s.contentType });
      const verdict = clipVerdict({
        durationMs,
        bytes: blob.size,
        peakRms: s.peakRms,
        levelSamples: s.samples,
      });
      if (verdict !== "ok") {
        setPhase("idle");
        setError(
          verdict === "empty"
            ? "No audio was recorded. Try again."
            : NO_SPEECH_MESSAGE,
        );
        return;
      }
      const clip = {
        blob,
        contentType: s.contentType,
        extension: s.extension,
        durationMs,
      };
      if ((latest.current.micMode ?? "dictation") === "audio") {
        await deliverAudio(clip);
        return;
      }
      if (!latest.current.available) {
        setPhase("idle");
        setError("Voice input is unavailable for this model.");
        return;
      }
      await transcribe(clip, s.env);
    },
    [deliverAudio, resetGesture, setPhase, teardown, transcribe],
  );

  const stop = useCallback(() => {
    const s = session.current;
    if (!s) return;
    if (phaseRef.current === "permission") {
      s.stopRequested = true;
      return;
    }
    try {
      if (s.recorder?.state === "recording") s.recorder.stop();
    } catch {
      void finish(s);
    }
  }, [finish]);

  const startLevels = useCallback((s: Session) => {
    const graph = s.graph;
    if (!graph) return;
    const samples = new Uint8Array(new ArrayBuffer(graph.analyser.fftSize));
    const loop = () => {
      if (session.current !== s || s.aborted || s.tornDown) return;
      const at = s.env.now();
      if (at - s.lastFrame >= 33) {
        s.lastFrame = at;
        const running = graph.isRunning ? graph.isRunning() : true;
        if (running) {
          graph.analyser.getByteTimeDomainData(samples);
          const level = rmsOfBytes(samples);
          s.samples += 1;
          if (level > s.peakRms) s.peakRms = level;
          s.levels.push(level);
          if (s.levels.length > WAVEFORM_BARS) s.levels.shift();
          for (const listener of levelListeners.current)
            listener(s.levels, level);
        }
      }
      s.frameId = s.env.frame(loop);
    };
    s.frameId = s.env.frame(loop);
  }, []);

  const begin = useCallback(
    async (nextMode: "toggle" | "hold") => {
      const { available, botId } = latest.current;
      if (phaseRef.current !== "idle" || !available || !botId) return;
      setError(undefined);
      setFailure(undefined);
      const env = resolveEnv(latest.current.env);
      if (!env.getUserMedia || !env.createRecorder) {
        setError(
          "Recording is unavailable here. Use a supported browser over HTTPS.",
        );
        return;
      }
      const modeNow = latest.current.micMode ?? "dictation";
      const maxBytes =
        modeNow === "audio" &&
        typeof latest.current.maxAudioBytes === "number" &&
        Number.isFinite(latest.current.maxAudioBytes) &&
        latest.current.maxAudioBytes > 0
          ? Math.min(MAX_CLIP_BYTES, latest.current.maxAudioBytes)
          : MAX_CLIP_BYTES;
      const s: Session = {
        aborted: false,
        stopRequested: false,
        chunks: [],
        bytes: 0,
        maxBytes,
        tooLarge: false,
        contentType: "audio/webm",
        extension: ".webm",
        startedAt: env.now(),
        peakRms: 0,
        samples: 0,
        levels: [],
        lastFrame: 0,
        env,
        tornDown: false,
      };
      session.current = s;
      setMode(nextMode);
      resetGesture();
      setElapsedMs(0);
      setPhase("permission");
      let stream: MediaStream;
      try {
        stream = await env.getUserMedia(DICTATION_AUDIO_CONSTRAINTS);
      } catch (failure) {
        if (s.aborted || session.current !== s) return;
        session.current = undefined;
        setPhase("idle");
        setError(
          failure instanceof DOMException &&
            (failure.name === "NotAllowedError" ||
              failure.name === "SecurityError")
            ? "Microphone permission was denied. Allow the microphone for this site (or in the app's settings), then try again."
            : "Could not open the microphone. Check that it is connected and try again.",
        );
        return;
      }
      if (s.aborted || session.current !== s) {
        stopTracks(stream);
        return;
      }
      s.stream = stream;
      const negotiated = negotiateVoiceRecordingFormat(
        env.isTypeSupported,
        modeNow === "audio"
          ? latest.current.acceptedAudioMediaTypes
          : undefined,
      );
      let recorder: RecorderLike;
      try {
        recorder = env.createRecorder(stream, negotiated.recorderMimeType);
      } catch {
        session.current = undefined;
        teardown(s);
        setPhase("idle");
        setError("Recording failed. Try again.");
        return;
      }
      s.recorder = recorder;
      const normalized = normalizeRecordedAudioMime(
        recorder.mimeType || negotiated.recorderMimeType,
      );
      s.contentType = normalized.contentType;
      s.extension = normalized.extension;
      recorder.ondataavailable = (event) => {
        const data = event.data;
        if (!data || data.size === 0) return;
        s.bytes += data.size;
        if (s.bytes > s.maxBytes) {
          s.tooLarge = true;
          if (recorder.state === "recording") recorder.stop();
          return;
        }
        s.chunks.push(data);
      };
      recorder.onerror = () => {
        if (s.aborted) return;
        s.aborted = true;
        if (session.current === s) session.current = undefined;
        teardown(s);
        resetGesture();
        setPhase("idle");
        setError("Recording failed. Try again.");
      };
      recorder.onstop = () => {
        void finish(s);
      };
      try {
        recorder.start(250);
      } catch {
        session.current = undefined;
        teardown(s);
        setPhase("idle");
        setError("Recording failed. Try again.");
        return;
      }
      s.startedAt = env.now();
      const graph = env.createAudioGraph(stream);
      if (graph) {
        s.graph = graph;
        startLevels(s);
      }
      setAnalyserActive(graph !== undefined);
      s.tick = setInterval(() => {
        setElapsedMs(env.now() - s.startedAt);
      }, 250);
      s.limit = setTimeout(() => {
        if (session.current === s) stop();
      }, MAX_RECORDING_SECONDS * 1000);
      setPhase("recording");
      if (s.stopRequested) stop();
    },
    [finish, resetGesture, setPhase, startLevels, stop, teardown],
  );

  const retry = useCallback(() => {
    const kept = failure;
    if (!kept || phaseRef.current !== "idle") return;
    if (!latest.current.available) {
      setFailure(undefined);
      latest.current.onUnavailableShortcut?.();
      return;
    }
    if ((latest.current.micMode ?? "dictation") === "audio") {
      void deliverAudio(kept);
      return;
    }
    void transcribe(kept, resolveEnv(latest.current.env));
  }, [deliverAudio, failure, transcribe]);

  const dismissFailure = useCallback(() => setFailure(undefined), []);
  const clearError = useCallback(() => setError(undefined), []);

  // ── Pointer gestures on the mic ──────────────────────────────────────────────
  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0 || !latest.current.available) return;
      if (phaseRef.current !== "idle") {
        // A fresh tap to stop/cancel must never be swallowed by the prior release's suppression window.
        suppressClickUntil.current = 0;
        return;
      }
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // A synthetic pointer has nothing to capture.
      }
      const env = resolveEnv(latest.current.env);
      const touch = event.pointerType === "touch";
      let rtl = false;
      try {
        rtl =
          typeof getComputedStyle === "function"
            ? getComputedStyle(event.currentTarget).direction === "rtl"
            : document.dir === "rtl";
      } catch {
        rtl = false;
      }
      const p: Press = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        at: env.now(),
        touch,
        rtl,
        started: false,
      };
      press.current = p;
      if (touch) {
        p.timer = setTimeout(() => {
          if (press.current !== p) return;
          p.started = true;
          void begin("hold");
        }, TOUCH_START_DELAY_MS);
      } else {
        p.started = true;
        void begin("hold");
      }
    },
    [begin],
  );

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      const p = press.current;
      if (!p || p.pointerId !== event.pointerId) return;
      const dx = event.clientX - p.x;
      const dy = event.clientY - p.y;
      if (!p.started) {
        if (Math.hypot(dx, dy) > TOUCH_SLOP_PX) {
          clearTimeout(p.timer);
          press.current = undefined;
          suppressClickUntil.current = Date.now() + 600;
        }
        return;
      }
      const slide = slideGesture(dx, dy, p.rtl);
      if (slide.lock && !lockedRef.current) {
        lockedRef.current = true;
        setLocked(true);
        setMode("toggle");
        resolveEnv(latest.current.env).vibrate(15);
      }
      const armed = !lockedRef.current && slide.cancelArmed;
      if (armed !== cancelArmedRef.current) {
        cancelArmedRef.current = armed;
        setCancelArmed(armed);
      }
    },
    [],
  );

  const onPointerUp = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      const p = press.current;
      if (!p || p.pointerId !== event.pointerId) return;
      press.current = undefined;
      clearTimeout(p.timer);
      suppressClickUntil.current = Date.now() + 600;
      if (!p.started) {
        // A quick tap on a touch screen: hands-free recording.
        void begin("toggle");
        return;
      }
      const action = releaseAction({
        heldMs: resolveEnv(latest.current.env).now() - p.at,
        cancelArmed: cancelArmedRef.current,
        locked: lockedRef.current,
        recording: phaseRef.current === "recording",
      });
      if (action === "cancel") {
        cancel();
        return;
      }
      cancelArmedRef.current = false;
      setCancelArmed(false);
      if (action === "stop") stop();
      else setMode("toggle");
    },
    [begin, cancel, stop],
  );

  const onPointerCancel = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      const p = press.current;
      if (!p || p.pointerId !== event.pointerId) return;
      press.current = undefined;
      clearTimeout(p.timer);
      suppressClickUntil.current = Date.now() + 600;
      // The system took the pointer (a gesture, a call): keep what is recording, hands-free.
      if (p.started) {
        cancelArmedRef.current = false;
        setCancelArmed(false);
        setMode("toggle");
      }
    },
    [],
  );

  const onClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      if (Date.now() < suppressClickUntil.current) {
        suppressClickUntil.current = 0;
        event.preventDefault();
        return;
      }
      // Keyboard activation (Enter/Space) or a click without pointer events.
      if (phaseRef.current === "idle") void begin("toggle");
      else if (phaseRef.current === "recording") stop();
      else if (phaseRef.current === "permission") cancel();
    },
    [begin, cancel, stop],
  );

  // ── Keyboard: the synced shortcut toggles, Escape cancels ──────────────────
  // A composer without the shortcut (no voice for this view, or it is turned off) never
  // takes it from one that has it.
  const hasShortcut = options.shortcut !== "";
  useEffect(() => {
    const me = Symbol("dictation");
    if (hasShortcut) shortcutOwners.push(me);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape" && phaseRef.current !== "idle") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
        return;
      }
      if (shortcutOwners.at(-1) !== me) return;
      if (
        phaseRef.current === "idle" &&
        typeof document !== "undefined" &&
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null
      )
        return;
      if (!matchesShortcut(event, latest.current.shortcut)) return;
      event.preventDefault();
      if (!latest.current.available) {
        latest.current.onUnavailableShortcut?.();
        return;
      }
      if (phaseRef.current === "idle") void begin("toggle");
      else if (phaseRef.current === "recording") stop();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      const at = shortcutOwners.indexOf(me);
      if (at !== -1) shortcutOwners.splice(at, 1);
    };
  }, [begin, cancel, stop, hasShortcut]);

  // ── A hidden or closing page finalizes dictation (or frees the mic for native audio) ──
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (
        document.visibilityState === "hidden" &&
        phaseRef.current === "recording" &&
        (latest.current.micMode ?? "dictation") === "dictation"
      )
        stop();
    };
    const onPageHide = () => {
      if (phaseRef.current !== "recording") return;
      if ((latest.current.micMode ?? "dictation") === "audio") cancel();
      else stop();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [cancel, stop]);

  // Switching bots without unmounting drops any in-flight recording or failed clip
  // so a Retry never sends one bot's audio to another.
  const activeBotRef = useRef(options.botId);
  useEffect(() => {
    if (activeBotRef.current === options.botId) return;
    activeBotRef.current = options.botId;
    cancel();
    setFailure(undefined);
    setError(undefined);
  }, [options.botId, cancel]);

  // Leaving the chat (unmount) frees the microphone and sends nothing.
  useEffect(() => () => cancel(), [cancel]);

  const subscribeLevels = useCallback((listener: LevelListener) => {
    levelListeners.current.add(listener);
    return () => {
      levelListeners.current.delete(listener);
    };
  }, []);

  return {
    phase,
    micMode,
    mode,
    locked,
    cancelArmed,
    elapsedMs,
    analyserActive,
    error,
    failure,
    begin,
    stop,
    cancel,
    retry,
    dismissFailure,
    clearError,
    subscribeLevels,
    micHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onClick,
    },
  };
}

export type Dictation = ReturnType<typeof useDictation>;

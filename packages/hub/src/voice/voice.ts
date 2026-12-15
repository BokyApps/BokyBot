/**
 * Voice (H-32): speech-to-text for voice notes and text-to-speech for replies.
 *
 * Two halves behind two small interfaces, following the provider layer's rules
 * (H-04): everything from a server is untrusted, sizes are capped, the key goes
 * only over https (or http to loopback), redirects are refused, and failures are
 * values, never throws.
 *
 * - STT "uses the provider or local Whisper": `OpenAiTranscriber` posts to an
 *   OpenAI-compatible `/audio/transcriptions` endpoint (works where the
 *   provider implements it; elsewhere the API answers 404 and the error says
 *   so), while `LocalWhisperTranscriber` shells out to a Whisper CLI on the Hub
 *   host. Either satisfies `Transcriber`.
 * - TTS is the optional half: `OpenAiSpeaker` posts to `/audio/speech` and
 *   returns the bytes for the client to play.
 *
 * Key resolution is the caller's job (H-16 reads `secretRef` from the vault),
 * and client capture, upload endpoints and playback belong to the apps (U-21)
 * with the Hub endpoints in I-01. Until then these are library calls with tests.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { hubChildEnv } from "../child-env.ts";
import { isLoopbackHost } from "../config.ts";

export const DEFAULT_WHISPER_MODEL = "whisper-1";
export const DEFAULT_SPEECH_MODEL = "tts-1";
/** The Whisper API's own upload limit; local runs keep the same cap. */
export const DEFAULT_MAX_AUDIO_BYTES = 25 * 1024 * 1024;
/** Longest reply the TTS half accepts in one call. */
export const DEFAULT_MAX_SPEECH_CHARS = 4096;
/** Longest a transcription or synthesis request may take. */
export const DEFAULT_VOICE_TIMEOUT_MS = 120_000;
export const DEFAULT_WHISPER_COMMAND = "whisper";

export interface TranscribeInput {
  /** Raw audio bytes (webm, mp3, wav, …): the server sniffs the format. */
  audio: Uint8Array;
  /** Sent as the multipart filename; the extension hints the container. */
  filename?: string | undefined;
  /** ISO-639-1 hint (`en`); absent means auto-detect. */
  language?: string | undefined;
  /** Aborts the request. */
  signal?: AbortSignal | undefined;
}

export type TranscribeResult =
  | { ok: true; text: string }
  | { ok: false; error: VoiceError };

export interface SpeakInput {
  /** The reply to vocalise. */
  text: string;
  /** Aborts the request. */
  signal?: AbortSignal | undefined;
}

export type SpeakResult =
  | { ok: true; audio: Uint8Array; contentType: string }
  | { ok: false; error: VoiceError };

export interface VoiceError {
  /** Machine-readable: safe to show and to switch on. */
  code: VoiceErrorCode;
  /** Human-readable: names the rule, never values (it may quote server text). */
  message: string;
}

export type VoiceErrorCode =
  | "too_large"
  | "bad_audio"
  | "unsupported"
  | "bad_key"
  | "http_error"
  | "unreachable"
  | "timeout"
  | "bad_response"
  | "unavailable";

export interface Transcriber {
  transcribe(input: TranscribeInput): Promise<TranscribeResult>;
}

export interface Speaker {
  speak(input: SpeakInput): Promise<SpeakResult>;
}

/** The slice of `fetch` voice calls use. Injected so tests never touch the network. */
export type VoiceFetch = (url: string, init: RequestInit) => Promise<Response>;

const defaultFetch: VoiceFetch = (url, init) => fetch(url, init);

/** A provider error code safe to show: an identifier, never free text. */
const ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const LANGUAGE_RE = /^[a-z]{2}(-[A-Za-z]{2,4})?$/;

export interface ProviderVoiceOptions {
  /** The API root, e.g. `https://api.openai.com/v1`; the audio path is appended. */
  baseUrl: string;
  /** Sent as a bearer token. */
  apiKey: string;
  /** Model name the endpoint transcribes or speaks with. */
  model?: string | undefined;
  /** Longest audio accepted, in bytes. */
  maxAudioBytes?: number | undefined;
  /** Longest a request may take, in ms. */
  timeoutMs?: number | undefined;
  fetch?: VoiceFetch | undefined;
}

/** Invalid adapter configuration. A setup bug, so it throws. */
export class VoiceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceConfigError";
  }
}

interface CheckedOptions {
  url: string;
  apiKey: string;
  model: string;
  maxAudioBytes: number;
  timeoutMs: number;
  fetch: VoiceFetch;
}

function checkBaseUrl(baseUrl: string): string {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new VoiceConfigError("baseUrl: not a URL");
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw new VoiceConfigError("baseUrl: must be http or https");
  }
  if (base.username !== "" || base.password !== "") {
    throw new VoiceConfigError("baseUrl: must not carry credentials");
  }
  if (base.search !== "" || base.hash !== "") {
    throw new VoiceConfigError("baseUrl: must not have a query or fragment");
  }
  return base.href.replace(/\/+$/, "");
}

function checkKey(base: URL, apiKey: string): void {
  if (apiKey === "") throw new VoiceConfigError("apiKey: required");
  if (base.protocol === "http:" && !isLoopbackHost(base.hostname)) {
    throw new VoiceConfigError(
      "baseUrl: an API key is only sent over https, or http to loopback",
    );
  }
}

function checkCaps(
  maxAudioBytes: number | undefined,
  timeoutMs: number | undefined,
): { maxAudioBytes: number; timeoutMs: number } {
  const max = maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES;
  if (!Number.isInteger(max) || max < 1) {
    throw new VoiceConfigError("maxAudioBytes: must be a positive number");
  }
  const timeout = timeoutMs ?? DEFAULT_VOICE_TIMEOUT_MS;
  if (!(Number.isFinite(timeout) && timeout > 0)) {
    throw new VoiceConfigError("timeoutMs: must be a positive number");
  }
  return { maxAudioBytes: max, timeoutMs: timeout };
}

function checkLanguage(language: string | undefined): VoiceError | undefined {
  if (language !== undefined && !LANGUAGE_RE.test(language)) {
    return {
      code: "bad_audio",
      message: "language: a two-letter code like en",
    };
  }
  return undefined;
}

/** POSTs `body` with a timeout and no redirects. Never throws: failures are results. */
async function postAudio(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchFn: VoiceFetch,
  signal: AbortSignal | undefined,
): Promise<Response | VoiceError> {
  if (signal?.aborted) {
    return { code: "timeout", message: "the request was cancelled" };
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, {
      ...init,
      method: "POST",
      signal: controller.signal,
      // A redirect would carry the key somewhere nobody configured. Fail instead.
      redirect: "error",
    });
  } catch {
    return signal?.aborted
      ? { code: "timeout", message: "the request was cancelled" }
      : { code: "unreachable", message: "the provider could not be reached" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function readCapped(
  body: ReadableStream<Uint8Array> | null,
): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ERROR_BODY_BYTES) return "";
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    merged.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function collectBytes(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Uint8Array | undefined> {
  if (!body) return undefined;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) return undefined;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    merged.set(chunk, at);
    at += chunk.byteLength;
  }
  return merged;
}

/** The provider's error code from a JSON error body, if it is a plain identifier. */
function errorCodeOf(text: string): string | undefined {
  try {
    const payload: unknown = JSON.parse(text);
    if (typeof payload !== "object" || payload === null) return undefined;
    const err = (payload as Record<string, unknown>).error;
    if (typeof err !== "object" || err === null) return undefined;
    for (const candidate of [
      (err as Record<string, unknown>).code,
      (err as Record<string, unknown>).type,
    ]) {
      if (typeof candidate === "string" && ERROR_CODE.test(candidate)) {
        return candidate;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function httpError(response: Response): Promise<VoiceError> {
  const code = await readCapped(response.body).then(errorCodeOf);
  if (response.status === 401 || response.status === 403) {
    return {
      code: "bad_key",
      message: `the provider refused the key (HTTP ${response.status})`,
    };
  }
  if (response.status === 404) {
    return {
      code: "unsupported",
      message: `the provider has no audio endpoint (HTTP 404${code ? ` ${code}` : ""})`,
    };
  }
  return {
    code: "http_error",
    message: `the provider answered HTTP ${response.status}${code ? ` (${code})` : ""}`,
  };
}

// ── Provider transcription ──────────────────────────────────────────────────────

export interface TranscriberOptions extends ProviderVoiceOptions {
  /** Default {@link DEFAULT_WHISPER_MODEL}. */
  model?: string | undefined;
}

/**
 * Transcribes through an OpenAI-compatible `/audio/transcriptions` endpoint.
 * The audio goes as multipart form data; the text comes back as JSON. Where the
 * provider has no audio endpoint (a 404), the error says `unsupported` so the
 * caller can fall back to local Whisper.
 */
export class OpenAiTranscriber implements Transcriber {
  readonly #url: string;
  readonly #apiKey: string;
  readonly #model: string;
  readonly #checked: CheckedOptions;

  constructor(options: TranscriberOptions) {
    const root = checkBaseUrl(options.baseUrl);
    checkKey(new URL(root), options.apiKey);
    const caps = checkCaps(options.maxAudioBytes, options.timeoutMs);
    this.#url = `${root}/audio/transcriptions`;
    this.#apiKey = options.apiKey;
    this.#model = options.model ?? DEFAULT_WHISPER_MODEL;
    if (this.#model === "")
      throw new VoiceConfigError("model: must not be empty");
    this.#checked = {
      url: this.#url,
      apiKey: this.#apiKey,
      model: this.#model,
      ...caps,
      fetch: options.fetch ?? defaultFetch,
    };
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    if (input.audio.length === 0) {
      return {
        ok: false,
        error: { code: "bad_audio", message: "audio: empty" },
      };
    }
    if (input.audio.length > this.#checked.maxAudioBytes) {
      return {
        ok: false,
        error: { code: "too_large", message: "audio: over the size limit" },
      };
    }
    const langError = checkLanguage(input.language);
    if (langError) return { ok: false, error: langError };

    const form = new FormData();
    // Copied into a fresh buffer: BlobPart wants an ArrayBuffer view, not a
    // view that could sit on shared memory.
    const bytes = Uint8Array.from(input.audio);
    form.set(
      "file",
      new Blob([bytes.buffer], {
        type: "application/octet-stream",
      }),
      input.filename && input.filename !== "" ? input.filename : "audio.webm",
    );
    form.set("model", this.#checked.model);
    if (input.language) form.set("language", input.language);

    const sent = await postAudio(
      this.#checked.url,
      {
        headers: { authorization: `Bearer ${this.#checked.apiKey}` },
        body: form,
      },
      this.#checked.timeoutMs,
      this.#checked.fetch,
      input.signal,
    );
    if ("code" in sent) return { ok: false, error: sent };
    const response = sent;
    if (!response.ok) {
      return {
        ok: false,
        error: await httpError(response),
      };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(await response.text());
    } catch {
      return {
        ok: false,
        error: { code: "bad_response", message: "the transcript was not JSON" },
      };
    }
    const text =
      typeof payload === "object" && payload !== null
        ? (payload as Record<string, unknown>).text
        : undefined;
    if (typeof text !== "string" || text === "") {
      return {
        ok: false,
        error: { code: "bad_response", message: "the transcript was empty" },
      };
    }
    return { ok: true, text };
  }
}

// ── Local Whisper ───────────────────────────────────────────────────────────────

export interface LocalWhisperOptions {
  /** The Whisper CLI. Default {@link DEFAULT_WHISPER_COMMAND}. */
  command?: string | undefined;
  /** Model the CLI loads. Default {@link DEFAULT_WHISPER_MODEL}. */
  model?: string | undefined;
  /** Longest audio accepted, in bytes. */
  maxAudioBytes?: number | undefined;
  /** Longest a transcription may take, in ms. */
  timeoutMs?: number | undefined;
  /** Runs the CLI; injected so tests never spawn a process. */
  runCli?: WhisperRunner | undefined;
  /** Where audio and transcript files staging happens. Default: the OS temp dir. */
  tempDir?: string | undefined;
}

/**
 * Runs a transcription binary: `whisper <file> --model <model> [--language] ...`.
 * Default command only; point it at your install (openai-whisper's `whisper` or a
 * whisper.cpp wrapper with the same flags).
 */
export type WhisperRunner = (
  command: string,
  args: string[],
  options: { timeoutMs: number },
) => Promise<{ exitCode: number; transcriptFile: string; workDir: string }>;

export class LocalWhisperTranscriber implements Transcriber {
  readonly #command: string;
  readonly #model: string;
  readonly #maxAudioBytes: number;
  readonly #timeoutMs: number;
  readonly #runCli: WhisperRunner;
  readonly #tempDir: string | undefined;

  constructor(options: LocalWhisperOptions = {}) {
    const command = options.command ?? DEFAULT_WHISPER_COMMAND;
    if (command === "")
      throw new VoiceConfigError("command: must not be empty");
    const model = options.model ?? DEFAULT_WHISPER_MODEL;
    if (model === "") throw new VoiceConfigError("model: must not be empty");
    const caps = checkCaps(options.maxAudioBytes, options.timeoutMs);
    this.#command = command;
    this.#model = model;
    this.#maxAudioBytes = caps.maxAudioBytes;
    this.#timeoutMs = caps.timeoutMs;
    this.#runCli = options.runCli ?? runWhisperCli;
    this.#tempDir = options.tempDir;
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    if (input.audio.length === 0) {
      return {
        ok: false,
        error: { code: "bad_audio", message: "audio: empty" },
      };
    }
    if (input.audio.length > this.#maxAudioBytes) {
      return {
        ok: false,
        error: { code: "too_large", message: "audio: over the size limit" },
      };
    }
    const langError = checkLanguage(input.language);
    if (langError) return { ok: false, error: langError };
    if (input.signal?.aborted) {
      return {
        ok: false,
        error: { code: "timeout", message: "the request was cancelled" },
      };
    }

    let staged: {
      audioFile: string;
      workDir: string;
      cleanup: () => Promise<void>;
    };
    try {
      staged = await stageAudio(input.audio, this.#tempDir, input.filename);
    } catch {
      return {
        ok: false,
        error: { code: "unavailable", message: "audio could not be staged" },
      };
    }
    try {
      const args = [
        staged.audioFile,
        "--model",
        this.#model,
        "--output_format",
        "txt",
        "--output_dir",
        staged.workDir,
        "--verbose",
        "False",
        ...(input.language ? ["--language", input.language] : []),
      ];
      let ran: { exitCode: number; transcriptFile: string; workDir: string };
      try {
        ran = await this.#runCli(this.#command, args, {
          timeoutMs: this.#timeoutMs,
        });
      } catch {
        return {
          ok: false,
          error: {
            code: "unavailable",
            message: "the transcriber could not run",
          },
        };
      }
      if (input.signal?.aborted) {
        return {
          ok: false,
          error: { code: "timeout", message: "the request was cancelled" },
        };
      }
      if (ran.exitCode !== 0) {
        return {
          ok: false,
          error: {
            code: "bad_audio",
            message: "the audio could not be transcribed",
          },
        };
      }
      let text: string;
      try {
        text = (await readFile(ran.transcriptFile, "utf8")).trim();
      } catch {
        return {
          ok: false,
          error: {
            code: "bad_response",
            message: "the transcript was unreadable",
          },
        };
      }
      if (text === "") {
        return {
          ok: false,
          error: { code: "bad_response", message: "the transcript was empty" },
        };
      }
      return { ok: true, text };
    } finally {
      await staged.cleanup();
    }
  }
}

const SAFE_AUDIO_EXT = /\.(webm|ogg|mp3|wav|m4a|mp4|aac)$/i;

async function stageAudio(
  audio: Uint8Array,
  tempDir: string | undefined,
  filename?: string | undefined,
): Promise<{
  audioFile: string;
  workDir: string;
  cleanup: () => Promise<void>;
}> {
  const workDir = await mkdtemp(join(tempDir ?? tmpdir(), "boky-voice-"));
  const extMatch = filename ? SAFE_AUDIO_EXT.exec(filename) : null;
  const ext = extMatch ? extMatch[1]?.toLowerCase() : "webm";
  const audioFile = join(workDir, `audio.${ext}`);
  await writeFile(audioFile, audio);
  return {
    audioFile,
    workDir,
    cleanup: async () => {
      await rm(workDir, { recursive: true, force: true });
    },
  };
}

async function runWhisperCli(
  command: string,
  args: string[],
  options: { timeoutMs: number },
): Promise<{ exitCode: number; transcriptFile: string; workDir: string }> {
  const audioFile = args[0] as string;
  const dir = dirname(audioFile);
  const stem = basename(audioFile).replace(/\.[^.]*$/, "");
  return new Promise((resolve, reject) => {
    // Never the Hub's own environment: a speech model needs none of its secrets (SEC-23).
    const env = hubChildEnv(process.env);
    execFile(command, args, { timeout: options.timeoutMs, env }, (err) => {
      if (err && (err as { code?: unknown }).code === "ENOENT") {
        reject(new Error("not installed"));
        return;
      }
      const code = (err as { code?: unknown } | null)?.code;
      resolve({
        exitCode: typeof code === "number" ? code : err ? 1 : 0,
        transcriptFile: join(dir, `${stem}.txt`),
        workDir: dir,
      });
    });
  });
}

// ── Provider speech ─────────────────────────────────────────────────────────────

export interface SpeakerOptions extends ProviderVoiceOptions {
  /** Default {@link DEFAULT_SPEECH_MODEL}. */
  model?: string | undefined;
  /** Voice name the provider offers. Absent: the provider default. */
  voice?: string | undefined;
  /** Longest reply accepted, in characters. */
  maxChars?: number | undefined;
  /** Longest audio accepted back, in bytes. */
  maxAudioBytes?: number | undefined;
}

/**
 * Synthesises through an OpenAI-compatible `/audio/speech` endpoint. Returns
 * the bytes and their content type for the client to play.
 */
export class OpenAiSpeaker implements Speaker {
  readonly #url: string;
  readonly #apiKey: string;
  readonly #model: string;
  readonly #voice: string | undefined;
  readonly #maxChars: number;
  readonly #checked: CheckedOptions;

  constructor(options: SpeakerOptions) {
    const root = checkBaseUrl(options.baseUrl);
    checkKey(new URL(root), options.apiKey);
    const caps = checkCaps(options.maxAudioBytes, options.timeoutMs);
    const maxChars = options.maxChars ?? DEFAULT_MAX_SPEECH_CHARS;
    if (!Number.isInteger(maxChars) || maxChars < 1) {
      throw new VoiceConfigError("maxChars: must be a positive number");
    }
    const model = options.model ?? DEFAULT_SPEECH_MODEL;
    if (model === "") throw new VoiceConfigError("model: must not be empty");
    this.#url = `${root}/audio/speech`;
    this.#apiKey = options.apiKey;
    this.#model = model;
    this.#voice = options.voice;
    this.#maxChars = maxChars;
    this.#checked = {
      url: this.#url,
      apiKey: this.#apiKey,
      model,
      ...caps,
      fetch: options.fetch ?? defaultFetch,
    };
  }

  async speak(input: SpeakInput): Promise<SpeakResult> {
    const text = input.text.trim();
    if (text === "") {
      return {
        ok: false,
        error: { code: "bad_audio", message: "text: empty" },
      };
    }
    if ([...text].length > this.#maxChars) {
      return {
        ok: false,
        error: { code: "too_large", message: "text: over the size limit" },
      };
    }
    const sent = await postAudio(
      this.#checked.url,
      {
        headers: {
          authorization: `Bearer ${this.#checked.apiKey}`,
          "content-type": "application/json",
          accept: "audio/mpeg, audio/wav, audio/*",
        },
        body: JSON.stringify({
          model: this.#checked.model,
          input: text,
          ...(this.#voice ? { voice: this.#voice } : {}),
        }),
      },
      this.#checked.timeoutMs,
      this.#checked.fetch,
      input.signal,
    );
    if ("code" in sent) return { ok: false, error: sent };
    const response = sent;
    if (!response.ok) {
      return {
        ok: false,
        error: await httpError(response),
      };
    }
    const contentType = response.headers.get("content-type") ?? "";
    const [mediaType] = contentType.split(";");
    if (!mediaType?.startsWith("audio/")) {
      void response.body?.cancel().catch(() => {});
      return {
        ok: false,
        error: { code: "bad_response", message: "the reply was not audio" },
      };
    }
    const audio = await collectBytes(
      response.body,
      this.#checked.maxAudioBytes,
    );
    if (!audio || audio.length === 0) {
      return {
        ok: false,
        error: { code: "bad_response", message: "the audio was empty" },
      };
    }
    return { ok: true, audio, contentType: mediaType };
  }
}

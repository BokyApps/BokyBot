// H-32: Speech-to-text (OpenAI-compatible or local Whisper CLI) and text-to-speech.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { hubChildEnv } from "../child-env.ts";
import {
  defaultFetch,
  readCappedBytes,
  safeErrorId,
  UTF8_DECODER,
  validateBaseUrl,
} from "../providers/wire.ts";

export const DEFAULT_WHISPER_MODEL = "whisper-1";
export const DEFAULT_SPEECH_MODEL = "tts-1";
export const DEFAULT_MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_SPEECH_CHARS = 4096;
export const DEFAULT_VOICE_TIMEOUT_MS = 120_000;
export const DEFAULT_WHISPER_COMMAND = "whisper";

export interface TranscribeInput {
  audio: Uint8Array;
  filename?: string | undefined;
  language?: string | undefined;
  signal?: AbortSignal | undefined;
}
export type TranscribeResult =
  | { ok: true; text: string }
  | { ok: false; error: VoiceError };
export interface SpeakInput {
  text: string;
  signal?: AbortSignal | undefined;
}
export type SpeakResult =
  | { ok: true; audio: Uint8Array; contentType: string }
  | { ok: false; error: VoiceError };
export interface VoiceError {
  code: VoiceErrorCode;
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
export type VoiceFetch = (url: string, init: RequestInit) => Promise<Response>;
export interface ProviderVoiceOptions {
  baseUrl: string;
  apiKey: string;
  model?: string | undefined;
  maxAudioBytes?: number | undefined;
  timeoutMs?: number | undefined;
  fetch?: VoiceFetch | undefined;
}
export interface TranscriberOptions extends ProviderVoiceOptions {
  model?: string | undefined;
}
export interface SpeakerOptions extends ProviderVoiceOptions {
  model?: string | undefined;
  voice?: string | undefined;
  maxChars?: number | undefined;
  maxAudioBytes?: number | undefined;
}
export interface LocalWhisperOptions {
  command?: string | undefined;
  model?: string | undefined;
  maxAudioBytes?: number | undefined;
  timeoutMs?: number | undefined;
  runCli?: WhisperRunner | undefined;
  tempDir?: string | undefined;
}
export type WhisperRunner = (
  command: string,
  args: string[],
  options: { timeoutMs: number },
) => Promise<{ exitCode: number; transcriptFile: string; workDir: string }>;

export class VoiceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceConfigError";
  }
}

interface EndpointConfig {
  url: string;
  apiKey: string;
  model: string;
  maxAudioBytes: number;
  timeoutMs: number;
  fetch: VoiceFetch;
}

const MAX_ERROR_BODY_BYTES = 16 * 1024;
const LANGUAGE_RE = /^[a-z]{2}(-[A-Za-z]{2,4})?$/;
const SAFE_AUDIO_EXT = /\.(webm|ogg|mp3|wav|m4a|mp4|aac)$/i;
const err = (code: VoiceErrorCode, message: string): VoiceError => ({
  code,
  message,
});
const fail = (
  code: VoiceErrorCode,
  message: string,
): { ok: false; error: VoiceError } => ({
  ok: false,
  error: err(code, message),
});

function checkCaps(
  maxAudioBytes: number | undefined,
  timeoutMs: number | undefined,
) {
  const max = maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES;
  if (!Number.isInteger(max) || max < 1)
    throw new VoiceConfigError("maxAudioBytes: must be a positive number");
  const timeout = timeoutMs ?? DEFAULT_VOICE_TIMEOUT_MS;
  if (!(Number.isFinite(timeout) && timeout > 0))
    throw new VoiceConfigError("timeoutMs: must be a positive number");
  return { maxAudioBytes: max, timeoutMs: timeout };
}

function parseEndpointConfig(
  options: ProviderVoiceOptions,
  defaultModel: string,
  pathSuffix: string,
): EndpointConfig {
  if (options.apiKey === "") throw new VoiceConfigError("apiKey: required");
  const base = validateBaseUrl(options.baseUrl, {
    allowHttp: true,
    hasKey: true,
    ConfigError: VoiceConfigError,
  });
  const model = options.model ?? defaultModel;
  if (model === "") throw new VoiceConfigError("model: must not be empty");
  return {
    url: `${base.href.replace(/\/+$/, "")}${pathSuffix}`,
    apiKey: options.apiKey,
    model,
    ...checkCaps(options.maxAudioBytes, options.timeoutMs),
    fetch: options.fetch ?? defaultFetch,
  };
}

function validateAudioInput(
  input: TranscribeInput,
  maxAudioBytes: number,
): VoiceError | undefined {
  if (input.audio.length === 0) return err("bad_audio", "audio: empty");
  if (input.audio.length > maxAudioBytes)
    return err("too_large", "audio: over the size limit");
  if (input.language !== undefined && !LANGUAGE_RE.test(input.language))
    return err("bad_audio", "language: a two-letter code like en");
  return undefined;
}

function exceedsCodePoints(text: string, max: number): boolean {
  let count = 0;
  for (const _ of text) if (++count > max) return true;
  return false;
}

async function httpError(response: Response): Promise<VoiceError> {
  let code: string | undefined;
  try {
    const payload = JSON.parse(
      UTF8_DECODER.decode(
        await readCappedBytes(response.body, MAX_ERROR_BODY_BYTES),
      ),
    ) as {
      error?: { code?: unknown; type?: unknown } | null;
    } | null;
    if (typeof payload?.error === "object" && payload.error !== null)
      code = safeErrorId(payload.error.code, payload.error.type);
  } catch {
    /* ignore */
  }
  if (response.status === 401 || response.status === 403)
    return err(
      "bad_key",
      `the provider refused the key (HTTP ${response.status})`,
    );
  if (response.status === 404)
    return err(
      "unsupported",
      `the provider has no audio endpoint (HTTP 404${code ? ` ${code}` : ""})`,
    );
  return err(
    "http_error",
    `the provider answered HTTP ${response.status}${code ? ` (${code})` : ""}`,
  );
}

async function postVoice(
  cfg: EndpointConfig,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<Response | VoiceError> {
  if (signal?.aborted) return err("timeout", "the request was cancelled");
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const response = await cfg.fetch(cfg.url, {
      ...init,
      method: "POST",
      headers: { authorization: `Bearer ${cfg.apiKey}`, ...init.headers },
      signal: controller.signal,
      redirect: "error",
    });
    return response.ok ? response : await httpError(response);
  } catch {
    return signal?.aborted
      ? err("timeout", "the request was cancelled")
      : err("unreachable", "the provider could not be reached");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export class OpenAiTranscriber implements Transcriber {
  readonly #cfg: EndpointConfig;
  constructor(options: TranscriberOptions) {
    this.#cfg = parseEndpointConfig(
      options,
      DEFAULT_WHISPER_MODEL,
      "/audio/transcriptions",
    );
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    const invalid = validateAudioInput(input, this.#cfg.maxAudioBytes);
    if (invalid) return { ok: false, error: invalid };
    const form = new FormData();
    form.set(
      "file",
      new Blob([Uint8Array.from(input.audio).buffer], {
        type: "application/octet-stream",
      }),
      input.filename || "audio.webm",
    );
    form.set("model", this.#cfg.model);
    if (input.language) form.set("language", input.language);
    const res = await postVoice(this.#cfg, { body: form }, input.signal);
    if ("code" in res) return { ok: false, error: res };
    let payload: unknown;
    try {
      payload = JSON.parse(await res.text());
    } catch {
      return fail("bad_response", "the transcript was not JSON");
    }
    const text =
      typeof payload === "object" && payload !== null
        ? (payload as Record<string, unknown>).text
        : undefined;
    return typeof text === "string" && text !== ""
      ? { ok: true, text }
      : fail("bad_response", "the transcript was empty");
  }
}

export class LocalWhisperTranscriber implements Transcriber {
  readonly #command: string;
  readonly #model: string;
  readonly #maxAudioBytes: number;
  readonly #timeoutMs: number;
  readonly #runCli: WhisperRunner;
  readonly #tempDir: string | undefined;

  constructor(options: LocalWhisperOptions = {}) {
    this.#command = options.command ?? DEFAULT_WHISPER_COMMAND;
    if (this.#command === "")
      throw new VoiceConfigError("command: must not be empty");
    this.#model = options.model ?? DEFAULT_WHISPER_MODEL;
    if (this.#model === "")
      throw new VoiceConfigError("model: must not be empty");
    const caps = checkCaps(options.maxAudioBytes, options.timeoutMs);
    this.#maxAudioBytes = caps.maxAudioBytes;
    this.#timeoutMs = caps.timeoutMs;
    this.#runCli = options.runCli ?? runWhisperCli;
    this.#tempDir = options.tempDir;
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    const invalid = validateAudioInput(input, this.#maxAudioBytes);
    if (invalid) return { ok: false, error: invalid };
    if (input.signal?.aborted)
      return fail("timeout", "the request was cancelled");
    let workDir: string;
    let audioFile: string;
    try {
      workDir = await mkdtemp(join(this.#tempDir ?? tmpdir(), "boky-voice-"));
      const ext =
        (input.filename &&
          SAFE_AUDIO_EXT.exec(input.filename)?.[1]?.toLowerCase()) ||
        "webm";
      audioFile = join(workDir, `audio.${ext}`);
      await writeFile(audioFile, input.audio);
    } catch {
      return fail("unavailable", "audio could not be staged");
    }
    try {
      let ran: { exitCode: number; transcriptFile: string; workDir: string };
      try {
        ran = await this.#runCli(
          this.#command,
          [
            audioFile,
            "--model",
            this.#model,
            "--output_format",
            "txt",
            "--output_dir",
            workDir,
            "--verbose",
            "False",
            ...(input.language ? ["--language", input.language] : []),
          ],
          { timeoutMs: this.#timeoutMs },
        );
      } catch {
        return fail("unavailable", "the transcriber could not run");
      }
      if (input.signal?.aborted)
        return fail("timeout", "the request was cancelled");
      if (ran.exitCode !== 0)
        return fail("bad_audio", "the audio could not be transcribed");
      try {
        const text = (await readFile(ran.transcriptFile, "utf8")).trim();
        return text === ""
          ? fail("bad_response", "the transcript was empty")
          : { ok: true, text };
      } catch {
        return fail("bad_response", "the transcript was unreadable");
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
}

function runWhisperCli(
  command: string,
  args: string[],
  options: { timeoutMs: number },
): Promise<{ exitCode: number; transcriptFile: string; workDir: string }> {
  const audioFile = args[0] as string;
  const dir = dirname(audioFile);
  const stem = basename(audioFile).replace(/\.[^.]*$/, "");
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: options.timeoutMs, env: hubChildEnv(process.env) },
      (e) => {
        const code = (e as { code?: unknown } | null)?.code;
        if (e && code === "ENOENT") return reject(new Error("not installed"));
        resolve({
          exitCode: typeof code === "number" ? code : e ? 1 : 0,
          transcriptFile: join(dir, `${stem}.txt`),
          workDir: dir,
        });
      },
    );
  });
}

export class OpenAiSpeaker implements Speaker {
  readonly #cfg: EndpointConfig;
  readonly #voice: string | undefined;
  readonly #maxChars: number;

  constructor(options: SpeakerOptions) {
    this.#cfg = parseEndpointConfig(
      options,
      DEFAULT_SPEECH_MODEL,
      "/audio/speech",
    );
    const maxChars = options.maxChars ?? DEFAULT_MAX_SPEECH_CHARS;
    if (!Number.isInteger(maxChars) || maxChars < 1)
      throw new VoiceConfigError("maxChars: must be a positive number");
    this.#voice = options.voice;
    this.#maxChars = maxChars;
  }

  async speak(input: SpeakInput): Promise<SpeakResult> {
    const text = input.text.trim();
    if (text === "") return fail("bad_audio", "text: empty");
    if (exceedsCodePoints(text, this.#maxChars))
      return fail("too_large", "text: over the size limit");
    const res = await postVoice(
      this.#cfg,
      {
        headers: {
          "content-type": "application/json",
          accept: "audio/mpeg, audio/wav, audio/*",
        },
        body: JSON.stringify({
          model: this.#cfg.model,
          input: text,
          ...(this.#voice && { voice: this.#voice }),
        }),
      },
      input.signal,
    );
    if ("code" in res) return { ok: false, error: res };
    const [mediaType] = (res.headers.get("content-type") ?? "").split(";");
    if (!mediaType?.startsWith("audio/")) {
      void res.body?.cancel().catch(() => {});
      return fail("bad_response", "the reply was not audio");
    }
    try {
      const audio = await readCappedBytes(res.body, this.#cfg.maxAudioBytes);
      return audio.length === 0
        ? fail("bad_response", "the audio was empty")
        : { ok: true, audio, contentType: mediaType };
    } catch {
      return fail("bad_response", "the audio was empty");
    }
  }
}

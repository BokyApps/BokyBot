/**
 * Native audio input validation, format mapping, and dynamic capability detection
 * across API providers and harness runtimes (no static model lists).
 */
import { isGoogleGeminiHost, type Provider } from "@bokybot/protocol";
import type { mockLlm } from "@bokybot/protocol/testing";

export type LlmAudio = mockLlm.LlmAudio;

export const AUDIO_MEDIA_TYPES: readonly string[] = [
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/webm",
  "audio/mp4",
  "audio/aac",
];

export const ALL_AUDIO_MEDIA_TYPES: ReadonlySet<string> = new Set(
  AUDIO_MEDIA_TYPES,
);

/**
 * OpenAI `/v1/chat/completions` `input_audio` accepts only WAV and MP3 (not Ogg/WebM/M4A).
 * OpenAI Responses API, OpenRouter, Gemini API, Codex CLI, and Antigravity ACP accept all
 * standard container formats in `ALL_AUDIO_MEDIA_TYPES`.
 */
export const OPENAI_CHAT_AUDIO_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "audio/wav",
  "audio/mpeg",
]);

const AUDIO_FORMAT_BY_MIME: Readonly<Record<string, string>> = {
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "audio/webm": "webm",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
};

/** Default max raw audio bytes per inline clip sent directly to an HTTP API native-audio model. */
export const DEFAULT_MAX_NATIVE_AUDIO_BYTES = 10 * 1024 * 1024;
/** Max raw audio bytes per inline clip over stdio JSON-RPC runtimes (~6.67 MiB base64, under 8 MiB line cap). */
export const STDIO_MAX_NATIVE_AUDIO_BYTES = 5 * 1024 * 1024;
/** Default max audio clips retained across conversation history. */
export const DEFAULT_MAX_AUDIO = 4;

export interface AudioLimits {
  maxAudioBytes: number;
  maxAudio: number;
}

export const DEFAULT_AUDIO_LIMITS: Readonly<AudioLimits> = {
  maxAudioBytes: DEFAULT_MAX_NATIVE_AUDIO_BYTES,
  maxAudio: DEFAULT_MAX_AUDIO,
};

export interface AudioInputCapability {
  readonly supported: boolean;
  readonly mediaTypes: ReadonlySet<string>;
  readonly maxBytes: number;
}

export const NO_AUDIO_INPUT: Readonly<AudioInputCapability> = Object.freeze({
  supported: false,
  mediaTypes: new Set<string>(),
  maxBytes: 0,
});

export const FULL_AUDIO_INPUT: Readonly<AudioInputCapability> = Object.freeze({
  supported: true,
  mediaTypes: ALL_AUDIO_MEDIA_TYPES,
  maxBytes: DEFAULT_MAX_NATIVE_AUDIO_BYTES,
});

/** Native audio capability for stdio JSON-RPC runtimes (Antigravity, Codex, ACP) with 5 MiB raw clip cap. */
export const STDIO_AUDIO_INPUT: Readonly<AudioInputCapability> = Object.freeze({
  supported: true,
  mediaTypes: ALL_AUDIO_MEDIA_TYPES,
  maxBytes: STDIO_MAX_NATIVE_AUDIO_BYTES,
});

export const OPENAI_CHAT_AUDIO_INPUT: Readonly<AudioInputCapability> =
  Object.freeze({
    supported: true,
    mediaTypes: OPENAI_CHAT_AUDIO_MEDIA_TYPES,
    maxBytes: DEFAULT_MAX_NATIVE_AUDIO_BYTES,
  });

/** Returns true iff `cap` accepts an audio clip of this MIME type and byte size. */
export function supportsAudioClip(
  cap: AudioInputCapability | undefined,
  mediaType: string,
  sizeBytes: number,
): boolean {
  if (!cap?.supported) return false;
  if (sizeBytes <= 0 || sizeBytes > cap.maxBytes) return false;
  return cap.mediaTypes.has(mediaType);
}

/** Maps a canonical audio MIME type to the OpenAI/OpenRouter `input_audio.format` token. */
export function audioInputFormat(mediaType: string): string | undefined {
  return AUDIO_FORMAT_BY_MIME[mediaType];
}

function validateAudio(
  clip: LlmAudio,
  limits: AudioLimits,
): string | undefined {
  if (!ALL_AUDIO_MEDIA_TYPES.has(clip.mediaType))
    return "an audio clip has an unsupported media type";
  if (clip.data.length === 0) return "an audio clip is empty";
  if (clip.data.length > limits.maxAudioBytes)
    return "an audio clip is over the size limit";
  return undefined;
}

export function checkRequestAudio(
  messages: readonly mockLlm.LlmMessage[],
  limits: AudioLimits = DEFAULT_AUDIO_LIMITS,
): string | undefined {
  let count = 0;
  for (const message of messages) {
    if (message.role !== "user" || !message.audio?.length) continue;
    count += message.audio.length;
    if (count > limits.maxAudio)
      return "the request has more audio clips than allowed";
    for (const clip of message.audio) {
      const err = validateAudio(clip, limits);
      if (err) return err;
    }
  }
  return undefined;
}

export function checkAudio(
  audio: readonly LlmAudio[] | undefined,
  limits: AudioLimits = DEFAULT_AUDIO_LIMITS,
): string | undefined {
  if (!audio || audio.length === 0) return undefined;
  if (audio.length > limits.maxAudio)
    return "the request has more audio clips than allowed";
  for (const clip of audio) {
    const err = validateAudio(clip, limits);
    if (err) return err;
  }
  return undefined;
}

export function base64Audio(clip: LlmAudio): string {
  return Buffer.from(
    clip.data.buffer,
    clip.data.byteOffset,
    clip.data.byteLength,
  ).toString("base64");
}

export function audioDataUrl(clip: LlmAudio): string {
  return `data:${clip.mediaType};base64,${base64Audio(clip)}`;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function cleanModalities(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw.slice(0, 16)) {
    if (typeof item !== "string") continue;
    const norm = item.trim().toLowerCase();
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Extracts per-model `input_modalities` from live OpenRouter `/api/v1/models` (or any
 * OpenAI-compatible `/models` response publishing `architecture.input_modalities` or
 * `input_modalities`).
 */
export function openRouterInputModalities(
  data: unknown,
): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  if (!Array.isArray(data)) return out;
  for (const m of data) {
    if (!isRecord(m) || typeof m.id !== "string") continue;
    const arch = isRecord(m.architecture) ? m.architecture : undefined;
    const modalities =
      cleanModalities(arch?.input_modalities) ??
      cleanModalities(m.input_modalities);
    if (modalities) out.set(m.id, modalities);
  }
  return out;
}

/**
 * Extracts per-model `input_modalities` from ChatGPT/Codex `/models?client_version=...`.
 */
export function codexInputModalities(
  models: unknown,
): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  if (!Array.isArray(models)) return out;
  for (const m of models) {
    if (!isRecord(m) || typeof m.slug !== "string") continue;
    const modalities =
      cleanModalities(m.input_modalities) ?? cleanModalities(m.inputModalities);
    if (modalities) out.set(m.slug, modalities);
  }
  return out;
}

const GEMINI_FAMILY_RE = /^(?:models\/)?gemini-/i;
const OPENAI_CHAT_AUDIO_FAMILY_RE =
  /^(?:openai\/)?(?:gpt-audio\b|.*-audio-preview\b)/i;
const OPENROUTER_HOST_RE = /(^|\.)openrouter\.ai$/i;

function providerHost(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function isOpenRouterEndpoint(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const u = new URL(baseUrl);
    return (
      OPENROUTER_HOST_RE.test(u.hostname) ||
      u.pathname.toLowerCase().includes("/openrouter")
    );
  } catch {
    return false;
  }
}

/**
 * Resolves native audio input capability for an API provider + model using live model
 * metadata first, with safe protocol/family rules only for endpoints that do not publish
 * `input_modalities` (Google Gemini OpenAI-compat and OpenAI `/chat/completions` audio models).
 * Anthropic Messages API and unknown providers fail closed to `NO_AUDIO_INPUT` (Whisper fallback).
 */
export function resolveProviderAudioCapability(
  provider: Pick<Provider, "kind" | "auth" | "baseUrl">,
  model: string,
  liveModalities?: ReadonlyMap<string, readonly string[]>,
): AudioInputCapability {
  // Empirically verified: Anthropic Messages API has no audio content block.
  if (provider.kind === "anthropic") return NO_AUDIO_INPUT;
  if (provider.kind !== "openai-compatible") return NO_AUDIO_INPUT;

  const host = providerHost(provider.baseUrl);
  const modalities = liveModalities?.get(model);
  if (modalities) {
    if (!modalities.includes("audio")) return NO_AUDIO_INPUT;
    // OpenAI direct `/chat/completions` restricts `input_audio.format` to wav/mp3.
    if (
      provider.auth !== "oauth" &&
      host === "api.openai.com" &&
      !isOpenRouterEndpoint(provider.baseUrl)
    ) {
      return OPENAI_CHAT_AUDIO_INPUT;
    }
    return FULL_AUDIO_INPUT;
  }

  // Google Gemini OpenAI-compatible endpoint supports native audio on Gemini multimodal models
  // (Gemma open-weights models on the same host are text/vision only).
  if (host && isGoogleGeminiHost(host)) {
    return GEMINI_FAMILY_RE.test(model) ? FULL_AUDIO_INPUT : NO_AUDIO_INPUT;
  }

  // OpenAI direct `/chat/completions` supports wav/mp3 only on audio-capable Chat Completions models.
  if (provider.auth !== "oauth" && host === "api.openai.com") {
    return OPENAI_CHAT_AUDIO_FAMILY_RE.test(model)
      ? OPENAI_CHAT_AUDIO_INPUT
      : NO_AUDIO_INPUT;
  }

  // Fail closed when live metadata is unavailable so text/vision-only models fall back to Whisper.
  return NO_AUDIO_INPUT;
}

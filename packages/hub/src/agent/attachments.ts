/** OB-47: render uploaded attachments for models (images/audio natively or via STT fallback, small text fenced, others named). */
import type { AttachmentId, Bot, UserId } from "@bokybot/protocol";
import { type Attachment, MAX_ATTACHMENTS } from "@bokybot/protocol";
import {
  type AttachmentStore,
  UPLOAD_TEXT_MAX_BYTES,
  uploadKind,
  validateVoiceAudioBytes,
} from "../attachments/store.ts";
import { MAX_TRANSCRIBE_BYTES } from "../capabilities/transcribe-limits.ts";
import {
  ALL_AUDIO_MEDIA_TYPES,
  type AudioInputCapability,
  DEFAULT_MAX_NATIVE_AUDIO_BYTES,
  NO_AUDIO_INPUT,
  supportsAudioClip,
} from "../providers/audio.ts";
import { cleanUntrusted, fenceUntrusted } from "./untrusted.ts";

export type AudioFallbackReason =
  | "no_stt"
  | "stt_failed"
  | "too_large_for_stt"
  | "unavailable"
  | "already_transcribed";

export interface LoadedAttachment {
  meta: Attachment;
  kind: "image" | "audio" | "text" | "file";
  bytes?: Uint8Array;
  text?: string;
  transcript?: string;
  audioFallback?: AudioFallbackReason;
  unreadableReason?: string;
  temporarilyUnavailable?: boolean;
}

export type AudioTranscribeOutcome =
  | { ok: true; text: string }
  | { ok: false; reason: "no_stt" | "too_large" | "failed" };

export type AudioFallbackTranscriber = (input: {
  userId: UserId;
  attachmentId: AttachmentId;
  mediaType: string;
  bytes: Uint8Array;
  signal?: AbortSignal | undefined;
}) => Promise<AudioTranscribeOutcome>;

export interface AudioAttachmentRouting {
  /** Native audio input capability of the target brain/model for this turn. */
  capability: AudioInputCapability;
  /** Optional STT fallback transcriber invoked ONLY when `capability` cannot take the clip natively. */
  transcribe?: AudioFallbackTranscriber | undefined;
  /** Optional cached transcript lookup (avoids re-calling STT across history replays). */
  cachedTranscript?:
    | ((userId: UserId, attachmentId: AttachmentId) => string | undefined)
    | undefined;
  /** Server-side check whether this exact attachment's transcript was already inlined into gateway message text. */
  isInlinedTranscript?:
    | ((userId: UserId, attachmentId: AttachmentId) => boolean)
    | undefined;
  /** Legacy test helper: mark all clips in this call as already transcribed. */
  alreadyTranscribed?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

const IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
export const AUDIO_ATTACHMENT_TYPES: ReadonlySet<string> =
  ALL_AUDIO_MEDIA_TYPES;
const LABEL_WS_RE = /[\r\n\t]+/g;
const MAX_AUDIO_LOAD_BYTES = Math.max(
  DEFAULT_MAX_NATIVE_AUDIO_BYTES,
  MAX_TRANSCRIBE_BYTES,
);

function labelName(attachment: Attachment): string {
  const raw = attachment.name ?? attachment.id.slice(0, 12);
  const clean = cleanUntrusted(raw)
    .replaceAll('"', "'")
    .replace(LABEL_WS_RE, " ");
  let out = "";
  for (const ch of clean) {
    if (out.length + ch.length > 128) break;
    out += ch;
  }
  return out;
}

/** Bounded LRU cache for fallback audio transcripts and server-side inlined-gateway flags keyed by `(userId, attachmentId)`. */
export function createAudioTranscriptCache(maxEntries = 256) {
  const map = new Map<string, { text: string; inlined: boolean }>();
  const keyOf = (userId: UserId, attachmentId: AttachmentId) =>
    `${userId}:${attachmentId}`;
  return {
    get(userId: UserId, attachmentId: AttachmentId): string | undefined {
      const k = keyOf(userId, attachmentId);
      const val = map.get(k);
      if (val !== undefined) {
        map.delete(k);
        map.set(k, val);
      }
      return val?.text;
    },
    isInlined(userId: UserId, attachmentId: AttachmentId): boolean {
      return map.get(keyOf(userId, attachmentId))?.inlined === true;
    },
    set(
      userId: UserId,
      attachmentId: AttachmentId,
      text: string,
      opts?: { inlined?: boolean },
    ): void {
      if (!text) return;
      const k = keyOf(userId, attachmentId);
      const prev = map.get(k);
      if (prev) map.delete(k);
      else if (map.size >= maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(k, {
        text,
        inlined: opts?.inlined === true || prev?.inlined === true,
      });
    },
  };
}

export type AudioTranscriptCache = ReturnType<
  typeof createAudioTranscriptCache
>;

/** Shared factory for per-attempt `AudioAttachmentRouting` (used by both API and harness runs). */
export function createAudioAttachmentRouting(params: {
  bot: Bot;
  capability: AudioInputCapability;
  transcribeAudio?:
    | ((
        bot: Bot,
        input: Parameters<AudioFallbackTranscriber>[0],
      ) => Promise<AudioTranscribeOutcome>)
    | undefined;
  cachedAudioTranscript?:
    | ((userId: UserId, attachmentId: AttachmentId) => string | undefined)
    | undefined;
  isInlinedAudioTranscript?:
    | ((userId: UserId, attachmentId: AttachmentId) => boolean)
    | undefined;
  localCache?: AudioTranscriptCache | undefined;
  signal?: AbortSignal | undefined;
}): AudioAttachmentRouting {
  const localCache = params.localCache ?? createAudioTranscriptCache(32);
  return {
    capability: params.capability,
    ...(params.transcribeAudio
      ? {
          transcribe: async (input) => {
            const res = await params.transcribeAudio?.(params.bot, input);
            if (!res) return { ok: false, reason: "no_stt" };
            if (res.ok)
              localCache.set(input.userId, input.attachmentId, res.text);
            return res;
          },
        }
      : {}),
    cachedTranscript: (u, id) =>
      params.cachedAudioTranscript?.(u, id) ?? localCache.get(u, id),
    ...(params.isInlinedAudioTranscript
      ? { isInlinedTranscript: params.isInlinedAudioTranscript }
      : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  };
}

export interface LoadAttachmentsOptions {
  /**
   * Optional predicate controlling whether raw audio bytes are read from disk for an attachment.
   * Defaults to loading audio up to `MAX_AUDIO_LOAD_BYTES`.
   */
  shouldLoadAudio?: (meta: Attachment) => boolean;
}

export async function loadAttachments(
  store:
    | (Pick<AttachmentStore, "read"> &
        Partial<Pick<AttachmentStore, "readForModel">>)
    | undefined,
  userId: UserId,
  attachments: readonly Attachment[] | undefined,
  options?: LoadAttachmentsOptions,
): Promise<LoadedAttachment[]> {
  const out: LoadedAttachment[] = [];
  for (const meta of (attachments ?? []).slice(0, MAX_ATTACHMENTS)) {
    if (IMAGE_TYPES.has(meta.mediaType)) {
      const read = store
        ? store.readForModel
          ? await store.readForModel(userId, meta.id)
          : await store.read(userId, meta.id)
        : null;
      if (read && "rejected" in read && read.rejected) {
        out.push({ meta, kind: "image", unreadableReason: read.reason });
      } else if (read && "busy" in read && read.busy) {
        out.push({ meta, kind: "image", temporarilyUnavailable: true });
      } else {
        out.push({
          meta,
          kind: "image",
          ...(read?.bytes ? { bytes: read.bytes } : {}),
        });
      }
      continue;
    }
    if (AUDIO_ATTACHMENT_TYPES.has(meta.mediaType)) {
      const allowed = options?.shouldLoadAudio
        ? options.shouldLoadAudio(meta)
        : meta.size <= MAX_AUDIO_LOAD_BYTES;
      const read =
        store && allowed && meta.size <= MAX_AUDIO_LOAD_BYTES
          ? await store.read(userId, meta.id)
          : null;
      out.push({
        meta,
        kind: "audio",
        ...(read?.bytes ? { bytes: read.bytes } : {}),
      });
      continue;
    }
    const maybeText =
      meta.mediaType === "application/octet-stream" &&
      meta.size <= UPLOAD_TEXT_MAX_BYTES;
    const read = store && maybeText ? await store.read(userId, meta.id) : null;
    if (maybeText && read) {
      const kind = uploadKind(read.bytes);
      if (kind === "text/plain" || kind === "application/json") {
        try {
          out.push({
            meta,
            kind: "text",
            text: new TextDecoder("utf-8", { fatal: true }).decode(read.bytes),
          });
          continue;
        } catch {
          // Invalid UTF-8 falls back to plain named file.
        }
      }
    }
    out.push({ meta, kind: "file" });
  }
  return out;
}

/**
 * Resolves loaded audio attachments against the target brain's native audio capability:
 * - Native-capable brain & verified magic bytes & supported MIME/size: keeps raw bytes (zero Whisper).
 * - Non-audio brain or unsupported format/size: drops raw bytes and falls back to Whisper/STT
 *   (or cached transcript / server-verified inlined gateway transcript / explicit unavailability note).
 */
export async function resolveAudioAttachments(
  loaded: LoadedAttachment[],
  userId: UserId,
  routing: AudioAttachmentRouting | undefined,
  options: {
    full: boolean;
    hold?: (text: string) => string;
  },
): Promise<void> {
  const cap = routing?.capability ?? NO_AUDIO_INPUT;
  for (const one of loaded) {
    if (one.kind !== "audio") continue;
    if (
      one.bytes &&
      supportsAudioClip(cap, one.meta.mediaType, one.bytes.byteLength) &&
      validateVoiceAudioBytes(one.meta.mediaType, one.bytes) !== undefined
    ) {
      // Native audio passthrough: verified audio bytes kept untouched; skip Whisper completely.
      continue;
    }
    const rawBytes = one.bytes;
    delete one.bytes;
    if (
      routing?.alreadyTranscribed ||
      routing?.isInlinedTranscript?.(userId, one.meta.id)
    ) {
      one.audioFallback = "already_transcribed";
      continue;
    }
    const cached = routing?.cachedTranscript?.(userId, one.meta.id);
    if (cached) {
      one.transcript = options.hold ? options.hold(cached) : cached;
      continue;
    }
    if (!options.full) {
      // History replay without a cached transcript: never re-run STT retroactively.
      continue;
    }
    if (!routing?.transcribe) {
      one.audioFallback = "no_stt";
      continue;
    }
    if (!rawBytes || rawBytes.byteLength === 0) {
      one.audioFallback =
        !rawBytes && one.meta.size > MAX_TRANSCRIBE_BYTES
          ? "too_large_for_stt"
          : "unavailable";
      continue;
    }
    if (rawBytes.byteLength > MAX_TRANSCRIBE_BYTES) {
      one.audioFallback = "too_large_for_stt";
      continue;
    }
    const res = await routing.transcribe({
      userId,
      attachmentId: one.meta.id,
      mediaType: one.meta.mediaType,
      bytes: rawBytes,
      signal: routing.signal,
    });
    if (res.ok) {
      one.transcript = options.hold ? options.hold(res.text) : res.text;
    } else if (res.reason === "no_stt") {
      one.audioFallback = "no_stt";
    } else if (res.reason === "too_large") {
      one.audioFallback = "too_large_for_stt";
    } else {
      one.audioFallback = "stt_failed";
    }
  }
}

export function attachmentSection(
  loaded: readonly LoadedAttachment[],
  options: { full: boolean },
): string {
  const lines: string[] = [];
  for (const one of loaded) {
    const name = labelName(one.meta);
    if (one.kind === "image") {
      if (one.unreadableReason) {
        lines.push(
          options.full
            ? `[An attached image "${name}" could not be decoded because the file appears malformed or corrupted. Let the user know so they can re-save or re-send it as PNG.]`
            : `Attached image "${name}" (could not be decoded; file appears malformed or corrupted).`,
        );
      } else if (one.temporarilyUnavailable) {
        lines.push(
          options.full
            ? `[An attached image "${name}" is temporarily unavailable while image processing is busy. Let the user know they can retry shortly.]`
            : `Attached image "${name}" (temporarily unavailable).`,
        );
      } else {
        lines.push(
          options.full
            ? `Attached image "${name}":`
            : `Attached image "${name}".`,
        );
      }
      continue;
    }
    if (one.kind === "audio") {
      if (one.transcript !== undefined) {
        lines.push(
          `Attached audio "${name}" (transcribed via speech-to-text):`,
          fenceUntrusted("file", cleanUntrusted(one.transcript)),
        );
      } else if (one.audioFallback === "already_transcribed") {
        lines.push(
          `Attached audio "${name}" (voice transcript included above).`,
        );
      } else if (one.audioFallback === "no_stt") {
        lines.push(
          `Attached audio "${name}" (${one.meta.mediaType}, ${one.meta.size} bytes): this brain does not support native audio input, and no Speech-to-text fallback is configured in Settings → Brains → Capabilities.`,
        );
      } else if (one.audioFallback === "too_large_for_stt") {
        lines.push(
          `Attached audio "${name}" (${one.meta.mediaType}, ${one.meta.size} bytes): this brain does not support native audio input, and this clip is too large for Speech-to-text fallback.`,
        );
      } else if (one.audioFallback === "unavailable") {
        lines.push(
          `Attached audio "${name}" (${one.meta.mediaType}, ${one.meta.size} bytes): unavailable (missing or empty audio file).`,
        );
      } else if (one.audioFallback === "stt_failed") {
        lines.push(
          `Attached audio "${name}" (${one.meta.mediaType}, ${one.meta.size} bytes): this brain does not support native audio input, and Speech-to-text transcription failed.`,
        );
      } else if (one.bytes) {
        lines.push(
          options.full
            ? `Attached audio "${name}":`
            : `Attached audio "${name}".`,
        );
      } else {
        lines.push(
          options.full
            ? `Attached audio "${name}" (${one.meta.mediaType}, ${one.meta.size} bytes): unavailable.`
            : `Attached audio "${name}" (audio clip; handled when it was sent).`,
        );
      }
      continue;
    }
    if (one.kind === "text") {
      if (options.full) {
        lines.push(
          `Attached file "${name}":`,
          fenceUntrusted("file", cleanUntrusted(one.text ?? "")),
        );
      } else {
        lines.push(
          `Attached file "${name}" (a text file; its contents were shown when it was sent).`,
        );
      }
      continue;
    }
    lines.push(
      `Attached file "${name}" (${one.meta.mediaType}, ${one.meta.size} bytes): this bot can't open this kind of file yet.`,
    );
  }
  return lines.join("\n");
}

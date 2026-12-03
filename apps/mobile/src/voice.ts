/**
 * Voice notes for the mobile app (U-21, H-32).
 *
 * The Hub's `voice` library does STT/TTS; the client side of it — recording, uploading the
 * clip and playing a reply back — is this task's, and the Hub upload/playback endpoints are
 * owed to H-32's wiring. What is defined here is the part that must not be fudged: a clip is
 * checked against a media-type allowlist and a size cap before it goes anywhere (INV-23).
 *
 */
import type { AudioClip, NativeBridge } from "./bridge.ts";

/** Formats the platform recorders produce. An allowlist, not "anything starts with audio/". */
export const VOICE_MIME_TYPES = [
  "audio/ogg",
  "audio/webm",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
  "audio/aac",
] as const;

/** A voice note is a short message, not a recording of an album. */
export const MAX_VOICE_BYTES = 512 * 1024;

export type VoiceCheck =
  | { ok: true }
  | { ok: false; reason: "type" | "empty" | "too_large" };

export function checkVoiceClip(clip: {
  mimeType: string;
  bytes: Uint8Array;
}): VoiceCheck {
  if (
    !(VOICE_MIME_TYPES as readonly string[]).includes(
      clip.mimeType.split(";")[0] ?? "",
    )
  )
    return { ok: false, reason: "type" };
  if (clip.bytes.byteLength === 0) return { ok: false, reason: "empty" };
  if (clip.bytes.byteLength > MAX_VOICE_BYTES)
    return { ok: false, reason: "too_large" };
  return { ok: true };
}

export class VoiceError extends Error {
  constructor(reason: Extract<VoiceCheck, { ok: false }>["reason"]) {
    super(`the voice note was refused (${reason})`);
    this.name = "VoiceError";
  }
}

/** Records a clip through the platform and refuses anything the Hub would not accept. */
export async function recordVoiceNote(
  bridge: NativeBridge,
): Promise<AudioClip> {
  const clip = await bridge.recordAudio();
  const check = checkVoiceClip(clip);
  if (!check.ok) throw new VoiceError(check.reason);
  return clip;
}

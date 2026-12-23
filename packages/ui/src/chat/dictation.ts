/**
 * Voice dictation (Phase 1): the pure decisions behind the composer's inline mic, kept out of
 * React so each rule is tested on its own — where a transcript goes in the draft, which key
 * combination is the shortcut, what a press-and-hold gesture means on release, and whether a
 * finished clip is worth sending.
 */

/** The longest recording: five minutes, then it stops and transcribes by itself. */
export const MAX_RECORDING_SECONDS = 300;
/** The timer turns amber for the last 30 seconds. */
export const WARN_RECORDING_SECONDS = MAX_RECORDING_SECONDS - 30;
/** A press shorter than this is a tap: it toggles hands-free recording. */
export const TAP_MAX_MS = 300;
/** A touch waits this long before recording, so a brushing finger never starts one. */
export const TOUCH_START_DELAY_MS = 150;
/** A touch that moves this far before recording starts was not meant for the mic. */
export const TOUCH_SLOP_PX = 10;
/** Sliding left this far while holding arms "release to cancel". */
export const CANCEL_SLIDE_PX = 64;
/** Sliding up this far while holding locks hands-free recording. */
export const LOCK_SLIDE_PX = 56;
/** Speech-optimized Opus/AAC bitrate: five minutes is about 1 MiB. */
export const DICTATION_BITRATE = 28_000;
/** A clip shorter than this is a slip of the finger, not dictation. */
export const MIN_CLIP_MS = 400;
/** Peak RMS (0..1) below which a whole clip counts as silence. */
export const SILENCE_PEAK_RMS = 0.004;
/** Analyser frames needed before the silence rule may judge a clip. */
export const MIN_LEVEL_SAMPLES = 5;
/** Bars in the live waveform. */
export const WAVEFORM_BARS = 28;
/** The client's own cap on a clip, matching the Hub's transcribe route (6 MiB). */
export const MAX_CLIP_BYTES = 6 * 1024 * 1024;
/** How long the browser waits for a transcript (the Hub allows its provider 90 s). */
export const TRANSCRIBE_TIMEOUT_MS = 95_000;

/** The constraints a dictation asks the microphone for. */
export const DICTATION_AUDIO_CONSTRAINTS: MediaStreamConstraints = {
  audio: {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  },
};

export const NO_SPEECH_MESSAGE = "No speech detected — check your microphone";

/** `0:14`, `4:59`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export interface DictationInsert {
  /** The new draft. */
  text: string;
  /** Where the caret goes: right after the inserted words. */
  cursor: number;
}

/**
 * Puts a transcript at the caret (or over the selection) with sensible spacing: a space
 * before it unless the draft already has whitespace there, and one after it unless the next
 * character is whitespace or closing punctuation. Null when the result would not fit.
 */
export function insertDictation(
  draft: string,
  selectionStart: number | null | undefined,
  selectionEnd: number | null | undefined,
  transcript: string,
  max: number,
): DictationInsert | null {
  const words = transcript.replace(/\s+/g, " ").trim();
  const clamp = (n: number | null | undefined, fallback: number) =>
    typeof n === "number" && Number.isFinite(n)
      ? Math.min(Math.max(0, Math.floor(n)), draft.length)
      : fallback;
  const start = clamp(selectionStart, draft.length);
  const end = Math.max(start, clamp(selectionEnd, start));
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  if (words === "") return { text: draft, cursor: start };
  const lead = before !== "" && !/\s$/.test(before) ? " " : "";
  const trail = after !== "" && !/^[\s.,!?;:)\]}"'…]/.test(after) ? " " : "";
  const inserted = `${lead}${words}${trail}`;
  const text = `${before}${inserted}${after}`;
  if (text.length > max) return null;
  return { text, cursor: before.length + lead.length + words.length };
}

export interface ParsedShortcut {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  /** `KeyboardEvent.code` of the key: `Space`, `KeyD`, `Digit1`, `F5`. */
  code: string;
}

/** `Ctrl+Shift+Space` → its parts; null for an empty (off) or malformed shortcut. */
export function parseShortcut(
  shortcut: string | undefined,
): ParsedShortcut | null {
  if (!shortcut) return null;
  const parts = shortcut.split("+");
  const key = parts.pop();
  if (!key || parts.length === 0) return null;
  const mods = new Set(parts);
  if (mods.size !== parts.length) return null;
  for (const mod of mods)
    if (!["Ctrl", "Alt", "Shift", "Meta"].includes(mod)) return null;
  let code: string;
  if (key === "Space") code = "Space";
  else if (/^[A-Z]$/.test(key)) code = `Key${key}`;
  else if (/^[0-9]$/.test(key)) code = `Digit${key}`;
  else if (/^F(?:[1-9]|1[0-2])$/.test(key)) code = key;
  else return null;
  return {
    ctrl: mods.has("Ctrl"),
    alt: mods.has("Alt"),
    shift: mods.has("Shift"),
    meta: mods.has("Meta"),
    code,
  };
}

type KeyLike = Pick<
  KeyboardEvent,
  "ctrlKey" | "altKey" | "shiftKey" | "metaKey" | "code" | "key" | "repeat"
>;

/** Whether a key event is the configured shortcut (never a held key's auto-repeat). */
export function matchesShortcut(
  event: KeyLike,
  shortcut: string | undefined,
): boolean {
  const parsed = parseShortcut(shortcut);
  if (!parsed || event.repeat) return false;
  const code =
    event.code ||
    (event.key === " "
      ? "Space"
      : /^[a-z]$/i.test(event.key)
        ? `Key${event.key.toUpperCase()}`
        : "");
  return (
    code === parsed.code &&
    event.ctrlKey === parsed.ctrl &&
    event.altKey === parsed.alt &&
    event.shiftKey === parsed.shift &&
    event.metaKey === parsed.meta
  );
}

/**
 * The shortcut a key event spells, for the settings field that records one: null while only
 * modifiers are down, for a key that cannot be a shortcut, or without any modifier.
 */
export function shortcutFromEvent(event: KeyLike): string | null {
  let key: string | undefined;
  if (event.code === "Space") key = "Space";
  else if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
  else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
  else if (/^F(?:[1-9]|1[0-2])$/.test(event.code)) key = event.code;
  if (!key) return null;
  const mods = [
    event.ctrlKey ? "Ctrl" : "",
    event.altKey ? "Alt" : "",
    event.shiftKey ? "Shift" : "",
    event.metaKey ? "Meta" : "",
  ].filter(Boolean);
  if (mods.length === 0) return null;
  return [...mods, key].join("+");
}

export interface SlideState {
  /** Released now, the recording is thrown away. */
  cancelArmed: boolean;
  /** The finger went far enough up to lock hands-free recording. */
  lock: boolean;
}

/** What a hold's slide means: sliding away from the mic arms cancel, up locks hands-free. */
export function slideGesture(dx: number, dy: number, rtl = false): SlideState {
  const cancelArmed = rtl ? dx >= CANCEL_SLIDE_PX : dx <= -CANCEL_SLIDE_PX;
  return { cancelArmed, lock: dy <= -LOCK_SLIDE_PX };
}

export type ReleaseAction = "handsfree" | "stop" | "cancel";

/**
 * What letting go of the mic does. A tap, a locked hold, or a release while the microphone
 * permission prompt was still up all keep recording hands-free; a hold slid left cancels;
 * any other hold stops and transcribes.
 */
export function releaseAction(input: {
  heldMs: number;
  cancelArmed: boolean;
  locked: boolean;
  recording: boolean;
}): ReleaseAction {
  if (input.locked) return "handsfree";
  if (input.cancelArmed) return "cancel";
  if (input.heldMs < TAP_MAX_MS || !input.recording) return "handsfree";
  return "stop";
}

export type ClipVerdict = "ok" | "too_short" | "silent" | "empty";

/** Whether a finished clip is worth sending to the Hub. */
export function clipVerdict(input: {
  durationMs: number;
  bytes: number;
  peakRms: number;
  levelSamples: number;
}): ClipVerdict {
  if (input.bytes <= 0) return "empty";
  if (input.durationMs < MIN_CLIP_MS) return "too_short";
  if (
    input.levelSamples >= MIN_LEVEL_SAMPLES &&
    input.peakRms < SILENCE_PEAK_RMS
  )
    return "silent";
  return "ok";
}

/** RMS level (0..1) of one analyser frame of unsigned 8-bit samples. */
export function rmsOfBytes(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = ((samples[i] ?? 128) - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

/** A level (0..1 RMS) as a bar height (0.08..1), scaled so ordinary speech fills the strip. */
export function barScale(level: number): number {
  const scaled = Math.min(1, Math.sqrt(Math.max(0, level)) * 2.2);
  return Math.max(0.08, scaled);
}

/** Builds a clean, collision-friendly filename for a recorded voice note. */
export function voiceNoteFilename(
  extension: string,
  nowMs: number = Date.now(),
): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const ext = extension.startsWith(".") ? extension : `.${extension}`;
  return `voice-note-${stamp}${ext}`;
}

/** The sentence a failed transcription shows beside Retry. */
export function transcribeFailureMessage(
  status: number | undefined,
  code: string | undefined,
): string {
  if (status === undefined)
    return "Couldn't reach the Hub to transcribe. Your recording is kept.";
  if (code === "timeout" || status === 504)
    return "Transcription took too long. Your recording is kept.";
  if (code === "rate_limited" || status === 429)
    return "The speech service is busy (rate limited). Your recording is kept.";
  if (status === 413)
    return "This recording is too large to transcribe. Try a shorter one.";
  if (status === 503)
    return "Speech-to-text isn't configured for this bot anymore.";
  if (code === "xai_api_key_required")
    return "Speech-to-text needs an xAI API key. Your recording is kept.";
  return "Couldn't transcribe your recording. It's kept, so you can retry.";
}

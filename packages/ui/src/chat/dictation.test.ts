import { describe, expect, test } from "bun:test";
import {
  barScale,
  CANCEL_SLIDE_PX,
  clipVerdict,
  DICTATION_AUDIO_CONSTRAINTS,
  DICTATION_BITRATE,
  formatElapsed,
  insertDictation,
  LOCK_SLIDE_PX,
  MAX_CLIP_BYTES,
  MAX_RECORDING_SECONDS,
  matchesShortcut,
  parseShortcut,
  releaseAction,
  rmsOfBytes,
  shortcutFromEvent,
  slideGesture,
  TAP_MAX_MS,
  transcribeFailureMessage,
  voiceNoteFilename,
  WAVEFORM_BARS,
} from "./dictation.ts";

const key = (
  over: Partial<{
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    metaKey: boolean;
    code: string;
    key: string;
    repeat: boolean;
  }>,
) => ({
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  code: "",
  key: "",
  repeat: false,
  ...over,
});

describe("voice dictation: capture settings", () => {
  test("mono speech at 28 kbit/s for up to five minutes, under the Hub's 6 MiB cap", () => {
    expect(DICTATION_AUDIO_CONSTRAINTS).toEqual({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    expect(DICTATION_BITRATE).toBe(28_000);
    expect(MAX_RECORDING_SECONDS).toBe(300);
    // 300 s at 28 kbit/s is ~1 MiB: well inside the cap, with room for container overhead.
    expect((MAX_RECORDING_SECONDS * DICTATION_BITRATE) / 8).toBeLessThan(
      MAX_CLIP_BYTES / 4,
    );
    expect(MAX_CLIP_BYTES).toBe(6 * 1024 * 1024);
    expect(WAVEFORM_BARS).toBeGreaterThanOrEqual(24);
    expect(WAVEFORM_BARS).toBeLessThanOrEqual(32);
  });

  test("the timer reads m:ss with tabular digits in mind", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(14_900)).toBe("0:14");
    expect(formatElapsed(65_000)).toBe("1:05");
    expect(formatElapsed(300_000)).toBe("5:00");
    expect(formatElapsed(-5)).toBe("0:00");
  });
});

describe("voice dictation: inserting at the cursor", () => {
  test("into an empty draft", () => {
    expect(insertDictation("", 0, 0, "  hello   world ", 100)).toEqual({
      text: "hello world",
      cursor: 11,
    });
  });

  test("appends with one space after text, and none after existing whitespace", () => {
    expect(insertDictation("Hi", 2, 2, "there", 100)).toEqual({
      text: "Hi there",
      cursor: 8,
    });
    expect(insertDictation("Hi ", 3, 3, "there", 100)).toEqual({
      text: "Hi there",
      cursor: 8,
    });
  });

  test("in the middle, spaces both sides but not before punctuation", () => {
    expect(
      insertDictation("Ask about tomorrow", 9, 9, "the plan", 100),
    ).toEqual({ text: "Ask about the plan tomorrow", cursor: 18 });
    expect(insertDictation("Hello.", 5, 5, "there", 100)).toEqual({
      text: "Hello there.",
      cursor: 11,
    });
  });

  test("replaces a selection", () => {
    expect(insertDictation("Say FOO now", 4, 7, "bar", 100)).toEqual({
      text: "Say bar now",
      cursor: 7,
    });
  });

  test("an unknown cursor appends at the end; out-of-range positions clamp", () => {
    expect(insertDictation("One", undefined, undefined, "two", 100)?.text).toBe(
      "One two",
    );
    expect(insertDictation("One", 99, 120, "two", 100)?.text).toBe("One two");
    expect(insertDictation("One", -4, -1, "two", 100)?.text).toBe("two One");
  });

  test("refuses what would not fit, and leaves the draft alone for an empty transcript", () => {
    expect(insertDictation("12345", 5, 5, "678", 8)).toBeNull();
    expect(insertDictation("12345", 5, 5, "67", 8)).toEqual({
      text: "12345 67",
      cursor: 8,
    });
    expect(insertDictation("keep", 2, 2, "   ", 100)).toEqual({
      text: "keep",
      cursor: 2,
    });
  });
});

describe("voice dictation: the keyboard shortcut", () => {
  test("parses and matches Ctrl+Shift+Space, never a held key's repeat", () => {
    expect(parseShortcut("Ctrl+Shift+Space")).toEqual({
      ctrl: true,
      alt: false,
      shift: true,
      meta: false,
      code: "Space",
    });
    const press = key({ ctrlKey: true, shiftKey: true, code: "Space" });
    expect(matchesShortcut(press, "Ctrl+Shift+Space")).toBe(true);
    expect(
      matchesShortcut({ ...press, repeat: true }, "Ctrl+Shift+Space"),
    ).toBe(false);
    expect(
      matchesShortcut({ ...press, altKey: true }, "Ctrl+Shift+Space"),
    ).toBe(false);
    expect(matchesShortcut(key({ code: "Space" }), "Ctrl+Shift+Space")).toBe(
      false,
    );
    // Empty means off.
    expect(matchesShortcut(press, "")).toBe(false);
  });

  test("letters, digits and function keys; malformed shortcuts are off", () => {
    expect(parseShortcut("Alt+D")?.code).toBe("KeyD");
    expect(parseShortcut("Meta+1")?.code).toBe("Digit1");
    expect(parseShortcut("Ctrl+F9")?.code).toBe("F9");
    expect(parseShortcut("Space")).toBeNull();
    expect(parseShortcut("Ctrl+Ctrl+D")).toBeNull();
    expect(parseShortcut("Hyper+D")).toBeNull();
    expect(parseShortcut("Ctrl+Enter")).toBeNull();
    // A synthetic event without `code` still matches by key.
    expect(matchesShortcut(key({ altKey: true, key: "d" }), "Alt+D")).toBe(
      true,
    );
  });

  test("records a shortcut from a key event, needing a modifier and a real key", () => {
    expect(
      shortcutFromEvent(key({ ctrlKey: true, altKey: true, code: "KeyD" })),
    ).toBe("Ctrl+Alt+D");
    expect(
      shortcutFromEvent(key({ ctrlKey: true, shiftKey: true, code: "Space" })),
    ).toBe("Ctrl+Shift+Space");
    expect(shortcutFromEvent(key({ code: "KeyD" }))).toBeNull();
    expect(
      shortcutFromEvent(key({ ctrlKey: true, code: "ControlLeft" })),
    ).toBeNull();
    expect(shortcutFromEvent(key({ metaKey: true, code: "F12" }))).toBe(
      "Meta+F12",
    );
  });
});

describe("voice dictation: hold gestures", () => {
  test("sliding left arms cancel, sliding up locks", () => {
    expect(slideGesture(-CANCEL_SLIDE_PX, 0)).toEqual({
      cancelArmed: true,
      lock: false,
    });
    expect(slideGesture(-(CANCEL_SLIDE_PX - 1), 0).cancelArmed).toBe(false);
    expect(slideGesture(0, -LOCK_SLIDE_PX)).toEqual({
      cancelArmed: false,
      lock: true,
    });
    expect(slideGesture(0, -(LOCK_SLIDE_PX - 1)).lock).toBe(false);
  });

  test("releasing: a tap keeps recording hands-free, a hold stops, a slid hold cancels", () => {
    const hold = {
      heldMs: TAP_MAX_MS,
      cancelArmed: false,
      locked: false,
      recording: true,
    };
    expect(releaseAction({ ...hold, heldMs: TAP_MAX_MS - 1 })).toBe(
      "handsfree",
    );
    expect(releaseAction(hold)).toBe("stop");
    expect(releaseAction({ ...hold, cancelArmed: true })).toBe("cancel");
    expect(releaseAction({ ...hold, locked: true })).toBe("handsfree");
    // Still waiting on the permission prompt: nothing to stop yet.
    expect(releaseAction({ ...hold, recording: false })).toBe("handsfree");
    expect(
      releaseAction({ ...hold, recording: false, cancelArmed: true }),
    ).toBe("cancel");
  });
});

describe("voice dictation: the silence and short-clip guard", () => {
  const ok = { durationMs: 2000, bytes: 9000, peakRms: 0.2, levelSamples: 60 };
  test("verdicts", () => {
    expect(clipVerdict(ok)).toBe("ok");
    expect(clipVerdict({ ...ok, bytes: 0 })).toBe("empty");
    expect(clipVerdict({ ...ok, durationMs: 399 })).toBe("too_short");
    expect(clipVerdict({ ...ok, peakRms: 0.001 })).toBe("silent");
    // Without an analyser there is no level evidence: let the Hub decide.
    expect(clipVerdict({ ...ok, peakRms: 0, levelSamples: 0 })).toBe("ok");
  });

  test("RMS of unsigned 8-bit samples, and its bar height", () => {
    expect(rmsOfBytes([])).toBe(0);
    expect(rmsOfBytes([128, 128, 128])).toBe(0);
    expect(rmsOfBytes([0, 256, 0, 256])).toBeCloseTo(1, 5);
    expect(barScale(0)).toBe(0.08);
    expect(barScale(1)).toBe(1);
    expect(barScale(0.05)).toBeGreaterThan(0.08);
  });
});

describe("voice dictation: failure sentences", () => {
  test("each keeps the recording unless retrying can't help", () => {
    expect(transcribeFailureMessage(undefined, undefined)).toContain("kept");
    expect(transcribeFailureMessage(504, "timeout")).toContain("too long");
    expect(transcribeFailureMessage(502, "rate_limited")).toContain(
      "rate limited",
    );
    expect(transcribeFailureMessage(413, undefined)).toContain("too large");
    expect(transcribeFailureMessage(503, undefined)).toContain(
      "isn't configured",
    );
  });

  test("RTL slideGesture arms cancel on rightward slide and voiceNoteFilename formats UTC stamps", () => {
    expect(slideGesture(CANCEL_SLIDE_PX, 0, true)).toEqual({
      cancelArmed: true,
      lock: false,
    });
    expect(slideGesture(-CANCEL_SLIDE_PX, 0, true)).toEqual({
      cancelArmed: false,
      lock: false,
    });
    expect(voiceNoteFilename(".webm", Date.UTC(2026, 11, 23, 11, 42, 5))).toBe(
      "voice-note-20261223-114205.webm",
    );
    expect(voiceNoteFilename("m4a", Date.UTC(2026, 0, 5, 3, 4, 9))).toBe(
      "voice-note-20260105-030409.m4a",
    );
  });
});

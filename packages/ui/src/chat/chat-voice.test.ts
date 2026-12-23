import { describe, expect, test } from "bun:test";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  canRecordNativeAudio,
  negotiateVoiceRecordingFormat,
  normalizeRecordedAudioMime,
} from "./ChatVoice.tsx";

describe("Safari/iOS & cross-browser voice MIME negotiation", () => {
  test("selects Opus WebM on Chromium/Firefox", () => {
    const fmt = negotiateVoiceRecordingFormat(
      (mime) => mime === "audio/webm;codecs=opus" || mime === "audio/webm",
    );
    expect(fmt).toEqual({
      recorderMimeType: "audio/webm;codecs=opus",
      contentType: "audio/webm",
      extension: ".webm",
    });
  });

  test("falls back cleanly to audio/mp4 (.m4a) on Safari & iOS WebKit", () => {
    const safariCodec = negotiateVoiceRecordingFormat(
      (mime) => mime === "audio/mp4;codecs=mp4a.40.2" || mime === "audio/mp4",
    );
    expect(safariCodec).toEqual({
      recorderMimeType: "audio/mp4;codecs=mp4a.40.2",
      contentType: "audio/mp4",
      extension: ".m4a",
    });

    const safariBare = negotiateVoiceRecordingFormat(
      (mime) => mime === "audio/mp4",
    );
    expect(safariBare).toEqual({
      recorderMimeType: "audio/mp4",
      contentType: "audio/mp4",
      extension: ".m4a",
    });
  });

  test("supports audio/aac and legacy iOS WebKit without isTypeSupported", () => {
    const aac = negotiateVoiceRecordingFormat((mime) => mime === "audio/aac");
    expect(aac).toEqual({
      recorderMimeType: "audio/aac",
      contentType: "audio/aac",
      extension: ".aac",
    });

    const legacyWebKit = negotiateVoiceRecordingFormat(undefined);
    expect(legacyWebKit).toEqual({
      recorderMimeType: undefined,
      contentType: "audio/mp4",
      extension: ".m4a",
    });

    expect(normalizeRecordedAudioMime("audio/x-m4a")).toEqual({
      contentType: "audio/mp4",
      extension: ".m4a",
    });
    expect(normalizeRecordedAudioMime("")).toEqual({
      contentType: "audio/mp4",
      extension: ".m4a",
    });
  });

  test("negotiateVoiceRecordingFormat prefers a model-accepted MIME type when available", () => {
    const fmt = negotiateVoiceRecordingFormat(
      (mime) =>
        mime === "audio/webm;codecs=opus" || mime === "audio/ogg;codecs=opus",
      ["audio/ogg"],
    );
    expect(fmt).toEqual({
      recorderMimeType: "audio/ogg;codecs=opus",
      contentType: "audio/ogg",
      extension: ".ogg",
    });
  });

  test("canRecordNativeAudio matches dynamic model capabilities against browser MediaRecorder support", () => {
    const chrome = (m: string) =>
      m === "audio/webm;codecs=opus" || m === "audio/webm";
    const safari = (m: string) => m === "audio/mp4;codecs=mp4a.40.2";
    const fullVoice = {
      botId: f.boss.id,
      stt: false,
      tts: false,
      nativeAudio: true,
      nativeAudioMediaTypes: ["audio/webm", "audio/ogg", "audio/mp4"],
      nativeAudioMaxBytes: 5 * 1024 * 1024,
    };
    expect(canRecordNativeAudio(fullVoice, chrome)).toBe(true);
    expect(canRecordNativeAudio(fullVoice, safari)).toBe(true);
    // Legacy iOS WebKit with no isTypeSupported defaults to audio/mp4.
    expect(canRecordNativeAudio(fullVoice, undefined)).toBe(true);

    // OpenAI /chat/completions audio models only accept wav/mp3 — WebM/M4A browsers must fall back to Whisper.
    const wavMp3Only = {
      ...fullVoice,
      nativeAudioMediaTypes: ["audio/wav", "audio/mpeg"],
    };
    expect(canRecordNativeAudio(wavMp3Only, chrome)).toBe(false);
    expect(canRecordNativeAudio(wavMp3Only, safari)).toBe(false);
    expect(canRecordNativeAudio(wavMp3Only, undefined)).toBe(false);

    // Non-audio models return false.
    expect(
      canRecordNativeAudio(
        { botId: f.boss.id, stt: true, tts: false, nativeAudio: false },
        chrome,
      ),
    ).toBe(false);
    expect(canRecordNativeAudio(undefined, chrome)).toBe(false);
  });
});

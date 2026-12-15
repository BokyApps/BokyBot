import { describe, expect, test } from "bun:test";
import {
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
});

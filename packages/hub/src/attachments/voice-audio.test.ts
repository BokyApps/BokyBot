import { describe, expect, test } from "bun:test";
import {
  audioFilenameForMime,
  uploadMediaType,
  validateVoiceAudioBytes,
} from "./store.ts";

/** Minimal ISO-BMFF `ftyp` header with the given 4-char major brand. */
function ftypBytes(brand: string): Uint8Array {
  const buf = Buffer.alloc(24);
  buf.writeUInt32BE(24, 0);
  buf.write("ftyp", 4, "latin1");
  buf.write(brand, 8, "latin1");
  return new Uint8Array(buf);
}

describe("Hub Safari/iOS voice audio validation & Whisper filename mapping", () => {
  test("accepts Safari/iOS audio/mp4 and audio/x-m4a with M4A / mp42 / isom ftyp boxes", () => {
    for (const brand of ["M4A ", "mp42", "isom"]) {
      const bytes = ftypBytes(brand);
      expect(validateVoiceAudioBytes("audio/mp4", bytes)).toBe("audio/mp4");
      expect(validateVoiceAudioBytes("audio/mp4;codecs=mp4a.40.2", bytes)).toBe(
        "audio/mp4",
      );
      expect(validateVoiceAudioBytes("audio/x-m4a", bytes)).toBe("audio/mp4");
    }
  });

  test("rejects HEIC/AVIF image ftyp brands and spoofed HTML/SVG bytes", () => {
    expect(
      validateVoiceAudioBytes("audio/mp4", ftypBytes("heic")),
    ).toBeUndefined();
    expect(
      validateVoiceAudioBytes("audio/mp4", ftypBytes("avif")),
    ).toBeUndefined();
    expect(
      validateVoiceAudioBytes(
        "audio/mp4",
        new TextEncoder().encode("<svg onload=alert(1)>"),
      ),
    ).toBeUndefined();
    expect(
      validateVoiceAudioBytes("audio/mp4", new Uint8Array(0)),
    ).toBeUndefined();
  });

  test("accepts WebM, Ogg, MP3, WAV, and ADTS AAC bytes and maps proper Whisper extensions", () => {
    const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02]);
    const adts = new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f]);
    expect(validateVoiceAudioBytes("audio/webm;codecs=opus", webm)).toBe(
      "audio/webm",
    );
    expect(validateVoiceAudioBytes("audio/aac", adts)).toBe("audio/aac");

    expect(audioFilenameForMime("audio/mp4")).toBe("audio.m4a");
    expect(audioFilenameForMime("audio/x-m4a", "voice-note")).toBe(
      "voice-note.m4a",
    );
    expect(audioFilenameForMime("audio/aac")).toBe("audio.aac");
    expect(audioFilenameForMime("audio/webm")).toBe("audio.webm");
    expect(audioFilenameForMime("audio/ogg")).toBe("audio.ogg");
    expect(audioFilenameForMime("audio/mpeg")).toBe("audio.mp3");
    expect(audioFilenameForMime("audio/wav")).toBe("audio.wav");
  });

  test("uploadMediaType classifies Safari/iOS mp42/isom .m4a voice notes as audio/mp4 without bypassing magic-byte checks", () => {
    expect(uploadMediaType(ftypBytes("M4A "), "voice-note.m4a")).toBe(
      "audio/mp4",
    );
    expect(uploadMediaType(ftypBytes("mp42"), "voice-note.m4a")).toBe(
      "audio/mp4",
    );
    expect(uploadMediaType(ftypBytes("isom"), "voice-note.m4a")).toBe(
      "audio/mp4",
    );
    // Regular video uploads stay video/mp4.
    expect(uploadMediaType(ftypBytes("mp42"), "clip.mp4")).toBe("video/mp4");
    expect(uploadMediaType(ftypBytes("isom"))).toBe("video/mp4");
    // Image ISO BMFF brands and non-audio payloads are never misclassified as audio/mp4.
    expect(uploadMediaType(ftypBytes("heic"), "voice-note.m4a")).toBe(
      "application/octet-stream",
    );
    expect(
      uploadMediaType(
        new TextEncoder().encode("<svg onload=alert(1)>"),
        "voice-note.m4a",
      ),
    ).toBe("application/octet-stream");
  });
});

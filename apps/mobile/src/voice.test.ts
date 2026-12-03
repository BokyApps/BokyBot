import { describe, expect, test } from "bun:test";
import type { NativeBridge } from "./bridge.ts";
import {
  checkVoiceClip,
  MAX_VOICE_BYTES,
  recordVoiceNote,
  VoiceError,
} from "./voice.ts";

function bridgeWith(clip: {
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
}): Pick<NativeBridge, "recordAudio"> {
  return { recordAudio: async () => clip };
}

describe("checkVoiceClip", () => {
  test("accepts an allowed type within the size cap", () => {
    expect(
      checkVoiceClip({ mimeType: "audio/ogg", bytes: new Uint8Array([1]) }),
    ).toEqual({ ok: true });
  });

  test("refuses a type off the allowlist", () => {
    expect(
      checkVoiceClip({ mimeType: "audio/midi", bytes: new Uint8Array([1]) }),
    ).toEqual({ ok: false, reason: "type" });
  });

  test("refuses an empty clip and one past the cap", () => {
    expect(
      checkVoiceClip({ mimeType: "audio/ogg", bytes: new Uint8Array() }),
    ).toEqual({ ok: false, reason: "empty" });
    expect(
      checkVoiceClip({
        mimeType: "audio/ogg",
        bytes: { byteLength: MAX_VOICE_BYTES + 1 } as unknown as Uint8Array,
      }),
    ).toEqual({ ok: false, reason: "too_large" });
  });
});

describe("recordVoiceNote", () => {
  test("records and returns a valid clip", async () => {
    const clip = { mimeType: "audio/ogg", bytes: new Uint8Array([1, 2, 3]) };
    const bridge = bridgeWith(clip) as unknown as NativeBridge;
    expect(await recordVoiceNote(bridge)).toBe(clip);
  });

  test("refuses a clip the Hub would reject", async () => {
    const bridge = bridgeWith({
      mimeType: "application/pdf",
      bytes: new Uint8Array([1]),
    }) as unknown as NativeBridge;
    await expect(recordVoiceNote(bridge)).rejects.toBeInstanceOf(VoiceError);
  });
});

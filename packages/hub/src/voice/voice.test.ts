import { describe, expect, test } from "bun:test";
import {
  LocalWhisperTranscriber,
  OpenAiSpeaker,
  OpenAiTranscriber,
  VoiceConfigError,
  type VoiceFetch,
} from "./voice.ts";

const KEY = "sk-voice-test-0123456789abcdef";
const BASE = "https://llm.example/v1";
const AUDIO = new Uint8Array([1, 2, 3, 4]);

interface Sent {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
}

function fakeFetch(reply: (sent: Sent) => Response | Promise<Response>): {
  fetch: VoiceFetch;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  const fetch: VoiceFetch = async (url, init) => {
    const record: Sent = {
      url,
      init,
      headers: { ...(init.headers as Record<string, string>) },
    };
    sent.push(record);
    return reply(record);
  };
  return { fetch, sent };
}

function json(
  body: unknown,
  status = 200,
  contentType = "application/json",
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": contentType },
  });
}

function bytes(data: number[], contentType: string, status = 200): Response {
  return new Response(new Uint8Array(data), {
    status,
    headers: { "content-type": contentType },
  });
}

// ── Provider transcription ────────────────────────────────────────────────────

describe("H-32 provider transcription", () => {
  test("posts multipart audio and returns the transcript text", async () => {
    const { fetch, sent } = fakeFetch(() => json({ text: "hello there" }));
    const result = await new OpenAiTranscriber({
      baseUrl: BASE,
      apiKey: KEY,
      fetch,
    }).transcribe({ audio: AUDIO });
    expect(result).toEqual({ ok: true, text: "hello there" });
    expect(sent[0]?.url).toBe("https://llm.example/v1/audio/transcriptions");
    expect(sent[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    const form = sent[0]?.init.body as FormData;
    expect(form.get("model")).toBe("whisper-1");
    expect((form.get("file") as File).name).toBe("audio.webm");
  });

  test("language and filename ride along when given", async () => {
    const { fetch, sent } = fakeFetch(() => json({ text: "hola" }));
    const result = await new OpenAiTranscriber({
      baseUrl: BASE,
      apiKey: KEY,
      fetch,
    }).transcribe({ audio: AUDIO, filename: "note.mp3", language: "es" });
    expect(result).toEqual({ ok: true, text: "hola" });
    const form = sent[0]?.init.body as FormData;
    expect(form.get("language")).toBe("es");
    expect((form.get("file") as File).name).toBe("note.mp3");
  });

  test.each([
    ["empty audio", { audio: new Uint8Array(0) }, "bad_audio"],
    ["oversize audio", { audio: new Uint8Array(10) }, "too_large"],
    ["a bad language tag", { audio: AUDIO, language: "xx!" }, "bad_audio"],
  ])("%s fails before the network", async (_, input, code) => {
    const { fetch, sent } = fakeFetch(() => json({ text: "x" }));
    const transcriber = new OpenAiTranscriber({
      baseUrl: BASE,
      apiKey: KEY,
      maxAudioBytes: 9,
      fetch,
    });
    const result = await transcriber.transcribe(
      input as { audio: Uint8Array; language?: string },
    );
    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code }),
    });
    expect(sent).toHaveLength(0);
  });

  test("a missing audio endpoint is unsupported, not a generic error", async () => {
    const { fetch } = fakeFetch(() =>
      json({ error: { type: "not_found", message: "nope" } }, 404),
    );
    const result = await new OpenAiTranscriber({
      baseUrl: BASE,
      apiKey: KEY,
      fetch,
    }).transcribe({ audio: AUDIO });
    expect(result).toEqual({
      ok: false,
      error: {
        code: "unsupported",
        message: "the provider has no audio endpoint (HTTP 404 not_found)",
      },
    });
  });

  test("a refused key names the status, never the key", async () => {
    const { fetch } = fakeFetch(() => json({ error: { code: "x" } }, 401));
    const result = await new OpenAiTranscriber({
      baseUrl: BASE,
      apiKey: KEY,
      fetch,
    }).transcribe({ audio: AUDIO });
    expect(result).toEqual({
      ok: false,
      error: {
        code: "bad_key",
        message: "the provider refused the key (HTTP 401)",
      },
    });
  });

  test("a non-JSON or empty transcript is a bad response", async () => {
    for (const reply of [
      () =>
        new Response("not json", {
          headers: { "content-type": "application/json" },
        }),
      () => json({ text: "" }),
      () => json({ nope: 1 }),
    ]) {
      const { fetch } = fakeFetch(reply);
      const result = await new OpenAiTranscriber({
        baseUrl: BASE,
        apiKey: KEY,
        fetch,
      }).transcribe({ audio: AUDIO });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("bad_response");
    }
  });

  test("an aborted call never touches the network", async () => {
    const controller = new AbortController();
    controller.abort();
    const { fetch, sent } = fakeFetch(() => json({ text: "x" }));
    const result = await new OpenAiTranscriber({
      baseUrl: BASE,
      apiKey: KEY,
      fetch,
    }).transcribe({ audio: AUDIO, signal: controller.signal });
    expect(result.ok).toBe(false);
    expect(sent).toHaveLength(0);
  });

  test.each([
    ["not a URL", "nope", "key"],
    ["credentials in the URL", "https://u:pw@llm.example/v1", "key"],
    ["plain http to a remote host", "http://llm.example/v1", "key"],
  ])("refuses %s", async (_, baseUrl, _key) => {
    expect(() => new OpenAiTranscriber({ baseUrl, apiKey: KEY })).toThrow(
      VoiceConfigError,
    );
  });

  test("refuses an empty key", () => {
    expect(() => new OpenAiTranscriber({ baseUrl: BASE, apiKey: "" })).toThrow(
      VoiceConfigError,
    );
  });
});

// ── Local Whisper ─────────────────────────────────────────────────────────────

describe("H-32 local Whisper", () => {
  test("runs the CLI on staged audio and returns the transcript", async () => {
    const seen: { command: string; args: string[] }[] = [];
    const transcriber = new LocalWhisperTranscriber({
      runCli: async (command, args) => {
        seen.push({ command, args });
        const { writeFile } = await import("node:fs/promises");
        const out = args[args.indexOf("--output_dir") + 1] as string;
        const { join } = await import("node:path");
        const file = join(out, "audio.txt");
        await writeFile(file, "  staged words\n");
        return { exitCode: 0, transcriptFile: file, workDir: out };
      },
    });
    const result = await transcriber.transcribe({
      audio: AUDIO,
      language: "en",
    });
    expect(result).toEqual({ ok: true, text: "staged words" });
    expect(seen[0]?.command).toBe("whisper");
    expect(seen[0]?.args).toContain("--model");
    expect(seen[0]?.args).toContain("en");
  });

  test("a failing CLI is bad audio; a missing binary is unavailable", async () => {
    const failing = new LocalWhisperTranscriber({
      runCli: async () => ({ exitCode: 2, transcriptFile: "x", workDir: "y" }),
    });
    expect(await failing.transcribe({ audio: AUDIO })).toEqual({
      ok: false,
      error: {
        code: "bad_audio",
        message: "the audio could not be transcribed",
      },
    });
    const missing = new LocalWhisperTranscriber({
      runCli: async () => {
        throw new Error("not installed");
      },
    });
    const missed = await missing.transcribe({ audio: AUDIO });
    expect(!missed.ok && missed.error.code).toBe("unavailable");
  });

  test("empty and oversize audio fail before staging", async () => {
    let ran = false;
    const transcriber = new LocalWhisperTranscriber({
      maxAudioBytes: 3,
      runCli: async () => {
        ran = true;
        return { exitCode: 0, transcriptFile: "x", workDir: "y" };
      },
    });
    expect(
      await transcriber.transcribe({ audio: new Uint8Array(0) }),
    ).toMatchObject({
      ok: false,
    });
    expect(await transcriber.transcribe({ audio: AUDIO })).toMatchObject({
      ok: false,
    });
    expect(ran).toBe(false);
  });
});

// ── Provider speech ───────────────────────────────────────────────────────────

describe("H-32 provider speech", () => {
  test("posts the text and returns audio bytes with their type", async () => {
    const { fetch, sent } = fakeFetch(() => bytes([9, 9, 9], "audio/mpeg"));
    const result = await new OpenAiSpeaker({
      baseUrl: BASE,
      apiKey: KEY,
      fetch,
    }).speak({ text: "hello there" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect([...result.audio]).toEqual([9, 9, 9]);
      expect(result.contentType).toBe("audio/mpeg");
    }
    expect(sent[0]?.url).toBe("https://llm.example/v1/audio/speech");
    expect(JSON.parse(String(sent[0]?.init.body))).toMatchObject({
      model: "tts-1",
      input: "hello there",
    });
  });

  test("empty and oversize text fail before the network", async () => {
    const { fetch, sent } = fakeFetch(() => bytes([1], "audio/mpeg"));
    const speaker = new OpenAiSpeaker({
      baseUrl: BASE,
      apiKey: KEY,
      maxChars: 5,
      fetch,
    });
    expect(await speaker.speak({ text: "   " })).toMatchObject({ ok: false });
    expect(await speaker.speak({ text: "123456" })).toMatchObject({
      ok: false,
      error: { code: "too_large" },
    });
    expect(sent).toHaveLength(0);
  });

  test("a non-audio reply is a bad response", async () => {
    const { fetch } = fakeFetch(() => json({ text: "hi" }));
    const result = await new OpenAiSpeaker({
      baseUrl: BASE,
      apiKey: KEY,
      fetch,
    }).speak({ text: "hi" });
    expect(result).toEqual({
      ok: false,
      error: { code: "bad_response", message: "the reply was not audio" },
    });
  });
});

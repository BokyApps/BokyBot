/**
 * OB-78b: every built-in recipe against a fake server. The request shape is asserted (the
 * right endpoint, method, auth placement and body) and the answer is run through the real
 * engine, so a provider changing a field shows up here rather than in a chat.
 */
import { expect, test } from "bun:test";
import { loadBuiltinRecipes } from "./builtin/index.ts";
import type { RecipeRunResult } from "./engine.ts";
import { runRecipe } from "./engine.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfQAAAAASUVORK5CYII=",
  "base64",
);
const mp3 = Buffer.from("ID3recipe-audio");
const wav = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.alloc(4),
  Buffer.from("WAVEfmt "),
  Buffer.from("audio"),
]);
const mp4 = Buffer.from([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
]);

interface Sent {
  url: URL;
  init: {
    method: string;
    body?: string | Uint8Array<ArrayBuffer>;
    headers: Record<string, string>;
  };
}

interface Fixture {
  input: Record<string, unknown>;
  attachment?: Blob;
  respond: (url: URL, init: Sent["init"]) => Response;
  check: (sent: Sent[]) => void;
  result: (result: RecipeRunResult) => void;
}

const json = (body: unknown) => Response.json(body);

/** A request body as text: a JSON or multipart body, never the raw file. */
function bodyText(body: string | Uint8Array<ArrayBuffer> | undefined): string {
  if (body === undefined) return "";
  return typeof body === "string" ? body : new TextDecoder().decode(body);
}

const fixture: Record<string, Fixture> = {
  "openai-images": {
    input: { text: "A red apple on a white table" },
    respond: () => json({ data: [{ b64_json: png.toString("base64") }] }),
    check: (sent) => {
      expect(sent[0]?.url.href).toBe(
        "https://api.openai.com/v1/images/generations",
      );
      expect(sent[0]?.init.headers.authorization).toBe("Bearer test-key");
      expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
        model: "gpt-image-1.5",
        prompt: "A red apple on a white table",
        n: 1,
        size: "1024x1024",
      });
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.media?.bytes).toEqual(new Uint8Array(png));
      expect(result.media?.mediaType).toBe("image/png");
    },
  },
  "openai-speech": {
    input: { text: "Hello from BokyBot" },
    respond: () => new Response(new Uint8Array(mp3)),
    check: (sent) => {
      expect(sent[0]?.url.pathname).toBe("/v1/audio/speech");
      expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
        model: "gpt-4o-mini-tts",
        input: "Hello from BokyBot",
        voice: "alloy",
        response_format: "mp3",
      });
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.media?.mediaType).toBe("audio/mpeg");
    },
  },
  "openai-transcribe": {
    input: {},
    attachment: new Blob(["RIFF0000WAVEdata"], { type: "audio/wav" }),
    respond: () => json({ text: "transcribed words" }),
    check: (sent) => {
      expect(sent[0]?.url.pathname).toBe("/v1/audio/transcriptions");
      expect(sent[0]?.init.headers["content-type"]).toStartWith(
        "multipart/form-data; boundary=",
      );
      const body = bodyText(sent[0]?.init.body);
      expect(body).toContain("gpt-4o-transcribe");
      expect(body).toContain("RIFF0000WAVEdata");
      // No dictation hints: the optional fields are left out, never sent empty.
      expect(body).not.toContain('name="language"');
      expect(body).not.toContain('name="prompt"');
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.output).toBe("transcribed words");
    },
  },
  "nanogpt-images": {
    input: { text: "A red apple on a white table" },
    respond: () => json({ data: [{ b64_json: png.toString("base64") }] }),
    check: (sent) => {
      expect(sent[0]?.url.href).toBe(
        "https://nano-gpt.com/api/v1/images/generations",
      );
      expect(sent[0]?.init.headers.authorization).toBe("Bearer test-key");
      expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
        model: "gpt-image-1.5",
        prompt: "A red apple on a white table",
        n: 1,
        size: "1024x1024",
        response_format: "b64_json",
      });
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.media?.mediaType).toBe("image/png");
    },
  },
  "nanogpt-speech": {
    input: { text: "Hello from BokyBot" },
    respond: () => new Response(new Uint8Array(mp3)),
    check: (sent) => {
      expect(sent[0]?.url.pathname).toBe("/api/v1/audio/speech");
      expect(sent[0]?.init.headers.authorization).toBe("Bearer test-key");
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.media?.mediaType).toBe("audio/mpeg");
    },
  },
  "nanogpt-transcribe": {
    input: {},
    attachment: new Blob(["RIFF0000WAVEdata"], { type: "audio/wav" }),
    respond: () => json({ text: "transcribed words" }),
    check: (sent) => {
      expect(sent[0]?.url.pathname).toBe("/api/v1/audio/transcriptions");
      const body = bodyText(sent[0]?.init.body);
      expect(body).toContain("Whisper-Large-V3");
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.output).toBe("transcribed words");
    },
  },
  "nanogpt-video": {
    input: { text: "A red apple rolling on a white table" },
    respond: (url) => {
      if (url.pathname === "/api/generate-video")
        return json({ runId: "vid_1", status: "pending" });
      if (url.pathname === "/api/generate-video/status")
        return json({
          data: {
            status: "COMPLETED",
            output: { video: { url: "https://cdn.example.test/v.mp4" } },
          },
        });
      if (url.hostname === "cdn.example.test")
        return new Response(new Uint8Array(mp4));
      return new Response("not found", { status: 404 });
    },
    check: (sent) => {
      expect(sent[0]?.url.href).toBe("https://nano-gpt.com/api/generate-video");
      expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
        model: "veo3-1-fast-video",
        prompt: "A red apple rolling on a white table",
        duration: "8",
        aspect_ratio: "16:9",
      });
      expect(sent[1]?.url.pathname).toBe("/api/generate-video/status");
      expect(sent[1]?.url.searchParams.get("runId")).toBe("vid_1");
      expect(sent[1]?.url.searchParams.get("model")).toBe("veo3-1-fast-video");
      expect(sent[2]?.init.headers.authorization).toBeUndefined();
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.media?.mediaType).toBe("video/mp4");
      expect(result.diagnosis?.polls).toBe(1);
    },
  },
  "nanogpt-search": {
    input: { text: "the news" },
    respond: () =>
      json({
        data: [
          {
            title: "A result",
            url: "https://example.com/a",
            content: "A snippet",
          },
        ],
      }),
    check: (sent) => {
      expect(sent[0]?.url.pathname).toBe("/api/web");
      expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
        query: "the news",
        provider: "linkup",
        outputType: "searchResults",
      });
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.output).toContain("1. [A result](https://example.com/a)");
    },
  },
  "google-ai-images": {
    input: { text: "A red apple on a white table" },
    respond: () => json({ output_image: { data: png.toString("base64") } }),
    check: (sent) => {
      expect(sent[0]?.url.href).toBe(
        "https://generativelanguage.googleapis.com/v1beta/interactions",
      );
      expect(sent[0]?.init.headers["x-goog-api-key"]).toBe("test-key");
      expect(sent[0]?.init.headers.authorization).toBeUndefined();
      expect(sent[0]?.init.headers["Api-Revision"]).toBe("2026-05-20");
      expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
        model: "gemini-nano-banana-2.1",
        input: "A red apple on a white table",
        response_format: { type: "image", mime_type: "image/png" },
      });
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.media?.mediaType).toBe("image/png");
    },
  },
  "elevenlabs-speech": {
    input: { text: "Hello from BokyBot" },
    respond: () => new Response(new Uint8Array(mp3)),
    check: (sent) => {
      expect(sent[0]?.url.pathname).toBe(
        "/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb",
      );
      expect(sent[0]?.init.headers["xi-api-key"]).toBe("test-key");
      expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
        text: "Hello from BokyBot",
        model_id: "eleven_multilingual_v2",
      });
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.media?.mediaType).toBe("audio/mpeg");
    },
  },
  "elevenlabs-transcribe": {
    input: { language: "af", prompt: "BokyBot" },
    attachment: new Blob(["RIFF0000WAVEdata"], { type: "audio/wav" }),
    respond: () => json({ text: "transcribed words" }),
    check: (sent) => {
      expect(sent[0]?.url.pathname).toBe("/v1/speech-to-text");
      expect(sent[0]?.init.headers["xi-api-key"]).toBe("test-key");
      const body = bodyText(sent[0]?.init.body);
      expect(body).toContain("scribe_v3");
      expect(body).toMatch(/name="language_code"\r\n\r\naf\r\n/);
      // ElevenLabs takes no vocabulary prompt.
      expect(body).not.toContain("BokyBot");
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.output).toBe("transcribed words");
    },
  },
  "tavily-search": {
    input: { text: "the news" },
    respond: () =>
      json({
        results: [
          {
            title: "A result",
            url: "https://example.com/a",
            content: "A snippet",
          },
        ],
      }),
    check: (sent) => {
      expect(sent[0]?.url.href).toBe("https://api.tavily.com/search");
      expect(sent[0]?.init.headers.authorization).toBe("Bearer test-key");
      expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
        query: "the news",
        max_results: 5,
      });
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.output).toContain("A snippet");
    },
  },
  "brave-search": {
    input: { text: "the news" },
    respond: () =>
      json({
        web: {
          results: [
            {
              title: "A result",
              url: "https://example.com/a",
              description: "A snippet",
            },
          ],
        },
      }),
    check: (sent) => {
      expect(sent[0]?.url.pathname).toBe("/res/v1/web/search");
      expect(sent[0]?.init.method).toBe("GET");
      expect(sent[0]?.url.searchParams.get("q")).toBe("the news");
      expect(sent[0]?.url.searchParams.get("count")).toBe("5");
      expect(sent[0]?.init.headers["X-Subscription-Token"]).toBe("test-key");
      expect(sent[0]?.init.headers.authorization).toBeUndefined();
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.output).toContain("A snippet");
    },
  },
  "exa-search": {
    input: { text: "the news" },
    respond: () =>
      json({
        results: [
          {
            title: "A result",
            url: "https://example.com/a",
            text: "A snippet",
          },
        ],
      }),
    check: (sent) => {
      expect(sent[0]?.url.href).toBe("https://api.exa.ai/search");
      expect(sent[0]?.init.headers["x-api-key"]).toBe("test-key");
      expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
        query: "the news",
        numResults: 5,
      });
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.output).toContain("A snippet");
    },
  },
  "groq-speech": {
    input: { text: "Hello from BokyBot" },
    respond: () => new Response(new Uint8Array(wav)),
    check: (sent) => {
      expect(sent[0]?.url.pathname).toBe("/openai/v1/audio/speech");
      expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
        model: "playai-tts",
        input: "Hello from BokyBot",
        voice: "Fritz-PlayAI",
        response_format: "wav",
      });
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.media?.mediaType).toBe("audio/wav");
    },
  },
  "groq-transcribe": {
    input: { language: "af", prompt: "BokyBot, Hilda" },
    attachment: new Blob(["RIFF0000WAVEdata"], { type: "audio/wav" }),
    respond: () => json({ text: "transcribed words" }),
    check: (sent) => {
      expect(sent[0]?.url.pathname).toBe("/openai/v1/audio/transcriptions");
      const body = bodyText(sent[0]?.init.body);
      expect(body).toContain("whisper-large-v3-turbo");
      expect(body).toMatch(/name="language"\r\n\r\naf\r\n/);
      expect(body).toMatch(/name="prompt"\r\n\r\nBokyBot, Hilda\r\n/);
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.output).toBe("transcribed words");
    },
  },
  "deepgram-transcribe": {
    input: { language: "af" },
    attachment: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3])], {
      type: "audio/webm",
    }),
    respond: () =>
      json({
        results: {
          channels: [{ alternatives: [{ transcript: "transcribed words" }] }],
        },
      }),
    check: (sent) => {
      const url = sent[0]?.url;
      expect(url?.origin).toBe("https://api.deepgram.com");
      expect(url?.pathname).toBe("/v1/listen");
      expect(url?.searchParams.get("model")).toBe("nova-3");
      expect(url?.searchParams.get("language")).toBe("af");
      expect(url?.searchParams.get("smart_format")).toBe("true");
      expect(sent[0]?.init.method).toBe("POST");
      expect(sent[0]?.init.headers.authorization).toBe("Token test-key");
      expect(sent[0]?.init.headers["content-type"]).toBe("audio/webm");
      // The raw clip is the body: no multipart framing, no JSON.
      expect(sent[0]?.init.body).toEqual(
        new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]),
      );
      expect(url?.href).not.toContain("test-key");
    },
    result: (result) => {
      expect(result.status).toBe("ok");
      expect(result.output).toBe("transcribed words");
    },
  },
};

test("every built-in recipe validates and has a fixture test", () => {
  const loaded = loadBuiltinRecipes();
  expect(loaded.errors).toEqual([]);
  expect(loaded.recipes.length).toBeGreaterThan(0);
  expect(loaded.recipes.map((entry) => entry.id).sort()).toEqual(
    Object.keys(fixture).sort(),
  );
});

for (const [id, one] of Object.entries(fixture)) {
  test(`the built-in recipe ${id} sends the documented request and reads the answer`, async () => {
    const entry = loadBuiltinRecipes().recipes.find((r) => r.id === id);
    if (!entry) throw new Error(`no built-in recipe ${id}`);
    const sent: Sent[] = [];
    let now = 0;
    const result = await runRecipe(entry.recipe, one.input, {
      key: "test-key",
      tiedHosts: entry.recipe.hosts,
      model: entry.recipe.models?.default ?? "default",
      slot: entry.recipe.slot,
      signal: AbortSignal.timeout(5000),
      fetch: async (url, init) => {
        const target = new URL(url);
        const record: Sent = {
          url: target,
          init: {
            method: init.method,
            headers: init.headers,
            ...(init.body === undefined ? {} : { body: init.body }),
          },
        };
        sent.push(record);
        return one.respond(target, record.init);
      },
      lookup: async () => ["93.184.216.34"],
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      diagnose: true,
      ...(one.attachment ? { attachment: one.attachment } : {}),
    });
    one.check(sent);
    one.result(result);
  });
}

async function runBuiltin(
  id: string,
  input: Record<string, unknown>,
  respond: () => Response,
): Promise<{ result: RecipeRunResult; sent: Sent[] }> {
  const entry = loadBuiltinRecipes().recipes.find((r) => r.id === id);
  if (!entry) throw new Error(`no built-in recipe ${id}`);
  const sent: Sent[] = [];
  const result = await runRecipe(entry.recipe, input, {
    key: "test-key",
    tiedHosts: entry.recipe.hosts,
    model: entry.recipe.models?.default ?? "default",
    slot: entry.recipe.slot,
    signal: AbortSignal.timeout(5000),
    fetch: async (url, init) => {
      sent.push({
        url: new URL(url),
        init: {
          method: init.method,
          headers: init.headers,
          ...(init.body === undefined ? {} : { body: init.body }),
        },
      });
      return respond();
    },
    lookup: async () => ["93.184.216.34"],
    attachment: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], {
      type: "audio/webm",
    }),
  });
  return { result, sent };
}

test("Deepgram falls back to multilingual detection when no language is set", async () => {
  const { result, sent } = await runBuiltin("deepgram-transcribe", {}, () =>
    json({
      results: { channels: [{ alternatives: [{ transcript: "hallo" }] }] },
    }),
  );
  expect(result.status).toBe("ok");
  expect(sent[0]?.url.searchParams.get("language")).toBe("multi");
});

test("an empty STT transcript is reported as no speech, not as text", async () => {
  for (const [id, body] of [
    ["groq-transcribe", { text: "   " }],
    [
      "deepgram-transcribe",
      { results: { channels: [{ alternatives: [{ transcript: "" }] }] } },
    ],
  ] as const) {
    const { result } = await runBuiltin(id, {}, () => json(body));
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("no_speech");
  }
});

test("OpenAI transcription offers gpt-transcribe beside gpt-4o-transcribe and whisper-1", async () => {
  const entry = loadBuiltinRecipes().recipes.find(
    (r) => r.id === "openai-transcribe",
  );
  expect(entry?.recipe.models?.static).toEqual([
    "gpt-4o-transcribe",
    "gpt-transcribe",
    "whisper-1",
  ]);
  const { sent } = await runBuiltin(
    "openai-transcribe",
    { language: "en", prompt: "BokyBot" },
    () => json({ text: "ok" }),
  );
  const body = bodyText(sent[0]?.init.body);
  expect(body).toMatch(/name="language"\r\n\r\nen\r\n/);
  expect(body).toMatch(/name="prompt"\r\n\r\nBokyBot\r\n/);
});

test("invalid dictation hints never reach a provider field", async () => {
  const { sent } = await runBuiltin(
    "groq-transcribe",
    { language: "en&evil=1", prompt: "a\u0000b" },
    () => json({ text: "ok" }),
  );
  const body = bodyText(sent[0]?.init.body);
  expect(body).not.toContain('name="language"');
  expect(body).not.toContain('name="prompt"');
});

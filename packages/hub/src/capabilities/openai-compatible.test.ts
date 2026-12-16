import { afterEach, expect, test } from "bun:test";
import { LIMITS, type Provider } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { openAiCapabilityAdapters } from "./openai-compatible.ts";
import type { CapabilityContext } from "./registry.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfQAAAAASUVORK5CYII=",
  "base64",
);
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});

type Adapter = ReturnType<typeof openAiCapabilityAdapters>[number];

/** The adapter for one slot: the factory always builds them, so a missing one is a bug. */
function adapterOf(
  h: ReturnType<typeof setup>,
  slot: Adapter["slot"],
): Adapter {
  const found = h.adapters.find((adapter) => adapter.slot === slot);
  if (!found) throw new Error(`no ${slot} adapter`);
  return found;
}

function setup() {
  let image: unknown = { b64_json: png.toString("base64") };
  let status = 200;
  let downloadStatus = 200;
  let speech = "ID3audio";
  const requests: { path: string; headers: Headers; body: unknown }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const multipart = req.headers
        .get("content-type")
        ?.includes("multipart/form-data");
      requests.push({
        path,
        headers: req.headers,
        body: req.method === "POST" && !multipart ? await req.json() : null,
      });
      if (path === "/api/v1/image-models")
        return Response.json({
          data: [{ id: "nano-image" }, { id: "nano-other" }],
        });
      if (path === "/result.png")
        return new Response(png, {
          status: downloadStatus,
          headers: { "content-type": "image/png" },
        });
      if (status !== 200)
        return new Response("secret credential from upstream", { status });
      if (path === "/v1/audio/speech")
        return new Response(speech, {
          headers: { "content-type": "audio/mpeg" },
        });
      if (path === "/v1/audio/transcriptions")
        return Response.json({ text: "transcribed words" });
      return Response.json({ data: [image] });
    },
  });
  cleanups.push(() => server.stop(true));
  const send = (url: string, init: RequestInit) => {
    const original = new URL(url);
    return fetch(
      `${server.url.origin}${original.pathname}${original.search}`,
      init,
    );
  };
  const adapters = openAiCapabilityAdapters({
    providerFetch: () => (url, init) =>
      send(url, {
        ...init,
        headers: { ...init.headers, authorization: "Bearer fake-key" },
      }),
    fetch: (url, init) => send(url, init),
    lookup: async () => ["93.184.216.34"],
  });
  const provider: Provider = {
    ...fixtures.provider,
    baseUrl: "https://api.nano-gpt.com/v1",
    auth: "api_key",
    models: ["generic-image", "generic-tts"],
  };
  const ctx = (p = provider): CapabilityContext => ({
    userId: p.userId,
    provider: p,
    selection: { providerId: p.id, model: "nano-image" },
    signal: AbortSignal.timeout(2000),
    tainted: false,
  });
  return {
    adapters,
    provider,
    ctx,
    requests,
    image: (v: unknown) => {
      image = v;
    },
    status: (v: number) => {
      status = v;
    },
    downloadStatus: (v: number) => {
      downloadStatus = v;
    },
    speech: (v: string) => {
      speech = v;
    },
  };
}

test("NanoGPT discovers its image models without authentication and sends the selected generation fields", async () => {
  const h = setup();
  const adapter = adapterOf(h, "image");
  expect(adapter.providerMatch(h.provider)).toBe(true);
  expect(await adapter.models(h.provider)).toEqual([
    "nano-image",
    "nano-other",
  ]);
  expect(h.requests[0]?.headers.get("authorization")).toBeNull();
  const ctx = h.ctx();
  ctx.selection.options = { size: "1024x1024", response_format: "b64_json" };
  const result = await adapter.run({ text: "a cat" }, ctx);
  expect(result.status).toBe("ok");
  expect(result.media?.bytes).toEqual(png);
  expect(result.media?.mediaType).toBe("image/png");
  expect(h.requests[1]?.path).toBe("/v1/images/generations");
  expect(h.requests[1]?.body).toEqual({
    model: "nano-image",
    prompt: "a cat",
    n: 1,
    size: "1024x1024",
    response_format: "b64_json",
  });
});

test("NanoGPT signed URLs are downloaded immediately without passing the API credential to the image host", async () => {
  const h = setup();
  h.image({ url: "https://cdn.example.test/result.png?signature=temporary" });
  const ctx = h.ctx();
  ctx.selection.options = { response_format: "url" };
  const result = await adapterOf(h, "image").run({ text: "a cat" }, ctx);
  expect(result.status).toBe("ok");
  expect(result.media?.bytes).toEqual(png);
  expect(result.url).toBeUndefined();
  expect(h.requests[1]?.headers.get("authorization")).toBeNull();
  expect(JSON.stringify(result)).not.toContain("signature");
});

test("an expired NanoGPT URL returns a useful error without keeping a broken signed link", async () => {
  const h = setup();
  const image = adapterOf(h, "image");
  h.image({ url: "https://cdn.example.test/result.png?signature=private" });
  for (const status of [403, 404, 410]) {
    h.downloadStatus(status);
    const result = await image.run({ text: "a cat" }, h.ctx());
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("image_download_failed");
    expect(result.output).toContain("expired");
    expect(result.media).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("signature");
  }
});

test("generic providers use their configured models and OpenAI image and speech endpoints", async () => {
  const h = setup();
  const provider = {
    ...h.provider,
    baseUrl: "https://custom.example.test/v1/",
  };
  for (const adapter of h.adapters) {
    if (adapter.slot === "stt") continue;
    expect(await adapter.models(provider)).toEqual(provider.models);
    const ctx = h.ctx(provider);
    ctx.selection.model = `generic-${adapter.slot}`;
    ctx.selection.options = { voice: "nova" };
    const result = await adapter.run({ text: "hello" }, ctx);
    expect(result.status).toBe("ok");
    expect(result.media?.mediaType).toBe(
      adapter.slot === "tts" ? "audio/mpeg" : "image/png",
    );
  }
  expect(h.requests.map((r) => r.path)).toEqual([
    "/v1/images/generations",
    "/v1/audio/speech",
  ]);
  expect(h.requests[1]?.body).toEqual({
    model: "generic-tts",
    input: "hello",
    voice: "nova",
    response_format: "mp3",
  });
});

test("OpenAI transcription sends the audio as multipart and returns only the transcript", async () => {
  const h = setup();
  const stt = adapterOf(h, "stt");
  const ctx = h.ctx();
  ctx.selection.model = "gpt-4o-transcribe";
  ctx.attachment = new Blob(["RIFF0000WAVEdata"], { type: "audio/wav" });
  const result = await stt.run({ text: "transcribe" }, ctx);
  expect(result.status).toBe("ok");
  expect(result.output).toBe("transcribed words");
  const request = h.requests[0];
  expect(request?.path).toBe("/v1/audio/transcriptions");
  expect(request?.headers.get("content-type")).toContain("multipart/form-data");
  expect(request?.headers.get("authorization")).toBe("Bearer fake-key");
});

test("bad credentials, invalid images, oversized responses and cancellation fail without echoing upstream text", async () => {
  const h = setup();
  const image = adapterOf(h, "image");
  for (const status of [401, 403, 429, 500]) {
    h.status(status);
    const result = await image.run({ text: "a cat" }, h.ctx());
    expect(result.status).toBe("error");
    expect(JSON.stringify(result)).not.toContain("secret credential");
  }
  h.status(200);
  for (const one of [
    {},
    { b64_json: "not base64!" },
    { b64_json: Buffer.from("<svg/>").toString("base64") },
    {
      b64_json: Buffer.concat([
        png,
        Buffer.alloc(LIMITS.attachmentBytes + 1 - png.length),
      ]).toString("base64"),
    },
  ]) {
    h.image(one);
    expect((await image.run({ text: "a cat" }, h.ctx())).status).toBe("error");
  }
  const ctx = h.ctx();
  ctx.signal = AbortSignal.abort();
  expect((await image.run({ text: "a cat" }, ctx)).status).toBe("error");
  expect(
    (await image.run({ attachmentId: "att_missing" }, h.ctx())).status,
  ).toBe("error");
  const tts = adapterOf(h, "tts");
  for (const speech of ["<svg/>", `ID3${"x".repeat(LIMITS.attachmentBytes)}`]) {
    h.speech(speech);
    expect((await tts.run({ text: "hello" }, h.ctx())).status).toBe("error");
  }
});

test("local keyless OpenAI-compatible STT (Speaches, whisper.cpp, Parakeet) receives language and prompt, and nothing empty", async () => {
  const forms: { path: string; auth: string | null; form: FormData }[] = [];
  let transcript = "Hallo BokyBot";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      forms.push({
        path: new URL(req.url).pathname,
        auth: req.headers.get("authorization"),
        form: await req.formData(),
      });
      return Response.json({ text: transcript });
    },
  });
  cleanups.push(() => server.stop(true));
  const [stt] = openAiCapabilityAdapters({
    // A keyless local server: the transport adds no credential.
    providerFetch: () => (url, init) => {
      const original = new URL(url);
      return fetch(`${server.url.origin}${original.pathname}`, init);
    },
  }).filter((adapter) => adapter.slot === "stt");
  if (!stt) throw new Error("no stt adapter");
  const local: Provider = {
    ...fixtures.provider,
    kind: "openai-compatible",
    baseUrl: "http://127.0.0.1:8000/v1",
    auth: "none",
    models: ["Systran/faster-whisper-small.en", "parakeet-tdt-0.6b-v3"],
  };
  expect(stt.providerMatch(local)).toBe(true);
  const ctx = (): CapabilityContext => ({
    userId: local.userId,
    provider: local,
    selection: { providerId: local.id, model: "parakeet-tdt-0.6b-v3" },
    signal: AbortSignal.timeout(2000),
    tainted: false,
    attachment: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], {
      type: "audio/webm",
    }),
  });

  const hinted = await stt.run(
    {
      text: "Transcribe the recording.",
      language: "af",
      prompt: "BokyBot, Hilda",
    },
    ctx(),
  );
  expect(hinted.status).toBe("ok");
  expect(hinted.output).toBe("Hallo BokyBot");
  expect(forms[0]?.path).toBe("/v1/audio/transcriptions");
  expect(forms[0]?.auth).toBeNull();
  expect(forms[0]?.form.get("model")).toBe("parakeet-tdt-0.6b-v3");
  expect(forms[0]?.form.get("language")).toBe("af");
  expect(forms[0]?.form.get("prompt")).toBe("BokyBot, Hilda");
  const file = forms[0]?.form.get("file");
  expect(file instanceof File ? file.name : "").toBe("audio.webm");

  await stt.run({ text: "Transcribe the recording." }, ctx());
  expect(forms[1]?.form.has("language")).toBe(false);
  expect(forms[1]?.form.has("prompt")).toBe(false);

  // An empty transcript is "no speech", never an empty message.
  transcript = "  ";
  const silent = await stt.run({ text: "Transcribe the recording." }, ctx());
  expect(silent.status).toBe("error");
  expect(silent.error?.code).toBe("no_speech");
});

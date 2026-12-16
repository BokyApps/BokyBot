/**
 * OB-78a: the recipe engine against a fake HTTP server. Each response and auth kind has
 * its own test, plus async polling with injected timers, models, error classes and the
 * diagnosis Boss's `recipe_test` reads (OB-78c).
 */
import { expect, test } from "bun:test";
import type { Recipe, RecipeRequest } from "@bokybot/protocol";
import type { PinnedFetch, PinnedInit } from "../../net/egress.ts";
import {
  type RecipeRunOptions,
  recipeModels,
  runRecipe,
  validateRecipe,
} from "./engine.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfQAAAAASUVORK5CYII=",
  "base64",
);
const mp3 = Buffer.from("ID3recipe-audio");
const mp4 = Buffer.from([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
]);
const HOST = "api.example.test";

interface Sent {
  url: string;
  init: PinnedInit;
  addresses: readonly string[];
}

function makeRecipe(overrides: Partial<Recipe>): Recipe {
  const merged = {
    format: "bokybot.recipe/1",
    name: "Test recipe",
    service: "nanogpt",
    slot: "image",
    hosts: [HOST],
    auth: { kind: "bearer" },
    models: { default: "test-model", static: ["test-model"] },
    request: {
      method: "POST",
      path: "/v1/echo",
      encoding: "json",
      body: { prompt: "{{prompt}}", model: "{{model}}" },
    },
    response: { text: "$.answer" },
    ...overrides,
  };
  const checked = validateRecipe(merged);
  if (!checked.ok)
    throw new Error(`test recipe is invalid: ${checked.errors.join("; ")}`);
  return checked.recipe;
}

function setup(handler: (url: string, init: PinnedInit) => Response) {
  const sent: Sent[] = [];
  const fetchFn: PinnedFetch = async (url, init, addresses) => {
    sent.push({ url, init, addresses });
    // Thrown errors become a failed fetch, as `pinnedFetch` would.
    return handler(url, init);
  };
  const options = (
    extra: Partial<RecipeRunOptions> = {},
  ): RecipeRunOptions => ({
    key: "secret-key",
    tiedHosts: [HOST, "cdn.example.test"],
    model: "test-model",
    slot: "image",
    signal: AbortSignal.timeout(5000),
    fetch: fetchFn,
    lookup: async () => ["93.184.216.34"],
    ...extra,
  });
  return { sent, options };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const text = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/plain" } });

test("a recipe with an unknown placeholder, a host in its path or an auth header is refused in plain words", () => {
  const valid = {
    format: "bokybot.recipe/1",
    name: "NanoGPT images",
    service: "nanogpt",
    slot: "image",
    hosts: [HOST],
    auth: { kind: "bearer" },
    models: { default: "flux-dev", static: ["flux-dev"] },
    request: {
      method: "POST",
      path: "/v1/images",
      encoding: "json",
      body: { prompt: "{{prompt}}", model: "{{model}}" },
    },
    response: { image_base64: "$.data[0].b64_json" },
  };
  expect(validateRecipe(valid).ok).toBe(true);
  for (const [mutate, expected] of [
    [
      (r: typeof valid) => {
        r.request.path = "https://evil.example/steal";
      },
      "request.path",
    ],
    [
      (r: typeof valid) => {
        r.request.path = "/v1/../../admin";
      },
      "request.path",
    ],
    [
      (r: typeof valid) => {
        r.request.body = { prompt: "{{secret}}" } as typeof r.request.body;
      },
      "body",
    ],
    [
      (r: typeof valid) => {
        (r.request as Record<string, unknown>).headers = {
          Authorization: "secret",
        };
      },
      "authorization",
    ],
    [
      (r: typeof valid) => {
        r.request.path = "/{{prompt}}/images";
      },
      "request.path",
    ],
  ] as const) {
    const copy = structuredClone(valid) as typeof valid;
    mutate(copy);
    const checked = validateRecipe(copy);
    expect(checked.ok).toBe(false);
    if (checked.ok) continue;
    expect(checked.errors.join(" ")).toContain(expected);
  }
});

test("a bearer key goes in Authorization and the answer's text is clean and clipped", async () => {
  const h = setup(() => json({ answer: "Hello from the service." }));
  const recipe = makeRecipe({ response: { text: "$.answer" } });
  const result = await runRecipe(
    recipe,
    { text: 'A "quoted" }} prompt' },
    h.options(),
  );
  expect(result.status).toBe("ok");
  expect(result.output).toBe("Hello from the service.");
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0]?.url).toBe(`https://${HOST}/v1/echo`);
  expect(h.sent[0]?.init.headers.authorization).toBe("Bearer secret-key");
  expect(h.sent[0]?.init.redirect).toBe("manual");
  // The value is a JSON string: quotes and braces inside it cannot break the body.
  expect(JSON.parse(String(h.sent[0]?.init.body))).toEqual({
    prompt: 'A "quoted" }} prompt',
    model: "test-model",
  });
  expect(JSON.stringify(result)).not.toContain("secret-key");
});

test("a header key, a query key and a basic key each go where their auth kind says", async () => {
  for (const [auth, check] of [
    [
      { kind: "header", name: "x-api-key" },
      (sent: Sent) => sent.init.headers["x-api-key"],
    ],
    [
      { kind: "query", param: "api_key" },
      (sent: Sent) => new URL(sent.url).searchParams.get("api_key"),
    ],
    [
      { kind: "basic" },
      (sent: Sent) =>
        sent.init.headers.authorization ===
        `Basic ${Buffer.from("secret-key:").toString("base64")}`
          ? "ok"
          : undefined,
    ],
  ] as const) {
    const h = setup(() => json({ answer: "ok" }));
    const recipe = makeRecipe({ auth: auth as Recipe["auth"] });
    const result = await runRecipe(recipe, { text: "hello" }, h.options());
    expect(result.status).toBe("ok");
    expect(check(h.sent[0] as Sent)).toBeTruthy();
    expect(h.sent[0]?.init.headers.authorization ?? "").not.toContain(
      "secret-key",
    );
  }
});

test("a model uses its default, and a size and voice come from the selection", async () => {
  const h = setup(() => json({ answer: "ok" }));
  const recipe = makeRecipe({
    request: {
      method: "POST",
      path: "/v1/echo?size={{size|1024x1024}}&voice={{voice|alloy}}",
      encoding: "json",
      body: { model: "{{model}}", prompt: "{{prompt}}" },
    },
  });
  await runRecipe(recipe, { text: "a red apple" }, h.options());
  const url = new URL(h.sent[0]?.url ?? "");
  expect(url.searchParams.get("size")).toBe("1024x1024");
  expect(url.searchParams.get("voice")).toBe("alloy");
  await runRecipe(
    recipe,
    { text: "a red apple" },
    h.options({ size: "512x512", voice: "eve" }),
  );
  const chosen = new URL(h.sent[1]?.url ?? "");
  expect(chosen.searchParams.get("size")).toBe("512x512");
  expect(chosen.searchParams.get("voice")).toBe("eve");
});

test("an inline base64 image and an audio file become typed media", async () => {
  const h = setup((url) =>
    url.endsWith("/v1/speech")
      ? new Response(new Uint8Array(mp3))
      : json({ data: [{ b64_json: png.toString("base64") }] }),
  );
  const image = await runRecipe(
    makeRecipe({ response: { image_base64: "$.data[0].b64_json" } }),
    { text: "a red apple" },
    h.options(),
  );
  expect(image.status).toBe("ok");
  expect(image.media?.bytes).toEqual(new Uint8Array(png));
  expect(image.media?.mediaType).toBe("image/png");
  const speech = await runRecipe(
    makeRecipe({
      slot: "tts",
      request: { method: "POST", path: "/v1/speech", encoding: "none" },
      response: { audio_binary: true },
    }),
    { text: "hello" },
    h.options(),
  );
  expect(speech.status).toBe("ok");
  expect(speech.media?.bytes).toEqual(new Uint8Array(mp3));
  expect(speech.media?.mediaType).toBe("audio/mpeg");
});

test("an image URL and a video URL are fetched without the key and stored as media", async () => {
  const h = setup((url) => {
    if (url === `https://${HOST}/v1/image`)
      return json({ image: "https://cdn.example.test/i.png" });
    if (url === `https://${HOST}/v1/video`)
      return json({ video: "https://cdn.example.test/v.mp4" });
    if (url === "https://cdn.example.test/i.png")
      return new Response(new Uint8Array(png));
    if (url === "https://cdn.example.test/v.mp4")
      return new Response(new Uint8Array(mp4));
    return text("not found", 404);
  });
  const image = await runRecipe(
    makeRecipe({
      request: { method: "GET", path: "/v1/image", encoding: "none" },
      response: { image_url: "$.image" },
    }),
    {},
    h.options(),
  );
  expect(image.status).toBe("ok");
  expect(image.media?.mediaType).toBe("image/png");
  const video = await runRecipe(
    makeRecipe({
      slot: "video",
      request: { method: "GET", path: "/v1/video", encoding: "none" },
      response: { video_url: "$.video" },
    }),
    {},
    h.options(),
  );
  expect(video.status).toBe("ok");
  expect(video.media?.mediaType).toBe("video/mp4");
  for (const sent of h.sent.filter((s) => s.url.includes("cdn.example")))
    expect(sent.init.headers.authorization).toBeUndefined();
});

test("a base64 audio answer becomes audio media", async () => {
  const h = setup(() => json({ audio: Buffer.from(mp3).toString("base64") }));
  const result = await runRecipe(
    makeRecipe({ slot: "stt", response: { audio_base64: "$.audio" } }),
    { text: "hello" },
    h.options(),
  );
  expect(result.status).toBe("ok");
  expect(result.media?.mediaType).toBe("audio/mpeg");
});

test("a multipart transcription sends the model and the file, and reads only the text", async () => {
  let body: Uint8Array | undefined;
  let contentType = "";
  const h = setup((_url, init) => {
    body = init.body instanceof Uint8Array ? init.body : undefined;
    contentType = init.headers["content-type"] ?? "";
    return json({ text: "transcribed words" });
  });
  const recipe = makeRecipe({
    slot: "stt",
    request: {
      method: "POST",
      path: "/v1/speech-to-text",
      encoding: "multipart",
      body: { model: "{{model}}", file: "{{audio}}" },
    },
    response: { text: "$.text" },
  });
  const result = await runRecipe(
    recipe,
    {},
    h.options({
      attachment: new Blob(["RIFF0000WAVEdata"], { type: "audio/wav" }),
    }),
  );
  expect(result.status).toBe("ok");
  expect(result.output).toBe("transcribed words");
  expect(contentType).toStartWith("multipart/form-data; boundary=");
  const decoded = new TextDecoder().decode(body);
  expect(decoded).toContain("test-model");
  expect(decoded).toContain("RIFF0000WAVEdata");
});

test("search results keep only http(s) links and show title and snippet as text", async () => {
  const h = setup(() =>
    json({
      results: [
        { title: "A result", url: "https://example.com/a", text: "A snippet" },
        { title: "Script", url: "javascript:alert(1)", text: "no" },
        { title: "No link", text: "dropped" },
      ],
    }),
  );
  const result = await runRecipe(
    makeRecipe({
      slot: "web_search",
      response: {
        results: {
          from: "$.results[*]",
          title: "$.title",
          url: "$.url",
          snippet: "$.text",
        },
      },
    }),
    { text: "the news" },
    h.options(),
  );
  expect(result.status).toBe("ok");
  expect(result.output).toBe(
    "1. [A result](https://example.com/a)\n   A snippet",
  );
  expect(result.output).not.toContain("javascript:");
});

test("an async recipe submits, polls with injected time and downloads the video without the key", async () => {
  let polls = 0;
  const h = setup((url) => {
    if (url === `https://${HOST}/submit`) return json({ id: "job_1" });
    if (url === `https://${HOST}/poll/job_1`) {
      polls += 1;
      return polls === 1
        ? json({ data: { status: "RUNNING" } })
        : json({
            data: {
              status: "COMPLETED",
              output: { video: { url: "https://cdn.example.test/v.mp4" } },
            },
          });
    }
    if (url === "https://cdn.example.test/v.mp4")
      return new Response(new Uint8Array(mp4));
    return text("not found", 404);
  });
  let now = 0;
  const sleeps: number[] = [];
  const recipe = makeRecipe({
    slot: "video",
    request: { method: "POST", path: "/submit", encoding: "none" },
    async: {
      id: "$.id",
      poll: {
        method: "GET",
        path: "/poll/{{job.id}}",
        encoding: "none",
      } as RecipeRequest,
      done: { path: "$.data.status", equals: ["COMPLETED"] },
      failed: { path: "$.data.status", equals: ["FAILED"] },
      every_seconds: 5,
      max_seconds: 60,
    },
    response: { video_url: "$.data.output.video.url" },
  });
  const result = await runRecipe(
    recipe,
    { text: "a marble rolling" },
    h.options({
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      diagnose: true,
    }),
  );
  expect(result.status).toBe("ok");
  expect(result.media?.mediaType).toBe("video/mp4");
  expect(polls).toBe(2);
  expect(sleeps).toEqual([5000]);
  expect(result.diagnosis?.polls).toBe(2);
  expect(result.diagnosis?.calls.map((call) => call.status)).toEqual([
    200, 200, 200,
  ]);
  const media = h.sent.find((s) => s.url.includes("cdn.example.test"));
  expect(media?.init.headers.authorization).toBeUndefined();
});

test("an async recipe that runs past its deadline reports a timeout", async () => {
  const h = setup((url) =>
    url.endsWith("/submit")
      ? json({ id: "job_1" })
      : json({ status: "RUNNING" }),
  );
  let now = 0;
  const recipe = makeRecipe({
    slot: "video",
    request: { method: "POST", path: "/submit", encoding: "none" },
    async: {
      id: "$.id",
      poll: { method: "GET", path: "/poll/{{job.id}}", encoding: "none" },
      done: { path: "$.status", equals: ["DONE"] },
      every_seconds: 5,
      max_seconds: 12,
    },
    response: { video_url: "$.url" },
  });
  const result = await runRecipe(
    recipe,
    {},
    h.options({
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      diagnose: true,
    }),
  );
  expect(result.status).toBe("error");
  expect(result.error?.code).toBe("recipe_timeout");
  expect(result.diagnosis?.errorClass).toBe("timeout");
});

test("a live model list reads ids with the key and caps what it returns", async () => {
  const h = setup(() =>
    json({
      data: [
        { id: "one" },
        { id: "two" },
        { id: "two" },
        { id: 3 },
        { id: "" },
      ],
    }),
  );
  const recipe = makeRecipe({
    models: {
      list: {
        request: { method: "GET", path: "/models", encoding: "none" },
        ids: "$.data[*].id",
      },
      default: "one",
    },
  });
  const models = await recipeModels(recipe, {
    key: "secret-key",
    tiedHosts: [HOST],
    signal: AbortSignal.timeout(5000),
    fetch: async (url, init) => {
      h.sent.push({ url, init, addresses: ["93.184.216.34"] });
      return json({ data: [{ id: "one" }, { id: "two" }, { id: "two" }] });
    },
    lookup: async () => ["93.184.216.34"],
  });
  expect(models).toEqual(["one", "two"]);
  expect(h.sent[0]?.init.headers.authorization).toBe("Bearer secret-key");
});

test("every failure class has its own fixed sentence and never echoes the service's words", async () => {
  const cases = [
    [401, "recipe_auth"],
    [429, "recipe_quota"],
    [400, "recipe_bad_request"],
    [404, "recipe_not_found"],
    [408, "recipe_timeout"],
    [503, "recipe_server"],
  ] as const;
  for (const [status, code] of cases) {
    const h = setup(() =>
      json({ error: { message: "the key sk-live-123 is invalid" } }, status),
    );
    const result = await runRecipe(
      makeRecipe({ response: { text: "$.answer", error: "$.error.message" } }),
      { text: "hello" },
      h.options(),
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe(code);
    expect(result.output).not.toContain("sk-live-123");
    expect(JSON.stringify(result)).not.toContain("sk-live-123");
  }
});

test("a malformed or oversized answer is a shape failure, not a partial result", async () => {
  for (const body of [
    () => new Response("not json"),
    () => json({ data: [] }),
    () =>
      new Response("x".repeat(9 * 1024 * 1024), {
        headers: { "content-type": "application/json" },
      }),
  ]) {
    const h = setup(body);
    const result = await runRecipe(
      makeRecipe({ response: { image_base64: "$.data[0].b64_json" } }),
      { text: "hello" },
      h.options(),
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("recipe_shape");
  }
});

test("the diagnosis reports which fields were found and the answer's keys and types, never a value", async () => {
  const h = setup(() =>
    json({
      answer: "a secret value nobody should read",
      extra: { count: 2, flag: true },
      list: [1, 2],
    }),
  );
  const result = await runRecipe(
    makeRecipe({ response: { text: "$.answer" } }),
    { text: "hello" },
    h.options({ diagnose: true }),
  );
  expect(result.status).toBe("ok");
  const shape = JSON.stringify(result.diagnosis?.calls[0]?.shape);
  expect(shape).toContain('"answer"');
  expect(shape).toContain('"string"');
  expect(shape).not.toContain("a secret value");
  expect(result.diagnosis?.fields).toContainEqual({
    name: "response.text",
    found: true,
  });
});

test("voice dictation: optional placeholders are dropped from JSON, form and query when absent", async () => {
  const recipe = (request: RecipeRequest) =>
    makeRecipe({
      slot: "stt",
      request,
      response: { text: "$.text" },
    });
  const { sent, options } = setup(() => json({ text: "hello" }));
  const run = (r: Recipe, input: Record<string, unknown>) =>
    runRecipe(r, input, options({ slot: "stt" }));

  const jsonRecipe = recipe({
    method: "POST",
    path: "/v1/stt?lang={{language}}&fixed=1",
    encoding: "json",
    body: { model: "{{model}}", config: { language: "{{language}}" } },
  });
  expect((await run(jsonRecipe, {})).status).toBe("ok");
  expect(new URL(sent[0]?.url ?? "").search).toBe("?fixed=1");
  expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
    model: "test-model",
    config: {},
  });
  await run(jsonRecipe, { language: "af" });
  expect(new URL(sent[1]?.url ?? "").searchParams.get("lang")).toBe("af");
  expect(JSON.parse(String(sent[1]?.init.body))).toEqual({
    model: "test-model",
    config: { language: "af" },
  });

  const formRecipe = recipe({
    method: "POST",
    path: "/v1/stt",
    encoding: "form",
    body: { model: "{{model}}", prompt: "{{vocabulary}}" },
  });
  await run(formRecipe, {});
  expect(String(sent[2]?.init.body)).toBe("model=test-model");
  await run(formRecipe, { prompt: "BokyBot, Hilda" });
  expect(String(sent[3]?.init.body)).toBe(
    "model=test-model&prompt=BokyBot%2C+Hilda",
  );
});

test("voice dictation: token auth and a binary body send the clip as-is with its own type", async () => {
  const recipe = makeRecipe({
    slot: "stt",
    auth: { kind: "token" },
    request: {
      method: "POST",
      path: "/v1/listen?model={{model}}",
      encoding: "binary",
      body: "{{audio}}",
    },
    response: { text: "$.t" },
  });
  const { sent, options } = setup(() => json({ t: "hi there" }));
  const clip = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/ogg" });
  const result = await runRecipe(
    recipe,
    {},
    options({ slot: "stt", attachment: clip }),
  );
  expect(result.status).toBe("ok");
  expect(result.output).toBe("hi there");
  const headers = sent[0]?.init.headers as Record<string, string>;
  expect(headers.authorization).toBe("Token secret-key");
  expect(headers["content-type"]).toBe("audio/ogg");
  expect(sent[0]?.init.body).toEqual(new Uint8Array([1, 2, 3, 4]));
  // No clip: refused before anything is sent.
  const missing = await runRecipe(recipe, {}, options({ slot: "stt" }));
  expect(missing.status).toBe("error");
  expect(sent).toHaveLength(1);
});

import { expect, test } from "bun:test";
import {
  capabilitySourceKey,
  parseRecipeJsonPath,
  parseRecipePlaceholder,
  RECIPE_LIMITS,
  Recipe,
  recipePlaceholders,
} from "./index.ts";

const base = {
  format: "bokybot.recipe/1",
  name: "NanoGPT images",
  service: "nanogpt",
  slot: "image",
  hosts: ["nano-gpt.com"],
  auth: { kind: "bearer" },
  models: { default: "flux-dev", static: ["flux-dev"] },
  request: {
    method: "POST",
    path: "/api/v1/images/generations",
    encoding: "json",
    body: { prompt: "{{prompt}}", model: "{{model}}" },
  },
  response: { image_base64: "$.data[0].b64_json" },
};

const withRecipe = (patch: Record<string, unknown>) => ({
  ...base,
  ...patch,
});

test("the design's example recipe validates, with every field the engine needs", () => {
  const parsed = Recipe.safeParse(
    withRecipe({
      response: {
        image_base64: "$.data[0].b64_json",
        error: "$.error.message",
      },
      models: {
        default: "flux-dev",
        list: {
          request: {
            method: "GET",
            path: "/api/v1/image-models",
            encoding: "none",
          },
          ids: "$.data[*].id",
        },
      },
      test: { prompt: "A red apple on a white table" },
    }),
  );
  expect(parsed.success).toBe(true);
});

test("a recipe may not hold an unknown field, a non-whitelisted placeholder or a malformed brace", () => {
  const cases: Record<string, unknown>[] = [
    withRecipe({ surprise: true }),
    withRecipe({
      request: {
        ...base.request,
        body: { prompt: "{{secret}}" },
      },
    }),
    withRecipe({
      request: {
        ...base.request,
        body: { prompt: "{{prompt}" },
      },
    }),
    withRecipe({
      request: { ...base.request, body: { prompt: "{{prompt|}" } },
    }),
    withRecipe({
      request: {
        ...base.request,
        body: { prompt: "{{prompt|a{b}}" },
      },
    }),
  ];
  for (const one of cases) expect(Recipe.safeParse(one).success).toBe(false);
});

test("a path may not name a scheme, a host, a traversal or put a placeholder first", () => {
  for (const path of [
    "https://evil.example/steal",
    "//evil.example/steal",
    "/v1/../../admin",
    "/v1/%2e%2e/admin",
    "/{{prompt}}/images",
    "/v1/images#fragment",
    "/v1/images?x=a b",
    "v1/images",
  ]) {
    expect(
      Recipe.safeParse(withRecipe({ request: { ...base.request, path } }))
        .success,
    ).toBe(false);
  }
});

test("constant headers may not set auth or framing headers, and auth may not collide with one", () => {
  const requestHeaders = (headers: Record<string, string>) =>
    withRecipe({ request: { ...base.request, headers } });
  expect(
    Recipe.safeParse(requestHeaders({ "Api-Revision": "1" })).success,
  ).toBe(true);
  for (const name of [
    "Authorization",
    "Cookie",
    "Host",
    "Content-Length",
    "Transfer-Encoding",
  ])
    expect(Recipe.safeParse(requestHeaders({ [name]: "x" })).success).toBe(
      false,
    );
  expect(
    Recipe.safeParse(
      withRecipe({
        auth: { kind: "header", name: "X-Api-Key" },
        request: { ...base.request, headers: { "x-api-key": "other" } },
      }),
    ).success,
  ).toBe(false);
  expect(
    Recipe.safeParse(withRecipe({ auth: { kind: "header", name: "Host" } }))
      .success,
  ).toBe(false);
  expect(
    Recipe.safeParse(withRecipe({ auth: { kind: "query", param: "key" } }))
      .success,
  ).toBe(true);
});

test("the body cap, the header count and the async ceiling are enforced", () => {
  expect(
    Recipe.safeParse(
      withRecipe({
        request: {
          ...base.request,
          body: { prompt: "x".repeat(RECIPE_LIMITS.bodyBytes) },
        },
      }),
    ).success,
  ).toBe(false);
  expect(
    Recipe.safeParse(
      withRecipe({
        auth: { kind: "header", name: "X-Api-Key" },
        request: {
          ...base.request,
          headers: Object.fromEntries(
            Array.from({ length: 9 }, (_, i) => [`X-H${i}`, "1"]),
          ),
        },
      }),
    ).success,
  ).toBe(false);
  expect(
    Recipe.safeParse(
      withRecipe({
        async: {
          id: "$.id",
          poll: { method: "GET", path: "/jobs/{{job.id}}", encoding: "none" },
          done: { path: "$.status", equals: ["done"] },
          max_seconds: RECIPE_LIMITS.pollMaxSeconds + 1,
        },
      }),
    ).success,
  ).toBe(false);
});

test("exactly one response kind, and results name the array they read", () => {
  expect(Recipe.safeParse(base).success).toBe(true);
  expect(
    Recipe.safeParse(
      withRecipe({
        response: {
          image_base64: "$.data[0].b64_json",
          text: "$.text",
        },
      }),
    ).success,
  ).toBe(false);
  expect(
    Recipe.safeParse(withRecipe({ response: { results: {} } })).success,
  ).toBe(false);
  expect(
    Recipe.safeParse(
      withRecipe({
        response: {
          results: { from: "$.results[*]", title: "$.title", url: "$.url" },
        },
      }),
    ).success,
  ).toBe(true);
});

test("a model list is static or live, and its default is one of them", () => {
  expect(
    Recipe.safeParse(
      withRecipe({
        models: {
          static: ["a"],
          list: {
            request: { method: "GET", path: "/models", encoding: "none" },
            ids: "$.data[*].id",
          },
        },
      }),
    ).success,
  ).toBe(false);
  expect(
    Recipe.safeParse(withRecipe({ models: { default: "b", static: ["a"] } }))
      .success,
  ).toBe(false);
  expect(Recipe.safeParse(withRecipe({ models: {} })).success).toBe(false);
});

test("job.id is only for the poll, audio only a multipart part, model only with models", () => {
  expect(
    Recipe.safeParse(
      withRecipe({
        request: { ...base.request, path: "/jobs/{{job.id}}" },
      }),
    ).success,
  ).toBe(false);
  expect(
    Recipe.safeParse(
      withRecipe({
        request: {
          method: "POST",
          path: "/audio",
          encoding: "json",
          body: { file: "{{audio}}" },
        },
      }),
    ).success,
  ).toBe(false);
  expect(
    Recipe.safeParse(
      withRecipe({
        request: {
          method: "POST",
          path: "/audio",
          encoding: "multipart",
          body: { file: "prefix-{{audio}}" },
        },
      }),
    ).success,
  ).toBe(false);
  expect(
    Recipe.safeParse(
      withRecipe({
        models: undefined,
        request: {
          ...base.request,
          body: { model: "{{model}}", prompt: "{{prompt}}" },
        },
      }),
    ).success,
  ).toBe(false);
});

test("the JSON path subset reads keys, indexes and one wildcard, and nothing else", () => {
  expect(parseRecipeJsonPath("$.data[0].b64_json")).toEqual([
    { kind: "key", key: "data" },
    { kind: "index", index: 0 },
    { kind: "key", key: "b64_json" },
  ]);
  expect(parseRecipeJsonPath("$.data[*].id")).toEqual([
    { kind: "key", key: "data" },
    { kind: "wildcard" },
    { kind: "key", key: "id" },
  ]);
  for (const bad of [
    "$",
    "$.",
    "$..a",
    "$.a..b",
    "$.a[",
    "$.a[-1]",
    "$.a[1:2]",
    "$.a[*].b[*]",
    "$.a[?(@.b)]",
    "data.id",
  ])
    expect(parseRecipeJsonPath(bad)).toBeNull();
});

test("a placeholder has a whitelisted name and an optional short literal default", () => {
  expect(parseRecipePlaceholder("size|1024x1024")).toEqual({
    name: "size",
    fallback: "1024x1024",
  });
  expect(parseRecipePlaceholder("job.id")).toEqual({ name: "job.id" });
  for (const bad of ["secret", "prompt|", "prompt|a}b", "PROMPT", ""])
    expect(parseRecipePlaceholder(bad)).toBeNull();
  expect(recipePlaceholders("a {{prompt}} and {{size|1}}")).toHaveLength(2);
  expect(recipePlaceholders("{{prompt")).toBeNull();
});

test("a recipe source key is stable and names both the recipe and the key", () => {
  expect(
    capabilitySourceKey({
      kind: "recipe",
      recipeId: "nanogpt-images",
      vaultItemId: "vlt_0123456789abcdefghjkmnpqrs",
    }),
  ).toBe("recipe:nanogpt-images:vlt_0123456789abcdefghjkmnpqrs");
});

const stt = {
  ...base,
  name: "Dictation",
  service: "deepgram",
  slot: "stt",
  hosts: ["api.deepgram.com"],
  models: { default: "nova-3", static: ["nova-3", "nova-2"] },
  response: { text: "$.results.channels[0].alternatives[0].transcript" },
};
const sttRequest = (request: Record<string, unknown>) =>
  Recipe.safeParse({ ...stt, request }).success;

test("voice dictation: token auth and a raw binary audio body validate (Deepgram)", () => {
  expect(
    Recipe.safeParse({
      ...stt,
      auth: { kind: "token" },
      request: {
        method: "POST",
        path: "/v1/listen?model={{model}}&language={{language|multi}}",
        encoding: "binary",
        body: "{{audio}}",
      },
    }).success,
  ).toBe(true);
  // A binary body is exactly the clip, never text and never a GET.
  expect(
    sttRequest({
      method: "POST",
      path: "/v1/listen",
      encoding: "binary",
      body: "{{text}}",
    }),
  ).toBe(false);
  expect(
    sttRequest({ method: "POST", path: "/v1/listen", encoding: "binary" }),
  ).toBe(false);
  expect(
    sttRequest({
      method: "GET",
      path: "/v1/listen",
      encoding: "binary",
      body: "{{audio}}",
    }),
  ).toBe(false);
  expect(
    Recipe.safeParse({ ...stt, auth: { kind: "token", name: "x" } }).success,
  ).toBe(false);
});

test("voice dictation: optional placeholders without a default are only whole query values or whole fields", () => {
  expect(parseRecipePlaceholder("language")).toEqual({ name: "language" });
  expect(parseRecipePlaceholder("vocabulary")).toEqual({
    name: "vocabulary",
  });
  // Allowed: a whole query value, a whole multipart/JSON field, or any spot with a default.
  for (const request of [
    {
      method: "POST",
      path: "/v1/listen?model={{model}}&language={{language}}",
      encoding: "binary",
      body: "{{audio}}",
    },
    {
      method: "POST",
      path: "/v1/audio/transcriptions",
      encoding: "multipart",
      body: {
        model: "{{model}}",
        file: "{{audio}}",
        language: "{{language}}",
        prompt: "{{vocabulary}}",
      },
    },
    {
      method: "POST",
      path: "/v1/stt",
      encoding: "json",
      body: { config: { lang: "{{language}}" } },
    },
    {
      method: "POST",
      path: "/v1/listen?lang=x-{{language|en}}",
      encoding: "binary",
      body: "{{audio}}",
    },
  ]) {
    expect(sttRequest(request)).toBe(true);
  }
  // Refused: spliced into other text, a path segment, a query key or an array item.
  for (const request of [
    {
      method: "POST",
      path: "/v1/listen?language=x-{{language}}",
      encoding: "binary",
      body: "{{audio}}",
    },
    {
      method: "POST",
      path: "/v1/listen/{{language}}",
      encoding: "binary",
      body: "{{audio}}",
    },
    {
      method: "POST",
      path: "/v1/listen?{{language}}=1",
      encoding: "binary",
      body: "{{audio}}",
    },
    {
      method: "POST",
      path: "/v1/audio/transcriptions",
      encoding: "multipart",
      body: { file: "{{audio}}", prompt: "Terms: {{vocabulary}}" },
    },
    {
      method: "POST",
      path: "/v1/stt",
      encoding: "json",
      body: { langs: ["{{language}}"] },
    },
  ]) {
    expect(sttRequest(request)).toBe(false);
  }
});

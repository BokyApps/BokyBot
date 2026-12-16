import { z } from "zod";
import { CapabilitySlot } from "./capabilities.ts";
import { hasControlChars, LIMITS, Timestamp } from "./common.ts";
import { RecipeId, UserId } from "./ids.ts";
import { SecretHost } from "./secret-primitives.ts";

/*
 * OB-78a (`docs/design/capability-recipes.md`): a capability recipe is a small JSON
 * document in one fixed format that says how to turn a capability request into HTTP calls
 * to one service and how to read the answer. Boss writes recipes; the Hub has exactly one
 * engine (`packages/hub/src/capabilities/recipes/engine.ts`) that runs any of them.
 *
 * The schema is the standard: no code, no expressions, only fixed fields, a short list of
 * placeholders and one small path syntax for reading JSON. Validation is deliberately
 * strict — an unknown field is an error, so a typo cannot silently do nothing — and every
 * rule the engine relies on for safety is here as well as in the engine (defence in depth).
 */

/** The one format string a recipe may carry. */
export const RECIPE_FORMAT = "bokybot.recipe/1" as const;

/**
 * The values a recipe may put into a path, query or JSON body. Anything else (a secret, a
 * header, a URL, an expression) is not a placeholder: the key is placed by `auth` and only
 * on a host the key is already tied to.
 */
export const RECIPE_PLACEHOLDERS = [
  "prompt",
  "text",
  "query",
  "model",
  "voice",
  "size",
  "duration",
  "audio",
  "job.id",
  "language",
  "vocabulary",
] as const;
export type RecipePlaceholder = (typeof RECIPE_PLACEHOLDERS)[number];

/**
 * Voice dictation: placeholders a request may leave out. `{{language}}` is the person's STT
 * language hint and `{{vocabulary}}` their custom vocabulary (Whisper's `prompt`). Without a
 * literal default, each may only be the whole value of a body field or of a query
 * parameter, and the engine drops that field when the value is absent, so a service never
 * receives an empty `language=` or `prompt=`.
 */
export const RECIPE_OPTIONAL_PLACEHOLDERS = ["language", "vocabulary"] as const;

/** The optional placeholder `text` is entirely made of (`{{language}}`), without a default. */
export function recipeOptionalWholeValue(
  text: string,
): RecipePlaceholder | null {
  const match = /^\{\{([^{}|]{1,64})\}\}$/.exec(text);
  const name = match?.[1];
  return name !== undefined &&
    (RECIPE_OPTIONAL_PLACEHOLDERS as readonly string[]).includes(name)
    ? (name as RecipePlaceholder)
    : null;
}

/** Whether `text` uses an optional placeholder that has no literal default. */
function usesBareOptional(text: string): boolean {
  return (recipePlaceholders(text) ?? []).some(
    (use) =>
      use.fallback === undefined &&
      (RECIPE_OPTIONAL_PLACEHOLDERS as readonly string[]).includes(use.name),
  );
}

/**
 * Where an optional placeholder without a default sits wrongly, or null. It may be a whole
 * query value or a whole body field value (an object property in JSON), nothing else: the
 * engine can drop a field, but it can never splice an empty value into other text.
 */
export function recipeOptionalPlaceholderProblem(request: {
  path: string;
  body?: unknown;
}): string | null {
  const at = request.path.indexOf("?");
  const pathPart = at === -1 ? request.path : request.path.slice(0, at);
  const query = at === -1 ? "" : request.path.slice(at + 1);
  if (usesBareOptional(pathPart))
    return "an optional placeholder without a default may only be a whole query value";
  for (const pair of query.split("&")) {
    const eq = pair.indexOf("=");
    const key = eq === -1 ? pair : pair.slice(0, eq);
    const value = eq === -1 ? "" : pair.slice(eq + 1);
    if (usesBareOptional(key))
      return "an optional placeholder without a default may only be a whole query value";
    if (usesBareOptional(value) && recipeOptionalWholeValue(value) === null)
      return "an optional placeholder without a default may only be a whole query value";
  }
  const walk = (value: unknown, asField: boolean): string | null => {
    if (typeof value === "string") {
      if (!usesBareOptional(value)) return null;
      return asField && recipeOptionalWholeValue(value) !== null
        ? null
        : "an optional placeholder without a default may only be a whole body field";
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const problem = walk(item, false);
        if (problem !== null) return problem;
      }
      return null;
    }
    if (value !== null && typeof value === "object") {
      for (const item of Object.values(value as Record<string, unknown>)) {
        const problem = walk(item, true);
        if (problem !== null) return problem;
      }
    }
    return null;
  };
  return walk(request.body, false);
}

/** The design's fixed limits. The engine enforces them again at run time. */
export const RECIPE_LIMITS = {
  /** A request body, as JSON, in bytes. An upload's bytes are not counted (they are capped separately). */
  bodyBytes: 64 * 1024,
  /** A whole JSON answer, in bytes: room for a 5 MiB media value base64-encoded plus its JSON. */
  responseBytes: 8 * 1024 * 1024,
  /** Characters of text or search results the model reads. */
  textChars: LIMITS.toolOutput,
  /** Result rows one answer may contribute. */
  results: 20,
  /** HTTP calls a run may make with the key, apart from async polls. */
  httpCalls: 3,
  /** A recipe's longest `async.max_seconds`; the design's ceiling is 900. */
  pollMaxSeconds: 900,
  /** Polls one run may make, whatever `every_seconds` says. */
  pollMaxPolls: 900,
  /** Constant headers on one request. */
  headers: 8,
  /** Characters in one constant header value. */
  headerValue: 512,
  /** Entries in a model list. */
  models: 1024,
  /** Hosts a recipe may name. */
  hosts: 8,
  /** Characters in a recipe's name. */
  name: LIMITS.name,
} as const;

/** A recipe's name, as it appears after the key's in a select. */
export const RecipeName = z
  .string()
  .trim()
  .min(1)
  .max(RECIPE_LIMITS.name)
  .refine((s) => !hasControlChars(s), "no control characters");

/** A model id a recipe offers, or the label `default` for a fixed engine. */
export const RecipeModel = z
  .string()
  .trim()
  .min(1)
  .max(LIMITS.name)
  .refine((s) => !hasControlChars(s), "no control characters");

/**
 * One placeholder use: `{{name}}`, or `{{name|fallback}}` with a short literal default.
 * The name must be whitelisted and the default is plain text, so a value can never be
 * spliced into code or into another placeholder.
 */
export interface RecipePlaceholderUse {
  readonly name: RecipePlaceholder;
  readonly fallback?: string;
}

const PLACEHOLDER = /\{\{([^{}]{1,121})\}\}/;

/** `prompt` or `size|1024x1024`, or null when it is not a whitelisted placeholder. */
export function parseRecipePlaceholder(
  inner: string,
): RecipePlaceholderUse | null {
  const at = inner.indexOf("|");
  const name = at === -1 ? inner : inner.slice(0, at);
  const fallback = at === -1 ? undefined : inner.slice(at + 1);
  if (!(RECIPE_PLACEHOLDERS as readonly string[]).includes(name)) return null;
  if (
    fallback !== undefined &&
    (fallback.length < 1 ||
      fallback.length > 64 ||
      hasControlChars(fallback) ||
      /[{}]/.test(fallback))
  )
    return null;
  return {
    name: name as RecipePlaceholder,
    ...(fallback === undefined ? {} : { fallback }),
  };
}

/**
 * Every placeholder in `text`, or null when one is malformed or outside the whitelist. An
 * unbalanced `{{` or `}}` is refused too: a half-placeholder is never substituted, and
 * refusing it keeps the document unambiguous about what is literal text.
 */
export function recipePlaceholders(
  text: string,
): readonly RecipePlaceholderUse[] | null {
  const global = new RegExp(PLACEHOLDER.source, "g");
  const uses: RecipePlaceholderUse[] = [];
  for (;;) {
    const match = global.exec(text);
    if (match === null) break;
    const use = parseRecipePlaceholder(match[1] ?? "");
    if (use === null) return null;
    uses.push(use);
  }
  const rest = text.replace(new RegExp(PLACEHOLDER.source, "g"), "");
  if (rest.includes("{{") || rest.includes("}}")) return null;
  return uses;
}

/** Whether `text` is a literal carrying only whitelisted placeholders. */
export function isRecipeTemplate(text: string): boolean {
  return recipePlaceholders(text) !== null;
}

export type RecipeJsonPathStep =
  | { readonly kind: "key"; readonly key: string }
  | { readonly kind: "index"; readonly index: number }
  | { readonly kind: "wildcard" };

const JSON_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

/**
 * The whole JSON path subset (`$.a.b[0].c` and `$.a[*].id`): keys, indexes and one
 * wildcard. No filters, no scripts, no negative or sliced indexes.
 */
export function parseRecipeJsonPath(
  path: string,
): readonly RecipeJsonPathStep[] | null {
  if (path.length < 3 || path.length > 256 || path[0] !== "$") return null;
  const steps: RecipeJsonPathStep[] = [];
  let i = 1;
  while (i < path.length) {
    const ch = path[i];
    if (ch === ".") {
      const start = ++i;
      while (i < path.length && /[A-Za-z0-9_-]/.test(path[i] ?? "")) i++;
      const key = path.slice(start, i);
      if (!JSON_KEY.test(key)) return null;
      steps.push({ kind: "key", key });
      continue;
    }
    if (ch === "[") {
      const close = path.indexOf("]", i + 1);
      if (close === -1) return null;
      const inner = path.slice(i + 1, close);
      if (inner === "*") steps.push({ kind: "wildcard" });
      else if (/^\d{1,3}$/.test(inner))
        steps.push({ kind: "index", index: Number(inner) });
      else return null;
      i = close + 1;
      continue;
    }
    return null;
  }
  if (steps.length === 0 || steps.length > 12) return null;
  if (steps.filter((s) => s.kind === "wildcard").length > 1) return null;
  return steps;
}

export const RecipeJsonPath = z
  .string()
  .max(256)
  .refine(
    (p) => parseRecipeJsonPath(p) !== null,
    "a JSON path like $.data[0].id or $.data[*].id",
  );

/**
 * A path and query, never a URL: it starts with `/`, has no scheme, host, fragment or
 * backslash and no `..` segment. The host is always one of `hosts`, and a placeholder in
 * the first segment is refused so a request can never be redirected by an empty value.
 */
export const RecipeUrlPath = z
  .string()
  .max(2048)
  .refine((path) => {
    if (!path.startsWith("/") || path.startsWith("//")) return false;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point.
    if (/[\0-\x1f\x7f\s\\#]/.test(path)) return false;
    if (path.includes("..") || /%2e/i.test(path)) return false;
    if (/[a-z][a-z0-9+.-]*:\/\//i.test(path)) return false;
    if (!isRecipeTemplate(path)) return false;
    const first = /^\/([^/?]*)/.exec(path)?.[1] ?? "";
    return first !== "" && !first.includes("{{");
  }, "a path starting with /, with no host, scheme, .. or placeholder in its first segment");

/** A constant header name. */
export const RecipeHeaderName = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,64}$/, "a header name");

/** A constant header value: short, printable, never a template. */
export const RecipeHeaderValue = z
  .string()
  .max(RECIPE_LIMITS.headerValue)
  .refine(
    (v) => !hasControlChars(v) && !v.includes("{{") && !v.includes("}}"),
    "a short constant header value",
  );

/** A query parameter name `auth` may put a key in. */
export const RecipeQueryParam = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "a query parameter name");

/** Header names that frame or authenticate a request: a constant may never set them. */
const CONSTANT_HEADER_DENY = new Set([
  "authorization",
  "connection",
  "content-length",
  "content-type",
  "cookie",
  "host",
  "transfer-encoding",
  "upgrade",
]);

/** Headers `auth` may not name: they frame the request, not the credential. */
const AUTH_HEADER_DENY = new Set([
  "connection",
  "content-length",
  "cookie",
  "host",
  "transfer-encoding",
  "upgrade",
]);

export const RecipeAuth = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bearer") }).strict(),
  z
    .object({
      kind: z.literal("header"),
      name: RecipeHeaderName.refine(
        (n) => !AUTH_HEADER_DENY.has(n.toLowerCase()),
        "not a header the request is framed by",
      ),
    })
    .strict(),
  z
    .object({
      kind: z.literal("query"),
      param: RecipeQueryParam,
    })
    .strict(),
  z.object({ kind: z.literal("basic") }).strict(),
  /** `Authorization: Token <key>` (Deepgram's scheme). */
  z.object({ kind: z.literal("token") }).strict(),
]);
export type RecipeAuth = z.infer<typeof RecipeAuth>;

/** The JSON value a request body may hold: strings, numbers, booleans, null, arrays, objects. */
function bodyProblem(value: unknown, depth = 0): string | null {
  if (depth > 8) return "the body is nested too deeply";
  if (value === null || typeof value === "boolean") return null;
  if (typeof value === "number")
    return Number.isFinite(value) ? null : "a number is not finite";
  if (typeof value === "string") {
    if (value.length > 4096) return "a body string is too long";
    return isRecipeTemplate(value)
      ? null
      : "a body string has a malformed or non-whitelisted placeholder";
  }
  if (Array.isArray(value)) {
    if (value.length > 64) return "a body array is too long";
    for (const item of value) {
      const problem = bodyProblem(item, depth + 1);
      if (problem !== null) return problem;
    }
    return null;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 64) return "a body object has too many keys";
    for (const [key, item] of entries) {
      if (key.length === 0 || key.length > 64 || hasControlChars(key))
        return "a body key is invalid";
      const problem = bodyProblem(item, depth + 1);
      if (problem !== null) return problem;
    }
    return null;
  }
  return "the body holds a value that is not JSON";
}

/** Every placeholder use in a JSON body, or null when the value is not plain JSON. */
export function recipeBodyPlaceholders(
  value: unknown,
): readonly RecipePlaceholderUse[] | null {
  if (bodyProblem(value) !== null) return null;
  const found: RecipePlaceholderUse[] = [];
  const walk = (item: unknown): void => {
    if (typeof item === "string") {
      for (const use of recipePlaceholders(item) ?? []) found.push(use);
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) walk(child);
      return;
    }
    if (item !== null && typeof item === "object")
      for (const child of Object.values(item as Record<string, unknown>))
        walk(child);
  };
  walk(value);
  return found;
}

/** Whether `value` is a flat object of scalars (a form or multipart body). */
function isFlatScalars(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  return Object.values(value as Record<string, unknown>).every(
    (v) =>
      v === null ||
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean",
  );
}

export const RecipeRequest = z
  .object({
    method: z.enum(["GET", "POST"]),
    path: RecipeUrlPath,
    /**
     * `none` for a GET; `multipart` for a file plus fields; `form` for a form body; `binary`
     * when the whole body is the uploaded audio (`body: "{{audio}}"`, sent with its own type).
     */
    encoding: z.enum(["json", "multipart", "form", "none", "binary"]),
    body: z.unknown().optional(),
    /** Constant headers (an API version, for example). Never a credential. */
    headers: z.record(RecipeHeaderName, RecipeHeaderValue).optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    const fail = (message: string, path: (string | number)[] = []) =>
      ctx.addIssue({ code: "custom", path, message });
    const headers = Object.entries(request.headers ?? {});
    if (headers.length > RECIPE_LIMITS.headers)
      fail(`at most ${RECIPE_LIMITS.headers} headers`);
    const seen = new Set<string>();
    for (const [name] of headers) {
      const lower = name.toLowerCase();
      if (CONSTANT_HEADER_DENY.has(lower))
        fail(`${lower}: this header is set by the Hub and may not be constant`);
      if (seen.has(lower)) fail(`${lower}: appears twice`);
      seen.add(lower);
    }
    if (request.method === "GET" && request.encoding !== "none")
      fail("a GET request takes encoding: none", ["encoding"]);
    if (request.encoding === "binary" && request.body !== "{{audio}}")
      fail('a binary body is exactly "{{audio}}"', ["body"]);
    const optionalProblem = recipeOptionalPlaceholderProblem(request);
    if (optionalProblem !== null) fail(optionalProblem);
    if (
      request.encoding === "none" &&
      request.body !== undefined &&
      request.method !== "GET"
    )
      fail("encoding: none means no body", ["body"]);
    if (request.body !== undefined) {
      const problem = bodyProblem(request.body);
      if (problem !== null) fail(problem, ["body"]);
      try {
        const bytes = new TextEncoder().encode(
          JSON.stringify(request.body),
        ).byteLength;
        if (bytes > RECIPE_LIMITS.bodyBytes)
          fail(`the body is larger than ${RECIPE_LIMITS.bodyBytes} bytes`, [
            "body",
          ]);
      } catch {
        fail("the body is not JSON", ["body"]);
      }
      if (
        (request.encoding === "form" || request.encoding === "multipart") &&
        !isFlatScalars(request.body)
      )
        fail(`${request.encoding} bodies are a flat object of values`, [
          "body",
        ]);
      if (request.encoding === "multipart") {
        for (const [key, value] of Object.entries(
          request.body as Record<string, unknown>,
        )) {
          if (value === "{{audio}}") continue;
          if (typeof value === "string" && value.includes("{{audio}}"))
            fail("{{audio}} is a whole multipart part, not part of one", [
              "body",
              key,
            ]);
        }
      }
      if (request.encoding === "form" || request.encoding === "json") {
        const uses = recipeBodyPlaceholders(request.body) ?? [];
        if (uses.some((u) => u.name === "audio"))
          fail("{{audio}} is only a multipart part", ["body"]);
      }
    }
  });
export type RecipeRequest = z.infer<typeof RecipeRequest>;

/** How one response body is read. Exactly one kind is present; `error` only classifies. */
export const RecipeResults = z
  .object({
    /** A path to the result array (`$.results`) or a wildcard over it (`$.results[*]`). */
    from: RecipeJsonPath,
    title: RecipeJsonPath.optional(),
    url: RecipeJsonPath.optional(),
    snippet: RecipeJsonPath.optional(),
  })
  .strict();
export type RecipeResults = z.infer<typeof RecipeResults>;

export const RecipeResponse = z
  .object({
    /** Base64 image bytes at a path. */
    image_base64: RecipeJsonPath.optional(),
    /** An http(s) URL to an image, fetched without the key. */
    image_url: RecipeJsonPath.optional(),
    /** The whole answer is the audio file. */
    audio_binary: z.literal(true).optional(),
    /** Base64 audio bytes at a path. */
    audio_base64: RecipeJsonPath.optional(),
    /** An http(s) URL to a video, fetched without the key. */
    video_url: RecipeJsonPath.optional(),
    /** Plain text at a path (a transcript, or a search answer). */
    text: RecipeJsonPath.optional(),
    /** Result rows, read from an array. */
    results: RecipeResults.optional(),
    /** Read only to classify a failure; never shown to a user or a model. */
    error: RecipeJsonPath.optional(),
  })
  .strict()
  .superRefine((response, ctx) => {
    const kinds = [
      "image_base64",
      "image_url",
      "audio_binary",
      "audio_base64",
      "video_url",
      "text",
      "results",
    ] as const;
    const present = kinds.filter((kind) => response[kind] !== undefined);
    if (present.length !== 1)
      ctx.addIssue({
        code: "custom",
        message: "exactly one response kind must be set",
      });
  });
export type RecipeResponse = z.infer<typeof RecipeResponse>;

export const RecipeModels = z
  .object({
    /** The model a person gets when they do not choose one. */
    default: RecipeModel.optional(),
    /** A fixed list, in the order the Hub shows it. */
    static: z.array(RecipeModel).min(1).max(RECIPE_LIMITS.models).optional(),
    /** Discovery: one keyed request and a path to the ids. */
    list: z
      .object({
        request: RecipeRequest,
        ids: RecipeJsonPath,
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((models, ctx) => {
    if (models.static !== undefined && models.list !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["list"],
        message: "static and list are alternatives",
      });
    if (models.static !== undefined && models.default !== undefined) {
      if (!models.static.includes(models.default))
        ctx.addIssue({
          code: "custom",
          path: ["default"],
          message: "the default model is not in the static list",
        });
    }
    if (
      models.static === undefined &&
      models.list === undefined &&
      models.default === undefined
    )
      ctx.addIssue({
        code: "custom",
        message: "a model list needs static, list or default",
      });
  });
export type RecipeModels = z.infer<typeof RecipeModels>;

export const RecipeAsync = z
  .object({
    /** Where the job id comes from in the first answer. */
    id: RecipeJsonPath,
    /** The request that reads the job's state. `{{job.id}}` is filled here. */
    poll: RecipeRequest,
    /** The value at `path` that means done (compared as text). */
    done: z
      .object({
        path: RecipeJsonPath,
        equals: z.array(z.string().min(1).max(64)).min(1).max(8),
      })
      .strict(),
    /** The value at `path` that means the service gave up. */
    failed: z
      .object({
        path: RecipeJsonPath,
        equals: z.array(z.string().min(1).max(64)).min(1).max(8),
      })
      .strict()
      .optional(),
    every_seconds: z.number().int().min(1).max(60).default(5),
    max_seconds: z
      .number()
      .int()
      .min(1)
      .max(RECIPE_LIMITS.pollMaxSeconds)
      .default(600),
  })
  .strict();
export type RecipeAsync = z.infer<typeof RecipeAsync>;

/**
 * A whole recipe. A strict object: an unknown field is a mistake in the document, not
 * something to ignore, because a recipe that silently loses a field fails in production
 * rather than at save time.
 */
export const Recipe = z
  .object({
    format: z.literal(RECIPE_FORMAT),
    name: RecipeName,
    /** The Secret Vault service id the key belongs to, or `custom`. */
    service: z.string().regex(/^[a-z0-9-]{1,32}$/, "a vault service id"),
    slot: CapabilitySlot,
    /**
     * Every host this recipe calls with the key. The first is where its request goes; all
     * of them must be tied to the key before the recipe may run (the engine's core rule).
     */
    hosts: z.array(SecretHost).min(1).max(RECIPE_LIMITS.hosts),
    auth: RecipeAuth,
    models: RecipeModels.optional(),
    request: RecipeRequest,
    response: RecipeResponse,
    async: RecipeAsync.optional(),
    /** Input a Test runs the recipe with. */
    test: z
      .object({ prompt: z.string().min(1).max(16_000) })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((recipe, ctx) => {
    const fail = (message: string, path: (string | number)[] = []) =>
      ctx.addIssue({ code: "custom", path, message });
    const seenHosts = new Set<string>();
    for (const [index, host] of recipe.hosts.entries()) {
      const lower = host.toLowerCase();
      if (seenHosts.has(lower))
        fail("the host appears twice", ["hosts", index]);
      seenHosts.add(lower);
    }
    const authHeader =
      recipe.auth.kind === "header"
        ? recipe.auth.name.toLowerCase()
        : undefined;
    if (authHeader !== undefined) {
      for (const [name] of Object.entries(recipe.request.headers ?? {})) {
        if (name.toLowerCase() === authHeader)
          fail("a constant header may not set the one auth uses", [
            "request",
            "headers",
            name,
          ]);
      }
      if (recipe.async) {
        for (const [name] of Object.entries(recipe.async.poll.headers ?? {})) {
          if (name.toLowerCase() === authHeader)
            fail("a constant header may not set the one auth uses", [
              "async",
              "poll",
              "headers",
              name,
            ]);
        }
      }
    }
    const mainUses = [
      ...(recipePlaceholders(recipe.request.path) ?? []),
      ...(recipeBodyPlaceholders(recipe.request.body) ?? []),
    ];
    for (const use of mainUses) {
      if (use.name === "job.id")
        fail("{{job.id}} is only for the async poll", ["request"]);
      if (
        use.name === "audio" &&
        recipe.request.encoding !== "multipart" &&
        recipe.request.encoding !== "binary"
      )
        fail("{{audio}} is only a multipart part or a binary body", [
          "request",
        ]);
    }
    if (mainUses.some((u) => u.name === "model") && recipe.models === undefined)
      fail("{{model}} needs a models list", ["request"]);
    if (recipe.async) {
      const pollUses = [
        ...(recipePlaceholders(recipe.async.poll.path) ?? []),
        ...(recipeBodyPlaceholders(recipe.async.poll.body) ?? []),
      ];
      for (const use of pollUses) {
        if (use.name === "audio")
          fail("{{audio}} is only a multipart part", ["async", "poll"]);
      }
    }
    if (recipe.models?.list !== undefined) {
      const list = recipe.models.list;
      const listUses = [
        ...(recipePlaceholders(list.request.path) ?? []),
        ...(recipeBodyPlaceholders(list.request.body) ?? []),
      ];
      if (listUses.length > 0)
        fail("a model list request takes no placeholders", ["models", "list"]);
      if (
        list.request.encoding === "multipart" ||
        list.request.encoding === "binary"
      )
        fail("a model list request is not an upload", ["models", "list"]);
    }
  });
export type Recipe = z.infer<typeof Recipe>;

/**
 * OB-78c: the fixed failure classes, shared by the engine, the stored last-test state and
 * the wire. The Hub shows one fixed sentence per class and never the service's words.
 */
export const RECIPE_ERROR_CLASSES = [
  "auth",
  "quota",
  "bad_request",
  "not_found",
  "server",
  "timeout",
  "shape",
] as const;
export const RecipeErrorClass = z.enum(RECIPE_ERROR_CLASSES);
export type RecipeErrorClass = z.infer<typeof RecipeErrorClass>;

/**
 * OB-78c: what the owner sees about a recipe Boss built. Never a key, and never the whole
 * document: `recipe.get` has that for the screen that edits one. `draft` says an
 * unpublished document exists; `pending` says it waits for the owner because an
 * unattended run asked to save it (OB-64's rule for a change nobody watched).
 */
export const RecipeStatus = z.enum(["draft", "active", "broken"]);
export type RecipeStatus = z.infer<typeof RecipeStatus>;

/** The last test a draft had, as the list and the UI show it. */
export const RecipeLastTest = z
  .object({
    at: Timestamp,
    ok: z.boolean(),
    /** The fixed class of a failed test; absent for a pass. */
    error: RecipeErrorClass.optional(),
  })
  .strict();
export type RecipeLastTest = z.infer<typeof RecipeLastTest>;

export const RecipeView = z
  .object({
    id: RecipeId,
    /** The owner, so an event's entity can be checked against the stream's user (INV-05). */
    userId: UserId,
    name: RecipeName,
    service: z.string().regex(/^[a-z0-9-]{1,32}$/),
    slot: CapabilitySlot,
    hosts: z.array(SecretHost).min(1).max(RECIPE_LIMITS.hosts),
    /** The published version: 0 while this recipe has never been saved. */
    version: z.number().int().min(0).max(10_000),
    status: RecipeStatus,
    /** An unpublished draft document exists. */
    draft: z.boolean(),
    /** A save from a run nobody watched waits for the owner. */
    pending: z.boolean().optional(),
    lastTest: RecipeLastTest.optional(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict();
export type RecipeView = z.infer<typeof RecipeView>;

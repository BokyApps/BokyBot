/**
 * OB-78a (`docs/design/capability-recipes.md`): the one engine that runs any capability
 * recipe. A recipe is data — no code, no expressions — and the engine decides every
 * safety-relevant thing a recipe could get wrong:
 *
 * - **Where the key goes.** The key is placed only by `auth`, only on the recipe's hosts,
 *   and every one of those hosts must already be tied to the vault key. A recipe that
 *   names an untied host refuses before the key is read (the service checks that too)
 *   and never sends anything.
 * - **What a request may be.** HTTPS only, one of the recipe's hosts, no redirect
 *   followed, a bounded body and answer, paths with no scheme, host or `..`.
 * - **What reaches the model.** A far-end error becomes a fixed sentence per class; only
 *   the configured text or result fields are shown, cleaned and clipped. Media is stored
 *   as an attachment, and a media URL is fetched without the key, through the egress
 *   policy.
 *
 * `validateRecipe` is the save-time gate (plain-word schema errors). `runRecipe` returns a
 * `CapabilityResult` and never throws; `diagnose` adds the statuses, the response fields
 * that were found, the error class and the answer's shape (keys and types, never values)
 * for Boss's `recipe_test` (OB-78c).
 */
import {
  type AttachmentMediaType,
  type CapabilitySlot,
  LIMITS,
  parseRecipeJsonPath,
  RECIPE_LIMITS,
  Recipe,
  type RecipeErrorClass,
  type RecipeJsonPathStep,
  type RecipePlaceholder,
  type RecipePlaceholderUse,
  type RecipeRequest,
  recipeOptionalWholeValue,
  STT_AUDIO_MAX_BYTES,
  SttLanguage,
  SttPrompt,
} from "@bokybot/protocol";
import { cleanUntrusted } from "../../agent/untrusted.ts";
import {
  attachmentMediaType,
  audioFilenameForMime,
} from "../../attachments/store.ts";
import {
  type EgressPolicy,
  egressPolicy,
  type PinnedFetch,
  pinnedFetch,
} from "../../net/egress.ts";
import {
  defaultLookup,
  type Lookup,
  resolveHost,
} from "../../providers/hosts.ts";
import { clipOutput, stripInvisible, toolError } from "../../tools/types.ts";
import { readUpTo, withAbort } from "../../tools/web/fetch.ts";
import { cleanHit, type SearchHit } from "../../tools/web/search.ts";
import type { CapabilityResult } from "../registry.ts";

/**
 * The fixed failure classes a recipe run may report. They live in the protocol so the
 * last-test state, the wire and the engine name the same seven (OB-78c).
 */
export type { RecipeErrorClass } from "@bokybot/protocol";

/**
 * One fixed sentence per class. A far end's own words are read only to choose the class,
 * never shown: a provider's error may echo a key or a page's instructions.
 */
export const RECIPE_ERROR_TEXT: Readonly<Record<RecipeErrorClass, string>> = {
  auth: "That key was refused. Check it in the Secret Vault.",
  quota: "The service says the account is out of credit or over its limit.",
  bad_request: "The service could not use what BokyBot sent.",
  not_found: "The service could not find what the recipe asked for.",
  server: "The service had a problem or could not be reached. Try again later.",
  timeout: "The service took too long to answer.",
  shape: "The service's answer was not what the recipe expected.",
};

/** The fixed refusal when a recipe names a host its key is not allowed to reach. */
export function recipeNeedsApprovalSentence(hosts: readonly string[]): string {
  const named = hosts.slice(0, 3).join(", ");
  return `This recipe needs your OK before it can send that key to ${named}.`;
}

/** A recipe the Hub knows: a built-in file, or (OB-78c) one Boss saved. */
export interface RecipeEntry {
  readonly id: string;
  readonly recipe: Recipe;
  /**
   * OB-78c: a saved recipe's state. A `broken` one is still offered with a plain note so a
   * person can ask Boss to fix it, but it never runs. Absent for a built-in.
   */
  readonly status?: "active" | "broken";
}

/** Exported for tests and for OB-78c's diagnosis. */
export class RecipeError extends Error {
  constructor(
    readonly errorClass: RecipeErrorClass,
    readonly code: string = `recipe_${errorClass}`,
    sentence?: string,
  ) {
    super(sentence ?? RECIPE_ERROR_TEXT[errorClass]);
    this.name = "RecipeError";
  }
}

export interface RecipeValidationOk {
  ok: true;
  recipe: Recipe;
}
export interface RecipeValidationFail {
  ok: false;
  errors: string[];
}

/**
 * The save-time gate. The protocol schema holds the format; this turns its issues into
 * plain sentences a person (or Boss) can act on, naming the field and never a value.
 */
export function validateRecipe(
  json: unknown,
): RecipeValidationOk | RecipeValidationFail {
  const parsed = Recipe.safeParse(json);
  if (parsed.success) return { ok: true, recipe: parsed.data };
  const errors = parsed.error.issues.slice(0, 20).map((issue) => {
    const at = issue.path.map((part) => String(part)).join(".");
    return at === "" ? issue.message : `${at}: ${issue.message}`;
  });
  // A field name in a bad recipe is still text someone else wrote: clean it before Boss
  // reads it (INV-15).
  return { ok: false, errors: [...new Set(errors.map(cleanUntrusted))] };
}

/** The hosts in `recipe.hosts` that the key is not tied to (empty when it may run). */
export function untiedRecipeHosts(
  recipe: Pick<Recipe, "hosts">,
  tiedHosts: readonly string[],
): string[] {
  // `api.example.com` and `api.example.com:443` are the same destination (SV-05).
  const normalize = (host: string) => host.toLowerCase().replace(/:443$/, "");
  const tied = new Set(tiedHosts.map(normalize));
  return recipe.hosts.filter((host) => !tied.has(normalize(host)));
}

/**
 * The models an offer shows without reading the key: a fixed list, else the default, else
 * nothing (`models.list` needs the key and is read by a Test or by OB-78c's diagnosis).
 */
export function recipeOfferModels(recipe: Recipe): string[] {
  if (recipe.models?.static) return [...recipe.models.static];
  if (recipe.models?.default) return [recipe.models.default];
  return [];
}

export interface RecipeCallDiagnosis {
  method: "GET" | "POST";
  /** The request's template, never the filled value (a job id is not a secret, but keep it). */
  path: string;
  /** The HTTP status, or null when the service could not be reached at all. */
  status: number | null;
  /** The JSON answer's keys and types only. */
  shape?: RecipeShape;
}

export type RecipeShape =
  | {
      type: "object";
      keys: { name: string; shape: RecipeShape }[];
    }
  | { type: "array"; items?: RecipeShape }
  | { type: "string" | "number" | "boolean" | "null" };

export interface RecipeDiagnosis {
  calls: RecipeCallDiagnosis[];
  /** Which configured response fields were found (never their values). */
  fields: { name: string; found: boolean }[];
  errorClass?: RecipeErrorClass;
  polls: number;
}

export type RecipeRunResult = CapabilityResult & {
  /** Only when `diagnose` is set (OB-78c's `recipe_test`). */
  diagnosis?: RecipeDiagnosis;
};

export interface RecipeRunOptions {
  /** The vault key, read only after every host the recipe names is tied to it. */
  key: string;
  /** The hosts the key is already tied to (catalogue hosts plus first-use bindings). */
  tiedHosts: readonly string[];
  /** The selected model label, filled into `{{model}}`. */
  model: string;
  /** Optional labels from the selection. */
  voice?: string;
  size?: string;
  duration?: string;
  /** The uploaded file for `{{audio}}` (a multipart part). */
  attachment?: Blob;
  /** The recipe's slot, used only for a plain-word media sentence. */
  slot: CapabilitySlot;
  signal: AbortSignal;
  /** Connects to the checked addresses only. Default `pinnedFetch`; tests inject theirs. */
  fetch?: PinnedFetch;
  lookup?: Lookup;
  /** Collect the OB-78c diagnosis as the run goes. */
  diagnose?: boolean;
  /** A non-async call's ceiling. Default 180 s. */
  timeoutMs?: number;
  /** Injected clock and sleep; the engine never reads the wall clock in a test. */
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface RecipeModelsOptions {
  key: string;
  tiedHosts: readonly string[];
  signal: AbortSignal;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  timeoutMs?: number;
}

/** A running recipe: the values, the transport and what a diagnosis collects. */
interface RunState {
  recipe: Recipe;
  key: string;
  values: Map<RecipePlaceholder, string>;
  attachment?: Blob;
  /** The run's slot: an empty STT transcript means "no speech", not a result. */
  slot?: CapabilitySlot;
  host: string;
  fetchFn: PinnedFetch;
  lookup: Lookup;
  policy: EgressPolicy;
  signal: AbortSignal;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  diagnose: boolean;
  calls: RecipeCallDiagnosis[];
  polls: number;
}

interface HttpAnswer {
  status: number;
  bytes: Uint8Array;
  cut: boolean;
  contentType: string;
  json: unknown;
}

const JSON_PLACEHOLDER = /\{\{([^{}]{1,121})\}\}/g;

/** Fills a template. Path and query values are URL-encoded; a JSON body value is raw. */
function fillTemplate(
  text: string,
  values: ReadonlyMap<RecipePlaceholder, string>,
  urlEncoded: boolean,
): string {
  return text.replace(JSON_PLACEHOLDER, (_whole, inner: string) => {
    const use = parseUse(inner);
    const value = values.get(use.name) ?? use.fallback;
    if (value === undefined)
      throw new RecipeError(
        "bad_request",
        "recipe_input",
        `This recipe needs ${use.name} for this request.`,
      );
    if (!urlEncoded) return value;
    const encoded = encodeURIComponent(value);
    // A `.` or `..` value would be read as a path segment by the URL parser (which also
    // treats percent-encoded dots that way), so it is refused rather than normalised.
    if (value === "." || value === "..")
      throw new RecipeError(
        "bad_request",
        "recipe_input",
        "This recipe cannot use that value in a path.",
      );
    return encoded;
  });
}

/**
 * Voice dictation: whether a field whose whole value is an optional placeholder
 * (`{{language}}`) has no value, so the engine leaves the field out instead of sending it
 * empty. A placeholder with a literal default (`{{language|multi}}`) is never omitted.
 */
function omittedOptional(
  value: unknown,
  values: ReadonlyMap<RecipePlaceholder, string>,
): boolean {
  if (typeof value !== "string") return false;
  const name = recipeOptionalWholeValue(value);
  return name !== null && !values.has(name);
}

/**
 * Fills a request path. Its query is filled pair by pair so a `key={{language}}` pair with no
 * language is dropped rather than sent as `key=`. Every value is URL-encoded.
 */
function fillPath(
  path: string,
  values: ReadonlyMap<RecipePlaceholder, string>,
): string {
  const at = path.indexOf("?");
  if (at === -1) return fillTemplate(path, values, true);
  const base = fillTemplate(path.slice(0, at), values, true);
  const pairs: string[] = [];
  for (const pair of path.slice(at + 1).split("&")) {
    const eq = pair.indexOf("=");
    if (eq !== -1 && omittedOptional(pair.slice(eq + 1), values)) continue;
    pairs.push(fillTemplate(pair, values, true));
  }
  const query = pairs.filter((pair) => pair !== "").join("&");
  return query === "" ? base : `${base}?${query}`;
}

function parseUse(inner: string): RecipePlaceholderUse {
  const at = inner.indexOf("|");
  const name = at === -1 ? inner : inner.slice(0, at);
  const fallback = at === -1 ? undefined : inner.slice(at + 1);
  // The schema already refused anything else; fail closed if a hand-built recipe sneaks through.
  if (!(name in PLACEHOLDER_NAMES))
    throw new RecipeError("shape", "recipe_bad_placeholder");
  return {
    name: name as RecipePlaceholder,
    ...(fallback === undefined ? {} : { fallback }),
  };
}

const PLACEHOLDER_NAMES: Readonly<Record<string, true>> = {
  prompt: true,
  text: true,
  query: true,
  model: true,
  voice: true,
  size: true,
  duration: true,
  audio: true,
  "job.id": true,
  language: true,
  vocabulary: true,
};

/** A body or poll string with its placeholders filled (JSON-safe: the caller stringifies). */
function fillJson(
  value: unknown,
  values: ReadonlyMap<RecipePlaceholder, string>,
): unknown {
  if (typeof value === "string") return fillTemplate(value, values, false);
  if (Array.isArray(value)) return value.map((item) => fillJson(item, values));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => !omittedOptional(item, values))
        .map(([key, item]) => [key, fillJson(item, values)]),
    );
  return value;
}

/** A scalar as a form or multipart field needs it. */
function scalarText(
  value: unknown,
  values: ReadonlyMap<RecipePlaceholder, string>,
): string {
  if (typeof value === "string") return fillTemplate(value, values, false);
  if (value === null) return "";
  return String(value);
}

/** Boundaries and part headers on top of a multipart body's text parts and file. */
const MULTIPART_FRAMING_BYTES = 8 * 1024;

function buildMultipart(
  body: Record<string, unknown>,
  values: ReadonlyMap<RecipePlaceholder, string>,
  attachment: Blob | undefined,
): FormData {
  const form = new FormData();
  // Sol's review of #493: the text parts count against the same body cap as a JSON
  // body; only the user's own audio file rides on top of it.
  let textBytes = 0;
  const encoder = new TextEncoder();
  for (const [key, value] of Object.entries(body)) {
    if (value === "{{audio}}") {
      if (!attachment)
        throw new RecipeError(
          "bad_request",
          "recipe_input",
          "This recipe needs an audio file for this request.",
        );
      if (attachment.size > STT_AUDIO_MAX_BYTES)
        throw new RecipeError("shape", "recipe_bad_body");
      form.set(key, attachment, audioFilenameForMime(attachment.type));
      continue;
    }
    if (omittedOptional(value, values)) continue;
    const text = scalarText(value, values);
    textBytes +=
      encoder.encode(key).byteLength + encoder.encode(text).byteLength;
    if (textBytes > RECIPE_LIMITS.bodyBytes)
      throw new RecipeError("shape", "recipe_bad_body");
    form.set(key, text);
  }
  return form;
}

function parseJson(bytes: Uint8Array): unknown {
  if (bytes.byteLength === 0) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}

function valueAtPath(value: unknown, path: string | undefined): unknown {
  if (path === undefined) return undefined;
  const steps = parseRecipeJsonPath(path);
  if (steps === null) return undefined;
  return walkPath(value, steps);
}

function walkPath(
  value: unknown,
  steps: readonly RecipeJsonPathStep[],
): unknown {
  let at: unknown = value;
  for (const step of steps) {
    if (step.kind === "wildcard") {
      if (!Array.isArray(at)) return undefined;
      const rest = steps.slice(steps.indexOf(step) + 1);
      return at.flatMap((item) => {
        const found = walkPath(item, rest);
        return found === undefined ? [] : [found];
      });
    }
    if (step.kind === "index") {
      if (!Array.isArray(at)) return undefined;
      at = at[step.index];
      continue;
    }
    if (at === null || typeof at !== "object") return undefined;
    at = (at as Record<string, unknown>)[step.key];
  }
  return at;
}

/** A value compared as text for `done`/`failed` (a boolean `done: true` counts). */
function textAt(value: unknown, path: string): string | undefined {
  const found = valueAtPath(value, path);
  if (typeof found === "string") return found;
  if (typeof found === "number" || typeof found === "boolean")
    return String(found);
  return undefined;
}

/** The statuses and error keywords that choose a fixed sentence. */
function classifyStatus(status: number, errorText?: string): RecipeErrorClass {
  if (status === 401 || status === 403) return "auth";
  if (status === 402 || status === 429) return "quota";
  if (status === 404 || status === 410) return "not_found";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "server";
  if (status >= 400) {
    const text = errorText?.toLowerCase() ?? "";
    if (/quota|credit|balance|billing|limit/.test(text)) return "quota";
    if (/unauthor|forbidden|invalid (api )?key|authentication/.test(text))
      return "auth";
    if (/not found|no such|unknown model|does not exist/.test(text))
      return "not_found";
    return "bad_request";
  }
  return "shape";
}

/** The answer's shape: keys and types only, never a value. */
export function describeRecipeShape(value: unknown, depth = 0): RecipeShape {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    if (depth >= 3 || value.length === 0) return { type: "array" };
    return { type: "array", items: describeRecipeShape(value[0], depth + 1) };
  }
  if (typeof value === "string") return { type: "string" };
  if (typeof value === "number") return { type: "number" };
  if (typeof value === "boolean") return { type: "boolean" };
  if (typeof value === "object") {
    const keys =
      depth >= 3
        ? []
        : Object.keys(value as Record<string, unknown>)
            .slice(0, 16)
            .map((name) => ({
              name: stripInvisible(name).slice(0, 64) || "?",
              shape: describeRecipeShape(
                (value as Record<string, unknown>)[name],
                depth + 1,
              ),
            }));
    return { type: "object", keys };
  }
  return { type: "null" };
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function failure(
  code: string,
  message: string,
  state: RunState | undefined,
): RecipeRunResult {
  return {
    ...toolError(code, message),
    ...(state?.diagnose
      ? { diagnosis: { calls: state.calls, fields: [], polls: state.polls } }
      : {}),
  };
}

function recipeState(
  recipe: Recipe,
  options: RecipeRunOptions,
  signal: AbortSignal,
  values: Map<RecipePlaceholder, string>,
): RunState {
  return {
    recipe,
    key: options.key,
    values,
    ...(options.attachment ? { attachment: options.attachment } : {}),
    slot: options.slot,
    host: recipe.hosts[0] ?? "",
    fetchFn: options.fetch ?? pinnedFetch,
    lookup: options.lookup ?? defaultLookup,
    policy: egressPolicy(),
    signal,
    now: options.now ?? Date.now,
    sleep: options.sleep ?? defaultSleep,
    diagnose: options.diagnose === true,
    calls: [],
    polls: 0,
  };
}

/** Headers the engine sets itself or that frame a request: a constant may never set them. */
const ENGINE_HEADERS = new Set([
  "authorization",
  "connection",
  "content-length",
  "content-type",
  "cookie",
  "host",
  "transfer-encoding",
  "upgrade",
]);

/**
 * One keyed request: fills the path, applies constant headers and `auth`, connects only
 * to checked addresses, and refuses a redirect rather than following it. The response is
 * read to the byte cap; a JSON body is parsed for classification and diagnosis.
 */
async function sendRequest(
  state: RunState,
  request: RecipeRequest,
): Promise<HttpAnswer> {
  if (state.signal.aborted) throw new RecipeError("timeout"); // The schema already refuses these; a recipe that reached the engine without validation
  // (a hand-edited row) is refused here too, so no path can name another host and no
  // constant header can replace the key.
  if (
    !request.path.startsWith("/") ||
    request.path.startsWith("//") ||
    /[a-z][a-z0-9+.-]*:\/\//i.test(request.path) ||
    request.path.includes("#") ||
    request.path
      .split("?")[0]
      ?.split("/")
      .some((part) => part === ".." || part === ".")
  )
    throw new RecipeError("shape", "recipe_bad_path");
  const authHeader =
    state.recipe.auth.kind === "header"
      ? state.recipe.auth.name.toLowerCase()
      : undefined;
  for (const name of Object.keys(request.headers ?? {})) {
    const lower = name.toLowerCase();
    if (ENGINE_HEADERS.has(lower) || lower === authHeader)
      throw new RecipeError("shape", "recipe_bad_header");
  }
  const path = fillPath(request.path, state.values);
  let url: URL;
  try {
    url = new URL(`https://${state.host}${path}`);
  } catch {
    throw new RecipeError("shape");
  }
  const literalFirst = /^\/([^/?]*)/.exec(request.path)?.[1] ?? "";
  if (
    url.protocol !== "https:" ||
    url.host.toLowerCase().replace(/:443$/, "") !==
      state.host.toLowerCase().replace(/:443$/, "") ||
    url.username !== "" ||
    url.password !== "" ||
    url.href.length > 4096 ||
    url.pathname.split("/")[1] !== literalFirst
  )
    throw new RecipeError("shape");
  const headers: Record<string, string> = {
    accept: "application/json, */*;q=0.1",
    "user-agent": "BokyBot/0.1 (recipe)",
  };
  let body: string | Uint8Array<ArrayBuffer> | undefined;
  if (request.encoding === "json") {
    headers["content-type"] = "application/json";
    if (request.body !== undefined)
      body = JSON.stringify(fillJson(request.body, state.values));
  } else if (request.encoding === "form") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    if (request.body !== undefined) {
      const form = new URLSearchParams();
      for (const [key, value] of Object.entries(
        request.body as Record<string, unknown>,
      )) {
        if (omittedOptional(value, state.values)) continue;
        form.set(key, scalarText(value, state.values));
      }
      body = form.toString();
    }
  } else if (request.encoding === "binary") {
    // The whole body is the person's own clip, sent with its own media type (Deepgram).
    const attachment = state.attachment;
    if (!attachment)
      throw new RecipeError(
        "bad_request",
        "recipe_input",
        "This recipe needs an audio file for this request.",
      );
    if (attachment.size > STT_AUDIO_MAX_BYTES)
      throw new RecipeError("shape", "recipe_bad_body");
    headers["content-type"] = attachment.type || "application/octet-stream";
    body = new Uint8Array(await attachment.arrayBuffer());
  } else if (request.encoding === "multipart") {
    const form = buildMultipart(
      (request.body ?? {}) as Record<string, unknown>,
      state.values,
      state.attachment,
    );
    const encoded = new Response(form);
    const type = encoded.headers.get("content-type");
    if (type) headers["content-type"] = type;
    body = new Uint8Array(await encoded.arrayBuffer());
    // The whole encoded form: the capped text parts, the audio file and the framing.
    const allowed =
      RECIPE_LIMITS.bodyBytes +
      (state.attachment?.size ?? 0) +
      MULTIPART_FRAMING_BYTES;
    if (body.byteLength > allowed)
      throw new RecipeError("shape", "recipe_bad_body");
  }
  // Bytes, not UTF-16 units: a body of multi-byte characters is larger than its length.
  if (
    typeof body === "string" &&
    new TextEncoder().encode(body).byteLength > RECIPE_LIMITS.bodyBytes
  )
    throw new RecipeError("shape", "recipe_bad_body");
  for (const [name, value] of Object.entries(request.headers ?? {}))
    headers[name] = value;
  applyAuth(headers, url, state.recipe, state.key);
  // A query-auth key is part of the URL; keep the whole request bounded after it is added.
  if (url.href.length > 4096) throw new RecipeError("shape");
  let addresses: string[] | null;
  try {
    addresses = await withAbort(
      resolveHost(url.hostname, state.lookup),
      state.signal,
    );
  } catch {
    addresses = null;
  }
  if (addresses === null || state.policy.check(addresses) !== "ok")
    throw new RecipeError("server");
  let response: Response;
  try {
    response = await withAbort(
      state.fetchFn(
        url.href,
        {
          method: request.method,
          headers,
          ...(body === undefined ? {} : { body }),
          redirect: "manual",
          signal: state.signal,
        },
        addresses,
      ),
      state.signal,
    );
  } catch {
    state.calls.push({
      method: request.method,
      path: request.path,
      status: null,
    });
    if (state.signal.aborted) throw new RecipeError("timeout");
    throw new RecipeError("server");
  }
  const call: RecipeCallDiagnosis = {
    method: request.method,
    path: request.path,
    status: response.status,
  };
  // A redirect may point at another host: refused, never followed (OB-78a abuse case).
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    state.calls.push(call);
    throw new RecipeError("shape");
  }
  const read = await withAbort(
    readUpTo(response, RECIPE_LIMITS.responseBytes, state.signal),
    state.signal,
  );
  const json = parseJson(read.bytes);
  if (state.diagnose && json !== undefined)
    call.shape = describeRecipeShape(json);
  state.calls.push(call);
  if (state.signal.aborted) throw new RecipeError("timeout");
  if (read.cut) throw new RecipeError("shape");
  if (!response.ok) {
    const errorValue = valueAtPath(json, state.recipe.response.error);
    const errorText = typeof errorValue === "string" ? errorValue : undefined;
    throw new RecipeError(classifyStatus(response.status, errorText));
  }
  return {
    status: response.status,
    bytes: read.bytes,
    cut: read.cut,
    contentType: response.headers.get("content-type") ?? "",
    json,
  };
}

/** Puts the key where `auth` says, on this already-checked request only. */
function applyAuth(
  headers: Record<string, string>,
  url: URL,
  recipe: Recipe,
  key: string,
): void {
  switch (recipe.auth.kind) {
    case "bearer":
      headers.authorization = `Bearer ${key}`;
      return;
    case "basic":
      headers.authorization = `Basic ${Buffer.from(`${key}:`).toString("base64")}`;
      return;
    case "token":
      headers.authorization = `Token ${key}`;
      return;
    case "header":
      headers[recipe.auth.name] = key;
      return;
    case "query":
      url.searchParams.set(recipe.auth.param, key);
  }
}

/** A base64 value decoded strictly, at most one attachment's worth. */
function decodeBase64Text(value: string): Uint8Array {
  if (
    value.length === 0 ||
    value.length > Math.ceil((LIMITS.attachmentBytes * 4) / 3) + 8 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    throw new RecipeError("shape");
  const bytes = Buffer.from(value, "base64");
  if (
    bytes.length === 0 ||
    bytes.length > LIMITS.attachmentBytes ||
    bytes.toString("base64") !== value
  )
    throw new RecipeError("shape");
  return new Uint8Array(bytes);
}

/** The stored media type, checked against the kind the recipe claims. */
function mediaTypeOf(
  bytes: Uint8Array,
  kind: "image" | "audio" | "video",
): AttachmentMediaType {
  const type = attachmentMediaType(bytes);
  if (!type?.startsWith(`${kind}/`)) throw new RecipeError("shape");
  return type;
}

/** A public media link from the answer: no key, checked addresses, capped, no userinfo. */
async function downloadMedia(
  state: RunState,
  link: unknown,
): Promise<Uint8Array> {
  if (typeof link !== "string" || link.length === 0 || link.length > 4000)
    throw new RecipeError("shape");
  let target: URL;
  try {
    target = new URL(link);
  } catch {
    throw new RecipeError("shape");
  }
  for (let hop = 0; hop <= 3; hop++) {
    if (state.signal.aborted) throw new RecipeError("timeout");
    if (
      target.protocol !== "https:" ||
      target.username !== "" ||
      target.password !== ""
    )
      throw new RecipeError("shape");
    let addresses: string[] | null;
    try {
      addresses = await withAbort(
        resolveHost(target.hostname, state.lookup),
        state.signal,
      );
    } catch {
      addresses = null;
    }
    if (addresses === null || state.policy.check(addresses) !== "ok")
      throw new RecipeError("shape");
    let response: Response;
    try {
      response = await withAbort(
        state.fetchFn(
          target.href,
          {
            method: "GET",
            headers: { "user-agent": "BokyBot/0.1 (recipe)" },
            redirect: "manual",
            signal: state.signal,
          },
          addresses,
        ),
        state.signal,
      );
    } catch {
      if (state.signal.aborted) throw new RecipeError("timeout");
      throw new RecipeError("server");
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (!location || hop === 3) throw new RecipeError("shape");
      try {
        target = new URL(location, target);
      } catch {
        throw new RecipeError("shape");
      }
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new RecipeError(
        "server",
        "recipe_media_download",
        "The generated file could not be downloaded.",
      );
    }
    const read = await withAbort(
      readUpTo(response, LIMITS.attachmentBytes, state.signal),
      state.signal,
    );
    if (
      read.cut ||
      read.bytes.length === 0 ||
      read.bytes.length > LIMITS.attachmentBytes
    )
      throw new RecipeError(
        "shape",
        "recipe_too_large",
        "The generated file is larger than BokyBot can keep.",
      );
    return read.bytes;
  }
  throw new RecipeError("shape");
}

function jsonOrThrow(answer: HttpAnswer): unknown {
  if (answer.json === undefined) throw new RecipeError("shape");
  return answer.json;
}

function fieldReport(
  recipe: Recipe,
  json: unknown | undefined,
  binary = false,
): { name: string; found: boolean }[] {
  const report: { name: string; found: boolean }[] = [];
  const add = (name: string, path: string | undefined, from: unknown = json) =>
    report.push({
      name,
      found: path !== undefined && valueAtPath(from, path) !== undefined,
    });
  const response = recipe.response;
  add("response.image_base64", response.image_base64);
  add("response.image_url", response.image_url);
  add("response.audio_base64", response.audio_base64);
  add("response.video_url", response.video_url);
  add("response.text", response.text);
  if (response.audio_binary)
    report.push({ name: "response.audio_binary", found: binary });
  if (response.results) {
    const from = valueAtPath(json, response.results.from);
    const rows = Array.isArray(from) ? from : [];
    report.push({ name: "response.results.from", found: rows.length > 0 });
    const first = rows[0];
    add("response.results.title", response.results.title ?? "$.title", first);
    add("response.results.url", response.results.url ?? "$.url", first);
    add(
      "response.results.snippet",
      response.results.snippet ?? "$.snippet",
      first,
    );
  }
  return report;
}

/** Reads the configured success kind from a finished JSON answer (or the binary body). */
async function readAnswer(
  state: RunState,
  answer: HttpAnswer,
): Promise<RecipeRunResult> {
  const response = state.recipe.response;
  if (response.audio_binary) {
    if (answer.bytes.length === 0) throw new RecipeError("shape");
    if (answer.bytes.length > LIMITS.attachmentBytes)
      throw new RecipeError(
        "shape",
        "recipe_too_large",
        "The generated file is larger than BokyBot can keep.",
      );
    const type = mediaTypeOf(answer.bytes, "audio");
    return {
      status: "ok",
      output: "Speech generated.",
      truncated: false,
      media: { bytes: answer.bytes, mediaType: type },
    };
  }
  const json = jsonOrThrow(answer);
  if (response.image_base64 !== undefined) {
    const value = valueAtPath(json, response.image_base64);
    if (typeof value !== "string") throw new RecipeError("shape");
    const bytes = decodeBase64Text(value);
    return {
      status: "ok",
      output: "Image generated.",
      truncated: false,
      media: { bytes, mediaType: mediaTypeOf(bytes, "image") },
    };
  }
  if (response.image_url !== undefined) {
    const bytes = await downloadMedia(
      state,
      valueAtPath(json, response.image_url),
    );
    return {
      status: "ok",
      output: "Image generated.",
      truncated: false,
      media: { bytes, mediaType: mediaTypeOf(bytes, "image") },
    };
  }
  if (response.audio_base64 !== undefined) {
    const value = valueAtPath(json, response.audio_base64);
    if (typeof value !== "string") throw new RecipeError("shape");
    const bytes = decodeBase64Text(value);
    return {
      status: "ok",
      output: "Speech generated.",
      truncated: false,
      media: { bytes, mediaType: mediaTypeOf(bytes, "audio") },
    };
  }
  if (response.video_url !== undefined) {
    const bytes = await downloadMedia(
      state,
      valueAtPath(json, response.video_url),
    );
    return {
      status: "ok",
      output: "Video generated.",
      truncated: false,
      media: { bytes, mediaType: mediaTypeOf(bytes, "video") },
    };
  }
  if (response.text !== undefined) {
    const value = valueAtPath(json, response.text);
    if (typeof value !== "string") throw new RecipeError("shape");
    const cleaned = cleanUntrusted(value);
    if (cleaned.trim() === "" && state.slot === "stt")
      throw new RecipeError(
        "shape",
        "no_speech",
        "No speech was detected in the recording.",
      );
    if (cleaned.trim() === "")
      return { status: "ok", output: "No text.", truncated: false };
    const clipped = clipOutput(cleaned, LIMITS.toolOutput);
    return { status: "ok", ...clipped };
  }
  if (response.results !== undefined) {
    const from = valueAtPath(json, response.results.from);
    const rows = Array.isArray(from) ? from : null;
    if (rows === null) throw new RecipeError("shape");
    const hits: SearchHit[] = [];
    for (const row of rows.slice(0, RECIPE_LIMITS.results)) {
      const title = valueAtPath(row, response.results.title ?? "$.title");
      const url = valueAtPath(row, response.results.url ?? "$.url");
      const snippet = valueAtPath(row, response.results.snippet ?? "$.snippet");
      if (typeof url !== "string") continue;
      const hit = cleanHit(
        typeof title === "string" ? title : "",
        url,
        typeof snippet === "string" ? snippet : "",
      );
      if (hit) hits.push(hit);
    }
    if (hits.length === 0)
      return { status: "ok", output: "No results.", truncated: false };
    const text = hits
      .map(
        (hit, index) =>
          `${index + 1}. [${hit.title.replace(/[[\]]/g, "")}](${hit.url})${hit.snippet ? `\n   ${hit.snippet}` : ""}`,
      )
      .join("\n");
    return { status: "ok", ...clipOutput(text, 20_000) };
  }
  throw new RecipeError("shape");
}

function valuesFor(
  options: RecipeRunOptions,
  text: string | undefined,
  input: Record<string, unknown> = {},
): Map<RecipePlaceholder, string> {
  const values = new Map<RecipePlaceholder, string>();
  if (text !== undefined) {
    values.set("prompt", text);
    values.set("text", text);
    values.set("query", text);
  }
  values.set("model", options.model);
  // Voice dictation hints, already checked by the service; re-checked so a hand-built call
  // can never put a malformed value in a provider field.
  const language = SttLanguage.safeParse(input.language);
  if (language.success) values.set("language", language.data);
  const vocabulary = SttPrompt.safeParse(input.prompt);
  if (vocabulary.success) values.set("vocabulary", vocabulary.data);
  if (options.voice !== undefined) values.set("voice", options.voice);
  if (options.size !== undefined) values.set("size", options.size);
  if (options.duration !== undefined) values.set("duration", options.duration);
  return values;
}

/**
 * Runs one recipe. The promise resolves to a capability result; a refusal or a far-end
 * failure is an `error` result with a Hub-written sentence, never an exception and never
 * far-end text.
 */
export async function runRecipe(
  recipe: Recipe,
  input: Record<string, unknown>,
  options: RecipeRunOptions,
): Promise<RecipeRunResult> {
  const untied = untiedRecipeHosts(recipe, options.tiedHosts);
  if (untied.length > 0)
    return failure(
      "recipe_needs_approval",
      recipeNeedsApprovalSentence(untied),
      undefined,
    );
  const maxMs = recipe.async
    ? recipe.async.max_seconds * 1000 + 5000
    : (options.timeoutMs ?? 180_000);
  const internal = AbortSignal.any([
    options.signal,
    AbortSignal.timeout(maxMs),
  ]);
  const text = typeof input.text === "string" ? input.text : undefined;
  const state = recipeState(
    recipe,
    options,
    internal,
    valuesFor(options, text, input),
  );
  try {
    return await execute(state);
  } catch (e) {
    if (options.signal.aborted)
      return failure("cancelled", "The request was cancelled.", state);
    if (e instanceof RecipeError) {
      const result = failure(e.code, e.message, state);
      if (state.diagnose) {
        result.diagnosis = {
          calls: state.calls,
          fields: fieldReport(recipe, undefined),
          polls: state.polls,
          errorClass: e.errorClass,
        };
      }
      return result;
    }
    if (internal.aborted)
      return failure("recipe_timeout", RECIPE_ERROR_TEXT.timeout, state);
    return failure("recipe_failed", RECIPE_ERROR_TEXT.server, state);
  }
}

async function execute(state: RunState): Promise<RecipeRunResult> {
  const recipe = state.recipe;
  const answer = await sendRequest(state, recipe.request);
  let final = answer;
  if (recipe.async) {
    const idValue = valueAtPath(jsonOrThrow(answer), recipe.async.id);
    const id =
      typeof idValue === "string"
        ? idValue
        : typeof idValue === "number"
          ? String(idValue)
          : undefined;
    if (id === undefined || id.length === 0 || id.length > 256)
      throw new RecipeError("shape");
    state.values.set("job.id", id);
    const deadline = state.now() + recipe.async.max_seconds * 1000;
    const interval = recipe.async.every_seconds * 1000;
    for (;;) {
      if (state.now() >= deadline) throw new RecipeError("timeout");
      const poll = await sendRequest(state, recipe.async.poll);
      state.polls += 1;
      const json = jsonOrThrow(poll);
      if (recipe.async.failed) {
        const failed = textAt(json, recipe.async.failed.path);
        if (failed !== undefined && recipe.async.failed.equals.includes(failed))
          throw new RecipeError(
            "server",
            "recipe_job_failed",
            "The service could not finish this job.",
          );
      }
      const done = textAt(json, recipe.async.done.path);
      if (done !== undefined && recipe.async.done.equals.includes(done)) {
        final = poll;
        break;
      }
      if (state.polls >= RECIPE_LIMITS.pollMaxPolls)
        throw new RecipeError("timeout");
      if (state.now() + interval > deadline) throw new RecipeError("timeout");
      await state.sleep(interval, state.signal);
    }
  }
  const result = await readAnswer(state, final);
  if (!state.diagnose) return result;
  return {
    ...result,
    diagnosis: {
      calls: state.calls,
      fields: fieldReport(recipe, final.json, final.bytes.length > 0),
      polls: state.polls,
    },
  };
}

/**
 * The models a recipe declares, with a discovery request when it has one (OB-78c's Test
 * and diagnosis; `capability.list` never reads a key). Refuses untied hosts like a run.
 */
export async function recipeModels(
  recipe: Recipe,
  options: RecipeModelsOptions,
): Promise<string[]> {
  const models = recipe.models;
  if (!models) return [];
  if (models.static) return [...models.static];
  if (models.list) {
    const untied = untiedRecipeHosts(recipe, options.tiedHosts);
    if (untied.length > 0)
      throw new RecipeError(
        "bad_request",
        "recipe_needs_approval",
        recipeNeedsApprovalSentence(untied),
      );
    const internal = AbortSignal.any([
      options.signal,
      AbortSignal.timeout(options.timeoutMs ?? 120_000),
    ]);
    const state: RunState = {
      recipe,
      key: options.key,
      values: new Map(),
      host: recipe.hosts[0] ?? "",
      fetchFn: options.fetch ?? pinnedFetch,
      lookup: options.lookup ?? defaultLookup,
      policy: egressPolicy(),
      signal: internal,
      now: Date.now,
      sleep: defaultSleep,
      diagnose: false,
      calls: [],
      polls: 0,
    };
    const answer = await sendRequest(state, models.list.request);
    const ids = valueAtPath(jsonOrThrow(answer), models.list.ids);
    const list = Array.isArray(ids) ? ids : [];
    const seen = new Set<string>();
    const found: string[] = [];
    for (const id of list.slice(0, RECIPE_LIMITS.models)) {
      if (typeof id !== "string") continue;
      const clean = stripInvisible(id).trim();
      if (clean === "" || clean.length > LIMITS.name || seen.has(clean))
        continue;
      seen.add(clean);
      found.push(clean);
    }
    return found;
  }
  return models.default ? [models.default] : [];
}

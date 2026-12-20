// OB-78a: Declarative capability recipe validator, sandboxed HTTP executor, and diagnosis engine.
import { setTimeout as delay } from "node:timers/promises";
import {
  type CapabilitySlot,
  LIMITS,
  parseRecipeJsonPath,
  RECIPE_LIMITS,
  Recipe,
  type RecipeErrorClass,
  type RecipeJsonPathStep,
  type RecipePlaceholder,
  type RecipeRequest,
  recipeOptionalWholeValue,
  STT_AUDIO_MAX_BYTES,
  SttLanguage,
  SttPrompt,
} from "@bokybot/protocol";
import { cleanUntrusted } from "../../agent/untrusted.ts";
import { audioFilenameForMime } from "../../attachments/store.ts";
import {
  type EgressPolicy,
  egressPolicy,
  type PinnedFetch,
  pinnedFetch,
} from "../../net/egress.ts";
import { defaultLookup, type Lookup } from "../../providers/hosts.ts";
import { clipOutput, stripInvisible, toolError } from "../../tools/types.ts";
import { readUpTo, withAbort } from "../../tools/web/fetch.ts";
import { cleanHit, type SearchHit } from "../../tools/web/search.ts";
import {
  checkMediaKind,
  decodeBase64Media,
  formatSearchHits,
  PublicFetchError,
  pinnedSend,
  publicMediaGet,
  UTF8_DECODER,
  UTF8_ENCODER,
} from "../http.ts";
import type { CapabilityResult } from "../registry.ts";

export type { RecipeErrorClass } from "@bokybot/protocol";

export const RECIPE_ERROR_TEXT: Readonly<Record<RecipeErrorClass, string>> = {
  auth: "That key was refused. Check it in the Secret Vault.",
  quota: "The service says the account is out of credit or over its limit.",
  bad_request: "The service could not use what BokyBot sent.",
  not_found: "The service could not find what the recipe asked for.",
  server: "The service had a problem or could not be reached. Try again later.",
  timeout: "The service took too long to answer.",
  shape: "The service's answer was not what the recipe expected.",
};

export const recipeNeedsApprovalSentence = (hosts: readonly string[]) =>
  `This recipe needs your OK before it can send that key to ${hosts.slice(0, 3).join(", ")}.`;

export interface RecipeEntry {
  readonly id: string;
  readonly recipe: Recipe;
  readonly status?: "active" | "broken";
}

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

export function validateRecipe(
  json: unknown,
): RecipeValidationOk | RecipeValidationFail {
  const parsed = Recipe.safeParse(json);
  if (parsed.success) return { ok: true, recipe: parsed.data };
  const errors = parsed.error.issues.slice(0, 20).map((issue) => {
    const at = issue.path.map(String).join(".");
    return at === "" ? issue.message : `${at}: ${issue.message}`;
  });
  return { ok: false, errors: [...new Set(errors.map(cleanUntrusted))] };
}

const normalizeHost = (host: string) => host.toLowerCase().replace(/:443$/, "");

export function untiedRecipeHosts(
  recipe: Pick<Recipe, "hosts">,
  tiedHosts: readonly string[],
): string[] {
  const tied = new Set(tiedHosts.map(normalizeHost));
  return recipe.hosts.filter((host) => !tied.has(normalizeHost(host)));
}

export const recipeOfferModels = (recipe: Recipe): string[] =>
  recipe.models?.static
    ? [...recipe.models.static]
    : recipe.models?.default
      ? [recipe.models.default]
      : [];

export interface RecipeCallDiagnosis {
  method: "GET" | "POST";
  path: string;
  status: number | null;
  shape?: RecipeShape;
}
export type RecipeShape =
  | { type: "object"; keys: { name: string; shape: RecipeShape }[] }
  | { type: "array"; items?: RecipeShape }
  | { type: "string" | "number" | "boolean" | "null" };
export interface RecipeDiagnosis {
  calls: RecipeCallDiagnosis[];
  fields: { name: string; found: boolean }[];
  errorClass?: RecipeErrorClass;
  polls: number;
}
export type RecipeRunResult = CapabilityResult & {
  diagnosis?: RecipeDiagnosis;
};
export interface RecipeRunOptions {
  key: string;
  tiedHosts: readonly string[];
  model: string;
  voice?: string;
  size?: string;
  duration?: string;
  attachment?: Blob;
  slot: CapabilitySlot;
  signal: AbortSignal;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  diagnose?: boolean;
  timeoutMs?: number;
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

interface RunState {
  recipe: Recipe;
  key: string;
  values: Map<RecipePlaceholder, string>;
  attachment?: Blob;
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
  json: unknown;
}

const JSON_PLACEHOLDER = /\{\{([^{}]{1,121})\}\}/g;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const FIRST_SEGMENT_RE = /^\/([^/?]*)/;
const MULTIPART_FRAMING_BYTES = 8 * 1024;
const PLACEHOLDER_NAMES = new Set<string>([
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
]);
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

function fillTemplate(
  text: string,
  values: ReadonlyMap<RecipePlaceholder, string>,
  urlEncoded: boolean,
): string {
  return text.replace(JSON_PLACEHOLDER, (_whole, inner: string) => {
    const at = inner.indexOf("|");
    const name = at === -1 ? inner : inner.slice(0, at);
    const fallback = at === -1 ? undefined : inner.slice(at + 1);
    if (!PLACEHOLDER_NAMES.has(name))
      throw new RecipeError("shape", "recipe_bad_placeholder");
    const value = values.get(name as RecipePlaceholder) ?? fallback;
    if (value === undefined)
      throw new RecipeError(
        "bad_request",
        "recipe_input",
        `This recipe needs ${name} for this request.`,
      );
    if (!urlEncoded) return value;
    if (value === "." || value === "..")
      throw new RecipeError(
        "bad_request",
        "recipe_input",
        "This recipe cannot use that value in a path.",
      );
    return encodeURIComponent(value);
  });
}

function omittedOptional(
  value: unknown,
  values: ReadonlyMap<RecipePlaceholder, string>,
): boolean {
  if (typeof value !== "string") return false;
  const name = recipeOptionalWholeValue(value);
  return name !== null && !values.has(name);
}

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
    const filled = fillTemplate(pair, values, true);
    if (filled !== "") pairs.push(filled);
  }
  return pairs.length === 0 ? base : `${base}?${pairs.join("&")}`;
}

function fillJson(
  value: unknown,
  values: ReadonlyMap<RecipePlaceholder, string>,
): unknown {
  if (typeof value === "string") return fillTemplate(value, values, false);
  if (Array.isArray(value)) return value.map((item) => fillJson(item, values));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => !omittedOptional(item, values))
        .map(([k, item]) => [k, fillJson(item, values)]),
    );
  }
  return value;
}

const scalarText = (
  value: unknown,
  values: ReadonlyMap<RecipePlaceholder, string>,
) =>
  typeof value === "string"
    ? fillTemplate(value, values, false)
    : value === null
      ? ""
      : String(value);

function buildMultipart(
  body: Record<string, unknown>,
  values: ReadonlyMap<RecipePlaceholder, string>,
  attachment: Blob | undefined,
): FormData {
  const form = new FormData();
  let textBytes = 0;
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
      UTF8_ENCODER.encode(key).byteLength +
      UTF8_ENCODER.encode(text).byteLength;
    if (textBytes > RECIPE_LIMITS.bodyBytes)
      throw new RecipeError("shape", "recipe_bad_body");
    form.set(key, text);
  }
  return form;
}

function walkPath(
  value: unknown,
  steps: readonly RecipeJsonPathStep[],
): unknown {
  let at: unknown = value;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] as RecipeJsonPathStep;
    if (step.kind === "wildcard") {
      if (!Array.isArray(at)) return undefined;
      const rest = steps.slice(i + 1);
      return at.flatMap((item) => {
        const found = walkPath(item, rest);
        return found === undefined ? [] : [found];
      });
    }
    if (step.kind === "index") {
      if (!Array.isArray(at)) return undefined;
      at = at[step.index];
    } else {
      if (at === null || typeof at !== "object") return undefined;
      at = (at as Record<string, unknown>)[step.key];
    }
  }
  return at;
}

const valueAtPath = (value: unknown, path: string | undefined) => {
  if (path === undefined) return undefined;
  const steps = parseRecipeJsonPath(path);
  return steps === null ? undefined : walkPath(value, steps);
};

const textAt = (value: unknown, path: string) => {
  const found = valueAtPath(value, path);
  return typeof found === "string"
    ? found
    : typeof found === "number" || typeof found === "boolean"
      ? String(found)
      : undefined;
};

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

export function describeRecipeShape(value: unknown, depth = 0): RecipeShape {
  if (value === null) return { type: "null" };
  if (Array.isArray(value))
    return depth >= 3 || value.length === 0
      ? { type: "array" }
      : { type: "array", items: describeRecipeShape(value[0], depth + 1) };
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean") return { type: t };
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return {
      type: "object",
      keys:
        depth >= 3
          ? []
          : Object.keys(obj)
              .slice(0, 16)
              .map((name) => ({
                name: stripInvisible(name).slice(0, 64) || "?",
                shape: describeRecipeShape(obj[name], depth + 1),
              })),
    };
  }
  return { type: "null" };
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  delay(ms, undefined, { signal });

const failure = (
  code: string,
  message: string,
  state: RunState | undefined,
): RecipeRunResult => ({
  ...toolError(code, message),
  ...(state?.diagnose && {
    diagnosis: { calls: state.calls, fields: [], polls: state.polls },
  }),
});

function makeState(
  recipe: Recipe,
  options: {
    key: string;
    signal: AbortSignal;
    fetch?: PinnedFetch;
    lookup?: Lookup;
    now?: () => number;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    diagnose?: boolean;
    attachment?: Blob;
    slot?: CapabilitySlot;
  },
  values: Map<RecipePlaceholder, string>,
): RunState {
  return {
    recipe,
    key: options.key,
    values,
    ...(options.attachment && { attachment: options.attachment }),
    ...(options.slot && { slot: options.slot }),
    host: recipe.hosts[0] ?? "",
    fetchFn: options.fetch ?? pinnedFetch,
    lookup: options.lookup ?? defaultLookup,
    policy: egressPolicy(),
    signal: options.signal,
    now: options.now ?? Date.now,
    sleep: options.sleep ?? defaultSleep,
    diagnose: options.diagnose === true,
    calls: [],
    polls: 0,
  };
}

function validateSafeRequest(state: RunState, request: RecipeRequest): URL {
  if (
    !request.path.startsWith("/") ||
    request.path.startsWith("//") ||
    SCHEME_RE.test(request.path) ||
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
  let url: URL;
  try {
    url = new URL(
      `https://${state.host}${fillPath(request.path, state.values)}`,
    );
  } catch {
    throw new RecipeError("shape");
  }
  const literalFirst = FIRST_SEGMENT_RE.exec(request.path)?.[1] ?? "";
  if (
    url.protocol !== "https:" ||
    normalizeHost(url.host) !== normalizeHost(state.host) ||
    url.username !== "" ||
    url.password !== "" ||
    url.href.length > 4096 ||
    url.pathname.split("/")[1] !== literalFirst
  )
    throw new RecipeError("shape");
  return url;
}

async function encodeRequestBody(
  state: RunState,
  request: RecipeRequest,
  headers: Record<string, string>,
): Promise<string | Uint8Array<ArrayBuffer> | undefined> {
  const checkStr = (s: string) => {
    if (UTF8_ENCODER.encode(s).byteLength > RECIPE_LIMITS.bodyBytes)
      throw new RecipeError("shape", "recipe_bad_body");
    return s;
  };
  if (request.encoding === "json") {
    headers["content-type"] = "application/json";
    return request.body === undefined
      ? undefined
      : checkStr(JSON.stringify(fillJson(request.body, state.values)));
  }
  if (request.encoding === "form") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    if (request.body === undefined) return undefined;
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(
      request.body as Record<string, unknown>,
    ))
      if (!omittedOptional(v, state.values))
        form.set(k, scalarText(v, state.values));
    return checkStr(form.toString());
  }
  if (request.encoding === "binary") {
    const att = state.attachment;
    if (!att)
      throw new RecipeError(
        "bad_request",
        "recipe_input",
        "This recipe needs an audio file for this request.",
      );
    if (att.size > STT_AUDIO_MAX_BYTES)
      throw new RecipeError("shape", "recipe_bad_body");
    headers["content-type"] = att.type || "application/octet-stream";
    return new Uint8Array(await att.arrayBuffer());
  }
  if (request.encoding === "multipart") {
    const encoded = new Response(
      buildMultipart(
        (request.body ?? {}) as Record<string, unknown>,
        state.values,
        state.attachment,
      ),
    );
    const type = encoded.headers.get("content-type");
    if (type) headers["content-type"] = type;
    const body = new Uint8Array(await encoded.arrayBuffer());
    const allowed =
      RECIPE_LIMITS.bodyBytes +
      (state.attachment?.size ?? 0) +
      MULTIPART_FRAMING_BYTES;
    if (body.byteLength > allowed)
      throw new RecipeError("shape", "recipe_bad_body");
    return body;
  }
  return undefined;
}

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

async function sendRequest(
  state: RunState,
  request: RecipeRequest,
): Promise<HttpAnswer> {
  if (state.signal.aborted) throw new RecipeError("timeout");
  const url = validateSafeRequest(state, request);
  const headers: Record<string, string> = {
    accept: "application/json, */*;q=0.1",
    "user-agent": "BokyBot/0.1 (recipe)",
    ...request.headers,
  };
  const body = await encodeRequestBody(state, request, headers);
  applyAuth(headers, url, state.recipe, state.key);
  if (url.href.length > 4096) throw new RecipeError("shape");

  const sent = await pinnedSend(
    url.href,
    { method: request.method, headers, ...(body !== undefined && { body }) },
    state.signal,
    { fetch: state.fetchFn, lookup: state.lookup, policy: state.policy },
  ).catch(() => {
    state.calls.push({
      method: request.method,
      path: request.path,
      status: null,
    });
    throw new RecipeError(state.signal.aborted ? "timeout" : "server");
  });
  if ("error" in sent) {
    if (sent.error === "network")
      state.calls.push({
        method: request.method,
        path: request.path,
        status: null,
      });
    throw new RecipeError(state.signal.aborted ? "timeout" : "server");
  }
  const { response } = sent;
  const call: RecipeCallDiagnosis = {
    method: request.method,
    path: request.path,
    status: response.status,
  };
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    state.calls.push(call);
    throw new RecipeError("shape");
  }
  const read = await withAbort(
    readUpTo(response, RECIPE_LIMITS.responseBytes, state.signal),
    state.signal,
  );
  let json: unknown;
  if (read.bytes.byteLength > 0) {
    try {
      json = JSON.parse(UTF8_DECODER.decode(read.bytes));
    } catch {
      json = undefined;
    }
  }
  if (state.diagnose && json !== undefined)
    call.shape = describeRecipeShape(json);
  state.calls.push(call);
  if (state.signal.aborted) throw new RecipeError("timeout");
  if (read.cut) throw new RecipeError("shape");
  if (!response.ok) {
    const errVal = valueAtPath(json, state.recipe.response.error);
    throw new RecipeError(
      classifyStatus(
        response.status,
        typeof errVal === "string" ? errVal : undefined,
      ),
    );
  }
  return { status: response.status, bytes: read.bytes, json };
}

async function downloadMedia(
  state: RunState,
  link: unknown,
): Promise<Uint8Array> {
  if (typeof link !== "string") throw new RecipeError("shape");
  let response: Response;
  try {
    response = await publicMediaGet(link, state.signal, {
      fetch: state.fetchFn,
      lookup: state.lookup,
      headers: { "user-agent": "BokyBot/0.1 (recipe)" },
    });
  } catch (e) {
    if (state.signal.aborted) throw new RecipeError("timeout");
    if (e instanceof PublicFetchError) {
      if (e.kind === "network") throw new RecipeError("server");
      if (e.kind === "http_error")
        throw new RecipeError(
          "server",
          "recipe_media_download",
          "The generated file could not be downloaded.",
        );
    }
    throw new RecipeError("shape");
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

const jsonOrThrow = (answer: HttpAnswer) => {
  if (answer.json === undefined) throw new RecipeError("shape");
  return answer.json;
};

function fieldReport(recipe: Recipe, json: unknown, binary = false) {
  const r = recipe.response;
  const add = (name: string, path: string | undefined, from = json) => ({
    name,
    found: path !== undefined && valueAtPath(from, path) !== undefined,
  });
  const report = (
    [
      ["image_base64", r.image_base64],
      ["image_url", r.image_url],
      ["audio_base64", r.audio_base64],
      ["video_url", r.video_url],
      ["text", r.text],
    ] as const
  ).map(([k, p]) => add(`response.${k}`, p));
  if (r.audio_binary)
    report.push({ name: "response.audio_binary", found: binary });
  if (r.results) {
    const from = valueAtPath(json, r.results.from);
    const rows = Array.isArray(from) ? from : [];
    const first = rows[0];
    report.push(
      { name: "response.results.from", found: rows.length > 0 },
      add("response.results.title", r.results.title ?? "$.title", first),
      add("response.results.url", r.results.url ?? "$.url", first),
      add("response.results.snippet", r.results.snippet ?? "$.snippet", first),
    );
  }
  return report;
}

const MEDIA_OUTPUTS = [
  { field: "image_base64", kind: "image", label: "Image", remote: false },
  { field: "image_url", kind: "image", label: "Image", remote: true },
  { field: "audio_base64", kind: "audio", label: "Speech", remote: false },
  { field: "video_url", kind: "video", label: "Video", remote: true },
] as const;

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
    const mediaType = checkMediaKind(answer.bytes, "audio");
    if (!mediaType) throw new RecipeError("shape");
    return {
      status: "ok",
      output: "Speech generated.",
      truncated: false,
      media: { bytes: answer.bytes, mediaType },
    };
  }
  const json = jsonOrThrow(answer);
  for (const spec of MEDIA_OUTPUTS) {
    const path = response[spec.field];
    if (path === undefined) continue;
    const raw = valueAtPath(json, path);
    const bytes = spec.remote
      ? await downloadMedia(state, raw)
      : (() => {
          const decoded =
            typeof raw === "string" ? decodeBase64Media(raw) : null;
          if (!decoded) throw new RecipeError("shape");
          return decoded;
        })();
    const mediaType = checkMediaKind(bytes, spec.kind);
    if (!mediaType) throw new RecipeError("shape");
    return {
      status: "ok",
      output: `${spec.label} generated.`,
      truncated: false,
      media: { bytes, mediaType },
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
    return { status: "ok", ...clipOutput(cleaned, LIMITS.toolOutput) };
  }
  if (response.results !== undefined) {
    const from = valueAtPath(json, response.results.from);
    if (!Array.isArray(from)) throw new RecipeError("shape");
    const hits: SearchHit[] = [];
    for (const row of from.slice(0, RECIPE_LIMITS.results)) {
      const url = valueAtPath(row, response.results.url ?? "$.url");
      if (typeof url !== "string") continue;
      const title = valueAtPath(row, response.results.title ?? "$.title");
      const snippet = valueAtPath(row, response.results.snippet ?? "$.snippet");
      const hit = cleanHit(
        typeof title === "string" ? title : "",
        url,
        typeof snippet === "string" ? snippet : "",
      );
      if (hit) hits.push(hit);
    }
    return hits.length === 0
      ? { status: "ok", output: "No results.", truncated: false }
      : { status: "ok", ...clipOutput(formatSearchHits(hits), 20_000) };
  }
  throw new RecipeError("shape");
}

function valuesFor(
  options: RecipeRunOptions,
  input: Record<string, unknown>,
): Map<RecipePlaceholder, string> {
  const values = new Map<RecipePlaceholder, string>([["model", options.model]]);
  if (typeof input.text === "string") {
    values.set("prompt", input.text);
    values.set("text", input.text);
    values.set("query", input.text);
  }
  const lang = SttLanguage.safeParse(input.language);
  if (lang.success) values.set("language", lang.data);
  const vocab = SttPrompt.safeParse(input.prompt);
  if (vocab.success) values.set("vocabulary", vocab.data);
  if (options.voice !== undefined) values.set("voice", options.voice);
  if (options.size !== undefined) values.set("size", options.size);
  if (options.duration !== undefined) values.set("duration", options.duration);
  return values;
}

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
  const state = makeState(
    recipe,
    { ...options, signal: internal },
    valuesFor(options, input),
  );
  try {
    return await execute(state);
  } catch (e) {
    if (options.signal.aborted)
      return failure("cancelled", "The request was cancelled.", state);
    if (e instanceof RecipeError) {
      const result = failure(e.code, e.message, state);
      if (state.diagnose)
        result.diagnosis = {
          calls: state.calls,
          fields: fieldReport(recipe, undefined),
          polls: state.polls,
          errorClass: e.errorClass,
        };
      return result;
    }
    return internal.aborted
      ? failure("recipe_timeout", RECIPE_ERROR_TEXT.timeout, state)
      : failure("recipe_failed", RECIPE_ERROR_TEXT.server, state);
  }
}

async function execute(state: RunState): Promise<RecipeRunResult> {
  const recipe = state.recipe;
  let final = await sendRequest(state, recipe.request);
  if (recipe.async) {
    const idValue = valueAtPath(jsonOrThrow(final), recipe.async.id);
    const id =
      typeof idValue === "string"
        ? idValue
        : typeof idValue === "number"
          ? String(idValue)
          : undefined;
    if (!id || id.length > 256) throw new RecipeError("shape");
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
      if (
        state.polls >= RECIPE_LIMITS.pollMaxPolls ||
        state.now() + interval > deadline
      )
        throw new RecipeError("timeout");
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

export async function recipeModels(
  recipe: Recipe,
  options: RecipeModelsOptions,
): Promise<string[]> {
  const models = recipe.models;
  if (!models) return [];
  if (models.static) return [...models.static];
  if (!models.list) return models.default ? [models.default] : [];
  const untied = untiedRecipeHosts(recipe, options.tiedHosts);
  if (untied.length > 0)
    throw new RecipeError(
      "bad_request",
      "recipe_needs_approval",
      recipeNeedsApprovalSentence(untied),
    );
  const state = makeState(
    recipe,
    {
      ...options,
      signal: AbortSignal.any([
        options.signal,
        AbortSignal.timeout(options.timeoutMs ?? 120_000),
      ]),
    },
    new Map(),
  );
  const ids = valueAtPath(
    jsonOrThrow(await sendRequest(state, models.list.request)),
    models.list.ids,
  );
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const found: string[] = [];
  for (const id of ids.slice(0, RECIPE_LIMITS.models)) {
    if (typeof id !== "string") continue;
    const clean = stripInvisible(id).trim();
    if (clean === "" || clean.length > LIMITS.name || seen.has(clean)) continue;
    seen.add(clean);
    found.push(clean);
  }
  return found;
}

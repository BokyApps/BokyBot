/**
 * Decisions API client supporting both:
 * 1. OpenRouter `/api/v1/decisions` (`dialect: "openrouter"`):
 *    - Sends `state` (`string` or `[{ type: "text" }, { type: "image_url", image_url: { url } }]`).
 *    - Sends `TypeSafe-Danger-Zone-Images: true` and fits images to `[280, 1568]` for `~?typesafe/jev-*`.
 * 2. Google Gemini API `/v1beta/decisions` (`dialect: "google_gemini"`):
 *    - Targets `https://generativelanguage.googleapis.com/v1beta/decisions` (stripping `/openai`
 *      from OpenAI-compatible provider base URLs; auth uses `x-goog-api-key` via `capabilityFetch`).
 *    - Sends `input` (`string` or `[{ type: "text", text }, { type: "image", data, mime_type }]`).
 * - Handles both `{ box: { top, bottom, left, right } }` and `{ value: { ymin, xmin, ymax, xmax } }`
 *   box response shapes defensively.
 * - Tracks per-model `supportsBox = false` fallback cache if an unknown decision model returns HTTP 400.
 */
import {
  type ComputerUseUsage,
  type DecisionsApiDialect,
  decisionModelSupportsBox,
  isTypeSafeJevModel,
  resolveDecisionsEndpoint,
} from "@bokybot/protocol";
import { computerUseCostUsd } from "../agent/prices.ts";
import {
  decodePngRgba,
  encodePngRgba,
  fitImageToDimensionBounds,
} from "./grid-overlay.ts";

export type DecisionsFetchLike = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export type DecisionQuestion =
  | {
      type: "choice";
      instructions: string;
      /** 2..255 option key -> description entries. */
      criteria: Record<string, string>;
    }
  | {
      type: "noul";
      instructions: string;
    }
  | {
      /** NOTE: `box` questions MUST NOT include a `criteria` field. */
      type: "box";
      instructions: string;
    }
  | {
      type: "score";
      instructions: string;
      criteria?: Record<string, string>;
    };

export interface DecisionChoiceAnswer {
  type: "choice";
  choice: string;
  probabilities?: Record<string, number>;
  confidence?: number;
}

export interface DecisionNoulAnswer {
  type: "noul";
  noul: number;
  confidence?: number;
}

export interface NormalizedBox {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface DecisionBoxAnswer {
  type: "box";
  box: NormalizedBox;
  confidence?: number;
}

export interface DecisionScoreAnswer {
  type: "score";
  score: number;
  confidence?: number;
}

export type DecisionAnswer =
  | DecisionChoiceAnswer
  | DecisionNoulAnswer
  | DecisionBoxAnswer
  | DecisionScoreAnswer;

export class DecisionsApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message?: string) {
    super(message ?? `Decisions API HTTP ${status}`);
    this.name = "DecisionsApiError";
    this.status = status;
    this.body = body;
  }
}

export interface DecisionsRequestInput {
  model: string;
  contextText: string;
  imagePng?: Uint8Array | undefined;
  /** Logical image size if already decoded (used to map box coords back cleanly). */
  imageWidth?: number | undefined;
  imageHeight?: number | undefined;
  questions: Record<string, DecisionQuestion>;
  signal?: AbortSignal | undefined;
  onUsage?: ((usage: ComputerUseUsage) => void) | undefined;
}

export interface DecisionsResponseWithUsage {
  answers: Record<string, DecisionAnswer>;
  usage: ComputerUseUsage;
}

export interface DecisionsClientOptions {
  baseUrl: string;
  fetch: DecisionsFetchLike;
  dialect?: DecisionsApiDialect | undefined;
  timeoutMs?: number;
}

const DEFAULT_DECISIONS_TIMEOUT_MS = 12_000;

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function extractBox(raw: unknown): NormalizedBox | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const boxObj =
    typeof obj.box === "object" && obj.box !== null
      ? (obj.box as Record<string, unknown>)
      : typeof obj.value === "object" && obj.value !== null
        ? (obj.value as Record<string, unknown>)
        : undefined;
  if (!boxObj) return null;

  // Shape A: { top, bottom, left, right }
  if (
    typeof boxObj.top === "number" &&
    typeof boxObj.bottom === "number" &&
    typeof boxObj.left === "number" &&
    typeof boxObj.right === "number"
  ) {
    return {
      top: clamp01(Math.min(boxObj.top, boxObj.bottom)),
      left: clamp01(Math.min(boxObj.left, boxObj.right)),
      bottom: clamp01(Math.max(boxObj.top, boxObj.bottom)),
      right: clamp01(Math.max(boxObj.left, boxObj.right)),
    };
  }
  // Shape B: { ymin, xmin, ymax, xmax }
  if (
    typeof boxObj.ymin === "number" &&
    typeof boxObj.xmin === "number" &&
    typeof boxObj.ymax === "number" &&
    typeof boxObj.xmax === "number"
  ) {
    return {
      top: clamp01(Math.min(boxObj.ymin, boxObj.ymax)),
      left: clamp01(Math.min(boxObj.xmin, boxObj.xmax)),
      bottom: clamp01(Math.max(boxObj.ymin, boxObj.ymax)),
      right: clamp01(Math.max(boxObj.xmin, boxObj.xmax)),
    };
  }
  return null;
}

function parseAnswer(raw: unknown): DecisionAnswer | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const conf =
    typeof obj.confidence === "number" && Number.isFinite(obj.confidence)
      ? clamp01(obj.confidence)
      : undefined;

  if (obj.type === "choice" && typeof obj.choice === "string") {
    const probs: Record<string, number> = {};
    if (typeof obj.probabilities === "object" && obj.probabilities !== null) {
      for (const [k, v] of Object.entries(
        obj.probabilities as Record<string, unknown>,
      )) {
        if (typeof v === "number" && Number.isFinite(v)) probs[k] = v;
      }
    }
    return {
      type: "choice",
      choice: obj.choice,
      ...(Object.keys(probs).length > 0 ? { probabilities: probs } : {}),
      ...(conf !== undefined ? { confidence: conf } : {}),
    };
  }

  if (
    (obj.type === "noul" || obj.type === undefined) &&
    typeof obj.noul === "number" &&
    Number.isFinite(obj.noul)
  ) {
    return {
      type: "noul",
      noul: clamp01(obj.noul),
      ...(conf !== undefined ? { confidence: conf } : {}),
    };
  }

  const box = extractBox(obj);
  if (box) {
    return {
      type: "box",
      box,
      ...(conf !== undefined ? { confidence: conf } : {}),
    };
  }

  if (typeof obj.score === "number" && Number.isFinite(obj.score)) {
    return {
      type: "score",
      score: obj.score,
      ...(conf !== undefined ? { confidence: conf } : {}),
    };
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

function nonNegNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Extracts normalized token counts and USD cost from either:
 * - Google Gemini `/v1beta/decisions`: `root.usageMetadata` (`promptTokenCount`, `candidatesTokenCount`,
 *   `cachedContentTokenCount`, `totalTokenCount`) and `root.usage`.
 * - OpenRouter `/api/v1/decisions`: `root.usage` (`prompt_tokens`/`input_tokens`,
 *   `completion_tokens`/`output_tokens`, `cost`, `prompt_tokens_details.cached_tokens`,
 *   `input_tokens_details.cached_tokens`).
 */
export function extractDecisionsUsage(
  model: string,
  root: Record<string, unknown>,
): ComputerUseUsage {
  const meta = isRecord(root.usageMetadata)
    ? root.usageMetadata
    : isRecord(root.usage_metadata)
      ? root.usage_metadata
      : undefined;
  const usage = isRecord(root.usage) ? root.usage : undefined;
  const promptDetails = isRecord(usage?.prompt_tokens_details)
    ? usage.prompt_tokens_details
    : undefined;
  const inputDetails = isRecord(usage?.input_tokens_details)
    ? usage.input_tokens_details
    : undefined;

  const explicitInput = nonNegInt(
    meta?.promptTokenCount ??
      meta?.prompt_token_count ??
      meta?.prompt_tokens ??
      meta?.inputTokenCount ??
      meta?.input_token_count ??
      meta?.input_tokens ??
      usage?.prompt_tokens ??
      usage?.input_tokens ??
      usage?.total_input_tokens ??
      usage?.promptTokenCount ??
      usage?.inputTokens,
  );

  const explicitOutput = nonNegInt(
    meta?.candidatesTokenCount ??
      meta?.candidates_token_count ??
      meta?.outputTokenCount ??
      meta?.output_token_count ??
      meta?.output_tokens ??
      usage?.completion_tokens ??
      usage?.output_tokens ??
      usage?.candidatesTokenCount ??
      usage?.outputTokens,
  );
  const totalTokens = nonNegInt(
    meta?.totalTokenCount ??
      meta?.total_token_count ??
      meta?.total_tokens ??
      usage?.total_tokens ??
      usage?.totalTokenCount,
  );

  let inputTokens = 0;
  let outputTokens = 0;
  if (explicitInput !== undefined) {
    inputTokens = explicitInput;
    outputTokens =
      explicitOutput ??
      (totalTokens !== undefined && totalTokens >= explicitInput
        ? totalTokens - explicitInput
        : 0);
  } else if (explicitOutput !== undefined) {
    outputTokens = explicitOutput;
    inputTokens =
      totalTokens !== undefined && totalTokens >= explicitOutput
        ? totalTokens - explicitOutput
        : 0;
  } else if (totalTokens !== undefined) {
    // Decisions endpoints produce 0 generated output tokens; when only a
    // total token count is reported (e.g. Google `/v1beta/decisions` returning
    // `usage_metadata.total_tokens` or `usage.total_tokens`), all tokens are input.
    inputTokens = totalTokens;
    outputTokens = 0;
  }

  const rawCached = nonNegInt(
    meta?.cachedContentTokenCount ??
      meta?.cached_content_token_count ??
      promptDetails?.cached_tokens ??
      inputDetails?.cached_tokens ??
      usage?.cached_tokens ??
      usage?.cachedInputTokens ??
      usage?.cachedContentTokenCount,
  );
  const cachedInputTokens =
    rawCached !== undefined && rawCached > 0
      ? Math.min(rawCached, inputTokens > 0 ? inputTokens : rawCached)
      : undefined;

  const explicitCost = nonNegNumber(
    usage?.cost ??
      usage?.total_cost ??
      usage?.costUsd ??
      meta?.cost ??
      root.cost,
  );
  const costUsd = computerUseCostUsd({
    model,
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(explicitCost !== undefined ? { costUsd: explicitCost } : {}),
  });

  return {
    model,
    calls: 1,
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/** Converts a normalized `[0..1]` box to a clamped integer center point in original logical pixels. */
export function boxCenterToLogical(
  box: NormalizedBox,
  logicalWidth: number,
  logicalHeight: number,
): { x: number; y: number } {
  const cx = (box.left + box.right) / 2;
  const cy = (box.top + box.bottom) / 2;
  const w = Math.max(1, Math.round(logicalWidth));
  const h = Math.max(1, Math.round(logicalHeight));
  return {
    x: Math.max(0, Math.min(w - 1, Math.round(cx * w))),
    y: Math.max(0, Math.min(h - 1, Math.round(cy * h))),
  };
}

export function createDecisionsClient(options: DecisionsClientOptions) {
  const resolved = resolveDecisionsEndpoint(options.baseUrl);
  const endpoint = resolved.endpoint;
  const dialect: DecisionsApiDialect = options.dialect ?? resolved.dialect;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DECISIONS_TIMEOUT_MS;
  const boxUnsupported = new Set<string>();

  const supportsBox = (model: string): boolean =>
    !boxUnsupported.has(model) && decisionModelSupportsBox(model);

  const markBoxUnsupported = (model: string): void => {
    boxUnsupported.add(model);
  };

  async function decideWithUsage(
    input: DecisionsRequestInput,
  ): Promise<DecisionsResponseWithUsage> {
    const hasImage = input.imagePng !== undefined && input.imagePng.length > 0;
    const hasBoxQuestion = Object.values(input.questions).some(
      (q) => q.type === "box",
    );
    const isJev = isTypeSafeJevModel(input.model);

    let outboundPng = input.imagePng;
    if (hasImage && input.imagePng) {
      if (isJev) {
        // Live-verified Jev constraint: width & height MUST both be within [280, 1568].
        const decoded = decodePngRgba(input.imagePng);
        const fitted = fitImageToDimensionBounds(decoded, 280, 1568);
        if (fitted.resized) {
          outboundPng = encodePngRgba(fitted.image, { level: 2, rgb: true });
        }
      } else {
        // Cap oversized screenshots (e.g. raw 1734x1084 verify frames) to <= 1024px edge
        // so base64 upload and Decisions vision token ingestion stay fast.
        try {
          const decoded = decodePngRgba(input.imagePng);
          if (Math.max(decoded.width, decoded.height) > 1024) {
            const fitted = fitImageToDimensionBounds(decoded, 1, 1024);
            if (fitted.resized) {
              outboundPng = encodePngRgba(fitted.image, {
                level: 2,
                rgb: true,
              });
            }
          }
        } catch {
          // Leave non-standard or mock test buffers untouched.
        }
      }
    }

    const headers: Record<string, string> = {
      accept: "application/json",
      "content-type": "application/json",
      ...(dialect === "openrouter" && isJev && (hasImage || hasBoxQuestion)
        ? { "TypeSafe-Danger-Zone-Images": "true" }
        : {}),
    };

    // Strip any accidental `criteria` key from `box` questions defensively.
    const cleanQuestions: Record<string, Record<string, unknown>> = {};
    for (const [key, q] of Object.entries(input.questions)) {
      if (q.type === "box") {
        cleanQuestions[key] = { type: "box", instructions: q.instructions };
      } else if (q.type === "choice") {
        const entries = Object.entries(q.criteria).slice(0, 255);
        if (entries.length < 2) {
          throw new Error(
            `Decisions API choice question "${key}" requires 2..255 options`,
          );
        }
        cleanQuestions[key] = {
          type: "choice",
          instructions: q.instructions,
          criteria: Object.fromEntries(entries),
        };
      } else {
        cleanQuestions[key] = { ...q };
      }
    }

    const payload =
      dialect === "google_gemini"
        ? {
            model: input.model,
            input:
              hasImage && outboundPng
                ? [
                    { type: "text", text: input.contextText },
                    {
                      type: "image",
                      data: toBase64(outboundPng),
                      mime_type: "image/png",
                    },
                  ]
                : input.contextText,
            questions: cleanQuestions,
          }
        : {
            model: input.model,
            state:
              hasImage && outboundPng
                ? [
                    { type: "text", text: input.contextText },
                    {
                      type: "image_url",
                      image_url: {
                        url: `data:image/png;base64,${toBase64(outboundPng)}`,
                      },
                    },
                  ]
                : input.contextText,
            questions: cleanQuestions,
          };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const res = await options.fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        if (res.status === 400 && hasBoxQuestion) {
          markBoxUnsupported(input.model);
        }
        throw new DecisionsApiError(
          res.status,
          text.slice(0, 500),
          `Decisions API returned HTTP ${res.status}`,
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new DecisionsApiError(
          502,
          text.slice(0, 200),
          "Decisions API returned non-JSON response",
        );
      }
      const root =
        typeof parsed === "object" && parsed !== null
          ? (parsed as Record<string, unknown>)
          : {};
      const container =
        typeof root.decisions === "object" && root.decisions !== null
          ? (root.decisions as Record<string, unknown>)
          : typeof root.answers === "object" && root.answers !== null
            ? (root.answers as Record<string, unknown>)
            : typeof root.results === "object" && root.results !== null
              ? (root.results as Record<string, unknown>)
              : root;

      const out: Record<string, DecisionAnswer> = {};
      for (const key of Object.keys(input.questions)) {
        const ans = parseAnswer(container[key]);
        if (ans) out[key] = ans;
      }
      const usage = extractDecisionsUsage(input.model, root);
      input.onUsage?.(usage);
      return { answers: out, usage };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  async function decide(
    input: DecisionsRequestInput,
  ): Promise<Record<string, DecisionAnswer>> {
    const { answers } = await decideWithUsage(input);
    return answers;
  }

  return {
    decide,
    decideWithUsage,
    supportsBox,
    markBoxUnsupported,
  };
}

export type DecisionsClient = ReturnType<typeof createDecisionsClient>;

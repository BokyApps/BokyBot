/**
 * Vercel AI Gateway `/v1/credits` Token Pass detection & live quota parsing.
 *
 * Official Vercel AI Gateway REST API (`GET https://ai-gateway.vercel.sh/v1/credits`):
 * {
 *   "balance": "95.50",
 *   "token_pass": {
 *     "remaining": "12.34",
 *     "resets_at": "2026-12-01T00:00:00.000Z",
 *     "window": {
 *       "limit": "4.00",
 *       "used": "1.25",
 *       "started_at": "2026-11-15T12:00:00.000Z",
 *       "resets_at": "2026-11-15T17:00:00.000Z"
 *     }
 *   },
 *   "total_used": "4.50"
 * }
 *
 * - `token_pass` is non-null when the team has an active Token Pass subscription.
 * - On Token Pass ($5/month), `window.limit` is documented as 20% of the monthly grant,
 *   so `monthlyGrant = window.limit * 5` (exact even on prorated first Pro periods).
 * - On Token Pass Plus ($20/month), `window` is null and the documented monthly grant
 *   is 2x the $5 tier's $20 grant ($40) unless Vercel includes an explicit grant/limit field.
 */

import { isVercelAiGatewayUrl, type UsageWindow } from "@bokybot/protocol";
import { asPercent, asRecordOrNull } from "../runtimes/usage-store.ts";
import type { FetchLike } from "./types.ts";
import { defaultFetch, readCappedText } from "./wire.ts";

export const VERCEL_CREDITS_MAX_BYTES = 64_000;
export const VERCEL_CREDITS_TIMEOUT_MS = 10_000;
/** Documented Token Pass Plus ($20/mo) monthly grant = 2x the $5 tier's $20 grant. */
export const VERCEL_TOKEN_PASS_PLUS_MONTHLY_GRANT_USD = 40;

export interface VercelTokenPassWindow {
  readonly limitUsd: number;
  readonly usedUsd: number;
  readonly startedAt?: number;
  readonly resetsAt?: number;
}

export interface VercelCreditsInfo {
  readonly hasTokenPass: boolean;
  readonly remainingUsd: number | null;
  readonly monthlyGrantUsd: number | null;
  readonly resetsAt?: number;
  readonly window: VercelTokenPassWindow | null;
  readonly windows: UsageWindow[];
}

function parseNonNegUsd(raw: unknown): number | null {
  let value: number;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    value = Number(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(value) || value < 0) return null;
  return value;
}

function parseIsoTimestamp(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function clampUsedPercent(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

/**
 * Parses a Vercel AI Gateway `GET /v1/credits` JSON response into structured Token Pass
 * status and BokyBot `UsageWindow[]` health bars. Returns `null` for non-object payloads.
 */
export function parseVercelCredits(body: unknown): VercelCreditsInfo | null {
  const root = asRecordOrNull(body);
  if (!root) return null;

  const rawPass = root.token_pass ?? root.tokenPass;
  const tp = asRecordOrNull(rawPass);
  if (!tp) {
    return {
      hasTokenPass: false,
      remainingUsd: null,
      monthlyGrantUsd: null,
      window: null,
      windows: [],
    };
  }

  const remainingUsd = parseNonNegUsd(tp.remaining);
  const monthlyResetsAt = parseIsoTimestamp(tp.resets_at ?? tp.resetsAt);
  const explicitGrantUsd =
    parseNonNegUsd(tp.granted) ??
    parseNonNegUsd(tp.limit) ??
    parseNonNegUsd(tp.grant) ??
    parseNonNegUsd(tp.allowance) ??
    parseNonNegUsd(tp.total);
  const explicitUsedPct =
    asPercent(tp.used_percent) ??
    asPercent(tp.usedPercent) ??
    asPercent(tp.percent) ??
    asPercent(tp.utilization);

  const rawWin = asRecordOrNull(tp.window);
  let parsedWindow: VercelTokenPassWindow | null = null;
  const windows: UsageWindow[] = [];

  if (rawWin) {
    const limitUsd = parseNonNegUsd(rawWin.limit);
    const usedUsd = parseNonNegUsd(rawWin.used);
    if (limitUsd !== null && limitUsd > 0 && usedUsd !== null) {
      const startedAt = parseIsoTimestamp(
        rawWin.started_at ?? rawWin.startedAt,
      );
      const resetsAt = parseIsoTimestamp(rawWin.resets_at ?? rawWin.resetsAt);
      parsedWindow = {
        limitUsd,
        usedUsd,
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      };
      windows.push({
        name: "5-hour",
        usedPercent: clampUsedPercent((usedUsd / limitUsd) * 100),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      });
    }
  }

  // Vercel documents `window.limit` as 20% of the monthly grant on the $5 Token Pass tier.
  const monthlyGrantUsd =
    explicitGrantUsd !== null && explicitGrantUsd > 0
      ? explicitGrantUsd
      : parsedWindow && parsedWindow.limitUsd > 0
        ? parsedWindow.limitUsd * 5
        : null;

  let monthlyUsedPercent: number | null = null;
  if (explicitUsedPct !== null) {
    monthlyUsedPercent = explicitUsedPct;
  } else if (remainingUsd === 0) {
    monthlyUsedPercent = 100;
  } else if (remainingUsd !== null) {
    const grant =
      monthlyGrantUsd ??
      Math.max(VERCEL_TOKEN_PASS_PLUS_MONTHLY_GRANT_USD, remainingUsd);
    monthlyUsedPercent = clampUsedPercent(
      ((grant - remainingUsd) / grant) * 100,
    );
  }

  if (monthlyUsedPercent !== null) {
    windows.push({
      name: "Monthly",
      usedPercent: monthlyUsedPercent,
      ...(monthlyResetsAt !== undefined ? { resetsAt: monthlyResetsAt } : {}),
    });
  }

  return {
    hasTokenPass: true,
    remainingUsd,
    monthlyGrantUsd,
    ...(monthlyResetsAt !== undefined ? { resetsAt: monthlyResetsAt } : {}),
    window: parsedWindow,
    windows,
  };
}

/**
 * Fetches `GET /v1/credits` on Vercel AI Gateway using the supplied guarded fetch.
 * Rejects non-Vercel base URLs, follows no redirects, caps response size, and never
 * includes credentials or raw provider bodies in thrown errors.
 */
export async function fetchVercelCredits(
  baseUrl: string,
  apiKey: string,
  fetchImpl: FetchLike = defaultFetch,
  signal?: AbortSignal,
): Promise<VercelCreditsInfo> {
  if (!isVercelAiGatewayUrl(baseUrl)) {
    throw new Error("Vercel Token Pass credits require Vercel AI Gateway");
  }
  const url = `${baseUrl.replace(/\/+$/, "")}/credits`;
  const timeout = AbortSignal.timeout(VERCEL_CREDITS_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let res: Response;
  let text: string;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
      },
      redirect: "error",
      signal: combined,
    });
    text = res.ok ? await readCappedText(res, VERCEL_CREDITS_MAX_BYTES) : "";
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
    }
  } catch {
    throw new Error("Vercel Token Pass credits unreachable");
  }

  if (!res.ok) {
    throw new Error(`Vercel Token Pass credits answered HTTP ${res.status}`);
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("Vercel Token Pass credits unreadable");
  }

  const parsed = parseVercelCredits(body);
  if (!parsed) {
    throw new Error("Vercel Token Pass credits unreadable");
  }
  return parsed;
}

/**
 * Bounded per-run, short-TTL cache for Approval Judge `allow` verdicts.
 * - ONLY caches `"allow"` verdicts (NEVER `"escalate"`).
 * - Strictly scoped to a single run (`runId`) and bounded (max 128 entries, 60s TTL).
 * - Automatically misses whenever `taintSources`, `secretPlaceAt`, `privileged`,
 *   `args`, `deviceName`, `tool`, `risk`, or the request fingerprint changes.
 */
import { createHash } from "node:crypto";
import type {
  BotId,
  Risk,
  RunId,
  TrustSource,
  UserId,
} from "@bokybot/protocol";
import type { JudgeInput } from "./judge.ts";

export const JUDGE_CACHE_TTL_MS = 60_000;
export const JUDGE_CACHE_MAX_ENTRIES = 128;

export interface JudgeCacheKeyInput {
  userId: UserId;
  botId: BotId;
  runId: RunId;
  tool: string;
  risk: Risk;
  deviceId?: string;
  deviceName: string;
  declaredRisk?: Risk;
  judgeModel?: string;
  args: Record<string, unknown>;
  shownArgs?: Record<string, unknown>;
  taintSources: readonly (TrustSource | "unknown")[];
  privileged?: boolean;
  secretPlaceAt?: number;
  request: string;
  requestSource?: JudgeInput["requestSource"];
  originRequest?: JudgeInput["originRequest"];
  context?: JudgeInput["context"];
}

/** Deterministic canonical JSON serialization with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function judgeVerdictCacheKey(input: JudgeCacheKeyInput): string {
  const taintSourcesSorted = [...new Set(input.taintSources)].sort();
  const canonicalArgs = sha256Hex(canonicalJson(input.args));
  const canonicalShownArgs = sha256Hex(
    canonicalJson(input.shownArgs ?? input.args),
  );
  const requestFingerprint = sha256Hex(
    canonicalJson({
      request: input.request,
      requestSource: input.requestSource ?? "user",
      originRequest: input.originRequest ?? null,
      context: input.context ?? null,
    }),
  );
  return JSON.stringify([
    input.userId,
    input.botId,
    input.runId,
    input.tool,
    input.risk,
    input.deviceId ?? "",
    input.deviceName,
    input.declaredRisk ?? input.risk,
    input.judgeModel ?? "",
    canonicalArgs,
    canonicalShownArgs,
    taintSourcesSorted,
    input.privileged === true,
    input.secretPlaceAt ?? null,
    requestFingerprint,
  ]);
}

interface CacheEntry {
  userId: UserId;
  runId: RunId;
  expiresAt: number;
}

export interface JudgeVerdictCache {
  hasAllow(input: JudgeCacheKeyInput): boolean;
  recordAllow(input: JudgeCacheKeyInput): void;
  clearRun(runId: RunId): void;
  clearUser(userId: UserId): void;
  clear(): void;
  readonly size: number;
}

export function createJudgeVerdictCache(
  options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
): JudgeVerdictCache {
  const ttlMs = options.ttlMs ?? JUDGE_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? JUDGE_CACHE_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const entries = new Map<string, CacheEntry>();

  const pruneExpired = (at: number): void => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(key);
    }
  };

  return {
    hasAllow(input) {
      if (ttlMs <= 0 || maxEntries <= 0) return false;
      const key = judgeVerdictCacheKey(input);
      const hit = entries.get(key);
      if (!hit) return false;
      if (hit.expiresAt <= now()) {
        entries.delete(key);
        return false;
      }
      // Refresh LRU position.
      entries.delete(key);
      entries.set(key, hit);
      return true;
    },

    recordAllow(input) {
      if (ttlMs <= 0 || maxEntries <= 0) return;
      const at = now();
      pruneExpired(at);
      const key = judgeVerdictCacheKey(input);
      entries.delete(key);
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(key, {
        userId: input.userId,
        runId: input.runId,
        expiresAt: at + ttlMs,
      });
    },

    clearRun(runId) {
      for (const [key, entry] of entries) {
        if (entry.runId === runId) entries.delete(key);
      }
    },

    clearUser(userId) {
      for (const [key, entry] of entries) {
        if (entry.userId === userId) entries.delete(key);
      }
    },

    clear() {
      entries.clear();
    },

    get size() {
      return entries.size;
    },
  };
}

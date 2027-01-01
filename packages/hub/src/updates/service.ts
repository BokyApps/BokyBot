import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ClientToHub,
  classifyVersionBump,
  ErrorCode,
  type HubUpdateChannel,
  type HubUpdateMode,
  HubUpdatePhase,
  HubUpdateStatus,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/repos.ts";
import type { Emit, EventStream } from "../stream/event-stream.ts";
import { resolveHubCommit, resolveHubVersion } from "../version.ts";
import {
  DEFAULT_STALL_THRESHOLD_MS,
  resolveUpdateProgress,
  sanitizeProgressLine,
} from "./progress.ts";
import {
  checkSignedRelease,
  compareVersions,
  isValidSemVer,
} from "./verify.ts";

export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
export const MIN_UPDATE_CHECK_INTERVAL_MS = 60_000;
export const INITIAL_UPDATE_CHECK_DELAY_MS = 30_000;
export const HOST_POLL_INTERVAL_MS = 750;
export const MAX_HOST_POLL_MS = 10 * 60 * 1000;
const ACTIVE_APPLY_TTL_MS = 15 * 60 * 1000;
const RECENT_HOST_RESULT_TTL_MS = 10 * 60 * 1000;
const UPDATED_RESULT_TTL_MS = 60_000;
const MAX_LOCAL_JSON_BYTES = 64 * 1024;
const MAX_REMOTE_JSON_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_REPO = "BokyApps/BokyBot";
const DEFAULT_BRANCH = "main";
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const SPOOF_SRC =
  "\\p{Cf}|[\\u{E0100}-\\u{E01EF}]|[\\uFE00-\\uFE0D]|[\\uFE0E\\uFE0F]{2,}";
const SPOOF_RE = new RegExp(SPOOF_SRC, "gu");
const SPOOF_TEST = new RegExp(SPOOF_SRC, "u");
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization
const CTRL_RUN_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization
const CTRL_TEST = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;

export function sanitizeUpdateText(
  raw: string | null | undefined,
  max: number,
): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.replace(CTRL_RUN_RE, " ");
  for (let i = 0; i < 4; i += 1) {
    const next = cleaned.replace(SPOOF_RE, "");
    if (next === cleaned) break;
    cleaned = next;
  }
  cleaned = cleaned.replace(SPOOF_RE, "").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, max).trim() || null : null;
}

export function sanitizeHttpsUrl(raw: unknown): string | null {
  if (
    typeof raw !== "string" ||
    !raw ||
    raw.length > 512 ||
    CTRL_TEST.test(raw) ||
    SPOOF_TEST.test(raw)
  ) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password)
      return null;
    const out = parsed.toString();
    return out.length <= 512 ? out : null;
  } catch {
    return null;
  }
}

const HostJsonSchema = z.object({
  mode: z
    .enum(["docker-compose", "podman-quadlet", "checkout", "unsupported"])
    .optional(),
  channel: z.enum(["release", "branch"]).optional(),
  branch: z.string().regex(BRANCH_RE).optional(),
  canApply: z.boolean().optional(),
  updaterReady: z.boolean().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
  status: z
    .enum(["idle", "applying", "restarting", "updated", "failed"])
    .optional(),
  requestId: z.string().max(64).nullable().optional(),
  progressMessage: z.string().max(500).nullable().optional(),
  progressPercent: z.number().min(0).max(100).nullable().optional(),
  progressPhase: HubUpdatePhase.nullable().optional(),
  progressDetail: z.string().max(500).nullable().optional(),
  startedAt: z.number().int().nonnegative().nullable().optional(),
  recentLines: z.array(z.string().max(500)).max(32).nullable().optional(),
  error: z.string().max(1000).nullable().optional(),
  appliedVersion: z.string().max(128).nullable().optional(),
  appliedCommit: z.string().max(64).nullable().optional(),
});
type HostJson = z.infer<typeof HostJsonSchema>;

const DismissedJsonSchema = z.object({
  version: z.string().min(1).max(128),
  at: z.number().int().nonnegative(),
});

export async function readSafeJson(
  path: string,
  maxBytes = MAX_LOCAL_JSON_BYTES,
): Promise<unknown> {
  try {
    const st = await lstat(path);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
    const text = await readFile(path, "utf8");
    return text.length <= maxBytes ? (JSON.parse(text) as unknown) : null;
  } catch {
    return null;
  }
}

async function writeSafeJson(
  dir: string,
  filename: string,
  value: unknown,
): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o755 });
  const tmp = join(dir, `${filename}.tmp.${randomUUID()}`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o644,
  });
  await rename(tmp, join(dir, filename));
}

export function commitsMatch(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  if (!SHA_RE.test(na) || !SHA_RE.test(nb)) return na === nb;
  return na.startsWith(nb) || nb.startsWith(na);
}

function versionsMatch(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  return isValidSemVer(a) && isValidSemVer(b)
    ? compareVersions(a, b) === 0
    : a === b;
}

const parsePubMs = (raw: unknown): number | null => {
  const ms = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
};

async function readJsonResponse(
  res: Response,
  maxBytes = MAX_REMOTE_JSON_BYTES,
): Promise<unknown> {
  const lenHeader = res.headers.get("content-length");
  if (
    lenHeader &&
    Number.isFinite(Number(lenHeader)) &&
    Number(lenHeader) > maxBytes
  ) {
    throw new Error("Response too large");
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength > maxBytes) throw new Error("Response too large");
  return JSON.parse(new TextDecoder().decode(buf)) as unknown;
}

export interface HubUpdatesOptions {
  dataDir: string;
  storage: Pick<Storage, "users" | "audit">;
  stream: EventStream;
  logger?: Logger | undefined;
  ownerId?: UserId | undefined;
  env?: Record<string, string | undefined> | undefined;
  now?: (() => number) | undefined;
  fetch?:
    | ((input: string | URL | Request, init?: RequestInit) => Promise<Response>)
    | undefined;
  releaseUrl?: string | undefined;
  releaseKey?: string | undefined;
  currentVersion?: string | null | undefined;
  currentCommit?: string | null | undefined;
  fallbackVersion?: string | null | undefined;
  checkIntervalMs?: number | undefined;
  initialDelayMs?: number | undefined;
  hostPollIntervalMs?: number | undefined;
  stallThresholdMs?: number | undefined;
}

export function createHubUpdates(options: HubUpdatesOptions) {
  const { storage, stream, logger } = options;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const fetchFn =
    options.fetch ??
    ((input: string | URL | Request, init?: RequestInit) =>
      globalThis.fetch(input, init));
  const ownerId = options.ownerId ?? BOOTSTRAP_USER_ID;
  const updatesDir = join(options.dataDir, "updates");
  const hostJsonPath = join(updatesDir, "host.json");
  const dismissedJsonPath = join(updatesDir, "dismissed.json");

  const rawCurrentVersion =
    options.currentVersion !== undefined
      ? options.currentVersion
      : env.BOKY_VERSION;
  const rawCurrentCommit =
    options.currentCommit !== undefined
      ? options.currentCommit
      : env.BOKY_COMMIT;
  const currentVersion = sanitizeUpdateText(
    options.currentVersion !== undefined &&
      options.fallbackVersion === undefined
      ? rawCurrentVersion
      : resolveHubVersion(
          rawCurrentVersion,
          options.fallbackVersion !== undefined
            ? options.fallbackVersion
            : undefined,
        ),
    128,
  );
  const currentCommit = sanitizeUpdateText(
    options.currentCommit !== undefined && options.fallbackVersion === undefined
      ? rawCurrentCommit
      : resolveHubCommit(rawCurrentCommit, rawCurrentVersion),
    64,
  );
  const envInterval = Number(env.BOKY_UPDATE_CHECK_INTERVAL_MS);
  const checkIntervalMs =
    options.checkIntervalMs !== undefined
      ? Math.max(10, options.checkIntervalMs)
      : Number.isFinite(envInterval) && envInterval > 0
        ? Math.max(MIN_UPDATE_CHECK_INTERVAL_MS, Math.floor(envInterval))
        : DEFAULT_UPDATE_CHECK_INTERVAL_MS;
  const initialDelayMs = Math.max(
    0,
    options.initialDelayMs ?? INITIAL_UPDATE_CHECK_DELAY_MS,
  );
  const hostPollIntervalMs = Math.max(
    10,
    options.hostPollIntervalMs ?? HOST_POLL_INTERVAL_MS,
  );
  const stallThresholdMs = Math.max(
    1_000,
    options.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS,
  );

  let host: HostJson | null = null;
  let dismissedVersion: string | null = null;
  let checking = false;
  let checkedAt: number | null = null;
  let latestVersion: string | null = null;
  let latestCommit: string | null = null;
  let releaseNotes: string | null = null;
  let releaseUrl: string | null = null;
  let publishedAt: number | null = null;
  let remoteAvailable = false;
  let remoteError: string | null = null;
  let activeRequestId: string | null = null;
  let applyStartedAt: number | null = null;
  let hostState:
    | "idle"
    | "applying"
    | "restarting"
    | "updated"
    | "failed"
    | null = null;
  let hostProgress: string | null = null;
  let hostProgressPercent: number | null = null;
  let hostProgressPhase: HubUpdatePhase | null = null;
  let hostProgressDetail: string | null = null;
  let hostStartedAt: number | null = null;
  let hostUpdatedAt: number | null = null;
  let hostRecentLines: string[] | null = null;
  let maxProgressPercent = 0;
  let maxProgressPhase: HubUpdatePhase | null = null;
  let maxProgressRequestId: string | null = null;
  let hostError: string | null = null;
  let clearedHostUpdatedAt: number | null = null;
  let inflightCheck: Promise<HubUpdateStatus> | null = null;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let checkTimer: ReturnType<typeof setInterval> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let lastEmittedJson = "";

  const clearHost = () => {
    hostState =
      hostProgress =
      hostProgressPercent =
      hostProgressPhase =
      hostProgressDetail =
      hostStartedAt =
      hostUpdatedAt =
      hostRecentLines =
      hostError =
        null;
    maxProgressPercent = 0;
    maxProgressPhase = null;
    maxProgressRequestId = null;
  };
  const resolvedMode = (): HubUpdateMode => host?.mode ?? "unsupported";
  const resolvedChannel = (): HubUpdateChannel => {
    const ch = env.BOKY_UPDATE_CHANNEL?.trim() || host?.channel;
    return ch === "branch" || ch === "release" ? ch : "release";
  };
  const resolvedRepo = () => {
    const c = env.BOKY_UPDATE_REPO?.trim();
    return c && REPO_RE.test(c) ? c : DEFAULT_REPO;
  };
  const resolvedBranch = () => {
    const c = env.BOKY_UPDATE_BRANCH?.trim() || host?.branch;
    return c && BRANCH_RE.test(c) ? c : DEFAULT_BRANCH;
  };

  async function resolveReleaseKey(): Promise<string | null> {
    const direct = (options.releaseKey ?? env.BOKY_UPDATE_KEY)?.trim();
    if (direct) return direct;
    for (const file of [
      join(updatesDir, "release-key.pub"),
      "/app/deploy/release-key.pub",
      join(process.cwd(), "deploy", "release-key.pub"),
    ]) {
      try {
        const st = await lstat(file);
        if (!st.isSymbolicLink() && st.isFile() && st.size <= 4096) {
          const text = (await readFile(file, "utf8")).trim();
          if (text) return text;
        }
      } catch {}
    }
    return null;
  }

  function stopPolling(): void {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }

  async function syncLocalState(): Promise<void> {
    const [rawHost, rawDismissed] = await Promise.all([
      readSafeJson(hostJsonPath),
      readSafeJson(dismissedJsonPath),
    ]);
    const parsedHost = HostJsonSchema.safeParse(rawHost);
    const parsedDismissed = DismissedJsonSchema.safeParse(rawDismissed);
    host = parsedHost.success ? parsedHost.data : null;
    dismissedVersion = parsedDismissed.success
      ? sanitizeUpdateText(parsedDismissed.data.version, 128)
      : null;

    const ts = now();
    const withinApply =
      applyStartedAt !== null && ts - applyStartedAt <= ACTIVE_APPLY_TTL_MS;
    if (!host) {
      if (!(activeRequestId && withinApply)) clearHost();
      return;
    }
    const hReq = sanitizeUpdateText(host.requestId, 64);
    const matchesActive =
      activeRequestId !== null && hReq !== null && hReq === activeRequestId;
    const updatedAt = host.updatedAt ?? 0;
    if (
      activeRequestId !== null &&
      !matchesActive &&
      applyStartedAt !== null &&
      updatedAt < applyStartedAt
    )
      return;

    if (host.status === "applying" || host.status === "restarting") {
      if (
        updatedAt > 0
          ? ts - updatedAt <= ACTIVE_APPLY_TTL_MS
          : matchesActive && withinApply
      ) {
        const wasActive =
          hostState === "applying" || hostState === "restarting";
        if (!wasActive || (hReq && hReq !== maxProgressRequestId)) {
          maxProgressPercent = 0;
          maxProgressPhase = null;
          maxProgressRequestId = hReq;
        }
        hostState = host.status;
        hostProgress = sanitizeProgressLine(host.progressMessage, 200);
        hostProgressPercent =
          typeof host.progressPercent === "number"
            ? host.progressPercent
            : null;
        hostProgressPhase = host.progressPhase ?? null;
        hostProgressDetail = sanitizeProgressLine(host.progressDetail, 200);
        hostStartedAt =
          host.startedAt ??
          applyStartedAt ??
          (updatedAt > 0 ? updatedAt : null);
        hostUpdatedAt = updatedAt > 0 ? updatedAt : applyStartedAt;
        hostRecentLines = Array.isArray(host.recentLines)
          ? host.recentLines
          : null;
        hostError = null;
        if (hReq) activeRequestId = hReq;
      } else {
        clearHost();
        hostState = "failed";
        hostError = "Update timed out before completion.";
        stopPolling();
      }
      return;
    }

    const clearedOld =
      clearedHostUpdatedAt !== null &&
      updatedAt <= clearedHostUpdatedAt &&
      !matchesActive;
    if (host.status === "failed") {
      if (
        !clearedOld &&
        (matchesActive || ts - updatedAt <= RECENT_HOST_RESULT_TTL_MS)
      ) {
        clearHost();
        hostState = "failed";
        hostError = sanitizeProgressLine(host.error, 500) ?? "Update failed.";
        if (matchesActive) stopPolling();
      } else {
        clearHost();
      }
      return;
    }

    if (host.status === "updated") {
      const appliedVer = sanitizeUpdateText(host.appliedVersion, 128);
      const appliedSha = sanitizeUpdateText(host.appliedCommit, 64);
      const sameBuild =
        appliedSha !== null && currentCommit !== null
          ? commitsMatch(appliedSha, currentCommit)
          : appliedVer !== null && versionsMatch(appliedVer, currentVersion);
      const matchesRemote =
        appliedSha !== null && latestCommit !== null
          ? commitsMatch(appliedSha, latestCommit)
          : (appliedVer !== null &&
              latestVersion !== null &&
              versionsMatch(appliedVer, latestVersion)) ||
            (latestCommit === null && latestVersion === null);
      const clearRemoteIfSynced = () => {
        if (sameBuild && matchesRemote) remoteAvailable = false;
      };
      if (clearedOld) {
        clearHost();
        clearRemoteIfSynced();
      } else if (matchesActive) {
        if (updatedAt > 0 && ts - updatedAt > UPDATED_RESULT_TTL_MS) {
          activeRequestId = null;
          clearHost();
        } else {
          hostState = "updated";
          hostProgress =
            sanitizeProgressLine(host.progressMessage, 200) ??
            "Update applied.";
          hostProgressPercent = 100;
          hostProgressPhase = "verify";
          hostProgressDetail =
            sanitizeProgressLine(host.progressDetail, 200) ?? hostProgress;
          hostStartedAt =
            host.startedAt ??
            applyStartedAt ??
            (updatedAt > 0 ? updatedAt : null);
          hostUpdatedAt = updatedAt > 0 ? updatedAt : ts;
          if (Array.isArray(host.recentLines)) {
            hostRecentLines = host.recentLines;
          }
          hostError = null;
        }
        stopPolling();
        clearRemoteIfSynced();
      } else {
        clearHost();
        if (sameBuild || ts - updatedAt > RECENT_HOST_RESULT_TTL_MS)
          clearRemoteIfSynced();
      }
      return;
    }

    if (
      host.status === "idle" &&
      !(
        activeRequestId !== null &&
        applyStartedAt !== null &&
        ts - applyStartedAt <= 120_000 &&
        hostState === "applying"
      )
    ) {
      clearHost();
    }
  }

  function snapshotStatus(): HubUpdateStatus {
    const mode = resolvedMode();
    let state: HubUpdateStatus["state"] = "idle";
    if (
      hostState === "applying" ||
      hostState === "restarting" ||
      hostState === "updated"
    )
      state = hostState;
    else if (hostError || remoteError) state = "failed";
    else if (remoteAvailable) state = "available";
    else if (checking) state = "checking";
    const progress = resolveUpdateProgress({
      state,
      now: now(),
      hostPercent: hostProgressPercent,
      hostPhase: hostProgressPhase,
      hostDetail: hostProgressDetail,
      progressMessage: hostProgress,
      startedAt: hostStartedAt ?? applyStartedAt,
      updatedAt: hostUpdatedAt,
      recentLines: hostRecentLines,
      prevPercent: maxProgressPercent,
      prevPhase: maxProgressPhase,
      stallThresholdMs,
    });
    if (progress && state !== "updated") {
      maxProgressPercent = Math.max(maxProgressPercent, progress.percent);
      maxProgressPhase = progress.phase;
    }
    const channel = resolvedChannel();
    const bumpLevel =
      channel === "release"
        ? classifyVersionBump(currentVersion, latestVersion)
        : null;
    const notifyInApp =
      state === "available" && !(channel === "release" && bumpLevel === "a");
    return HubUpdateStatus.parse({
      state,
      mode,
      channel,
      canApply: Boolean(
        host?.canApply && host?.updaterReady && mode !== "unsupported",
      ),
      currentVersion,
      currentCommit,
      latestVersion,
      latestCommit,
      releaseNotes,
      releaseUrl,
      publishedAt,
      checkedAt,
      dismissedVersion,
      error: hostError ?? remoteError,
      progressMessage: hostProgress,
      progress,
      requestId: activeRequestId,
      bumpLevel,
      notifyInApp,
    });
  }

  function emitIfChanged(status: HubUpdateStatus, force = false): void {
    const serialized = JSON.stringify(status);
    if (!force && serialized === lastEmittedJson) return;
    lastEmittedJson = serialized;
    const owner = storage.users.get(ownerId);
    if (!owner || owner.disabled) return;
    try {
      stream.commit((emit: Emit) => {
        emit(ownerId, { type: "hub.update.changed", data: { status } });
      });
    } catch (err) {
      logger?.warn("failed to emit hub.update.changed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function startPolling(): void {
    if (pollTimer || closed) return;
    const started = now();
    pollTimer = setInterval(() => {
      if (closed || now() - started > MAX_HOST_POLL_MS) return stopPolling();
      void (async () => {
        await syncLocalState();
        const s = snapshotStatus();
        emitIfChanged(s);
        if (
          s.state !== "applying" &&
          s.state !== "restarting" &&
          s.state !== "checking"
        )
          stopPolling();
      })();
    }, hostPollIntervalMs);
    pollTimer.unref?.();
  }

  async function performRemoteCheck(): Promise<void> {
    const channel = resolvedChannel();
    const rawReleaseUrl = (options.releaseUrl ?? env.BOKY_UPDATE_URL)?.trim();
    const ts = now();
    const failRemote = (err: string | null = null) => {
      remoteAvailable = false;
      remoteError = err;
      checkedAt = ts;
    };
    const fetchJson = async (url: string, accept: string, allow404 = false) => {
      const res = await fetchFn(url, {
        headers: { Accept: accept, "User-Agent": "BokyBot-Hub" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (allow404 && res.status === 404) return { status404: true as const };
      if (!res.ok) {
        failRemote(`Update check failed (HTTP ${res.status})`);
        return null;
      }
      return { status404: false as const, body: await readJsonResponse(res) };
    };

    remoteError = null;
    if (host && (host.status === "failed" || host.status === "updated")) {
      clearedHostUpdatedAt = Math.max(
        clearedHostUpdatedAt ?? 0,
        host.updatedAt ?? 0,
      );
    }
    if (hostState === "failed" || hostState === "updated") {
      clearHost();
      activeRequestId = null;
    }

    try {
      if (channel === "release" && rawReleaseUrl) {
        const baseUrl = sanitizeHttpsUrl(rawReleaseUrl);
        if (!baseUrl) return failRemote("Update release URL must use https://");
        const key = await resolveReleaseKey();
        if (!key)
          return failRemote("No release signing key configured on this Hub");
        const res = await fetchJson(
          `${baseUrl.replace(/\/+$/, "")}/SIGNED-RELEASE.json`,
          "application/json",
        );
        if (!res || res.status404) return;
        const verdict = await checkSignedRelease(
          res.body,
          key,
          currentVersion ?? undefined,
        );
        checkedAt = ts;
        if (verdict.kind === "newer" || verdict.kind === "installed") {
          remoteAvailable = verdict.kind === "newer";
          latestVersion = sanitizeUpdateText(verdict.version, 128);
          latestCommit = verdict.kind === "installed" ? currentCommit : null;
          releaseNotes = null;
          releaseUrl = sanitizeHttpsUrl(baseUrl);
          publishedAt = verdict.createdAt;
        } else {
          failRemote(sanitizeUpdateText(verdict.error, 500));
        }
        return;
      }

      const repo = resolvedRepo();
      if (channel === "branch") {
        const branch = resolvedBranch();
        const res = await fetchJson(
          `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`,
          "application/vnd.github+json",
          true,
        );
        if (!res || res.status404)
          return res?.status404 ? failRemote() : undefined;
        const payload = res.body as {
          sha?: unknown;
          html_url?: unknown;
          commit?: { message?: unknown; committer?: { date?: unknown } };
        };
        const sha =
          typeof payload.sha === "string" && SHA_RE.test(payload.sha.trim())
            ? payload.sha.trim().toLowerCase()
            : null;
        if (!sha) return failRemote("Invalid commit response from GitHub");
        checkedAt = ts;
        latestCommit = sha.slice(0, 12);
        latestVersion = sanitizeUpdateText(`${branch}@${sha.slice(0, 7)}`, 128);
        releaseNotes = sanitizeUpdateText(
          typeof payload.commit?.message === "string"
            ? (payload.commit.message.split(/\r?\n/, 1)[0] ?? "")
            : null,
          2000,
        );
        releaseUrl = sanitizeHttpsUrl(payload.html_url);
        publishedAt = parsePubMs(payload.commit?.committer?.date);
        const effCommit =
          currentCommit ??
          /^dev-([0-9a-f]{7,40})$/i.exec(currentVersion ?? "")?.[1] ??
          (host?.status === "updated"
            ? sanitizeUpdateText(host.appliedCommit, 64)
            : null);
        remoteAvailable = effCommit ? !commitsMatch(effCommit, sha) : true;
        return;
      }

      const res = await fetchJson(
        `https://api.github.com/repos/${repo}/releases/latest`,
        "application/vnd.github+json",
        true,
      );
      if (!res) return;
      if (res.status404) {
        remoteAvailable = false;
        latestVersion = currentVersion;
        latestCommit = currentCommit;
        releaseNotes = releaseUrl = publishedAt = null;
        checkedAt = ts;
        return;
      }
      const payload = res.body as {
        tag_name?: unknown;
        body?: unknown;
        html_url?: unknown;
        published_at?: unknown;
      };
      const tag = sanitizeUpdateText(
        typeof payload.tag_name === "string" ? payload.tag_name : null,
        128,
      );
      if (!tag) return failRemote();
      checkedAt = ts;
      latestVersion = tag;
      latestCommit = null;
      releaseNotes = sanitizeUpdateText(
        typeof payload.body === "string" ? payload.body : null,
        2000,
      );
      releaseUrl = sanitizeHttpsUrl(payload.html_url);
      publishedAt = parsePubMs(payload.published_at);
      remoteAvailable =
        currentVersion && isValidSemVer(currentVersion)
          ? (compareVersions(tag, currentVersion) ?? 0) > 0
          : isValidSemVer(tag);
    } catch (err) {
      failRemote(
        sanitizeUpdateText(
          err instanceof Error ? err.message : "Update check failed",
          500,
        ) ?? "Update check failed",
      );
    }
  }

  const status = async (): Promise<HubUpdateStatus> => {
    await syncLocalState();
    return snapshotStatus();
  };

  async function check(): Promise<HubUpdateStatus> {
    if (inflightCheck) return inflightCheck;
    inflightCheck = (async () => {
      await syncLocalState();
      if (hostState === "applying" || hostState === "restarting")
        return snapshotStatus();
      checking = true;
      await performRemoteCheck();
      checking = false;
      await syncLocalState();
      const next = snapshotStatus();
      emitIfChanged(next);
      return next;
    })().finally(() => {
      inflightCheck = null;
    });
    return inflightCheck;
  }

  async function apply(
    requestedBy: UserId,
    targetVersion?: string,
  ): Promise<HubUpdateStatus> {
    await syncLocalState();
    const current = snapshotStatus();
    if (current.state === "applying" || current.state === "restarting")
      return current;
    if (!current.canApply)
      throw new RpcError(
        ErrorCode.Conflict,
        "In-app updates are not enabled on this host.",
      );
    const requestId = randomUUID();
    const ts = now();
    const target =
      sanitizeUpdateText(targetVersion, 128) ??
      current.latestVersion ??
      current.latestCommit ??
      null;
    const auditId = storage.audit.open({
      userId: requestedBy,
      ts,
      kind: "hub.update.apply",
      detail: {
        requestId,
        targetVersion: target,
        mode: current.mode,
        channel: current.channel,
      },
    });
    try {
      await writeSafeJson(updatesDir, "request.json", {
        id: requestId,
        requestedAt: ts,
        targetVersion: target,
      });
      storage.audit.close(requestedBy, auditId, {
        status: "finished",
        closedAt: now(),
      });
    } catch (err) {
      storage.audit.close(requestedBy, auditId, {
        status: "failed",
        closedAt: now(),
      });
      throw new RpcError(
        ErrorCode.Internal,
        sanitizeUpdateText(
          err instanceof Error ? err.message : "Failed to queue update request",
          200,
        ) ?? "Failed to queue update request",
      );
    }
    activeRequestId = requestId;
    applyStartedAt = ts;
    maxProgressPercent = 0;
    maxProgressPhase = null;
    maxProgressRequestId = requestId;
    clearedHostUpdatedAt = hostError = remoteError = null;
    hostState = "applying";
    hostProgress = "Starting update…";
    hostProgressPercent = 1;
    hostProgressPhase = "check";
    hostProgressDetail = "Starting update…";
    hostStartedAt = ts;
    hostUpdatedAt = ts;
    hostRecentLines = null;
    startPolling();
    const next = snapshotStatus();
    emitIfChanged(next, true);
    return next;
  }

  async function dismiss(version?: string): Promise<HubUpdateStatus> {
    await syncLocalState();
    const target =
      sanitizeUpdateText(version, 128) ?? latestVersion ?? latestCommit ?? null;
    if (!target)
      throw new RpcError(
        ErrorCode.InvalidParams,
        "No update version to dismiss",
      );
    await writeSafeJson(updatesDir, "dismissed.json", {
      version: target,
      at: now(),
    });
    dismissedVersion = target;
    const next = snapshotStatus();
    emitIfChanged(next, true);
    return next;
  }

  function assertOwner(conn: ClientConnection): UserId {
    const user = storage.users.get(conn.identity.userId);
    if (user?.role !== "owner" || user.disabled)
      throw new RpcError(ErrorCode.Forbidden, "not allowed");
    return user.id;
  }

  return {
    handler: {
      client: {
        methods: {
          "hub.update.status": async (conn, _params) => {
            assertOwner(conn);
            return status();
          },
          "hub.update.check": async (conn, _params) => {
            assertOwner(conn);
            return check();
          },
          "hub.update.apply": async (conn, { version }) =>
            apply(assertOwner(conn), version),
          "hub.update.dismiss": async (conn, { version }) => {
            assertOwner(conn);
            return dismiss(version);
          },
        },
      } satisfies PeerHandler<typeof ClientToHub, ClientConnection>,
    },
    status,
    check,
    apply,
    dismiss,
    start() {
      if (closed || initialTimer || checkTimer) return;
      void syncLocalState().then(() => {
        const s = snapshotStatus();
        if (s.state === "applying" || s.state === "restarting") startPolling();
      });
      initialTimer = setTimeout(() => {
        initialTimer = undefined;
        if (!closed) void check();
      }, initialDelayMs);
      initialTimer.unref?.();
      checkTimer = setInterval(() => {
        if (!closed) void check();
      }, checkIntervalMs);
      checkTimer.unref?.();
    },
    close() {
      closed = true;
      if (initialTimer) clearTimeout(initialTimer);
      if (checkTimer) clearInterval(checkTimer);
      initialTimer = checkTimer = undefined;
      stopPolling();
    },
  };
}

export type HubUpdatesService = ReturnType<typeof createHubUpdates>;

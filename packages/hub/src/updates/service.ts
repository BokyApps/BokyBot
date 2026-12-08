import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ClientToHub,
  ErrorCode,
  type HubUpdateChannel,
  type HubUpdateMode,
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
import {
  checkSignedRelease,
  compareVersions,
  isValidSemVer,
} from "./verify.ts";

/** Background update check cadence: once per hour. */
export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** Minimum configured poll interval in production. */
export const MIN_UPDATE_CHECK_INTERVAL_MS = 60_000;
/** Delay after startup before running the first background scan. */
export const INITIAL_UPDATE_CHECK_DELAY_MS = 30_000;
/** Poll interval for reading host updater progress while applying. */
export const HOST_POLL_INTERVAL_MS = 1_500;
/** Maximum duration to actively poll host progress before timing out cleanly. */
export const MAX_HOST_POLL_MS = 10 * 60 * 1000;
/** Maximum age before an unattended "applying" state in host.json is treated as stale. */
const ACTIVE_APPLY_TTL_MS = 15 * 60 * 1000;
/** Maximum age of an already-applied/failed host status without active local request. */
const RECENT_HOST_RESULT_TTL_MS = 10 * 60 * 1000;
/** Maximum duration to keep showing the active "updated" banner before returning to idle. */
const UPDATED_RESULT_TTL_MS = 60_000;
/** Maximum JSON file size read from `<dataDir>/updates`. */
const MAX_LOCAL_JSON_BYTES = 64 * 1024;
/** Maximum HTTP payload size accepted from GitHub / release endpoints. */
const MAX_REMOTE_JSON_BYTES = 1024 * 1024;
/** Remote fetch timeout. */
const FETCH_TIMEOUT_MS = 15_000;

const DEFAULT_REPO = "BokyApps/BokyBot";
const DEFAULT_BRANCH = "main";
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;

const SPOOFING_RE =
  /\p{Cf}|[\u{E0100}-\u{E01EF}]|[\uFE00-\uFE0D]|[\uFE0E\uFE0F]{2,}/gu;
const SPOOFING_TEST_RE =
  /\p{Cf}|[\u{E0100}-\u{E01EF}]|[\uFE00-\uFE0D]|[\uFE0E\uFE0F]{2,}/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of untrusted text
const CONTROL_RUN_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of untrusted text
const CONTROL_TEST_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;

/**
 * Strips C0/C1 control chars, newlines, and bidi/invisible spoofing chars from
 * untrusted external text (GitHub responses, stderr, host status) before persisting
 * or emitting over the protocol.
 */
export function sanitizeUpdateText(
  raw: string | null | undefined,
  max: number,
): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(SPOOFING_RE, "")
    .replace(CONTROL_RUN_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, max).trim() || null;
}

export function sanitizeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) {
    return null;
  }
  if (CONTROL_TEST_RE.test(raw) || SPOOFING_TEST_RE.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== "https:" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return null;
    }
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
  error: z.string().max(1000).nullable().optional(),
  appliedVersion: z.string().max(128).nullable().optional(),
  appliedCommit: z.string().max(64).nullable().optional(),
});
type HostJson = z.infer<typeof HostJsonSchema>;

const DismissedJsonSchema = z.object({
  version: z.string().min(1).max(128),
  at: z.number().int().nonnegative(),
});

async function readSafeJson(
  path: string,
  maxBytes = MAX_LOCAL_JSON_BYTES,
): Promise<unknown> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(path);
  } catch {
    return null;
  }
  // Never follow symlinks or read non-regular / oversized files from the shared update dir.
  if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
    return null;
  }
  try {
    const text = await readFile(path, "utf8");
    if (text.length > maxBytes) return null;
    return JSON.parse(text) as unknown;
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

function commitsMatch(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  if (!SHA_RE.test(na) || !SHA_RE.test(nb)) return na === nb;
  return na.startsWith(nb) || nb.startsWith(na);
}

function versionsMatch(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  if (isValidSemVer(a) && isValidSemVer(b)) {
    return compareVersions(a, b) === 0;
  }
  return a === b;
}

async function readJsonResponse(
  res: Response,
  maxBytes = MAX_REMOTE_JSON_BYTES,
): Promise<unknown> {
  const lenHeader = res.headers.get("content-length");
  if (lenHeader) {
    const parsedLen = Number(lenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new Error("Response too large");
    }
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new Error("Response too large");
  }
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
  checkIntervalMs?: number | undefined;
  initialDelayMs?: number | undefined;
  hostPollIntervalMs?: number | undefined;
}

export function createHubUpdates(options: HubUpdatesOptions) {
  const { storage, stream, logger } = options;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const fetchFn: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response> =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const ownerId = options.ownerId ?? BOOTSTRAP_USER_ID;

  const updatesDir = join(options.dataDir, "updates");
  const hostJsonPath = join(updatesDir, "host.json");
  const dismissedJsonPath = join(updatesDir, "dismissed.json");

  const currentVersion =
    options.currentVersion !== undefined
      ? sanitizeUpdateText(options.currentVersion, 128)
      : sanitizeUpdateText(env.BOKY_VERSION, 128);
  const currentCommit =
    options.currentCommit !== undefined
      ? sanitizeUpdateText(options.currentCommit, 64)
      : sanitizeUpdateText(env.BOKY_COMMIT, 64);

  const envCheckInterval = Number(env.BOKY_UPDATE_CHECK_INTERVAL_MS);
  const checkIntervalMs =
    options.checkIntervalMs !== undefined
      ? Math.max(10, options.checkIntervalMs)
      : Number.isFinite(envCheckInterval) && envCheckInterval > 0
        ? Math.max(MIN_UPDATE_CHECK_INTERVAL_MS, Math.floor(envCheckInterval))
        : DEFAULT_UPDATE_CHECK_INTERVAL_MS;
  const initialDelayMs =
    options.initialDelayMs !== undefined
      ? Math.max(0, options.initialDelayMs)
      : INITIAL_UPDATE_CHECK_DELAY_MS;
  const hostPollIntervalMs = Math.max(
    10,
    options.hostPollIntervalMs ?? HOST_POLL_INTERVAL_MS,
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
  let hostError: string | null = null;
  let clearedHostUpdatedAt: number | null = null;

  let inflightCheck: Promise<HubUpdateStatus> | null = null;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let checkTimer: ReturnType<typeof setInterval> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let lastEmittedJson = "";

  function resolvedMode(): HubUpdateMode {
    return host?.mode ?? "unsupported";
  }

  function resolvedChannel(): HubUpdateChannel {
    const envChannel = env.BOKY_UPDATE_CHANNEL?.trim();
    if (envChannel === "branch" || envChannel === "release") {
      return envChannel;
    }
    if (host?.channel === "branch" || host?.channel === "release") {
      return host.channel;
    }
    return "release";
  }

  function resolvedRepo(): string {
    const candidate = env.BOKY_UPDATE_REPO?.trim();
    if (candidate && REPO_RE.test(candidate)) return candidate;
    return DEFAULT_REPO;
  }

  function resolvedBranch(): string {
    const candidate = env.BOKY_UPDATE_BRANCH?.trim() || host?.branch;
    if (candidate && BRANCH_RE.test(candidate)) return candidate;
    return DEFAULT_BRANCH;
  }

  function resolvedReleaseUrlRaw(): string | undefined {
    const raw = (options.releaseUrl ?? env.BOKY_UPDATE_URL)?.trim();
    return raw ? raw : undefined;
  }

  async function resolveReleaseKey(): Promise<string | null> {
    const direct = (options.releaseKey ?? env.BOKY_UPDATE_KEY)?.trim();
    if (direct) return direct;
    const candidates = [
      join(updatesDir, "release-key.pub"),
      "/app/deploy/release-key.pub",
      join(process.cwd(), "deploy", "release-key.pub"),
    ];
    for (const file of candidates) {
      try {
        const st = await lstat(file);
        if (st.isSymbolicLink() || !st.isFile() || st.size > 4096) continue;
        const text = (await readFile(file, "utf8")).trim();
        if (text) return text;
      } catch {
        // Not present at this path.
      }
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
    const rawHost = await readSafeJson(hostJsonPath);
    const parsedHost = HostJsonSchema.safeParse(rawHost);
    host = parsedHost.success ? parsedHost.data : null;

    const rawDismissed = await readSafeJson(dismissedJsonPath);
    const parsedDismissed = DismissedJsonSchema.safeParse(rawDismissed);
    dismissedVersion = parsedDismissed.success
      ? sanitizeUpdateText(parsedDismissed.data.version, 128)
      : null;

    const ts = now();
    if (!host) {
      if (
        activeRequestId &&
        applyStartedAt !== null &&
        ts - applyStartedAt <= ACTIVE_APPLY_TTL_MS
      ) {
        return;
      }
      hostState = null;
      hostProgress = null;
      hostError = null;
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
    ) {
      // Wait cleanly while host updater finishes picking up the new request.json.
      return;
    }

    if (host.status === "applying" || host.status === "restarting") {
      if (
        updatedAt > 0
          ? ts - updatedAt <= ACTIVE_APPLY_TTL_MS
          : matchesActive &&
            applyStartedAt !== null &&
            ts - applyStartedAt <= ACTIVE_APPLY_TTL_MS
      ) {
        hostState = host.status;
        hostProgress = sanitizeUpdateText(host.progressMessage, 200);
        hostError = null;
        if (hReq) activeRequestId = hReq;
      } else {
        hostState = "failed";
        hostProgress = null;
        hostError = "Update timed out before completion.";
        stopPolling();
      }
      return;
    }

    if (host.status === "failed") {
      if (
        clearedHostUpdatedAt !== null &&
        updatedAt <= clearedHostUpdatedAt &&
        !matchesActive
      ) {
        hostState = null;
        hostProgress = null;
        hostError = null;
        return;
      }
      if (matchesActive || ts - updatedAt <= RECENT_HOST_RESULT_TTL_MS) {
        hostState = "failed";
        hostProgress = null;
        hostError = sanitizeUpdateText(host.error, 500) ?? "Update failed.";
        if (matchesActive) stopPolling();
      } else {
        hostState = null;
        hostProgress = null;
        hostError = null;
      }
      return;
    }

    if (host.status === "updated") {
      const appliedVer = sanitizeUpdateText(host.appliedVersion, 128);
      const appliedSha = sanitizeUpdateText(host.appliedCommit, 64);
      const sameBuild =
        (appliedSha !== null && commitsMatch(appliedSha, currentCommit)) ||
        (appliedVer !== null && versionsMatch(appliedVer, currentVersion));
      const matchesLatestRemote =
        (appliedSha !== null &&
          latestCommit !== null &&
          commitsMatch(appliedSha, latestCommit)) ||
        (appliedVer !== null &&
          latestVersion !== null &&
          versionsMatch(appliedVer, latestVersion)) ||
        (latestCommit === null && latestVersion === null);
      if (
        clearedHostUpdatedAt !== null &&
        updatedAt <= clearedHostUpdatedAt &&
        !matchesActive
      ) {
        hostState = null;
        hostProgress = null;
        hostError = null;
        if (sameBuild && matchesLatestRemote) remoteAvailable = false;
        return;
      }
      if (matchesActive) {
        if (updatedAt > 0 && ts - updatedAt > UPDATED_RESULT_TTL_MS) {
          activeRequestId = null;
          hostState = null;
          hostProgress = null;
          hostError = null;
          stopPolling();
          if (sameBuild && matchesLatestRemote) remoteAvailable = false;
        } else {
          hostState = "updated";
          hostProgress =
            sanitizeUpdateText(host.progressMessage, 200) ?? "Update applied.";
          hostError = null;
          stopPolling();
          if (sameBuild && matchesLatestRemote) {
            remoteAvailable = false;
          }
        }
      } else if (!sameBuild && ts - updatedAt <= RECENT_HOST_RESULT_TTL_MS) {
        // Container restarted onto a newer build or same-commit update finished while client paused.
        hostState = null;
        hostProgress = null;
        hostError = null;
      } else {
        // Already running the build host applied -> idle.
        hostState = null;
        hostProgress = null;
        hostError = null;
        if (sameBuild && matchesLatestRemote) remoteAvailable = false;
      }
      return;
    }

    if (host.status === "idle") {
      if (
        activeRequestId !== null &&
        applyStartedAt !== null &&
        ts - applyStartedAt <= 120_000 &&
        hostState === "applying"
      ) {
        // Request written recently and host.json still shows prior idle state.
        return;
      }
      hostState = null;
      hostProgress = null;
      hostError = null;
    }
  }

  function snapshotStatus(): HubUpdateStatus {
    const mode = resolvedMode();
    const channel = resolvedChannel();
    const canApply = Boolean(
      host?.canApply && host?.updaterReady && mode !== "unsupported",
    );

    let state: HubUpdateStatus["state"] = "idle";
    if (hostState === "applying" || hostState === "restarting") {
      state = hostState;
    } else if (hostState === "updated") {
      state = "updated";
    } else if (hostError || remoteError) {
      state = "failed";
    } else if (remoteAvailable) {
      state = "available";
    } else if (checking) {
      state = "checking";
    }

    return HubUpdateStatus.parse({
      state,
      mode,
      channel,
      canApply,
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
      requestId: activeRequestId,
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
      if (closed) {
        stopPolling();
        return;
      }
      if (now() - started > MAX_HOST_POLL_MS) {
        stopPolling();
        return;
      }
      void (async () => {
        await syncLocalState();
        const status = snapshotStatus();
        emitIfChanged(status);
        if (
          status.state !== "applying" &&
          status.state !== "restarting" &&
          status.state !== "checking"
        ) {
          stopPolling();
        }
      })();
    }, hostPollIntervalMs);
    pollTimer.unref?.();
  }

  async function performRemoteCheck(): Promise<void> {
    const channel = resolvedChannel();
    const rawReleaseUrl = resolvedReleaseUrlRaw();
    const ts = now();

    // Clear stale host errors or completed-update banners on an explicit check so owners can retry cleanly.
    remoteError = null;
    if (host && (host.status === "failed" || host.status === "updated")) {
      clearedHostUpdatedAt = Math.max(
        clearedHostUpdatedAt ?? 0,
        host.updatedAt ?? 0,
      );
    }
    if (hostState === "failed" || hostState === "updated") {
      hostState = null;
      hostError = null;
      hostProgress = null;
      activeRequestId = null;
    }

    try {
      if (channel === "release" && rawReleaseUrl !== undefined) {
        const baseUrl = sanitizeHttpsUrl(rawReleaseUrl);
        if (!baseUrl) {
          remoteAvailable = false;
          remoteError = "Update release URL must use https://";
          checkedAt = ts;
          return;
        }
        const key = await resolveReleaseKey();
        if (!key) {
          remoteAvailable = false;
          remoteError = "No release signing key configured on this Hub";
          checkedAt = ts;
          return;
        }
        const target = `${baseUrl.replace(/\/+$/, "")}/SIGNED-RELEASE.json`;
        const res = await fetchFn(target, {
          headers: { Accept: "application/json", "User-Agent": "BokyBot-Hub" },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) {
          remoteAvailable = false;
          remoteError = `Update check failed (HTTP ${res.status})`;
          checkedAt = ts;
          return;
        }
        const rawManifest = await readJsonResponse(res);
        const verdict = await checkSignedRelease(
          rawManifest,
          key,
          currentVersion ?? undefined,
        );
        checkedAt = ts;
        if (verdict.kind === "newer") {
          remoteAvailable = true;
          latestVersion = sanitizeUpdateText(verdict.version, 128);
          latestCommit = null;
          releaseNotes = null;
          releaseUrl = sanitizeHttpsUrl(baseUrl);
          publishedAt = verdict.createdAt;
        } else if (verdict.kind === "installed") {
          remoteAvailable = false;
          latestVersion = sanitizeUpdateText(verdict.version, 128);
          latestCommit = currentCommit;
          releaseNotes = null;
          releaseUrl = sanitizeHttpsUrl(baseUrl);
          publishedAt = verdict.createdAt;
        } else {
          remoteAvailable = false;
          remoteError = sanitizeUpdateText(verdict.error, 500);
        }
        return;
      }

      const repo = resolvedRepo();
      if (channel === "branch") {
        const branch = resolvedBranch();
        const url = `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`;
        const res = await fetchFn(url, {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "BokyBot-Hub",
          },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (res.status === 404) {
          remoteAvailable = false;
          checkedAt = ts;
          return;
        }
        if (!res.ok) {
          remoteAvailable = false;
          remoteError = `Update check failed (HTTP ${res.status})`;
          checkedAt = ts;
          return;
        }
        const payload = (await readJsonResponse(res)) as {
          sha?: unknown;
          html_url?: unknown;
          commit?: { message?: unknown; committer?: { date?: unknown } };
        };
        const sha =
          typeof payload.sha === "string" && SHA_RE.test(payload.sha.trim())
            ? payload.sha.trim().toLowerCase()
            : null;
        if (!sha) {
          remoteAvailable = false;
          remoteError = "Invalid commit response from GitHub";
          checkedAt = ts;
          return;
        }
        const shortSha = sha.slice(0, 7);
        const rawMessage =
          typeof payload.commit?.message === "string"
            ? (payload.commit.message.split(/\r?\n/, 1)[0] ?? "")
            : null;
        const pubMs =
          typeof payload.commit?.committer?.date === "string"
            ? Date.parse(payload.commit.committer.date)
            : Number.NaN;
        checkedAt = ts;
        latestCommit = sha.slice(0, 12);
        latestVersion = sanitizeUpdateText(`${branch}@${shortSha}`, 128);
        releaseNotes = sanitizeUpdateText(rawMessage, 2000);
        releaseUrl = sanitizeHttpsUrl(payload.html_url);
        publishedAt = Number.isFinite(pubMs) && pubMs >= 0 ? pubMs : null;

        const effectiveCommit =
          currentCommit ??
          /^dev-([0-9a-f]{7,40})$/i.exec(currentVersion ?? "")?.[1] ??
          null;
        if (effectiveCommit) {
          remoteAvailable = !commitsMatch(effectiveCommit, sha);
        } else {
          const appliedSha =
            host?.status === "updated"
              ? sanitizeUpdateText(host.appliedCommit, 64)
              : null;
          remoteAvailable = !(
            appliedSha !== null && commitsMatch(appliedSha, sha)
          );
        }
        return;
      }

      // Default: public GitHub Releases on `BokyApps/BokyBot`.
      const url = `https://api.github.com/repos/${repo}/releases/latest`;
      const res = await fetchFn(url, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "BokyBot-Hub",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.status === 404) {
        // No releases published yet: idle cleanly without an error banner.
        remoteAvailable = false;
        latestVersion = currentVersion;
        latestCommit = currentCommit;
        releaseNotes = null;
        releaseUrl = null;
        publishedAt = null;
        checkedAt = ts;
        return;
      }
      if (!res.ok) {
        remoteAvailable = false;
        remoteError = `Update check failed (HTTP ${res.status})`;
        checkedAt = ts;
        return;
      }
      const payload = (await readJsonResponse(res)) as {
        tag_name?: unknown;
        body?: unknown;
        html_url?: unknown;
        published_at?: unknown;
      };
      const tag = sanitizeUpdateText(
        typeof payload.tag_name === "string" ? payload.tag_name : null,
        128,
      );
      if (!tag) {
        remoteAvailable = false;
        checkedAt = ts;
        return;
      }
      const pubMs =
        typeof payload.published_at === "string"
          ? Date.parse(payload.published_at)
          : Number.NaN;
      checkedAt = ts;
      latestVersion = tag;
      latestCommit = null;
      releaseNotes = sanitizeUpdateText(
        typeof payload.body === "string" ? payload.body : null,
        2000,
      );
      releaseUrl = sanitizeHttpsUrl(payload.html_url);
      publishedAt = Number.isFinite(pubMs) && pubMs >= 0 ? pubMs : null;

      if (currentVersion && isValidSemVer(currentVersion)) {
        const cmp = compareVersions(tag, currentVersion);
        remoteAvailable = cmp !== null && cmp > 0;
      } else {
        remoteAvailable = isValidSemVer(tag);
      }
    } catch (err) {
      remoteAvailable = false;
      remoteError =
        sanitizeUpdateText(
          err instanceof Error ? err.message : "Update check failed",
          500,
        ) ?? "Update check failed";
      checkedAt = ts;
    }
  }

  async function status(): Promise<HubUpdateStatus> {
    await syncLocalState();
    return snapshotStatus();
  }

  async function check(): Promise<HubUpdateStatus> {
    if (inflightCheck) return inflightCheck;
    inflightCheck = (async () => {
      await syncLocalState();
      if (hostState === "applying" || hostState === "restarting") {
        return snapshotStatus();
      }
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
    if (current.state === "applying" || current.state === "restarting") {
      return current;
    }
    if (!current.canApply) {
      throw new RpcError(
        ErrorCode.Conflict,
        "In-app updates are not enabled on this host.",
      );
    }

    const requestId = randomUUID();
    const ts = now();
    const resolvedTarget =
      sanitizeUpdateText(targetVersion, 128) ??
      current.latestVersion ??
      current.latestCommit ??
      null;

    // Audit every owner-initiated update trigger before writing request.json.
    const auditId = storage.audit.open({
      userId: requestedBy,
      ts,
      kind: "hub.update.apply",
      detail: {
        requestId,
        targetVersion: resolvedTarget,
        mode: current.mode,
        channel: current.channel,
      },
    });
    try {
      await writeSafeJson(updatesDir, "request.json", {
        id: requestId,
        requestedAt: ts,
        targetVersion: resolvedTarget,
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
    clearedHostUpdatedAt = null;
    hostState = "applying";
    hostProgress = "Starting update...";
    hostError = null;
    remoteError = null;
    startPolling();

    const next = snapshotStatus();
    emitIfChanged(next, true);
    return next;
  }

  async function dismiss(version?: string): Promise<HubUpdateStatus> {
    await syncLocalState();
    const target =
      sanitizeUpdateText(version, 128) ?? latestVersion ?? latestCommit ?? null;
    if (!target) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "No update version to dismiss",
      );
    }
    const at = now();
    await writeSafeJson(updatesDir, "dismissed.json", { version: target, at });
    dismissedVersion = target;
    const next = snapshotStatus();
    emitIfChanged(next, true);
    return next;
  }

  function assertOwner(conn: ClientConnection): UserId {
    const user = storage.users.get(conn.identity.userId);
    if (user?.role !== "owner" || user.disabled) {
      throw new RpcError(ErrorCode.Forbidden, "not allowed");
    }
    return user.id;
  }

  const handler: PeerHandler<typeof ClientToHub, ClientConnection> = {
    methods: {
      "hub.update.status": async (conn) => {
        assertOwner(conn);
        return status();
      },
      "hub.update.check": async (conn) => {
        assertOwner(conn);
        return check();
      },
      "hub.update.apply": async (conn, { version }) => {
        const userId = assertOwner(conn);
        return apply(userId, version);
      },
      "hub.update.dismiss": async (conn, { version }) => {
        assertOwner(conn);
        return dismiss(version);
      },
    },
  };

  return {
    handler: { client: handler },
    status,
    check,
    apply,
    dismiss,
    start() {
      if (closed || initialTimer || checkTimer) return;
      void syncLocalState().then(() => {
        const s = snapshotStatus();
        if (s.state === "applying" || s.state === "restarting") {
          startPolling();
        }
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
      initialTimer = undefined;
      checkTimer = undefined;
      stopPolling();
    },
  };
}

export type HubUpdatesService = ReturnType<typeof createHubUpdates>;

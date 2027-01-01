import { isValidReleaseVersion } from "@bokybot/protocol";

declare const __BOKY_APP_VERSION__: string | undefined;

const DEV_OR_PLACEHOLDER_RE = /^(?:dev|0\.0\.0|dev-[0-9a-f]{7,40})$/i;
const DEV_SHA_RE = /^dev-([0-9a-f]{7,40})$/i;

function normalizeReleaseVersion(
  raw: string | null | undefined,
): string | null {
  const trimmed = raw?.trim() || null;
  if (!trimmed || !isValidReleaseVersion(trimmed)) return null;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

/**
 * Returns the app release version baked into the Hub bundle at container build time
 * (via `--define __BOKY_APP_VERSION__=...` in `deploy/Dockerfile`), or `null` when
 * running unbundled from source or tests.
 */
export function getBakedAppVersion(): string | null {
  if (typeof __BOKY_APP_VERSION__ !== "string") return null;
  return normalizeReleaseVersion(__BOKY_APP_VERSION__);
}

/**
 * Extracts a commit SHA embedded in a legacy `dev-<sha>` version string.
 */
export function extractDevSha(
  rawVersion: string | null | undefined,
): string | null {
  const trimmed = rawVersion?.trim() || "";
  const match = DEV_SHA_RE.exec(trimmed);
  return match?.[1]?.toLowerCase() ?? null;
}

/**
 * Resolves the Hub's display/runtime version, preferring an explicit release version
 * (such as `v0.9.0.0`) and falling back to the build-baked app version whenever
 * `BOKY_VERSION` is unset or a generic `dev` / `dev-<sha>` / `0.0.0` placeholder.
 */
export function resolveHubVersion(
  rawVersion: string | null | undefined,
  fallbackVersion: string | null | undefined = getBakedAppVersion(),
): string | null {
  const trimmed = rawVersion?.trim() || null;
  const fallback = normalizeReleaseVersion(fallbackVersion);
  if (!trimmed) return fallback;
  if (DEV_OR_PLACEHOLDER_RE.test(trimmed) && fallback) {
    return fallback;
  }
  return trimmed;
}

/**
 * Resolves the Hub's commit SHA, falling back to any SHA embedded in a `dev-<sha>`
 * version string when `BOKY_COMMIT` was not provided separately.
 */
export function resolveHubCommit(
  rawCommit: string | null | undefined,
  rawVersion?: string | null | undefined,
): string | null {
  const trimmed = rawCommit?.trim() || null;
  if (trimmed) return trimmed;
  return extractDevSha(rawVersion);
}

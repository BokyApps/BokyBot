import { z } from "zod";

/**
 * Shared 4-part BokyBot release version utilities (`vx.y.z.a`, with legacy 3-part
 * `vx.y.z` treated identically to `vx.y.z.0`).
 */

const RELEASE_VERSION_RE =
  /^v?\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const RELEASE_VERSION_PARTS_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

export const VersionBumpLevel = z.enum(["none", "a", "z", "y", "x"]);
export type VersionBumpLevel = z.infer<typeof VersionBumpLevel>;

export interface ParsedReleaseVersion {
  readonly core: readonly [bigint, bigint, bigint, bigint];
  readonly pre: readonly string[];
}

export function isValidReleaseVersion(version: string): boolean {
  return RELEASE_VERSION_RE.test(version);
}

export function parseReleaseVersion(
  version: string,
): ParsedReleaseVersion | null {
  if (!RELEASE_VERSION_RE.test(version)) return null;
  const match = RELEASE_VERSION_PARTS_RE.exec(version);
  if (!match) return null;
  return {
    core: [
      BigInt(match[1] ?? 0),
      BigInt(match[2] ?? 0),
      BigInt(match[3] ?? 0),
      BigInt(match[4] ?? 0),
    ],
    pre: match[5] !== undefined ? match[5].split(".") : [],
  };
}

function compareParsedReleaseVersions(
  pa: ParsedReleaseVersion,
  pb: ParsedReleaseVersion,
): number {
  for (let i = 0; i < 4; i += 1) {
    const diff = (pa.core[i] as bigint) - (pb.core[i] as bigint);
    if (diff !== 0n) return diff < 0n ? -1 : 1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined || y === undefined) {
      return x === undefined ? -1 : 1;
    }
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const diff = BigInt(x) - BigInt(y);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Compares two BokyBot release versions (`vx.y.z.a` or legacy 3-part `vx.y.z`,
 * treated as `vx.y.z.0`). Returns `-1`, `0`, or `1`, or `null` if either string
 * is not a valid release version.
 */
export function compareReleaseVersions(a: string, b: string): number | null {
  const pa = parseReleaseVersion(a);
  const pb = parseReleaseVersion(b);
  if (!pa || !pb) return null;
  return compareParsedReleaseVersions(pa, pb);
}

/**
 * Classifies how `latest` differs from `current` under BokyBot's `vx.y.z.a`
 * versioning scheme (treating 3-part `vx.y.z` as `vx.y.z.0`):
 * - `null`: either version is missing or not a semantic release version
 *   (for example `dev`, `dev-<sha>`, or `main@<sha>` on the branch channel)
 * - `"none"`: `latest <= current`
 * - `"x"` / `"y"` / `"z"`: major, feature, or minor/bugfix increase
 * - `"a"`: `latest > current` with identical `x`, `y`, and `z` (tiny maintenance update)
 */
export function classifyVersionBump(
  current: string | null | undefined,
  latest: string | null | undefined,
): VersionBumpLevel | null {
  if (!current || !latest) return null;
  const pCurrent = parseReleaseVersion(current.trim());
  const pLatest = parseReleaseVersion(latest.trim());
  if (!pCurrent || !pLatest) return null;

  const cmp = compareParsedReleaseVersions(pLatest, pCurrent);
  if (cmp <= 0) return "none";

  if (pLatest.core[0] !== pCurrent.core[0]) return "x";
  if (pLatest.core[1] !== pCurrent.core[1]) return "y";
  if (pLatest.core[2] !== pCurrent.core[2]) return "z";
  if (pLatest.core[3] > pCurrent.core[3]) return "a";
  return pLatest.core[3] > 0n ? "a" : "z";
}

/**
 * True when `latest` is strictly newer than `current` and ONLY the 4th `a`
 * segment changed (`x`, `y`, and `z` are identical).
 */
export function isAOnlyUpdate(
  current: string | null | undefined,
  latest: string | null | undefined,
): boolean {
  return classifyVersionBump(current, latest) === "a";
}

export interface UpdateReminderStatusLike {
  readonly state: string;
  readonly channel?: string | null | undefined;
  readonly currentVersion?: string | null | undefined;
  readonly latestVersion?: string | null | undefined;
  readonly bumpLevel?: VersionBumpLevel | null | undefined;
  readonly notifyInApp?: boolean | null | undefined;
}

/**
 * Whether passive in-app reminders (sidebar button, badges, auto-open prompts,
 * notifications) should be shown for a Hub update status.
 *
 * `a`-level-only maintenance updates are suppressed from passive reminders while
 * remaining discoverable and installable via manual "Check for updates".
 */
export function shouldNotifyInAppForUpdate(
  status: UpdateReminderStatusLike | null | undefined,
): boolean {
  if (status?.state !== "available") return false;
  if (status.notifyInApp === false) return false;
  if (status.bumpLevel === "a") return false;
  if (
    status.channel === "release" &&
    isAOnlyUpdate(status.currentVersion, status.latestVersion)
  ) {
    return false;
  }
  return true;
}

/**
 * Android node access tiers (N-30; PLAN §8; SEC-50).
 *
 * A desktop node runs a shell as its user. An Android node cannot: the platform
 * hands an app nothing beyond its own sandbox, so every capability above the
 * sandbox is a separate grant the user turns on — Accessibility for UI control,
 * Shizuku for an ADB-rights shell, root for a full one. They stay independent:
 * an app with root may still have no Accessibility service enabled, and a
 * Shizuku grant is never read as consent to Accessibility, so a bug in one
 * bridge can't silently widen another (PLAN §7, least privilege; SEC-50).
 *
 * This file is policy only; it never talks to Android. The native foreground
 * service consults it before it offers a tool or performs an action, which keeps
 * the decision testable on any host.
 */

/** Elevated access a user can turn on for the Android node, each opted in separately. */
export const ANDROID_TIERS = [
  "none",
  "accessibility",
  "shizuku",
  "root",
] as const;
export type AndroidTier = (typeof ANDROID_TIERS)[number];

/** What the Android node can do, once the tier its use needs has been granted. */
export const ANDROID_CAPABILITIES = [
  "notifications",
  "shared_files",
  "intents",
  "ui_control",
  "adb_shell",
  "full_shell",
] as const;
export type AndroidCapability = (typeof ANDROID_CAPABILITIES)[number];

/**
 * The tier each capability needs. `none` means the app's own sandbox (Android's
 * normal runtime permissions, e.g. shared-storage read): it needs no elevated
 * grant. The rest name exactly one tier, and nothing implies another.
 */
const REQUIRED_TIER: Record<AndroidCapability, AndroidTier> = {
  notifications: "none",
  shared_files: "none",
  intents: "none",
  ui_control: "accessibility",
  adb_shell: "shizuku",
  full_shell: "root",
};

/** Whether `value` is one of the known tiers. Unknown strings are not a grant. */
export function isAndroidTier(value: string): value is AndroidTier {
  return (ANDROID_TIERS as readonly string[]).includes(value);
}

/**
 * Turns an untrusted list (settings stored by the native app, an intent extra)
 * into the tiers it names. An unknown or misspelled entry is dropped, not
 * guessed at, so a bad value can only grant less — never a tier the user did
 * not choose. `none` is dropped too: it is the default, not a grant.
 *
 * The contract is array-only: a non-array (including a single tier string)
 * yields `[]`, so a caller that passes the wrong shape grants nothing rather
 * than a tier it did not mean to.
 */
export function parseAndroidTierList(value: unknown): AndroidTier[] {
  if (!Array.isArray(value)) return [];
  const tiers: AndroidTier[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && isAndroidTier(entry) && entry !== "none") {
      if (!tiers.includes(entry)) tiers.push(entry);
    }
  }
  return tiers;
}

/** The tier a capability's use requires. */
export function requiredTier(capability: AndroidCapability): AndroidTier {
  return REQUIRED_TIER[capability];
}

/**
 * Every capability the granted tiers unlock. Base capabilities need no tier;
 * an elevated one is unlocked only by its own tier. Grants never chain.
 */
export function capabilitiesFor(
  granted: readonly AndroidTier[],
): Set<AndroidCapability> {
  const tiers = new Set(granted);
  const unlocked = new Set<AndroidCapability>();
  for (const capability of ANDROID_CAPABILITIES) {
    const tier = REQUIRED_TIER[capability];
    if (tier === "none" || tiers.has(tier)) unlocked.add(capability);
  }
  return unlocked;
}

export interface AndroidAccessRequest {
  /** The elevated tiers the user turned on in Settings. */
  granted: readonly AndroidTier[];
  /**
   * Whether the node's foreground service (and with it the persistent
   * notification) is running. Elevated capabilities are suspended while it is
   * not: the user can always see an elevated node working.
   */
  foregroundService: boolean;
}

/**
 * The capabilities usable right now. Same as {@link capabilitiesFor}, except a
 * capability that needs an elevated tier is withheld while the foreground
 * service is down — UI control or a shell must never run without the visible
 * notification that warns the device is being driven.
 */
export function activeCapabilities(
  request: AndroidAccessRequest,
): Set<AndroidCapability> {
  const unlocked = capabilitiesFor(request.granted);
  if (request.foregroundService) return new Set(unlocked);
  return new Set(
    [...unlocked].filter((capability) => REQUIRED_TIER[capability] === "none"),
  );
}

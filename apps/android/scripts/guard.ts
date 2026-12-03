/**
 * The `foss` build must ship no Google or proprietary push code (U-21, S-04 §5, D-13).
 *
 * AA-01 copies the guard U-21 wrote (and its tests) into `apps/android`, which has no
 * `apps/mobile/src` to import from. AA-08 retires the old app; until then the two copies
 * must not drift apart without a reason.
 *
 * The `play` flavour uses FCM; the F-Droid flavour uses UnifiedPush only. Keeping them apart
 * is a build concern, but the check belongs here, runnable against a resolved dependency list
 * so it fails the build the moment an FCM/Play artifact leaks into `foss`. It targets
 * proprietary Google artifacts specifically: Apache-2.0 libraries published by Google (Guava,
 * Gson) are legitimate and must not be flagged.
 *
 * This is a denylist of known offenders. An unknown proprietary library still passes until the
 * allowlist of every artifact in the `foss` closure (D-13) exists.
 */

/**
 * Artifact ids that must never appear in the `foss` build.
 *
 * The Maven patterns are `group:artifact:version` coordinates, so a marker is a whole group or
 * artifact name; a `.` boundary would also match an unrelated group like
 * `com.example.com.google.android.gms` (polish review #139, item 2). A bare `play-services-*`
 * or `firebase-*` entry (no coordinate) still matches.
 */
export const FORBIDDEN_DEPENDENCIES: readonly RegExp[] = [
  // A marker may follow a quote, a space, `(` or `:`, not a word character, `.` or `-`. A
  // line-start anchor would miss `implementation("com.google…")` and quoted JSON strings, which
  // are fail-open paths; the `.` exclusion keeps `com.example.com.google…` unflagged.
  /(?<![\w.-])com\.google\.android\.gms(?![\w.])/i,
  /(?<![\w.-])com\.google\.firebase(?![\w.])/i,
  /(?<![\w.-])com\.google\.android\.play(?![\w.])/i,
  /(?<![\w.-])play-services(?![a-z0-9])/i,
  /(?<![\w.-])firebase-(core|messaging|iid|analytics|installations)(?![a-z0-9])/i,
  /@capacitor\/push-notifications/i,
  /@capacitor-community\/fcm/i,
  /org\.unifiedpush\.android:embedded-fcm-distributor/i,
];

/** The distinct entries that match a forbidden pattern, in the order they were seen. */
export function forbiddenDependencies(entries: Iterable<string>): string[] {
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const value = entry.trim();
    if (value === "" || seen.has(value)) continue;
    if (FORBIDDEN_DEPENDENCIES.some((p) => p.test(value))) {
      seen.add(value);
      hits.push(value);
    }
  }
  return hits;
}

export interface FossReport {
  ok: boolean;
  forbidden: string[];
}

export function checkFossDependencies(entries: Iterable<string>): FossReport {
  const forbidden = forbiddenDependencies(entries);
  return { ok: forbidden.length === 0, forbidden };
}

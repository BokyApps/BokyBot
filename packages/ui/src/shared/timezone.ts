/**
 * Browser-detected local timezone helpers shared by onboarding, routines, and bot settings.
 * Never falls back to a hardcoded non-UTC city (like Asia/Phnom_Penh).
 */

export const COMMON_TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Toronto",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Amsterdam",
  "Africa/Johannesburg",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Pacific/Auckland",
] as const;

/** Detects the user's local IANA timezone from the browser, falling back to `"UTC"`. */
export function localTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && tz.trim().length > 0 ? tz : "UTC";
  } catch {
    return "UTC";
  }
}

/** Deduplicated list of timezones starting with the browser's detected timezone and any current value. */
export function timezoneOptions(current?: string): string[] {
  const detected = localTimezone();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tz of [detected, current, ...COMMON_TIMEZONES]) {
    if (tz && tz.trim().length > 0 && !seen.has(tz)) {
      seen.add(tz);
      out.push(tz);
    }
  }
  return out;
}

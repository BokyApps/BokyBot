/**
 * `@pc`-style device mentions (U-15), extracted from `ChatView.tsx` (RF-16). Both sides
 * are normalised to bare lowercase alphanumerics, so `@pc`, `@PC` and `@p-c` are the
 * same token; a token that matches nothing is plain text and still sends.
 */
import type { Device } from "@bokybot/protocol";

/**
 * Matches `@pc`-style mentions against device names. Both sides are normalised
 * to bare lowercase alphanumerics, so `@pc`, `@PC` and `@p-c` are the same
 * token. A token matches a device when it equals the whole normalised name
 * (`@homevm` finds "Home VM") or starts any of its words (`@pc` finds
 * "Sarel's PC", `@home` finds "Home VM"). A token that matches nothing is not
 * a mention — it stays plain text and still sends.
 */
export function normalizeMention(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function mentionMatches(token: string, name: string): boolean {
  const needle = normalizeMention(token);
  if (needle === "") return false;
  const full = normalizeMention(name);
  if (needle === full) return true;
  return name
    .split(/[^A-Za-z0-9]+/)
    .some((word) => normalizeMention(word).startsWith(needle));
}

function deviceMentionMatches(token: string, device: Device): boolean {
  if (mentionMatches(token, device.name)) return true;
  if (
    device.defaultName !== undefined &&
    mentionMatches(token, device.defaultName)
  ) {
    return true;
  }
  return false;
}

/** The `@token` mentions in `text`, in order, resolved to devices. */
export function findMentions(
  text: string,
  devices: readonly Device[],
): Device[] {
  const found: Device[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/(?:^|\s)@([A-Za-z0-9_-]+)/g)) {
    const token = match[1] ?? "";
    if (normalizeMention(token) === "") continue;
    for (const device of devices) {
      if (deviceMentionMatches(token, device) && !seen.has(device.id)) {
        seen.add(device.id);
        found.push(device);
      }
    }
  }
  return found;
}

/**
 * The mention being typed: the `@token` immediately before `cursor`, without a
 * closing space yet. Returns the raw token for completion, or undefined when
 * the cursor is not inside a mention.
 */
export function mentionQuery(
  draft: string,
  cursor: number,
): string | undefined {
  const before = draft.slice(0, Math.max(0, Math.min(cursor, draft.length)));
  const match = /(?:^|\s)@([A-Za-z0-9_-]*)$/.exec(before);
  if (!match) return undefined;
  return match[1] ?? "";
}

/** Devices whose name matches the typed token, for the completion list. */
export function mentionCandidates(
  query: string,
  devices: readonly Device[],
): Device[] {
  return devices.filter((d) => query === "" || deviceMentionMatches(query, d));
}

function slugOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The slug a device is mentioned by: `@` + lowercase hyphenated name (falling back to defaultName for non-ASCII names). */
export function mentionSlug(device: Device): string {
  const fromName = slugOf(device.name);
  if (fromName !== "") return fromName;
  if (device.defaultName !== undefined) {
    const fromDefault = slugOf(device.defaultName);
    if (fromDefault !== "") return fromDefault;
  }
  return "device";
}

/**
 * Completes the mention before `cursor` with `device`: replaces the typed token
 * with the device's slug plus a trailing space. Returns the new draft and cursor,
 * or undefined when there is no mention to complete.
 */
export function completeMention(
  draft: string,
  cursor: number,
  device: Device,
): { draft: string; cursor: number } | undefined {
  const before = draft.slice(0, Math.max(0, Math.min(cursor, draft.length)));
  const match = /(?:^|\s)@([A-Za-z0-9_-]*)$/.exec(before);
  if (!match || match[1] === undefined) return undefined;
  // Keep the separator the mention started after (`@x` at the start, ` @x` mid-text).
  const at = before.length - match[0].length;
  const insert = `@${mentionSlug(device)} `;
  const next = `${before.slice(0, at)}${match[0].startsWith("@") ? "" : " "}${insert}${draft.slice(before.length)}`;
  return {
    draft: next,
    cursor: at + (match[0].startsWith("@") ? 0 : 1) + insert.length,
  };
}

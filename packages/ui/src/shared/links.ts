/**
 * The one link-scheme check the UI uses (SEC-11). Chat markdown (`markdown.tsx`) and the
 * wiki's visual editor (OB-56) both accept text written by a model or another user, and both
 * must keep only `http:`, `https:` and `mailto:` targets. Keeping it in one small module means
 * a fix to the scheme parsing cannot land in one surface and miss the other.
 */

const LINK_SCHEMES: ReadonlySet<string> = new Set(["http", "https", "mailto"]);
const SCHEME_PREFIX = /^([^:/?#]*):/;

/** Drops C0 and C1 controls, space and DEL: what a browser silently drops from a scheme. */
function withoutSchemeNoise(s: string): string {
  let kept = "";
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    const noise = code <= 0x20 || (code >= 0x7f && code <= 0x9f);
    if (!noise) kept += ch;
  }
  return kept;
}

/**
 * The URL, normalised, if it is an allowed link. The scheme is read the way a browser reads it:
 * trimmed, lowercased, and with control and whitespace characters removed, so `JaVaScRiPt:`,
 * ` javascript:` and `java\tscript:` are all refused. The result is then parsed, and must parse
 * to the same scheme, so what is linked is what was checked.
 */
export function safeHref(raw: string): string | undefined {
  const trimmed = raw.trim();
  const prefix = SCHEME_PREFIX.exec(trimmed);
  if (!prefix) return undefined; // no scheme: a relative link, refused
  const scheme = withoutSchemeNoise(prefix[1] ?? "").toLowerCase();
  if (!LINK_SCHEMES.has(scheme)) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  return url.protocol === `${scheme}:` ? url.href : undefined;
}

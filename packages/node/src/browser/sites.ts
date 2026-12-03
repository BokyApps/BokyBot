/**
 * Where a login may be filled (SV-06): the live page's origin against the item's sites,
 * checked on the node at fill time, never on the Hub and never from the model's word.
 *
 * - **https only.** The one exception is loopback (`localhost`, `127.0.0.0/8`), so the
 *   tests and a local dev server can run over http; a public host over http gets nothing.
 * - **`host` means the host, `domain` means it and its subdomains**, both on a label
 *   boundary: `evil-facebook.com` is not `facebook.com`, and `facebook.com.evil.test` is
 *   not either. The scheme's default port is irrelevant to the host rule, as it is in
 *   Bitwarden (a site is a host, not a URL).
 * - **A single-label or public-suffix site is refused.** `co.uk`, `github.io` and
 *   `localhost` as a *site* would let a `domain` rule match every one of their children,
 *   which is how a login for `co.uk` would fill on every UK site. The check is the
 *   maintained Public Suffix List (`tldts`, including its wildcard and exception rules),
 *   not a hand-written list that a new suffix would defeat.
 */
import type { VaultSite } from "@bokybot/protocol";
import { getDomain, getPublicSuffix } from "tldts";

/** Private suffixes (`github.io`, `vercel.app`) are user content too: a site may not be one. */
const SUFFIX_OPTIONS = { allowPrivateDomains: true } as const;

/** A dotted IPv4 address is a host, not a suffix: `127.0.0.1` stays fillable. */
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** What a live page matched, or the rule that refused it. Never the page's text. */
export type SiteCheck =
  | { ok: true; origin: string }
  | {
      ok: false;
      code: "bad_url" | "insecure" | "bad_site" | "site_mismatch";
      message: string;
    };

/** `host` as a site host is written: lowercase, no port (SecretHost is already canonical). */
function siteHostname(host: string): string | null {
  try {
    const url = new URL(`https://${host}`);
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** `localhost`, `127.0.0.0/8`: the only hosts http is allowed for. */
export function isLoopbackHost(host: string): boolean {
  if (host === "localhost") return true;
  const v4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4 === null) return false;
  return v4.slice(1).every((part) => Number(part) <= 255);
}

/** A site a `domain` rule may safely match: at least two labels, and not a public suffix. */
export function isUsableSiteHost(host: string): boolean {
  // A site may carry a port (`example.com:8443`); the suffix and label rules are about the
  // host name alone, so `co.uk:443` is the public suffix `co.uk` and is refused.
  const name = siteHostname(host) ?? host.toLowerCase();
  if (!name.includes(".")) return false;
  // Loopback and other addresses have no suffix to widen: keep them as they were.
  if (IPV4.test(name)) return true;
  const suffix = getPublicSuffix(name, SUFFIX_OPTIONS);
  if (suffix === null || suffix === name) return false;
  return getDomain(name, SUFFIX_OPTIONS) !== null;
}

/**
 * The live page's origin if one of `sites` may be filled on it, else the refusal.
 *
 * `sites` comes from the vault item, not the model, but every one is checked anyway: an
 * item stored before this rule (or hand-edited) must not widen a fill.
 */
export function matchPageSite(
  rawUrl: string,
  sites: readonly VaultSite[],
): SiteCheck {
  let page: URL;
  try {
    page = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      code: "bad_url",
      message: "the page has no usable URL",
    };
  }
  if (page.protocol !== "https:" && page.protocol !== "http:") {
    return {
      ok: false,
      code: "bad_url",
      message: "the page is not http(s)",
    };
  }
  const host = page.hostname.toLowerCase();
  if (page.protocol === "http:" && !isLoopbackHost(host)) {
    return {
      ok: false,
      code: "insecure",
      message: "http is allowed only on localhost; this page needs https",
    };
  }
  const usable = sites.filter((site) => isUsableSiteHost(site.host));
  if (usable.length === 0) {
    return {
      ok: false,
      code: "bad_site",
      message:
        "no site of this login can be filled: a site needs a domain, and not a public suffix",
    };
  }
  for (const site of usable) {
    const target = siteHostname(site.host);
    if (target === null) continue;
    if (target === host) return { ok: true, origin: page.origin };
    if ((site.match ?? "domain") === "domain" && host.endsWith(`.${target}`)) {
      return { ok: true, origin: page.origin };
    }
  }
  return {
    ok: false,
    code: "site_mismatch",
    message: "the page is not one of this login's sites",
  };
}

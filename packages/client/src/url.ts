import { HubUrlError } from "./errors.ts";

/** Query keys that look like they carry a credential (PR-28: no secrets in URLs). */
const SECRET_KEY = /token|secret|key|auth|password|passwd|session|bearer/i;

/** `localhost`, `*.localhost`, `127.0.0.0/8` and `[::1]`. Expects a URL-normalized hostname. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "[::1]") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return m?.slice(1).every((octet) => Number(octet) <= 255) === true;
}

/**
 * Validates the Hub URL and returns its normalized form.
 *
 * - Only `wss:` (TLS), or `ws:` to a loopback host. A token must never cross a network in
 *   plaintext (INV-18). Anything else, including `http(s):`, is refused.
 * - No credentials in the URL, and no query parameter that looks like one: the token is
 *   sent in the `client.auth` message, never in the URL (PR-28).
 *
 * A URL without a path gets the client endpoint, `/ws/client`.
 *
 * Error messages never include the URL itself (it could carry what we just refused).
 */
export function normalizeHubUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new HubUrlError("the Hub URL is not a valid URL");
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new HubUrlError(
      "the Hub URL must use wss:// (or ws:// on localhost)",
    );
  }
  if (url.protocol === "ws:" && !isLoopbackHost(url.hostname)) {
    throw new HubUrlError(
      "refusing plain ws:// to a non-localhost host: use wss://",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new HubUrlError("the Hub URL must not contain credentials");
  }
  for (const key of url.searchParams.keys()) {
    if (SECRET_KEY.test(key)) {
      throw new HubUrlError(
        "the Hub URL must not carry a token: it is sent after connecting",
      );
    }
  }
  // A bare origin means "the Hub": clients connect on /ws/client.
  if (url.pathname === "/") url.pathname = "/ws/client";
  url.hash = "";
  return url.toString();
}

/**
 * A stable key for "this Hub" in the cache: scheme, host and path, without query or the
 * trailing slash.
 */
export function hubKey(normalizedUrl: string): string {
  const u = new URL(normalizedUrl);
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

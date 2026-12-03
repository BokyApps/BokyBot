/**
 * Passkey login for the mobile app (U-21, H-10, S-04 recommendation 3).
 *
 * In-app WebAuthn cannot work for a self-hosted Hub: iOS fixes the RP ID at build time and
 * Android needs this app's signing key in the Hub's `assetlinks.json`, which a Play-signed and
 * an F-Droid-signed build do not share (S-04 §2). So the app opens the Hub's own login page in
 * the **system browser**, where passkeys work for any domain, and the Hub redirects back to
 * the app's custom scheme with a one-time code. The code is then exchanged for a session
 * token.
 *
 * The callback is untrusted input: a malicious page can fire `bokybot://auth?...` too. Only a
 * callback whose `state` matches the one this attempt generated is accepted, so a stray or
 * forged redirect cannot complete a login. The Hub address must be `https` off loopback
 * (INV-18): the one-time code is a credential.
 *
 */
import { isLoopbackHost } from "@bokybot/client";

/** The app's redirect scheme. Fixed, so the Hub can be told where to return. */
export const CALLBACK_URL = "bokybot://auth";

/** base64url-ish envelope the Hub mints and the app expects. */
const CODE = /^[A-Za-z0-9_-]{16,512}$/;
const STATE = /^[A-Za-z0-9_-]{16,128}$/;

export class LoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoginError";
  }
}

/** Validates the Hub's base address and returns it. Narrow errors, never the value. */
export function validateHubBase(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new LoginError("the Hub address is not a URL");
  }
  if (url.username !== "" || url.password !== "")
    throw new LoginError("the Hub address must not contain credentials");
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url;
  throw new LoginError("the Hub address must use https (or http on localhost)");
}

/** The URL to open in the system browser: the Hub's login page, told where to return. */
export function buildLoginUrl(
  hubBase: string,
  state: string,
  challenge?: string,
): string {
  const base = validateHubBase(hubBase);
  if (!STATE.test(state))
    throw new LoginError("the login attempt is malformed");
  const url = new URL("/app/login", base);
  url.searchParams.set("redirect", CALLBACK_URL);
  url.searchParams.set("state", state);
  if (challenge) url.searchParams.set("challenge", challenge);
  return url.toString();
}

export type CallbackResult =
  | { ok: true; code: string }
  | { ok: false; error: string };

/**
 * Reads the redirect back from the browser. Returns `ok: false` with a Hub error code, or
 * `null` for anything that is not this app's callback for this attempt.
 */
export function parseAuthCallback(
  callback: string,
  expectedState: string,
): CallbackResult | null {
  let url: URL;
  try {
    url = new URL(callback);
  } catch {
    return null;
  }
  if (
    url.protocol !== "bokybot:" ||
    url.host !== "auth" ||
    url.username ||
    url.password ||
    (url.pathname !== "" && url.pathname !== "/")
  )
    return null;
  if (url.searchParams.get("state") !== expectedState) return null;
  const error = url.searchParams.get("error");
  // The Hub mints lowercase snake_case error codes; keep only `[a-z_]` so nothing
  // else the page put in the query can reach the UI, and an uppercase code cannot
  // slip through (the regex is intentionally case-sensitive — no `i` flag).
  if (error !== null)
    return { ok: false, error: error.replace(/[^a-z_]/g, "").slice(0, 64) };
  const code = (url.searchParams.get("code") ?? "").trim();
  if (!CODE.test(code)) return null;
  return { ok: true, code };
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Exchanges the one-time code for a session token. */
export async function exchangeLoginCode(
  hubBase: string,
  code: string,
  fetchImpl: Fetch = fetch,
  verifier?: string,
): Promise<string> {
  if (!CODE.test(code)) throw new LoginError("the login code is malformed");
  const base = validateHubBase(hubBase);
  const res = await fetchImpl(
    new URL("/api/auth/app/exchange", base).toString(),
    {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, ...(verifier ? { verifier } : {}) }),
    },
  );
  if (!res.ok)
    throw new LoginError(`the Hub refused the sign-in (${res.status})`);
  const body = (await res.json().catch(() => ({}))) as { token?: unknown };
  if (typeof body.token !== "string" || body.token.length < 16)
    throw new LoginError("the Hub did not return a session");
  return body.token;
}

export interface LoginOptions {
  /** A fresh, unguessable nonce per attempt. Injected so tests are deterministic. */
  state: string;
  fetch?: Fetch;
}

/**
 * The whole flow: open the browser, read the callback, exchange the code. Against a Hub that
 * does not yet serve the two endpoints above, the exchange fails closed (a refused sign-in). The returned token
 * is the only thing that should ever be stored (see `session-store.ts`).
 */
export async function loginThroughBrowser(
  bridge: { openAuthSession(url: string): Promise<string> },
  hubBase: string,
  options: LoginOptions,
): Promise<string> {
  const verifier = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const hash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  const challenge = btoa(String.fromCharCode(...hash))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const url = buildLoginUrl(hubBase, options.state, challenge);
  const callback = await bridge.openAuthSession(url);
  const parsed = parseAuthCallback(callback, options.state);
  if (parsed === null)
    throw new LoginError("the browser returned an unexpected response");
  if (!parsed.ok)
    throw new LoginError(`the Hub refused the sign-in (${parsed.error})`);
  return exchangeLoginCode(hubBase, parsed.code, options.fetch, verifier);
}

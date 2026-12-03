/**
 * Where the web UI finds its Hub, and how it carries the credential (U-05).
 *
 * **The token never comes from the query string.** A query string is written to server logs,
 * browser history and `Referer` headers, so a Hub URL like `?token=…` has already leaked the
 * credential before the page runs. It arrives in the URL **fragment** (`#token=…`) instead,
 * which a browser does not send anywhere; the caller then takes it out of the address bar and
 * keeps it in `sessionStorage` for the tab. That is not "nowhere": a same-origin script can read
 * it, and browsers may restore `sessionStorage` when a session is reopened. It is still the
 * narrowest store available to M1, whose bootstrap token is a stopgap that H-10 replaces with a
 * passkey session — and the alternative, a token in the query string, is strictly worse.
 *
 * Everything here except the `PageEnv` shape is pure: the origin, the fragment, the query and
 * the storage are passed in, so the decision can be tested without a DOM.
 */
import { normalizeHubUrl } from "@bokybot/client";

/** The `sessionStorage` key holding this tab's token. */
export const TOKEN_KEY = "boky.token";

/**
 * Keys that are a credential by name. Deliberately narrow: a hit **refuses to connect at all**
 * (see `configFromPage`), so a false positive costs a working UI. A bare `auth` or `key` is not
 * here for that reason — `?auth=1` is a plausible innocent parameter, `?access_token=…` is not.
 */
const CREDENTIAL_KEY =
  /token|api[-_]?key|apikey|secret|password|passwd|bearer/i;

export type HubConfig =
  | {
      ok: true;
      /** `wss://…/ws/client`, already validated by the client SDK. */
      url: string;
      token: string;
      /** Where this tab got it: the URL fragment, or what it remembered from earlier. */
      from: "fragment" | "stored";
    }
  | {
      ok: false;
      /** Absent only when the origin itself is unusable. */
      url?: string;
      reason: "bad-origin" | "token-in-query" | "no-token";
    };

/** The browser facts `configFromPage` reads, injected so tests need no DOM. */
export interface PageEnv {
  /** `location.origin`, e.g. `http://127.0.0.1:8080`. */
  origin: string;
  /** `location.hash`, including the leading `#`. */
  hash: string;
  /** `location.search`, including the leading `?`. */
  search: string;
  /** Where a token for this tab is kept. `safeStorage` returns something that fits. */
  storage: { getItem(key: string): string | null };
}

/** The slice of `Storage` this module uses, so a denied browser can stand in for a real one. */
export interface TokenStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * A storage that cannot be touched is not a crash. Reading `sessionStorage` can throw before
 * any method is called — blocked cookies, an opaque origin, a sandboxed iframe — and a page that
 * cannot store a token still has to render and explain itself, so this degrades to memory.
 */
export function safeStorage(read: () => TokenStorage): TokenStorage {
  try {
    return read();
  } catch {
    let held: string | null = null;
    return {
      getItem: () => held,
      setItem: (_key, value) => {
        held = value;
      },
    };
  }
}

/**
 * The Hub's client endpoint for this page: `http(s)://host` → `ws(s)://host/ws/client`,
 * validated by the SDK's rules. Plain `ws://` off loopback is refused there, so a page served
 * over plain HTTP on a LAN address cannot hand a token across the network in the clear
 * (INV-18) — that surfaces as `bad-origin` rather than a silent downgrade.
 */
export function clientUrl(origin: string): string | undefined {
  let page: URL;
  try {
    page = new URL(origin);
  } catch {
    return undefined;
  }
  if (page.protocol !== "http:" && page.protocol !== "https:") return undefined;
  const scheme = page.protocol === "https:" ? "wss:" : "ws:";
  try {
    return normalizeHubUrl(`${scheme}//${page.host}/ws/client`);
  } catch {
    return undefined;
  }
}

/** The `token` from a fragment like `#token=…`. Undefined when it is absent or blank. */
export function fragmentToken(hash: string): string | undefined {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw === "") return undefined;
  const token = new URLSearchParams(raw).get("token")?.trim();
  return token ? token : undefined;
}

/** The first query key that looks like a credential, if there is one. */
export function credentialKeyIn(search: string): string | undefined {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (raw === "") return undefined;
  for (const key of new URLSearchParams(raw).keys()) {
    if (CREDENTIAL_KEY.test(key)) return key;
  }
  return undefined;
}

/** What this tab remembered earlier. A storage that throws counts as empty. */
export function readStoredToken(storage: {
  getItem(key: string): string | null;
}): string | undefined {
  try {
    const token = storage.getItem(TOKEN_KEY);
    return token !== null && token !== "" ? token : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps the token for this tab. A storage that refuses to write is not fatal: the page works. */
export function rememberToken(
  storage: { setItem(key: string, value: string): void },
  token: string,
): void {
  try {
    storage.setItem(TOKEN_KEY, token);
  } catch {
    // Private-mode browsers refuse the write. The token is still in memory for this page load.
  }
}

/** Decide how this page should reach the Hub. */
export function configFromPage(env: PageEnv): HubConfig {
  const url = clientUrl(env.origin);
  if (!url) return { ok: false, reason: "bad-origin" };

  const leaked = credentialKeyIn(env.search);
  if (leaked !== undefined) return { ok: false, url, reason: "token-in-query" };

  const fromFragment = fragmentToken(env.hash);
  if (fromFragment !== undefined) {
    return { ok: true, url, token: fromFragment, from: "fragment" };
  }

  const stored = readStoredToken(env.storage);
  if (stored !== undefined)
    return { ok: true, url, token: stored, from: "stored" };

  return { ok: false, url, reason: "no-token" };
}

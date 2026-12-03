/**
 * OB-104: parsing, stashing across sign-in, and scrubbing the `/device#code=…&check=…`
 * fragment. Kept pure (location, history and storage are injectable) so the whole sign-in
 * hand-off can be tested without mounting `boot.tsx`.
 */
import { normalizeCheckCode, normalizeUserCode } from "@bokybot/protocol";

/** The single `sessionStorage` key holding a pending `/device` link across sign-in (OB-104). */
export const PENDING_DEVICE_LINK_KEY = "bokybot.pendingDeviceLink.v1";

export interface PendingDeviceLink {
  code: string;
  checkCode?: string;
}

/**
 * How long a stash may wait for its sign-in (Sol's review of #570): about a join request's
 * own life. An older one is a flow the user gave up on, so it is dropped, not restored.
 */
export const PENDING_DEVICE_LINK_MAX_AGE_MS = 15 * 60_000;

export interface DeviceLinkStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The user code in `#code=…`, if it is one. */
export function fragmentDeviceCode(hash: string): string | undefined {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const code = new URLSearchParams(raw).get("code");
  return (code && normalizeUserCode(code)) ?? undefined;
}

/** The check code in `#…&check=…` (OB-104), normalized, if it is valid. */
export function fragmentDeviceCheckCode(hash: string): string | undefined {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const check = new URLSearchParams(raw).get("check");
  return (check && normalizeCheckCode(check)) ?? undefined;
}

/** Both codes from `#code=…&check=…` (OB-104). A malformed `check` is dropped, never thrown on. */
export function fragmentDeviceLink(
  hash: string,
): PendingDeviceLink | undefined {
  const code = fragmentDeviceCode(hash);
  if (!code) return undefined;
  const checkCode = fragmentDeviceCheckCode(hash);
  return checkCode ? { code, checkCode } : { code };
}

function defaultStorage(): DeviceLinkStorage | undefined {
  try {
    return globalThis.window?.sessionStorage ?? globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

/** Stashes `{ code, check }` in `sessionStorage` so a sign-in / passkey / setup flow can't lose it. */
export function stashPendingDeviceLink(
  link: PendingDeviceLink,
  storage: DeviceLinkStorage | undefined = defaultStorage(),
  now: number = Date.now(),
): void {
  if (!storage) return;
  try {
    storage.setItem(
      PENDING_DEVICE_LINK_KEY,
      JSON.stringify({
        at: now,
        code: link.code,
        ...(link.checkCode ? { check: link.checkCode } : {}),
      }),
    );
  } catch {
    // Blocked storage or quota error: the in-memory copy still handles in-page sign-in.
  }
}

/** Reads and re-validates a stashed `/device` link, or returns `undefined`. */
export function readPendingDeviceLink(
  storage: DeviceLinkStorage | undefined = defaultStorage(),
  now: number = Date.now(),
): PendingDeviceLink | undefined {
  if (!storage) return undefined;
  let raw: string | null;
  try {
    raw = storage.getItem(PENDING_DEVICE_LINK_KEY);
  } catch {
    return undefined;
  }
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as {
      at?: unknown;
      code?: unknown;
      check?: unknown;
    };
    const at = typeof parsed?.at === "number" ? parsed.at : Number.NaN;
    if (!(now - at >= 0 && now - at <= PENDING_DEVICE_LINK_MAX_AGE_MS))
      return undefined;
    const code =
      typeof parsed?.code === "string"
        ? (normalizeUserCode(parsed.code) ?? undefined)
        : undefined;
    if (!code) return undefined;
    const checkCode =
      typeof parsed?.check === "string"
        ? (normalizeCheckCode(parsed.check) ?? undefined)
        : undefined;
    return checkCode ? { code, checkCode } : { code };
  } catch {
    return undefined;
  }
}

/** Deletes the stashed `/device` link once consumed after sign-in. */
export function clearPendingDeviceLink(
  storage: DeviceLinkStorage | undefined = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(PENDING_DEVICE_LINK_KEY);
  } catch {
    // Best-effort cleanup on opaque origins or blocked storage.
  }
}

/**
 * Resolves the `/device` page state on boot (OB-104):
 * - On `/device` with `#code=…[&check=…]`: stashes `{ code, check }` before sign-in can
 *   drop the hash and returns both codes.
 * - Only a load that looks like that sign-in coming back (`/` or `/device`, with no
 *   fragment) restores a fresh stash; the caller clears it once the user is in the app.
 * - Any other load (a route like `/settings` or `/#chats`, an invite, a stale stash) drops
 *   the stash instead, so a link the user abandoned never takes over a later visit (Sol's
 *   review of #570).
 */
export function resolveInitialDeviceLink(
  loc: { pathname: string; hash: string },
  storage: DeviceLinkStorage | undefined = defaultStorage(),
  now: number = Date.now(),
): { onDevicePage: boolean; code?: string; checkCode?: string } {
  const path = loc.pathname.replace(/\/+$/, "");
  const onDevicePage = path === "/device";
  if (onDevicePage) {
    const fromHash = fragmentDeviceLink(loc.hash);
    if (fromHash) {
      stashPendingDeviceLink(fromHash, storage, now);
      return {
        onDevicePage: true,
        code: fromHash.code,
        ...(fromHash.checkCode ? { checkCode: fromHash.checkCode } : {}),
      };
    }
  }
  const returning =
    (path === "" || path === "/device") && loc.hash.replace(/^#/, "") === "";
  const stashed = returning ? readPendingDeviceLink(storage, now) : undefined;
  if (!stashed) {
    clearPendingDeviceLink(storage);
    return { onDevicePage };
  }
  return {
    onDevicePage: true,
    code: stashed.code,
    ...(stashed.checkCode ? { checkCode: stashed.checkCode } : {}),
  };
}

/**
 * Removes `#code=…&check=…` from the address bar once approved so the check code never
 * lingers in the URL bar, screenshots, or browser history (OB-104).
 */
export function scrubDeviceFragment(
  loc: Pick<Location, "pathname" | "search" | "hash"> | undefined = globalThis
    .window?.location ?? globalThis.location,
  hist: Pick<History, "replaceState"> | undefined = globalThis.window
    ?.history ?? globalThis.history,
): void {
  if (!loc?.hash) return;
  const params = new URLSearchParams(loc.hash.replace(/^#/, ""));
  if (!params.has("code") && !params.has("check")) return;
  try {
    hist?.replaceState?.(null, "", `${loc.pathname}${loc.search}`);
  } catch {
    // Opaque origin or restricted history: ignore rather than fail after approval.
  }
}

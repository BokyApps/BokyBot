import type { UserId } from "@bokybot/protocol";
import { readSessionCookie } from "./cookie.ts";

export type SessionAuthSource = "bearer" | "cookie" | "none";

export type SessionAuthResult =
  | {
      ok: true;
      source: "bearer" | "cookie";
      userId: UserId;
      token: string;
    }
  | {
      ok: false;
      source: SessionAuthSource;
      userId: null;
      token: null;
    };

/**
 * True when an `Authorization` header uses the Bearer scheme (case-insensitive,
 * including empty `Bearer` or `Bearer   `). Any Bearer header locks authentication
 * to Bearer mode so a request cannot fall back to a session cookie.
 */
export function hasBearerAuthorization(
  authorization: string | null | undefined,
): boolean {
  if (!authorization) return false;
  return /^bearer(?:\s|$)/i.test(authorization.trim());
}

/**
 * Extracts a session credential from `Authorization: Bearer ...` or `Cookie: boky_session=...`.
 *
 * Fail-closed: if a Bearer `Authorization` header is present, the cookie is NEVER read,
 * even when the Bearer token is empty, malformed, oversized, or joined across duplicate
 * headers.
 */
export function readSessionCredential(
  authorization: string | null | undefined,
  cookieHeader: string | null | undefined,
):
  | { source: "bearer" | "cookie"; token: string }
  | { source: "bearer" | "none"; token: null } {
  if (hasBearerAuthorization(authorization)) {
    const trimmed = (authorization ?? "").trim();
    const ws = trimmed.search(/\s/);
    if (ws < 0) return { source: "bearer", token: null };
    const candidate = trimmed.slice(ws).trim();
    if (
      candidate.length === 0 ||
      candidate.length > 256 ||
      /\s/.test(candidate)
    ) {
      return { source: "bearer", token: null };
    }
    return { source: "bearer", token: candidate };
  }
  const { sessionCookie } = readSessionCookie(cookieHeader);
  if (sessionCookie) {
    return { source: "cookie", token: sessionCookie };
  }
  return { source: "none", token: null };
}

/**
 * Authenticates a request via `Authorization: Bearer <token>` or `boky_session` cookie.
 * Never falls back to a cookie when any Bearer `Authorization` header is present.
 */
export function authenticateSession(
  authorization: string | null | undefined,
  cookieHeader: string | null | undefined,
  sessionUser: (token: string | undefined) => UserId | null,
): SessionAuthResult {
  const cred = readSessionCredential(authorization, cookieHeader);
  if (cred.source === "none" || cred.token === null) {
    return { ok: false, source: cred.source, userId: null, token: null };
  }
  const userId = sessionUser(cred.token);
  if (!userId) {
    return { ok: false, source: cred.source, userId: null, token: null };
  }
  return {
    ok: true,
    source: cred.source,
    userId,
    token: cred.token,
  };
}

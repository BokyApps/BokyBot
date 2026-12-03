/**
 * The session cookie (H-10): `HttpOnly` so a script can't read it, `SameSite=Strict` so no
 * other site's page sends it, `Secure` whenever the Hub is reached over TLS, `Path=/`.
 */
export const SESSION_COOKIE = "boky_session";

export function sessionCookie(
  token: string,
  maxAgeS: number,
  secure: boolean,
): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeS}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

export function clearedSessionCookie(secure: boolean): string {
  return sessionCookie("", 0, secure);
}

/** The session cookie's value in a `Cookie` header, as `{ sessionCookie }`, or `{}`. */
export function readSessionCookie(header: string | null | undefined): {
  sessionCookie?: string;
} {
  if (!header || header.length > 8192) return {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === SESSION_COOKIE) {
      const value = part.slice(eq + 1).trim();
      return value.length > 0 && value.length <= 256
        ? { sessionCookie: value }
        : {};
    }
  }
  return {};
}

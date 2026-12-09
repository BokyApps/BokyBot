import { describe, expect, test } from "bun:test";
import type { UserId } from "@bokybot/protocol";
import {
  authenticateSession,
  hasBearerAuthorization,
  readSessionCredential,
} from "./session-auth.ts";

const USER_A = "usr_userA" as UserId;
const USER_B = "usr_userB" as UserId;
const TOKEN_A = "a".repeat(32);
const TOKEN_B = "b".repeat(32);

const sessionUser = (token: string | undefined): UserId | null =>
  token === TOKEN_A ? USER_A : token === TOKEN_B ? USER_B : null;

describe("session-auth helper (Bearer + cookie fail-closed)", () => {
  test("hasBearerAuthorization matches Bearer case-insensitively and rejects other schemes", () => {
    expect(hasBearerAuthorization("Bearer tok")).toBe(true);
    expect(hasBearerAuthorization("bearer tok")).toBe(true);
    expect(hasBearerAuthorization("BEARER   tok  ")).toBe(true);
    expect(hasBearerAuthorization("Bearer")).toBe(true);
    expect(hasBearerAuthorization("Bearer   ")).toBe(true);

    expect(hasBearerAuthorization(undefined)).toBe(false);
    expect(hasBearerAuthorization(null)).toBe(false);
    expect(hasBearerAuthorization("")).toBe(false);
    expect(hasBearerAuthorization("Basic dXNlcjpwYXNz")).toBe(false);
    expect(hasBearerAuthorization("Bearerfoo tok")).toBe(false);
  });

  test("authenticates valid Bearer tokens in any case and ignores cookies when Bearer is present", () => {
    for (const header of [
      `Bearer ${TOKEN_A}`,
      `bearer ${TOKEN_A}`,
      `BEARER  ${TOKEN_A}  `,
    ]) {
      const auth = authenticateSession(header, undefined, sessionUser);
      expect(auth).toEqual({
        ok: true,
        source: "bearer",
        userId: USER_A,
        token: TOKEN_A,
      });
    }

    // Valid Bearer A + valid Cookie B -> uses Bearer A, never Cookie B.
    const both = authenticateSession(
      `Bearer ${TOKEN_A}`,
      `boky_session=${TOKEN_B}`,
      sessionUser,
    );
    expect(both).toEqual({
      ok: true,
      source: "bearer",
      userId: USER_A,
      token: TOKEN_A,
    });
  });

  test("CRITICAL: any Bearer header disables cookie fallback even when empty, invalid, malformed, or oversized", () => {
    const validCookie = `boky_session=${TOKEN_B}`;
    for (const badBearer of [
      "Bearer invalid-token",
      "Bearer",
      "Bearer   ",
      "bearer\t",
      `Bearer ${TOKEN_A}, Bearer ${TOKEN_B}`,
      `Bearer ${"x".repeat(257)}`,
    ]) {
      const cred = readSessionCredential(badBearer, validCookie);
      expect(cred).toEqual({
        source: "bearer",
        token: badBearer === "Bearer invalid-token" ? "invalid-token" : null,
      });
      const auth = authenticateSession(badBearer, validCookie, sessionUser);
      expect(auth).toEqual({
        ok: false,
        source: "bearer",
        userId: null,
        token: null,
      });
    }
  });

  test("falls back to cookie when Authorization is absent or non-Bearer", () => {
    expect(
      authenticateSession(undefined, `boky_session=${TOKEN_B}`, sessionUser),
    ).toEqual({
      ok: true,
      source: "cookie",
      userId: USER_B,
      token: TOKEN_B,
    });

    expect(
      authenticateSession(
        "Basic abc123",
        `boky_session=${TOKEN_B}`,
        sessionUser,
      ),
    ).toEqual({
      ok: true,
      source: "cookie",
      userId: USER_B,
      token: TOKEN_B,
    });

    expect(
      authenticateSession(undefined, "boky_session=unknown", sessionUser),
    ).toEqual({
      ok: false,
      source: "cookie",
      userId: null,
      token: null,
    });
  });

  test("returns source: none when neither credential is present", () => {
    expect(authenticateSession(undefined, undefined, sessionUser)).toEqual({
      ok: false,
      source: "none",
      userId: null,
      token: null,
    });
  });
});

/**
 * H-10's UI client: what it sends, what it makes of the Hub's answers, and that a credential
 * never comes back out of it. The Hub's own behaviour is proven in tests/security.
 */
import { describe, expect, test } from "bun:test";
import {
  authApi,
  authError,
  browserWebAuthn,
  isIpLiteralHost,
  type WebAuthn,
} from "./auth-api.ts";

const PASSWORD = "correct horse battery staple";

type Call = { url: string; body: unknown; method: string };

function fakeFetch(answers: Record<string, [number, unknown]>) {
  const calls: Call[] = [];
  const f = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const [status, body] = answers[url] ?? [404, {}];
    return new Response(JSON.stringify(body), { status });
  };
  return { f, calls };
}

describe("auth api", () => {
  test("a sign-in answers ok or an error code, never a token, and sends same-origin JSON", async () => {
    const { f, calls } = fakeFetch({
      "/api/auth/login": [401, { error: "invalid" }],
    });
    const api = authApi({ fetch: f });
    const r = await api.login("sarel", "hunter2 hunter2");
    expect(r).toEqual({ ok: false, code: "invalid" });
    expect(calls[0]).toEqual({
      url: "/api/auth/login",
      method: "POST",
      body: { loginName: "sarel", password: "hunter2 hunter2" },
    });
  });

  test("state is null when no Hub answers (the dev server), so the page falls back", async () => {
    const api = authApi({
      fetch: async () => {
        throw new Error("offline");
      },
    });
    expect(await api.state()).toBeNull();
    const html = authApi({
      fetch: async () => new Response("<!doctype html>", { status: 200 }),
    });
    expect(await html.state()).toBeNull();
  });

  test("a passkey sign-in runs options → authenticator → verify with the same ceremony", async () => {
    const { f, calls } = fakeFetch({
      "/api/auth/passkey/login/options": [
        200,
        { ceremony: "c1", options: { challenge: "abc" } },
      ],
      "/api/auth/passkey/login/verify": [200, { ok: true }],
    });
    const seen: unknown[] = [];
    const webAuthn: WebAuthn = {
      create: async () => ({}),
      get: async (o) => {
        seen.push(o);
        return { id: "cred" };
      },
    };
    const api = authApi({ fetch: f, webAuthn });
    expect(await api.loginWithPasskey()).toEqual({ ok: true });
    expect(seen).toEqual([{ challenge: "abc" }]);
    expect(calls[1]?.body).toEqual({
      ceremony: "c1",
      response: { id: "cred" },
    });
  });

  test("no WebAuthn, or a cancelled prompt, ends quietly without calling verify", async () => {
    const { f, calls } = fakeFetch({
      "/api/auth/passkey/login/options": [200, { ceremony: "c1", options: {} }],
    });
    expect(await authApi({ fetch: f }).loginWithPasskey()).toEqual({
      ok: false,
      code: "no_webauthn",
    });
    const cancelled = authApi({
      fetch: f,
      webAuthn: {
        create: async () => ({}),
        get: async () => {
          throw new DOMException("cancelled", "NotAllowedError");
        },
      },
    });
    expect(await cancelled.loginWithPasskey()).toEqual({
      ok: false,
      code: "cancelled",
    });
    expect(calls.map((c) => c.url)).not.toContain(
      "/api/auth/passkey/login/verify",
    );
  });

  test("an error is said in words, and only rule messages are echoed", () => {
    expect(authError({ code: "reauth_required" })).toContain("Confirm");
    expect(
      authError({
        code: "invalid",
        message: "password: at least 12 characters",
      }),
    ).toBe("password: at least 12 characters");
    expect(authError({ code: "internal_error" })).toContain("server error");
    expect(authError({ code: "http_502" })).toContain("server error");
    expect(authError({ code: "something_new" })).toContain("went wrong");
  });

  test("reauthWithPasskey runs options → authenticator → /api/auth/reauth/passkey and classifies real errors", async () => {
    const { f, calls } = fakeFetch({
      "/api/auth/passkey/login/options": [
        200,
        { ceremony: "c2", options: { challenge: "xyz" } },
      ],
      "/api/auth/reauth/passkey": [200, { ok: true }],
    });
    const api = authApi({
      fetch: f,
      webAuthn: {
        create: async () => ({}),
        get: async () => ({ id: "cred-1" }),
      },
    });
    expect(await api.reauthWithPasskey()).toEqual({ ok: true });
    expect(calls.map((c) => c.url)).toEqual([
      "/api/auth/passkey/login/options",
      "/api/auth/reauth/passkey",
    ]);

    // Server 500 surfaces internal_error with plain-English server error copy.
    const serverErr = authApi({
      fetch: fakeFetch({
        "/api/auth/passkey/login/options": [500, { error: "internal_error" }],
      }).f,
      webAuthn: { create: async () => ({}), get: async () => ({}) },
    });
    const r500 = await serverErr.reauthWithPasskey();
    expect(r500).toEqual({ ok: false, code: "internal_error" });
    expect(authError(r500 as { code: string })).toContain("server error");

    // WebAuthn error names and null credentials map to distinct codes instead of generic cancel.
    const optsFetch = fakeFetch({
      "/api/auth/passkey/login/options": [
        200,
        { ceremony: "c3", options: { challenge: "abc" } },
      ],
      "/api/auth/reauth/passkey": [401, { error: "invalid" }],
    }).f;
    const securityErr = authApi({
      fetch: optsFetch,
      webAuthn: {
        create: async () => ({}),
        get: async () => {
          throw new DOMException("blocked origin", "SecurityError");
        },
      },
    });
    expect(await securityErr.reauthWithPasskey()).toEqual({
      ok: false,
      code: "webauthn_security",
    });

    const unsupportedErr = authApi({
      fetch: optsFetch,
      webAuthn: {
        create: async () => ({}),
        get: async () => {
          throw new DOMException("unsupported", "NotSupportedError");
        },
      },
    });
    expect(await unsupportedErr.reauthWithPasskey()).toEqual({
      ok: false,
      code: "no_webauthn",
    });

    const nullCred = authApi({
      fetch: optsFetch,
      webAuthn: {
        create: async () => ({}),
        get: async () => null,
      },
    });
    expect(await nullCred.reauthWithPasskey()).toEqual({
      ok: false,
      code: "no_passkey",
    });

    // Hub 401 invalid on passkey verify maps to passkey_invalid (not "check what you typed").
    const rejected = authApi({
      fetch: optsFetch,
      webAuthn: {
        create: async () => ({}),
        get: async () => ({ id: "wrong-cred" }),
      },
    });
    const rInvalid = await rejected.reauthWithPasskey();
    expect(rInvalid).toEqual({ ok: false, code: "passkey_invalid" });
    expect(authError(rInvalid as { code: string })).toContain("passkey");
  });

  test("first-run setup posts the username and password to /api/setup/admin, and a lost race reads as a refusal", async () => {
    const { f, calls } = fakeFetch({
      "/api/setup/admin": [409, { error: "claimed" }],
    });
    const r = await authApi({ fetch: f }).setupAdmin("sarel", PASSWORD);
    expect(r).toEqual({ ok: false, code: "claimed" });
    expect(calls[0]).toEqual({
      url: "/api/setup/admin",
      method: "POST",
      body: { username: "sarel", password: PASSWORD },
    });
    expect(authError(r as { code: string })).toContain("Sign in instead");
  });
});

test("W-05: a missing, malformed or refused passkey setup check rejects instead of declaring setup complete", async () => {
  for (const [status, body] of [
    [503, {}],
    [401, {}],
    [200, {}],
    [200, { passkeys: -1, skipped: true }],
    [200, { passkeys: 0, skipped: "true" }],
  ] as const) {
    const { f } = fakeFetch({ "/api/auth/passkey/setup": [status, body] });
    await expect(authApi({ fetch: f }).passkeySetup()).rejects.toThrow(
      "setup_check_failed",
    );
  }
  const { f, calls } = fakeFetch({
    "/api/auth/passkey/setup": [200, { passkeys: 1, skipped: false }],
    "/api/auth/passkey/skip": [200, { ok: true }],
  });
  const api = authApi({ fetch: f });
  expect(await api.passkeySetup()).toEqual({ passkeys: 1, skipped: false });
  expect(await api.skipPasskey()).toEqual({ ok: true });
  expect(calls[1]).toEqual({
    url: "/api/auth/passkey/skip",
    method: "POST",
    body: {},
  });
});

describe("IP-literal WebAuthn fallback on local loopback", () => {
  test("isIpLiteralHost identifies IPv4 and IPv6 literals while allowing domain names", () => {
    expect(isIpLiteralHost("127.0.0.1")).toBe(true);
    expect(isIpLiteralHost("192.168.1.10")).toBe(true);
    expect(isIpLiteralHost("::1")).toBe(true);
    expect(isIpLiteralHost("[::1]")).toBe(true);
    expect(isIpLiteralHost("localhost")).toBe(false);
    expect(isIpLiteralHost("boky.example.com")).toBe(false);
    expect(isIpLiteralHost("")).toBe(false);
  });

  test("browserWebAuthn returns undefined on 127.0.0.1 even in a secure context", () => {
    const g = globalThis as Record<string, unknown>;
    const prevPkc = g.PublicKeyCredential;
    const prevNav = g.navigator;
    const prevSecure = g.isSecureContext;
    const prevLoc = g.location;
    try {
      g.PublicKeyCredential = {
        parseCreationOptionsFromJSON: (o: unknown) => o,
        parseRequestOptionsFromJSON: (o: unknown) => o,
      };
      g.navigator = {
        credentials: {
          create: async () => ({ toJSON: () => ({}) }),
          get: async () => ({ toJSON: () => ({}) }),
        },
      };
      g.isSecureContext = true;

      g.location = { hostname: "127.0.0.1" };
      expect(browserWebAuthn()).toBeUndefined();

      g.location = { hostname: "[::1]" };
      expect(browserWebAuthn()).toBeUndefined();

      g.location = { hostname: "boky.example.com" };
      expect(browserWebAuthn()).toBeDefined();
    } finally {
      g.PublicKeyCredential = prevPkc;
      g.navigator = prevNav;
      g.isSecureContext = prevSecure;
      g.location = prevLoc;
    }
  });
});

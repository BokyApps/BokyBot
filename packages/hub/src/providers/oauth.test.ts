import { describe, expect, test } from "bun:test";
import {
  type OAuthClient,
  OAuthError,
  pollDeviceToken,
  refreshTokens,
  startDeviceAuthorization,
} from "./oauth.ts";
import type { FetchLike } from "./types.ts";

const CLIENT: OAuthClient = {
  deviceAuthorizationUrl: "https://auth.example/oauth2/device/code",
  tokenUrl: "https://auth.example/oauth2/token",
  clientId: "hub-client-id",
  scope: "offline_access api:access",
  verificationHosts: ["accounts.example"],
};
const NOW = 1_800_000_000_000;

interface Sent {
  url: string;
  form: URLSearchParams;
  init: RequestInit;
}

function server(
  status: number,
  body: unknown,
): { fetch: FetchLike; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: FetchLike = async (url, init) => {
    sent.push({ url, form: new URLSearchParams(String(init.body)), init });
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      {
        status,
        headers: { "content-type": "application/json" },
      },
    );
  };
  return { fetch, sent };
}

const opts = (fetch: FetchLike) => ({ fetch, now: () => NOW });

const device = {
  device_code: "dev-code-123",
  user_code: "ABCD-EFGH",
  verification_uri: "https://accounts.example/device",
  verification_uri_complete:
    "https://accounts.example/device?user_code=ABCD-EFGH",
  expires_in: 600,
  interval: 5,
};

describe("startDeviceAuthorization", () => {
  test("posts the client id and scope as a form, refuses redirects, and reads the codes", async () => {
    const { fetch, sent } = server(200, device);
    const started = await startDeviceAuthorization(CLIENT, opts(fetch));
    expect(sent[0]?.url).toBe(CLIENT.deviceAuthorizationUrl);
    expect(sent[0]?.init.redirect).toBe("error");
    expect(sent[0]?.form.get("client_id")).toBe("hub-client-id");
    expect(sent[0]?.form.get("scope")).toBe("offline_access api:access");
    expect(started).toEqual({
      deviceCode: "dev-code-123",
      userCode: "ABCD-EFGH",
      verificationUri: device.verification_uri,
      verificationUriComplete: device.verification_uri_complete,
      expiresInMs: 600_000,
      intervalMs: 5_000,
    });
  });

  test("a verification URI off the preset's hosts, or not https, is refused (no lookalike page)", async () => {
    for (const uri of [
      "https://accounts.example.evil/device",
      "http://accounts.example/device",
      "https://user:pw@accounts.example/device",
      "https://accounts.example:8443/device",
      "javascript:alert(1)",
    ]) {
      const { fetch } = server(200, { ...device, verification_uri: uri });
      await expect(
        startDeviceAuthorization(CLIENT, opts(fetch)),
      ).rejects.toThrow(OAuthError);
      const complete = server(200, {
        ...device,
        verification_uri_complete: uri,
      });
      await expect(
        startDeviceAuthorization(CLIENT, opts(complete.fetch)),
      ).rejects.toThrow(OAuthError);
    }
  });

  test("a user code that isn't a short typed code, or a silly expiry, is refused", async () => {
    for (const patch of [
      { user_code: "<script>" },
      { user_code: "A" },
      { expires_in: 0 },
      { expires_in: 10 ** 9 },
      { interval: 3600 },
      { device_code: "" },
    ]) {
      const { fetch } = server(200, { ...device, ...patch });
      await expect(
        startDeviceAuthorization(CLIENT, opts(fetch)),
      ).rejects.toThrow(OAuthError);
    }
  });

  test("an error answer names a fixed reason, never the body", async () => {
    const { fetch } = server(401, {
      error: "invalid_client",
      error_description: "client hub-client-id secret=hunter2",
    });
    const error = await startDeviceAuthorization(CLIENT, opts(fetch)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(OAuthError);
    expect((error as OAuthError).reason).toBe("invalid_client");
    expect(String((error as Error).message)).not.toContain("hunter2");
  });

  test("an oversized body is refused without being parsed", async () => {
    const { fetch } = server(200, { ...device, pad: "x".repeat(70_000) });
    await expect(startDeviceAuthorization(CLIENT, opts(fetch))).rejects.toThrow(
      OAuthError,
    );
  });
});

describe("pollDeviceToken", () => {
  test("sends the device grant and maps each RFC 8628 answer", async () => {
    const cases: [unknown, number, string][] = [
      [{ error: "authorization_pending" }, 400, "pending"],
      [{ error: "slow_down" }, 400, "slow_down"],
      [{ error: "access_denied" }, 400, "denied"],
      [{ error: "expired_token" }, 400, "expired"],
      [{ error: "invalid_client" }, 401, "failed"],
    ];
    for (const [body, status, expected] of cases) {
      const { fetch, sent } = server(status, body);
      const result = await pollDeviceToken(CLIENT, "dev-code-123", opts(fetch));
      expect(result.status).toBe(expected as typeof result.status);
      expect(sent[0]?.form.get("grant_type")).toBe(
        "urn:ietf:params:oauth:grant-type:device_code",
      );
      expect(sent[0]?.form.get("device_code")).toBe("dev-code-123");
    }
  });

  test("tokens come back with an absolute expiry", async () => {
    const { fetch } = server(200, {
      access_token: "acc.ess-token_1",
      refresh_token: "ref.resh-token_1",
      token_type: "Bearer",
      expires_in: 3600,
    });
    expect(await pollDeviceToken(CLIENT, "d", opts(fetch))).toEqual({
      status: "ok",
      tokens: {
        accessToken: "acc.ess-token_1",
        refreshToken: "ref.resh-token_1",
        expiresAt: NOW + 3_600_000,
      },
    });
  });

  test("a token that isn't one opaque word, or a non-bearer type, is not accepted", async () => {
    for (const body of [
      { access_token: "has space", token_type: "Bearer" },
      { access_token: "a\nb" },
      { access_token: "ok", token_type: "mac" },
      { access_token: "ok", refresh_token: "bad token" },
      { access_token: "" },
    ]) {
      const { fetch } = server(200, body);
      expect(await pollDeviceToken(CLIENT, "d", opts(fetch))).toEqual({
        status: "failed",
        reason: "bad_response",
      });
    }
  });

  test("a network failure is a failed poll, never a throw", async () => {
    const fetch: FetchLike = async () => {
      throw new Error("ECONNRESET");
    };
    expect(await pollDeviceToken(CLIENT, "d", opts(fetch))).toEqual({
      status: "failed",
      reason: "unreachable",
    });
  });
});

describe("refreshTokens", () => {
  test("a rotated refresh token replaces the old one", async () => {
    const { fetch, sent } = server(200, {
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 60,
    });
    const tokens = await refreshTokens(CLIENT, "old-refresh", opts(fetch));
    expect(sent[0]?.form.get("grant_type")).toBe("refresh_token");
    expect(sent[0]?.form.get("refresh_token")).toBe("old-refresh");
    expect(tokens).toEqual({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: NOW + 60_000,
    });
  });

  test("an answer without a refresh token keeps the old one (RFC 6749 §6)", async () => {
    const { fetch } = server(200, { access_token: "new-access" });
    const tokens = await refreshTokens(CLIENT, "old-refresh", opts(fetch));
    expect(tokens.refreshToken).toBe("old-refresh");
  });

  test("invalid_grant is its own reason: the sign-in is over", async () => {
    const { fetch } = server(400, { error: "invalid_grant" });
    const error = await refreshTokens(CLIENT, "r", opts(fetch)).catch((e) => e);
    expect((error as OAuthError).reason).toBe("invalid_grant");
  });
});

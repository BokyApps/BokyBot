import { describe, expect, test } from "bun:test";
import { CliProxyManagementError, cliProxyManagement } from "./management.ts";

const KEY = "m".repeat(64);

/** A fetch that answers with `body` and records what was asked. */
function answering(body: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Response.json(body, { status });
    },
  };
}

const client = (f: ReturnType<typeof answering>) =>
  cliProxyManagement({
    baseUrl: "http://127.0.0.1:4000",
    managementKey: KEY,
    fetch: f.fetch,
  });

describe("OB-28 usage through the proxy", () => {
  test("the list carries the auth index and a Codex account id, never other claims", async () => {
    const f = answering({
      files: [
        {
          name: "codex-default.json",
          provider: "codex",
          auth_index: 3,
          id_token: {
            chatgpt_account_id: "acc-123",
            plan_type: "pro",
            email: "x@example.com",
          },
        },
      ],
    });
    const [c] = await client(f).credentials();
    expect(c?.authIndex).toBe("3");
    expect(c?.accountId).toBe("acc-123");
    expect(JSON.stringify(c)).not.toContain("plan_type");
  });

  test("a usage call names only the fixed provider page and lets the proxy fill in the token", async () => {
    const f = answering({
      status_code: 200,
      header: {},
      body: JSON.stringify({ five_hour: { utilization: 12 } }),
    });
    const out = await client(f).quota("7", "codex", "acc-123");
    expect(out).toEqual({ five_hour: { utilization: 12 } });
    expect(f.calls[0]?.url).toBe(
      "http://127.0.0.1:4000/v8/management/requests/api-call",
    );
    const body = JSON.parse(String(f.calls[0]?.init.body));
    expect(body).toMatchObject({
      auth_index: "7",
      method: "GET",
      url: "https://chatgpt.com/backend-api/wham/usage",
    });
    expect(body.header.Authorization).toBe("Bearer $TOKEN$");
    expect(body.header["Chatgpt-Account-Id"]).toBe("acc-123");
    const claude = answering({ status_code: 200, body: "{}" });
    await client(claude).quota("1", "claude");
    expect(JSON.parse(String(claude.calls[0]?.init.body)).url).toBe(
      "https://api.anthropic.com/api/oauth/usage",
    );
  });

  test("a malformed auth index or account id never reaches the request", async () => {
    const f = answering({ status_code: 200, body: "{}" });
    await expect(client(f).quota("1\r\nX: y", "claude")).rejects.toThrow(
      "auth index is malformed",
    );
    await client(f).quota("2", "codex", "bad\r\nheader");
    const body = JSON.parse(String(f.calls[0]?.init.body));
    expect(body.header["Chatgpt-Account-Id"]).toBeUndefined();
  });

  test("an upstream refusal names the provider and status, never the body", async () => {
    const f = answering({ status_code: 401, body: "token sk-secret expired" });
    const err = await client(f)
      .quota("1", "claude")
      .catch((e: unknown) => e);
    expect(String(err)).toContain("claude usage refused (401)");
    expect(String(err)).not.toContain("sk-secret");
  });
});

describe("OB-25 CLIProxyAPI management client", () => {
  test("refuses a management address that isn't loopback", () => {
    expect(() =>
      cliProxyManagement({
        baseUrl: "http://10.0.0.5:8317",
        managementKey: KEY,
      }),
    ).toThrow(CliProxyManagementError);
  });

  test("keeps only a credential's non-secret fields", async () => {
    const f = answering({
      files: [
        {
          name: "claude-a@example.com.json",
          provider: "claude",
          email: "a@example.com",
          disabled: false,
          status: "active",
          id_token: { sub: "secret-claims" },
          access_token: "sk-ant-oat01-should-never-surface",
        },
      ],
    });
    const list = await client(f).credentials();
    expect(list).toEqual([
      {
        name: "claude-a@example.com.json",
        provider: "claude",
        email: "a@example.com",
        disabled: false,
        status: "active",
        statusMessage: null,
        unavailable: false,
        authIndex: null,
        accountId: null,
      },
    ]);
    expect(JSON.stringify(list)).not.toContain("should-never-surface");
    expect(JSON.stringify(list)).not.toContain("secret-claims");
    expect(f.calls[0]?.url).toBe(
      "http://127.0.0.1:4000/v8/management/credentials",
    );
    expect(new Headers(f.calls[0]?.init.headers).get("authorization")).toBe(
      `Bearer ${KEY}`,
    );
  });

  test("a refusal names the endpoint and status, never the key or the body", async () => {
    const f = answering({ error: `bad key ${KEY}` }, 401);
    const err = await client(f)
      .credentials()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliProxyManagementError);
    expect(String(err)).toContain("GET credentials: refused (401)");
    expect(String(err)).not.toContain(KEY);
  });

  test("a sign-in that points anywhere but the provider's consent page is refused", async () => {
    const f = answering({
      status: "ok",
      state: "0123456789abcdef",
      url: "https://evil.example/oauth?state=0123456789abcdef",
    });
    await expect(client(f).startLogin("claude")).rejects.toThrow(
      "not a known provider",
    );
  });

  test("Grok's device flow comes back with its user code", async () => {
    const f = answering({
      status: "ok",
      flow: "device",
      state: "xai-1793845379530865037",
      url: "https://accounts.x.ai/oauth2/device?user_code=EG2T-YKEA",
      user_code: "EG2T-YKEA",
      expires_in: 1800,
    });
    expect(await client(f).startLogin("xai")).toEqual({
      flow: "device",
      state: "xai-1793845379530865037",
      url: "https://accounts.x.ai/oauth2/device?user_code=EG2T-YKEA",
      userCode: "EG2T-YKEA",
    });
  });

  test("a pasted address must be this sign-in's localhost callback", async () => {
    const f = answering({ status: "ok" });
    const c = client(f);
    await expect(
      c.submitRedirect(
        "0123456789abcdef",
        "https://evil.example/cb?state=0123456789abcdef",
      ),
    ).rejects.toThrow("not this sign-in's callback");
    await expect(
      c.submitRedirect(
        "0123456789abcdef",
        "http://localhost:54545/callback?code=x&state=other1234",
      ),
    ).rejects.toThrow("not this sign-in's callback");
    expect(f.calls).toHaveLength(0);
    await c.submitRedirect(
      "0123456789abcdef",
      "http://localhost:54545/callback?code=abc&state=0123456789abcdef",
    );
    expect(JSON.parse(String(f.calls[0]?.init.body))).toEqual({
      state: "0123456789abcdef",
      redirect_url:
        "http://localhost:54545/callback?code=abc&state=0123456789abcdef",
    });
  });

  test("a credential name that is a path is refused before any request", async () => {
    const f = answering({ status: "ok" });
    await expect(client(f).remove("../../vault.key")).rejects.toThrow(
      "malformed",
    );
    await expect(client(f).setDisabled("a/b.json", true)).rejects.toThrow(
      "malformed",
    );
    expect(f.calls).toHaveLength(0);
  });

  test("a failed sign-in reports a short reason", async () => {
    const f = answering({
      status: "error",
      error: "Failed to exchange authorization code for tokens",
    });
    expect(await client(f).loginStatus("0123456789abcdef")).toEqual({
      status: "error",
      reason: "Failed to exchange authorization code for tokens",
    });
  });
});

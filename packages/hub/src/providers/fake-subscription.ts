/**
 * A fake subscription provider for tests (H-17): xAI's device-grant auth server and its
 * Responses API, behind one `FetchLike`. It rotates refresh tokens and remembers every one
 * it ever accepted, so a test can prove the Hub never presents a spent one.
 *
 * Exported through `@bokybot/hub/testing`; nothing here ships in the Hub's runtime path.
 */
import { PRESETS } from "./subscription.ts";
import type { FetchLike } from "./types.ts";

export interface FakeSubscriptionRequest {
  url: string;
  method: string;
  authorization: string | undefined;
  form: URLSearchParams | undefined;
  body: unknown;
}

export interface FakeSubscriptionOptions {
  /** Answer `authorization_pending` this many times before handing out tokens. */
  pendingPolls?: number;
  /** Seconds an access token lives. */
  accessTtlS?: number;
  /** The verification URI the device endpoint returns. */
  verificationUri?: string;
  /** Inference answers 403 (a tier that signs in but may not use the API). */
  forbidInference?: boolean;
  /** The refresh endpoint answers `invalid_grant`. */
  revoked?: boolean;
}

export function fakeSubscriptionServer(options: FakeSubscriptionOptions = {}) {
  const preset = PRESETS.xai;
  const requests: FakeSubscriptionRequest[] = [];
  let polls = 0;
  let n = 0;
  let access = "";
  let refresh = "";
  /** Every refresh token presented at the token endpoint, in order. */
  const refreshesPresented: string[] = [];
  const spentRefreshTokens = new Set<string>();
  const issuedAccessTokens: string[] = [];
  let reuseDetected = false;
  const state = {
    pendingPolls: options.pendingPolls ?? 0,
    accessTtlS: options.accessTtlS ?? 3600,
    forbidInference: options.forbidInference ?? false,
    revoked: options.revoked ?? false,
  };

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const issue = () => {
    n += 1;
    access = `xai-access-${n}-${"a".repeat(24)}`;
    refresh = `xai-refresh-${n}-${"r".repeat(24)}`;
    issuedAccessTokens.push(access);
    return json(200, {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: state.accessTtlS,
    });
  };

  const fetch: FetchLike = async (url, init) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const raw = typeof init.body === "string" ? init.body : undefined;
    const isForm = headers["content-type"]?.includes("x-www-form-urlencoded");
    const record: FakeSubscriptionRequest = {
      url,
      method: init.method ?? "GET",
      authorization: headers.authorization,
      form: isForm && raw !== undefined ? new URLSearchParams(raw) : undefined,
      body: !isForm && raw !== undefined ? JSON.parse(raw) : undefined,
    };
    requests.push(record);

    if (url === preset.oauth.deviceAuthorizationUrl) {
      return json(200, {
        device_code: "device-code-0123456789",
        user_code: "WXYZ-1234",
        verification_uri:
          options.verificationUri ?? "https://accounts.x.ai/device",
        expires_in: 900,
        interval: 5,
      });
    }
    if (url === preset.oauth.tokenUrl) {
      const form = record.form;
      if (form?.get("grant_type") === "refresh_token") {
        const presented = form.get("refresh_token") ?? "";
        refreshesPresented.push(presented);
        if (state.revoked) return json(400, { error: "invalid_grant" });
        if (spentRefreshTokens.has(presented)) {
          // A spent refresh token presented again: real providers revoke everything.
          reuseDetected = true;
          return json(400, { error: "invalid_grant" });
        }
        if (presented !== refresh) return json(400, { error: "invalid_grant" });
        spentRefreshTokens.add(presented);
        return issue();
      }
      polls += 1;
      if (polls <= state.pendingPolls) {
        return json(400, { error: "authorization_pending" });
      }
      return issue();
    }
    const base = preset.inferenceBaseUrl;
    if (url === `${base}/models`) {
      if (record.authorization !== `Bearer ${access}`) return json(401, {});
      if (state.forbidInference)
        return json(403, { error: { code: "forbidden" } });
      return json(200, { data: [{ id: "grok-4" }, { id: "grok-4-mini" }] });
    }
    if (url === `${base}/responses`) {
      if (record.authorization !== `Bearer ${access}`) return json(401, {});
      if (state.forbidInference)
        return json(403, { error: { code: "forbidden" } });
      const events = [
        { type: "response.output_text.delta", delta: "OK" },
        {
          type: "response.completed",
          response: { usage: { input_tokens: 3, output_tokens: 1 } },
        },
      ];
      return new Response(
        events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    return json(404, {});
  };

  return {
    fetch,
    requests,
    state,
    refreshesPresented,
    issuedAccessTokens,
    get access() {
      return access;
    },
    get refresh() {
      return refresh;
    },
    get reuseDetected() {
      return reuseDetected;
    },
    /** Makes the current access token stop working (a server-side expiry). */
    expireAccess() {
      access = `${access}-dead`;
    },
  };
}

export type FakeSubscriptionServer = ReturnType<typeof fakeSubscriptionServer>;

// ── ChatGPT (H-17) ──────────────────────────────────────────────────────────────

export interface FakeChatGptOptions {
  /** The token poll answers 403 ("not entered yet") this many times first. */
  pendingPolls?: number;
  /** ...then 429 this many times. */
  rateLimitedPolls?: number;
  /** What the poll hands back once entered (to send a broken or huge one). */
  authorization?: { authorization_code?: string; code_verifier?: string };
  /** The device-login endpoints redirect instead of answering. */
  redirect?: boolean;
  /** The access token's JWT claims; `false` issues a token that isn't a JWT. */
  claims?: Record<string, unknown> | false;
  /** Seconds an access token lives (sent as `expires_in`, or only in the JWT if `jwtOnly`). */
  accessTtlS?: number;
  jwtOnly?: boolean;
  /** The clock a JWT's `exp` is written against (the Hub's test clock). */
  now?: () => number;
  /** The live Codex model catalog, including per-model capabilities. */
  models?: unknown[];
  /** What a chat answers instead of a stream (D-01: HTML, JSON, no content type). */
  codexReply?: { contentType?: string; body: string; requestId?: string };
}

/**
 * OpenAI's device login and the ChatGPT Codex backend behind one `FetchLike`. Refresh tokens
 * are single use, like OpenAI's: presenting a spent one is recorded as reuse.
 */
export function fakeChatGptServer(options: FakeChatGptOptions = {}) {
  const requests: {
    url: string;
    headers: Record<string, string>;
    body: string;
  }[] = [];
  let polls = 0;
  let n = 0;
  let access = "";
  let refresh = "";
  const spent = new Set<string>();
  let reuseDetected = false;
  const now = () => Math.floor((options.now ?? Date.now)() / 1000);
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const part = (o: unknown) =>
    Buffer.from(JSON.stringify(o)).toString("base64url");
  const issue = () => {
    n += 1;
    const ttl = options.accessTtlS ?? 3600;
    const claims =
      options.claims === false
        ? null
        : {
            "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" },
            exp: now() + ttl,
            n,
            ...options.claims,
          };
    access = claims
      ? `${part({ alg: "none" })}.${part(claims)}.sig`
      : `opaque-access-${n}-xxxxxxxx`;
    // OpenAI's device login issues an id token too: it is where the account's claims are.
    const id = claims
      ? `${part({ alg: "none" })}.${part(claims)}.sig`
      : undefined;
    refresh = `rt-${n}-${"r".repeat(24)}`;
    return json(200, {
      access_token: access,
      ...(id ? { id_token: id } : {}),
      refresh_token: refresh,
      ...(options.jwtOnly ? {} : { expires_in: ttl }),
    });
  };

  const fetch: FetchLike = async (url, init) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = typeof init.body === "string" ? init.body : "";
    requests.push({ url, headers, body });
    if (options.redirect && url.includes("/deviceauth/")) {
      // A real redirect would be followed by fetch unless refused.
      if (init.redirect !== "error") return json(200, { followed: true });
      throw new TypeError("redirect refused");
    }
    if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
      return json(200, {
        device_auth_id: "deviceauth_abc",
        user_code: "ABCD-1234",
        interval: 1,
      });
    }
    if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
      polls += 1;
      const pending = options.pendingPolls ?? 0;
      if (polls <= pending) return json(403, {});
      if (polls <= pending + (options.rateLimitedPolls ?? 0))
        return json(429, {});
      return json(
        200,
        options.authorization ?? {
          authorization_code: "code_1",
          code_verifier: "ver_1",
        },
      );
    }
    if (url === "https://auth.openai.com/oauth/token") {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "refresh_token") {
        const presented = form.get("refresh_token") ?? "";
        if (spent.has(presented)) {
          reuseDetected = true;
          return json(400, { error: "invalid_grant" });
        }
        if (presented !== refresh) return json(400, { error: "invalid_grant" });
        spent.add(presented);
      }
      return issue();
    }
    const u = new URL(url);
    if (
      u.host === "chatgpt.com" &&
      u.pathname === "/backend-api/codex/models"
    ) {
      if (headers.authorization !== `Bearer ${access}`) return json(401, {});
      return json(200, { models: options.models ?? [{ slug: "gpt-6-codex" }] });
    }
    if (
      u.host === "chatgpt.com" &&
      u.pathname === "/backend-api/codex/responses"
    ) {
      if (headers.authorization !== `Bearer ${access}`) return json(401, {});
      if (options.codexReply) {
        const { contentType, body: text, requestId } = options.codexReply;
        // Bytes, not a string: a string body would get a text/plain type of its own.
        return new Response(new TextEncoder().encode(text), {
          status: 200,
          headers: {
            ...(contentType ? { "content-type": contentType } : {}),
            ...(requestId ? { "x-request-id": requestId } : {}),
          },
        });
      }
      // D-01: like the real backend, no SSE contract means no stream.
      if (
        headers["openai-beta"] !== "responses=experimental" ||
        !headers.session_id
      ) {
        return json(200, { detail: "not a streaming client" });
      }
      const events = [
        { type: "response.output_text.delta", delta: "OK" },
        {
          type: "response.completed",
          response: { usage: { input_tokens: 3, output_tokens: 1 } },
        },
      ];
      return new Response(
        events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
        {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
      );
    }
    return json(404, {});
  };

  return {
    fetch,
    requests,
    get access() {
      return access;
    },
    get refresh() {
      return refresh;
    },
    get reuseDetected() {
      return reuseDetected;
    },
    expireAccess() {
      access = `${access}-dead`;
    },
  };
}

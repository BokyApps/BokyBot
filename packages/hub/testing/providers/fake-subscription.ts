// H-17 test doubles: fake xAI and ChatGPT subscription servers behind FetchLike.
import { PRESETS } from "../../src/providers/subscription.ts";
import type { FetchLike } from "../../src/providers/types.ts";

export interface FakeSubscriptionRequest {
  url: string;
  method: string;
  authorization: string | undefined;
  form: URLSearchParams | undefined;
  body: unknown;
}
export interface FakeSubscriptionOptions {
  pendingPolls?: number;
  accessTtlS?: number;
  verificationUri?: string;
  forbidInference?: boolean;
  revoked?: boolean;
}
export interface FakeChatGptOptions {
  pendingPolls?: number;
  rateLimitedPolls?: number;
  authorization?: { authorization_code?: string; code_verifier?: string };
  redirect?: boolean;
  claims?: Record<string, unknown> | false;
  accessTtlS?: number;
  jwtOnly?: boolean;
  now?: () => number;
  models?: unknown[];
  codexReply?: { contentType?: string; body: string; requestId?: string };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const okSseResponse = () =>
  new Response(
    [
      { type: "response.output_text.delta", delta: "OK" },
      {
        type: "response.completed",
        response: { usage: { input_tokens: 3, output_tokens: 1 } },
      },
    ]
      .map((e) => `data: ${JSON.stringify(e)}\n\n`)
      .join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

const b64Part = (o: unknown) =>
  Buffer.from(JSON.stringify(o)).toString("base64url");

function createTokenState() {
  let n = 0;
  let access = "";
  let refresh = "";
  const spent = new Set<string>();
  let reuseDetected = false;
  return {
    get access() {
      return access;
    },
    get refresh() {
      return refresh;
    },
    get reuseDetected() {
      return reuseDetected;
    },
    next() {
      n += 1;
      return n;
    },
    set(a: string, r: string) {
      access = a;
      refresh = r;
    },
    consumeRefresh(presented: string): "ok" | "reused" | "invalid" {
      if (spent.has(presented)) {
        reuseDetected = true;
        return "reused";
      }
      if (presented !== refresh) return "invalid";
      spent.add(presented);
      return "ok";
    },
    expireAccess() {
      access = `${access}-dead`;
    },
  };
}

export function fakeSubscriptionServer(options: FakeSubscriptionOptions = {}) {
  const preset = PRESETS.xai;
  const requests: FakeSubscriptionRequest[] = [];
  let polls = 0;
  const tokens = createTokenState();
  const refreshesPresented: string[] = [];
  const issuedAccessTokens: string[] = [];
  const state = {
    pendingPolls: options.pendingPolls ?? 0,
    accessTtlS: options.accessTtlS ?? 3600,
    forbidInference: options.forbidInference ?? false,
    revoked: options.revoked ?? false,
  };

  const issue = () => {
    const n = tokens.next();
    const access = `xai-access-${n}-${"a".repeat(24)}`;
    const refresh = `xai-refresh-${n}-${"r".repeat(24)}`;
    tokens.set(access, refresh);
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
      if (record.form?.get("grant_type") === "refresh_token") {
        const presented = record.form.get("refresh_token") ?? "";
        refreshesPresented.push(presented);
        if (state.revoked || tokens.consumeRefresh(presented) !== "ok")
          return json(400, { error: "invalid_grant" });
        return issue();
      }
      polls += 1;
      return polls <= state.pendingPolls
        ? json(400, { error: "authorization_pending" })
        : issue();
    }
    const base = preset.inferenceBaseUrl;
    if (url === `${base}/models` || url === `${base}/responses`) {
      if (record.authorization !== `Bearer ${tokens.access}`)
        return json(401, {});
      if (state.forbidInference)
        return json(403, { error: { code: "forbidden" } });
      return url === `${base}/models`
        ? json(200, { data: [{ id: "grok-4" }, { id: "grok-4-mini" }] })
        : okSseResponse();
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
      return tokens.access;
    },
    get refresh() {
      return tokens.refresh;
    },
    get reuseDetected() {
      return tokens.reuseDetected;
    },
    expireAccess: () => tokens.expireAccess(),
  };
}

export type FakeSubscriptionServer = ReturnType<typeof fakeSubscriptionServer>;

export function fakeChatGptServer(options: FakeChatGptOptions = {}) {
  const requests: {
    url: string;
    headers: Record<string, string>;
    body: string;
  }[] = [];
  let polls = 0;
  const tokens = createTokenState();
  const now = () => Math.floor((options.now ?? Date.now)() / 1000);

  const issue = () => {
    const n = tokens.next();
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
    const jwt = claims
      ? `${b64Part({ alg: "none" })}.${b64Part(claims)}.sig`
      : undefined;
    const access = jwt ?? `opaque-access-${n}-xxxxxxxx`;
    const refresh = `rt-${n}-${"r".repeat(24)}`;
    tokens.set(access, refresh);
    return json(200, {
      access_token: access,
      ...(jwt && { id_token: jwt }),
      refresh_token: refresh,
      ...(!options.jwtOnly && { expires_in: ttl }),
    });
  };

  const fetch: FetchLike = async (url, init) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = typeof init.body === "string" ? init.body : "";
    requests.push({ url, headers, body });
    if (options.redirect && url.includes("/deviceauth/")) {
      if (init.redirect !== "error") return json(200, { followed: true });
      throw new TypeError("redirect refused");
    }
    if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode")
      return json(200, {
        device_auth_id: "deviceauth_abc",
        user_code: "ABCD-1234",
        interval: 1,
      });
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
      if (
        form.get("grant_type") === "refresh_token" &&
        tokens.consumeRefresh(form.get("refresh_token") ?? "") !== "ok"
      )
        return json(400, { error: "invalid_grant" });
      return issue();
    }
    const u = new URL(url);
    if (
      u.host === "chatgpt.com" &&
      (u.pathname === "/backend-api/codex/models" ||
        u.pathname === "/backend-api/codex/responses")
    ) {
      if (headers.authorization !== `Bearer ${tokens.access}`)
        return json(401, {});
      if (u.pathname === "/backend-api/codex/models")
        return json(200, {
          models: options.models ?? [{ slug: "gpt-6-codex" }],
        });
      if (options.codexReply) {
        const { contentType, body: text, requestId } = options.codexReply;
        return new Response(new TextEncoder().encode(text), {
          status: 200,
          headers: {
            ...(contentType && { "content-type": contentType }),
            ...(requestId && { "x-request-id": requestId }),
          },
        });
      }
      if (
        headers["openai-beta"] !== "responses=experimental" ||
        !headers.session_id
      )
        return json(200, { detail: "not a streaming client" });
      return okSseResponse();
    }
    return json(404, {});
  };

  return {
    fetch,
    requests,
    get access() {
      return tokens.access;
    },
    get refresh() {
      return tokens.refresh;
    },
    get reuseDetected() {
      return tokens.reuseDetected;
    },
    expireAccess: () => tokens.expireAccess(),
  };
}

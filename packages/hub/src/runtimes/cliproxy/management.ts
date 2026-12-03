/**
 * OB-25: the Hub's client for the proxy's v8 management API (loopback only, bearer
 * management key). Shapes were checked against the running v8.0.55 binary on 2026-11-05.
 *
 * Fail closed and never leak (AGENTS.md §4): a response that doesn't match is a
 * `CliProxyManagementError` naming the endpoint, never echoing the body; the key is never
 * part of an error. Only the non-secret fields of a credential are kept: the proxy's list
 * also carries token claims and quota details that have no business leaving this module.
 */
import { z } from "zod";

export type CliProxyProvider = "claude" | "codex" | "xai";

export interface CliProxyCredential {
  /** The credential file's name: the id used to disable or remove it. */
  name: string;
  provider: string;
  email: string | null;
  disabled: boolean;
  /** The proxy's own status word (`active`, `error`, …) when it reports one. */
  status: string | null;
  /** A short, sanitised reason the account can't serve right now. */
  statusMessage: string | null;
  unavailable: boolean;
  /** OB-28: the proxy's handle for this credential, used to ask its usage. */
  authIndex: string | null;
  /** OB-28: a Codex account's ChatGPT account id (a claim, not a token). */
  accountId: string | null;
}

/** OB-28: the usage pages the proxy may call with a credential's token; nothing else. */
export type CliProxyQuotaKind = "claude" | "codex";

export type CliProxyLogin =
  | { flow: "redirect"; state: string; url: string }
  | { flow: "device"; state: string; url: string; userCode: string };

export type CliProxyLoginStatus =
  | { status: "wait" }
  | { status: "ok" }
  | { status: "error"; reason: string };

export class CliProxyManagementError extends Error {}

const Str = z.string().max(4096);
const Credential = z.object({
  name: Str,
  provider: Str.optional(),
  type: Str.optional(),
  email: Str.optional(),
  disabled: z.boolean().optional(),
  status: Str.optional(),
  status_message: Str.optional(),
  unavailable: z.boolean().optional(),
  auth_index: z.union([Str, z.number()]).optional(),
  // Only the account id claim is read; the proxy lists claims, never the raw token.
  id_token: z
    .object({ chatgpt_account_id: Str.optional() })
    .passthrough()
    .optional(),
});
const Credentials = z.object({ files: z.array(Credential).max(1000) });
const Login = z.object({
  status: z.literal("ok"),
  state: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
  url: z.string().url().max(4096),
  flow: Str.optional(),
  user_code: Str.optional(),
});
const LoginStatus = z.object({
  status: z.enum(["wait", "ok", "error"]),
  error: Str.optional(),
});

const ApiCall = z.object({
  status_code: z.number().int(),
  body: z.string().max(256 * 1024),
});
const AUTH_INDEX = /^[A-Za-z0-9_.:-]{1,128}$/;
const ACCOUNT_ID = /^[A-Za-z0-9-]{1,128}$/;

/**
 * OB-28: the fixed usage requests. The proxy substitutes `$TOKEN$` with the credential's
 * own access token, so the Hub never holds it; these URLs are the only ones it may name.
 */
const QUOTA: Record<
  CliProxyQuotaKind,
  { url: string; header: Record<string, string> }
> = {
  claude: {
    url: "https://api.anthropic.com/api/oauth/usage",
    header: {
      Authorization: "Bearer $TOKEN$",
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": "claude-cli/2.1.280 (external, cli)",
    },
  },
  codex: {
    url: "https://chatgpt.com/backend-api/wham/usage",
    header: {
      Authorization: "Bearer $TOKEN$",
      "User-Agent": "codex_cli_rs/0.166.0",
    },
  },
};

/** OAuth consent pages the proxy may send the owner to; anything else is refused. */
const LOGIN_HOSTS = new Set(["claude.ai", "auth.openai.com", "accounts.x.ai"]);

export interface CliProxyManagement {
  credentials(): Promise<CliProxyCredential[]>;
  startLogin(provider: CliProxyProvider): Promise<CliProxyLogin>;
  /** The address the browser landed on after consent, pasted back by the owner. */
  submitRedirect(state: string, redirectUrl: string): Promise<void>;
  loginStatus(state: string): Promise<CliProxyLoginStatus>;
  cancelLogin(state: string): Promise<void>;
  setDisabled(name: string, disabled: boolean): Promise<void>;
  /** Adds or replaces one credential file (OB-26: an account moved in from its CLI). */
  upload(name: string, json: string): Promise<void>;
  /**
   * OB-69d: sets the credential's model prefix (the `prefix` field), which is what pins a
   * request to one account: only a model named `<prefix>/<model>` reaches it. The proxy
   * keeps every other field as it is, including the tokens it may have refreshed.
   */
  setPrefix(name: string, prefix: string): Promise<void>;
  remove(name: string): Promise<void>;
  /**
   * OB-28: the provider's own usage report for one credential, as parsed JSON. The proxy
   * makes the call with the credential's token; only `QUOTA`'s fixed requests are sent.
   */
  quota(
    authIndex: string,
    kind: CliProxyQuotaKind,
    accountId?: string | null,
  ): Promise<unknown>;
}

export function cliProxyManagement(options: {
  baseUrl: string;
  managementKey: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}): CliProxyManagement {
  const base = new URL("/v8/management/", options.baseUrl);
  if (base.hostname !== "127.0.0.1" && base.hostname !== "[::1]")
    throw new CliProxyManagementError(
      "management is reachable on loopback only",
    );
  const call = async (
    path: string,
    init: { method?: string; body?: unknown; raw?: string } = {},
  ): Promise<unknown> => {
    const what = `${init.method ?? "GET"} ${path.split("?")[0]}`;
    let res: Response;
    try {
      res = await (options.fetch ?? fetch)(new URL(path, base).href, {
        method: init.method ?? "GET",
        headers: {
          authorization: `Bearer ${options.managementKey}`,
          ...(init.body === undefined && init.raw === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        ...(init.raw !== undefined
          ? { body: init.raw }
          : init.body === undefined
            ? {}
            : { body: JSON.stringify(init.body) }),
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      });
    } catch {
      throw new CliProxyManagementError(`${what}: the proxy did not answer`);
    }
    if (!res.ok)
      throw new CliProxyManagementError(`${what}: refused (${res.status})`);
    try {
      return await res.json();
    } catch {
      throw new CliProxyManagementError(`${what}: not JSON`);
    }
  };
  const parse = <T>(schema: z.ZodType<T>, value: unknown, what: string): T => {
    const out = schema.safeParse(value);
    if (!out.success)
      throw new CliProxyManagementError(`${what}: unexpected response`);
    return out.data;
  };
  const stateParam = (state: string) => {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(state))
      throw new CliProxyManagementError("state is malformed");
    return encodeURIComponent(state);
  };
  const nameParam = (name: string) => {
    // A credential file name, never a path.
    if (!/^[A-Za-z0-9@._+-]{1,255}\.json$/.test(name) || name.startsWith("."))
      throw new CliProxyManagementError("credential name is malformed");
    return name;
  };
  return {
    async credentials() {
      const out = parse(Credentials, await call("credentials"), "credentials");
      return out.files.map((f) => ({
        name: f.name,
        provider: f.provider ?? f.type ?? "unknown",
        email: f.email ?? null,
        disabled: f.disabled ?? false,
        status: f.status ?? null,
        statusMessage: f.status_message ? f.status_message.slice(0, 200) : null,
        unavailable: f.unavailable ?? false,
        authIndex:
          f.auth_index !== undefined && AUTH_INDEX.test(String(f.auth_index))
            ? String(f.auth_index)
            : null,
        accountId:
          f.id_token?.chatgpt_account_id &&
          ACCOUNT_ID.test(f.id_token.chatgpt_account_id)
            ? f.id_token.chatgpt_account_id
            : null,
      }));
    },
    async startLogin(provider) {
      const out = parse(
        Login,
        await call(`oauth/auth-url?provider=${provider}`),
        "oauth/auth-url",
      );
      const url = new URL(out.url);
      if (url.protocol !== "https:" || !LOGIN_HOSTS.has(url.hostname))
        throw new CliProxyManagementError(
          "oauth/auth-url: sign-in page is not a known provider",
        );
      if (out.flow === "device") {
        if (!out.user_code || !/^[A-Z0-9-]{4,32}$/.test(out.user_code))
          throw new CliProxyManagementError(
            "oauth/auth-url: unexpected response",
          );
        return {
          flow: "device",
          state: out.state,
          url: url.href,
          userCode: out.user_code,
        };
      }
      return { flow: "redirect", state: out.state, url: url.href };
    },
    async submitRedirect(state, redirectUrl) {
      let landed: URL;
      try {
        landed = new URL(redirectUrl);
      } catch {
        throw new CliProxyManagementError("the pasted address is not a URL");
      }
      // The consent page sends the browser to the proxy's own localhost callback.
      if (
        landed.protocol !== "http:" ||
        (landed.hostname !== "localhost" && landed.hostname !== "127.0.0.1") ||
        landed.searchParams.get("state") !== state
      )
        throw new CliProxyManagementError(
          "the pasted address is not this sign-in's callback",
        );
      await call("oauth/callback", {
        method: "POST",
        body: { state, redirect_url: landed.href },
      });
    },
    async loginStatus(state) {
      const out = parse(
        LoginStatus,
        await call(`oauth/status?state=${stateParam(state)}`),
        "oauth/status",
      );
      if (out.status === "error")
        // The proxy's message names the step that failed, not a token; keep it short.
        return {
          status: "error",
          reason: (out.error ?? "sign-in failed").slice(0, 200),
        };
      return { status: out.status };
    },
    async cancelLogin(state) {
      await call(`oauth/session?state=${stateParam(state)}`, {
        method: "DELETE",
      });
    },
    async setDisabled(name, disabled) {
      await call("credentials/status", {
        method: "PATCH",
        body: { name: nameParam(name), disabled },
      });
    },
    async upload(name, json) {
      await call(`credentials?name=${encodeURIComponent(nameParam(name))}`, {
        method: "POST",
        raw: json,
      });
    },
    async setPrefix(name, prefix) {
      // The mode name is the proxy's own (`prefix`), checked like a model segment.
      if (!/^[a-z0-9][a-z0-9-]{3,31}$/.test(prefix))
        throw new CliProxyManagementError("credential prefix is malformed");
      await call("credentials/fields", {
        method: "PATCH",
        body: { name: nameParam(name), prefix },
      });
    },
    async remove(name) {
      await call(`credentials?name=${encodeURIComponent(nameParam(name))}`, {
        method: "DELETE",
      });
    },
    async quota(authIndex, kind, accountId) {
      if (!AUTH_INDEX.test(authIndex))
        throw new CliProxyManagementError("auth index is malformed");
      const { url, header } = QUOTA[kind];
      const out = parse(
        ApiCall,
        await call("requests/api-call", {
          method: "POST",
          body: {
            auth_index: authIndex,
            method: "GET",
            url,
            header: {
              ...header,
              ...(kind === "codex" && accountId && ACCOUNT_ID.test(accountId)
                ? { "Chatgpt-Account-Id": accountId }
                : {}),
            },
          },
        }),
        "requests/api-call",
      );
      if (out.status_code < 200 || out.status_code >= 300)
        throw new CliProxyManagementError(
          `requests/api-call: ${kind} usage refused (${out.status_code})`,
        );
      try {
        return JSON.parse(out.body) as unknown;
      } catch {
        throw new CliProxyManagementError(
          `requests/api-call: ${kind} usage is not JSON`,
        );
      }
    },
  };
}

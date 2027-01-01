/**
 * CN-01b: MCP OAuth 2.1 + PKCE (RFC 9728, RFC 8414, RFC 7591, RFC 8707).
 * Pinned HTTPS egress, no redirects, capped responses, strict issuer/origin validation.
 */
import { createHash, randomBytes as cryptoRandomBytes } from "node:crypto";
import { z } from "zod";
import { type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup } from "../providers/hosts.ts";
import {
  bareHost,
  cancelBody,
  httpsUrlStrict,
  isRecord,
  pinnedSend,
  readStreamText,
  resolveChecked,
  withTimeout,
} from "./shared.ts";

export const MAX_OAUTH_BODY = 64 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_URL = 2048;
const MAX_TOKEN = 16 * 1024;
const TOKEN = /^[A-Za-z0-9\-._~+/=]+$/;
const SCOPE = /^[A-Za-z0-9._:/-]{1,160}$/;
const CLIENT_ID = /^[A-Za-z0-9._~+/=-]{1,256}$/;
const DEFAULT_ACCESS_TTL_S = 60 * 60;
const MAX_ACCESS_TTL_S = 30 * 24 * 60 * 60;
const MAX_SCOPES = 50;

/**
 * Explicit cross-origin allowlist for well-known OIDC issuers whose discovery
 * document hosts its token endpoint on a separate first-party origin.
 */
const TRUSTED_ISSUER_ORIGINS: Readonly<Record<string, ReadonlySet<string>>> = {
  "https://accounts.google.com": new Set(["https://oauth2.googleapis.com"]),
};

export type McpConfidentialAuthMethod =
  | "client_secret_post"
  | "client_secret_basic";
export type McpTokenAuthMethod = "none" | McpConfidentialAuthMethod;

export type McpAuthFailure =
  | "no_metadata"
  | "bad_metadata"
  | "no_registration"
  | "no_s256"
  | "no_public_client"
  | "unreachable"
  | "private"
  | "redirect"
  | "too_large"
  | "timeout"
  | "http"
  | "invalid_client"
  | "invalid_grant"
  | "token_failed";

const MESSAGES: Record<McpAuthFailure, string> = {
  no_metadata: "That server doesn't say how to sign in.",
  bad_metadata: "That server's sign-in details couldn't be used.",
  no_registration:
    "That server doesn't let BokyBot register itself. Ask it for a client id.",
  no_s256:
    "That server doesn't support the secure sign-in method BokyBot needs (PKCE S256).",
  no_public_client:
    "That server requires a confidential OAuth client ID and client secret.",
  unreachable: "The sign-in server couldn't be reached.",
  private: "The sign-in server is on a private or reserved network.",
  redirect: "The sign-in server redirected; the Hub doesn't follow redirects.",
  too_large: "The sign-in server's answer was too large.",
  timeout: "The sign-in server didn't answer in time.",
  http: "The sign-in server answered with an error.",
  invalid_client: "The sign-in server doesn't accept this Hub's client id.",
  invalid_grant: "The sign-in is no longer valid; sign in again.",
  token_failed: "The sign-in server didn't hand out a token.",
};

export class McpAuthError extends Error {
  constructor(readonly kind: McpAuthFailure) {
    super(MESSAGES[kind]);
    this.name = "McpAuthError";
  }
}

export interface McpAuthOptions {
  fetch?: PinnedFetch;
  lookup?: Lookup;
  timeoutMs?: number;
  now?: () => number;
}

export interface McpAuthDiscovery {
  resource: string;
  resourceMetadataUrl: string;
  authorizationServer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopes: string[];
  supportsPublicClient: boolean;
  confidentialAuthMethods: McpConfidentialAuthMethod[];
}

export interface McpOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

const ProtectedResource = z.object({
  resource: z.string().max(MAX_URL).optional(),
  authorization_servers: z.array(z.string().max(MAX_URL)).min(1).max(4),
  scopes_supported: z.array(z.string().max(160)).max(100).optional(),
  bearer_methods_supported: z.array(z.string().max(32)).max(8).optional(),
});
const AuthServerMetadata = z.object({
  issuer: z.string().max(MAX_URL),
  authorization_endpoint: z.string().max(MAX_URL),
  token_endpoint: z.string().max(MAX_URL),
  registration_endpoint: z.string().max(MAX_URL).optional(),
  scopes_supported: z.array(z.string().max(160)).max(100).optional(),
  response_types_supported: z.array(z.string().max(64)).max(32).optional(),
  grant_types_supported: z.array(z.string().max(128)).max(32).optional(),
  code_challenge_methods_supported: z
    .array(z.string().max(32))
    .max(16)
    .optional(),
  token_endpoint_auth_methods_supported: z
    .array(z.string().max(64))
    .max(32)
    .optional(),
});
const TokenAnswer = z.object({
  access_token: z.string().min(1).max(MAX_TOKEN),
  token_type: z.string().max(64).optional(),
  expires_in: z.number().int().min(1).max(MAX_ACCESS_TTL_S).optional(),
  refresh_token: z.string().min(1).max(MAX_TOKEN).optional(),
  scope: z.string().max(2048).optional(),
});
const RegistrationAnswer = z.object({
  client_id: z.string().min(1).max(256),
  token_endpoint_auth_method: z.string().max(64).optional(),
});

const STREAM_ERRORS = {
  timeout: () => new McpAuthError("timeout"),
  tooLarge: () => new McpAuthError("too_large"),
  unreachable: () => new McpAuthError("unreachable"),
};

const identifier = (value: string) => value.replace(/\/+$/, "");

export function newPkce(
  random: (n: number) => Uint8Array = cryptoRandomBytes,
): { state: string; verifier: string; challenge: string } {
  const state = Buffer.from(random(32)).toString("base64url");
  const verifier = Buffer.from(random(32)).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { state, verifier, challenge };
}

export function stateHash(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

export function authorizationUrl(input: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  resource: string;
  scopes: readonly string[];
  offlineAccess?: boolean;
}): string {
  const endpoint = httpsUrlStrict(input.authorizationEndpoint, {
    allowQuery: true,
    allowHash: true,
  });
  if (endpoint === null) throw new McpAuthError("bad_metadata");
  const url = new URL(endpoint.href);
  const params = url.searchParams;
  params.set("response_type", "code");
  params.set("client_id", input.clientId);
  params.set("redirect_uri", input.redirectUri);
  params.set("state", input.state);
  params.set("code_challenge", input.challenge);
  params.set("code_challenge_method", "S256");
  params.set("resource", input.resource);
  if (input.scopes.length > 0) params.set("scope", input.scopes.join(" "));
  if (input.offlineAccess === true) {
    params.set("access_type", "offline");
    params.set("prompt", "consent");
  }
  return url.href;
}

export interface McpAuthClient {
  discover(request: {
    mcpUrl: string;
    resourceMetadata: string | null;
  }): Promise<McpAuthDiscovery>;
  register(request: {
    registrationEndpoint: string;
    redirectUri: string;
  }): Promise<string>;
  exchangeCode(request: {
    tokenEndpoint: string;
    clientId: string;
    clientSecret?: string;
    tokenAuthMethod?: McpTokenAuthMethod;
    code: string;
    verifier: string;
    redirectUri: string;
    resource: string;
  }): Promise<McpOAuthTokens>;
  refresh(request: {
    tokenEndpoint: string;
    clientId: string;
    clientSecret?: string;
    tokenAuthMethod?: McpTokenAuthMethod;
    refreshToken: string;
    resource: string;
  }): Promise<McpOAuthTokens>;
}

function cleanScopes(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!SCOPE.test(value) || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= MAX_SCOPES) break;
  }
  return out;
}

function endpointOf(value: string, issuer: string): string {
  const url = httpsUrlStrict(value);
  if (url === null) throw new McpAuthError("bad_metadata");
  const allowed = TRUSTED_ISSUER_ORIGINS[identifier(issuer)];
  if (url.origin !== new URL(issuer).origin && !allowed?.has(url.origin)) {
    throw new McpAuthError("bad_metadata");
  }
  return url.href;
}

export function createMcpAuthClient(
  options: McpAuthOptions = {},
): McpAuthClient {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const now = options.now ?? Date.now;

  async function sendJson(
    url: string,
    init: {
      method: "GET" | "POST";
      body?: string;
      contentType?: string;
      authorization?: string;
    },
  ): Promise<{ status: number; json: unknown }> {
    const target = httpsUrlStrict(url, { allowQuery: true, allowHash: true });
    if (target === null) throw new McpAuthError("bad_metadata");
    const resolved = await resolveChecked(bareHost(target.hostname), lookup);
    if (resolved.status !== "ok") throw new McpAuthError(resolved.status);

    return withTimeout(timeoutMs, async (signal) => {
      let response: Response;
      try {
        response = await pinnedSend(
          target.href,
          {
            method: init.method,
            headers: {
              accept: "application/json",
              "user-agent": "BokyBot/0.1 (mcp-oauth)",
              ...(init.contentType !== undefined
                ? { "content-type": init.contentType }
                : {}),
              ...(init.authorization !== undefined
                ? { authorization: init.authorization }
                : {}),
            },
            ...(init.body !== undefined ? { body: init.body } : {}),
            signal,
          },
          resolved.addresses,
          fetchFn,
        );
      } catch {
        throw new McpAuthError(signal.aborted ? "timeout" : "unreachable");
      }
      if (response.status >= 300 && response.status < 400) {
        cancelBody(response);
        throw new McpAuthError("redirect");
      }
      const text = await readStreamText(
        response,
        MAX_OAUTH_BODY,
        signal,
        STREAM_ERRORS,
      );
      const ok = response.status >= 200 && response.status < 300;
      try {
        return {
          status: response.status,
          json: text === "" ? {} : JSON.parse(text),
        };
      } catch {
        if (!ok) return { status: response.status, json: {} };
        throw new McpAuthError("bad_metadata");
      }
    });
  }

  async function fetchDocument(url: string): Promise<unknown | null> {
    const answer = await sendJson(url, { method: "GET" });
    if (answer.status === 404) return null;
    if (answer.status < 200 || answer.status >= 300) {
      throw new McpAuthError("http");
    }
    return answer.json;
  }

  async function discover(input: {
    mcpUrl: string;
    resourceMetadata: string | null;
  }): Promise<McpAuthDiscovery> {
    const mcp = httpsUrlStrict(input.mcpUrl, {
      allowQuery: true,
      allowHash: true,
    });
    if (mcp === null) throw new McpAuthError("bad_metadata");
    const resource = identifier(`${mcp.origin}${mcp.pathname}`);
    const path = mcp.pathname.replace(/\/+$/, "");
    if (
      input.resourceMetadata !== null &&
      httpsUrlStrict(input.resourceMetadata, { allowHash: true }) === null
    ) {
      throw new McpAuthError("bad_metadata");
    }
    const candidates = [
      ...(input.resourceMetadata !== null ? [input.resourceMetadata] : []),
      `${mcp.origin}/.well-known/oauth-protected-resource${path}`,
      `${mcp.origin}/.well-known/oauth-protected-resource`,
    ];
    let resourceDocument: unknown | null = null;
    let resourceMetadataUrl: string | null = null;
    for (const candidate of candidates) {
      const url = httpsUrlStrict(candidate, {
        allowQuery: true,
        allowHash: true,
      });
      if (url === null) throw new McpAuthError("bad_metadata");
      const found = await fetchDocument(url.href);
      if (found === null) continue;
      resourceDocument = found;
      resourceMetadataUrl = url.href;
      break;
    }
    if (resourceDocument === null || resourceMetadataUrl === null) {
      throw new McpAuthError("no_metadata");
    }
    const prm = ProtectedResource.safeParse(resourceDocument);
    if (!prm.success) throw new McpAuthError("bad_metadata");
    if (
      prm.data.resource !== undefined &&
      identifier(prm.data.resource) !== resource
    ) {
      throw new McpAuthError("bad_metadata");
    }
    const serverUrl = prm.data.authorization_servers[0]
      ? httpsUrlStrict(prm.data.authorization_servers[0])
      : null;
    if (serverUrl === null) throw new McpAuthError("bad_metadata");

    const issuer = identifier(`${serverUrl.origin}${serverUrl.pathname}`);
    const asPath = serverUrl.pathname.replace(/\/+$/, "");
    let metadata: z.infer<typeof AuthServerMetadata> | null = null;
    for (const url of [
      `${serverUrl.origin}/.well-known/oauth-authorization-server${asPath}`,
      `${serverUrl.origin}/.well-known/openid-configuration${asPath}`,
    ]) {
      const found = await fetchDocument(url);
      if (found === null) continue;
      const parsed = AuthServerMetadata.safeParse(found);
      if (!parsed.success) throw new McpAuthError("bad_metadata");
      metadata = parsed.data;
      break;
    }
    if (metadata === null) throw new McpAuthError("no_metadata");
    // RFC 8414 §3.3: issuer must match requested URL.
    if (identifier(metadata.issuer) !== issuer) {
      throw new McpAuthError("bad_metadata");
    }
    const authorizationEndpoint = endpointOf(
      metadata.authorization_endpoint,
      issuer,
    );
    const tokenEndpoint = endpointOf(metadata.token_endpoint, issuer);
    const registrationEndpoint =
      metadata.registration_endpoint === undefined
        ? undefined
        : endpointOf(metadata.registration_endpoint, issuer);
    if (
      (metadata.response_types_supported !== undefined &&
        !metadata.response_types_supported.includes("code")) ||
      (metadata.grant_types_supported !== undefined &&
        !metadata.grant_types_supported.includes("authorization_code"))
    ) {
      throw new McpAuthError("bad_metadata");
    }
    if (metadata.code_challenge_methods_supported?.includes("S256") !== true) {
      throw new McpAuthError("no_s256");
    }
    const methods = metadata.token_endpoint_auth_methods_supported;
    const supportsPublicClient =
      methods === undefined ? true : methods.includes("none");
    const confidentialAuthMethods: McpConfidentialAuthMethod[] =
      methods === undefined
        ? ["client_secret_post", "client_secret_basic"]
        : (["client_secret_post", "client_secret_basic"] as const).filter((m) =>
            methods.includes(m),
          );
    if (!supportsPublicClient && confidentialAuthMethods.length === 0) {
      throw new McpAuthError("no_public_client");
    }
    return {
      resource,
      resourceMetadataUrl,
      authorizationServer: issuer,
      authorizationEndpoint,
      tokenEndpoint,
      ...(registrationEndpoint !== undefined ? { registrationEndpoint } : {}),
      scopes: cleanScopes(
        prm.data.scopes_supported ?? metadata.scopes_supported ?? [],
      ),
      supportsPublicClient,
      confidentialAuthMethods,
    };
  }

  async function register(input: {
    registrationEndpoint: string;
    redirectUri: string;
  }): Promise<string> {
    const answer = await sendJson(input.registrationEndpoint, {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({
        client_name: "BokyBot",
        redirect_uris: [input.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (answer.status < 200 || answer.status >= 300) {
      throw new McpAuthError("no_registration");
    }
    const parsed = RegistrationAnswer.safeParse(answer.json);
    if (!parsed.success) throw new McpAuthError("bad_metadata");
    if (
      parsed.data.token_endpoint_auth_method !== undefined &&
      parsed.data.token_endpoint_auth_method !== "none"
    ) {
      throw new McpAuthError("no_public_client");
    }
    if (!CLIENT_ID.test(parsed.data.client_id)) {
      throw new McpAuthError("bad_metadata");
    }
    return parsed.data.client_id;
  }

  async function token(input: {
    tokenEndpoint: string;
    clientId: string;
    clientSecret?: string;
    tokenAuthMethod?: McpTokenAuthMethod;
    grant: Record<string, string>;
  }): Promise<McpOAuthTokens> {
    const useBasic =
      input.clientSecret !== undefined &&
      input.tokenAuthMethod === "client_secret_basic";
    const form: Record<string, string> = useBasic
      ? { ...input.grant }
      : {
          client_id: input.clientId,
          ...(input.clientSecret !== undefined
            ? { client_secret: input.clientSecret }
            : {}),
          ...input.grant,
        };
    const authorization = useBasic
      ? `Basic ${Buffer.from(`${encodeURIComponent(input.clientId)}:${encodeURIComponent(input.clientSecret as string)}`).toString("base64")}`
      : undefined;
    const answer = await sendJson(input.tokenEndpoint, {
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body: new URLSearchParams(form).toString(),
      ...(authorization !== undefined ? { authorization } : {}),
    });
    if (answer.status < 200 || answer.status >= 300) {
      const error = isRecord(answer.json) ? answer.json.error : undefined;
      if (error === "invalid_client" || error === "unauthorized_client") {
        throw new McpAuthError("invalid_client");
      }
      if (error === "invalid_grant" || error === "invalid_scope") {
        throw new McpAuthError("invalid_grant");
      }
      throw new McpAuthError("token_failed");
    }
    const parsed = TokenAnswer.safeParse(answer.json);
    if (!parsed.success) throw new McpAuthError("bad_metadata");
    const { access_token: accessToken, refresh_token: refreshToken } =
      parsed.data;
    if (
      !TOKEN.test(accessToken) ||
      (refreshToken !== undefined && !TOKEN.test(refreshToken)) ||
      (parsed.data.token_type !== undefined &&
        parsed.data.token_type.toLowerCase() !== "bearer")
    ) {
      throw new McpAuthError("bad_metadata");
    }
    return {
      accessToken,
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      expiresAt:
        now() + (parsed.data.expires_in ?? DEFAULT_ACCESS_TTL_S) * 1000,
    };
  }

  return {
    discover,
    register,
    exchangeCode: (input) =>
      token({
        tokenEndpoint: input.tokenEndpoint,
        clientId: input.clientId,
        ...(input.clientSecret !== undefined
          ? { clientSecret: input.clientSecret }
          : {}),
        ...(input.tokenAuthMethod !== undefined
          ? { tokenAuthMethod: input.tokenAuthMethod }
          : {}),
        grant: {
          grant_type: "authorization_code",
          code: input.code,
          redirect_uri: input.redirectUri,
          code_verifier: input.verifier,
          resource: input.resource,
        },
      }),
    refresh: (input) =>
      token({
        tokenEndpoint: input.tokenEndpoint,
        clientId: input.clientId,
        ...(input.clientSecret !== undefined
          ? { clientSecret: input.clientSecret }
          : {}),
        ...(input.tokenAuthMethod !== undefined
          ? { tokenAuthMethod: input.tokenAuthMethod }
          : {}),
        grant: {
          grant_type: "refresh_token",
          refresh_token: input.refreshToken,
          resource: input.resource,
        },
      }),
  };
}

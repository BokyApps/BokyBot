/**
 * CN-01b: signing in to a remote MCP server — the OAuth half of CN-01, which CN-01a left
 * out (it speaks the token flow only). This is the MCP authorization spec (2025-06-18 /
 * 2025-11-25), not a provider preset:
 *
 * 1. Discovery. The MCP endpoint answers 401 with `WWW-Authenticate: Bearer
 *    resource_metadata="…"` (RFC 9728); without that header the spec's well-known path on
 *    the server's own origin is tried. The protected-resource document names the
 *    authorization server, whose RFC 8414 metadata (`/.well-known/oauth-authorization-server`,
 *    fallback OIDC) has the authorize, token and registration endpoints.
 * 2. Registration (RFC 7591). BokyBot registers as a public client (`token_endpoint_auth_method:
 *    "none"`) with `<hub>/oauth/callback` as its one redirect; PKCE S256 is the only proof.
 * 3. Authorization (RFC 8707). The browser opens the authorize URL with a random state, the
 *    PKCE challenge and `resource` = the MCP endpoint; the code comes back to the Hub.
 * 4. Tokens. The code is exchanged with the verifier, and the refresh token rotates
 *    single-use in the vault.
 *
 * Everything here is the far end's word, and every one of those is checked:
 *
 * - Only https, only public addresses, through the same pinned egress the MCP client uses
 *   (`net/egress.ts`): the socket goes to the addresses that were checked, and a redirect
 *   is an error, never followed — a metadata document must not move a token to another host.
 * - The protected-resource document must name this MCP endpoint as its `resource`, and the
 *   authorization server it names keeps its endpoints on its own origin. So the one host a
 *   sign-in may reach beyond the MCP server is the one that server's metadata named.
 * - Answers are read capped and parsed strictly; nothing from a body reaches an error
 *   message except RFC 6749's own error code, mapped to a fixed sentence here.
 */
import { createHash, randomBytes as cryptoRandomBytes } from "node:crypto";
import { z } from "zod";
import type { PinnedFetch, PinnedInit } from "../net/egress.ts";
import { egressPolicy, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";

/** The most of one metadata or token answer the Hub reads. */
export const MAX_OAUTH_BODY = 64 * 1024;
/** One metadata or token request's budget. */
const TIMEOUT_MS = 10_000;
const MAX_URL = 2048;
const MAX_TOKEN = 16 * 1024;
/** A bearer or refresh token is one opaque word (RFC 6750 §2.1's b64token, generously). */
const TOKEN = /^[A-Za-z0-9\-._~+/=]+$/;
/** A scope name is an RFC 6749 `scope-token` (including URL scopes like Google OAuth). */
const SCOPE = /^[A-Za-z0-9._:/-]{1,160}$/;
const CLIENT_ID = /^[A-Za-z0-9._~+/=-]{1,256}$/;
/** Without `expires_in` an access token is assumed to last an hour and is refreshed early. */
const DEFAULT_ACCESS_TTL_S = 60 * 60;
const MAX_ACCESS_TTL_S = 30 * 24 * 60 * 60;
const MAX_SCOPES = 50;

/**
 * Explicit cross-origin endpoint allowlist for well-known OIDC issuers whose discovery
 * document legitimately hosts its token endpoint on a separate first-party origin
 * (e.g. Google OIDC `accounts.google.com` -> `oauth2.googleapis.com`). Every other issuer
 * stays strictly same-origin.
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

/** A sign-in failure as one fixed sentence. The kind, never a body, is the detail. */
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

/** What discovery learned, all of it from documents the server itself named. */
export interface McpAuthDiscovery {
  /** The protected resource's identifier: the MCP endpoint, as RFC 9728 checks it. */
  resource: string;
  /** Where the protected-resource document was read from. */
  resourceMetadataUrl: string;
  /** The authorization server (its issuer), normalized without a trailing slash. */
  authorizationServer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  /** The scopes to ask for, already cleaned; empty means "the server's default". */
  scopes: string[];
  /** True when the server allows public PKCE clients (`token_endpoint_auth_method: "none"`). */
  supportsPublicClient: boolean;
  /** Confidential client auth methods the server accepts (`client_secret_post` / `client_secret_basic`). */
  confidentialAuthMethods: McpConfidentialAuthMethod[];
}

export interface McpOAuthTokens {
  accessToken: string;
  /** Absent when the server issued none: the sign-in then ends when the access token does. */
  refreshToken?: string;
  /** Epoch ms. */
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
  response_types_supported: z.array(z.string().max(32)).max(16).optional(),
  grant_types_supported: z.array(z.string().max(32)).max(16).optional(),
  code_challenge_methods_supported: z
    .array(z.string().max(32))
    .max(16)
    .optional(),
  token_endpoint_auth_methods_supported: z
    .array(z.string().max(32))
    .max(16)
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

/** The URL a `WWW-Authenticate` header names for its resource metadata, or null. */
function httpsUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  return url;
}

/** An issuer or resource identifier, for comparing two spellings of the same thing. */
function identifier(value: string): string {
  return value.replace(/\/+$/, "");
}

/** A new state and PKCE pair; the verifier is 43 base64url characters (RFC 7636 §4.1). */
export function newPkce(
  random: (n: number) => Uint8Array = cryptoRandomBytes,
): { state: string; verifier: string; challenge: string } {
  const state = Buffer.from(random(32)).toString("base64url");
  const verifier = Buffer.from(random(32)).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { state, verifier, challenge };
}

/** The column that looks a state up: the state itself is never stored. */
export function stateHash(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

/** The URL the browser opens. Only https, and the challenge is sent, never the verifier. */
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
  const endpoint = httpsUrl(input.authorizationEndpoint);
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
  /** Discovery from a 401's metadata URL (or the spec's well-known fallbacks). */
  discover(request: {
    mcpUrl: string;
    resourceMetadata: string | null;
  }): Promise<McpAuthDiscovery>;
  /** RFC 7591: registers BokyBot and returns the public client id. */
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

export function createMcpAuthClient(
  options: McpAuthOptions = {},
): McpAuthClient {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const now = options.now ?? Date.now;

  /**
   * One https GET or form/JSON POST through the pinned egress, read capped and parsed as
   * JSON. A redirect is refused, so a document can't move the token to another host. A
   * non-2xx is left to the caller: a token endpoint's error body carries RFC 6749's code.
   */
  async function sendJson(
    url: string,
    init: {
      method: "GET" | "POST";
      body?: string;
      contentType?: string;
      authorization?: string;
    },
  ): Promise<{ status: number; json: unknown }> {
    const target = httpsUrl(url);
    if (target === null) throw new McpAuthError("bad_metadata");
    const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    let addresses: string[] | null;
    try {
      addresses = await resolveHost(host, lookup);
    } catch {
      addresses = null;
    }
    if (addresses === null) throw new McpAuthError("unreachable");
    if (egressPolicy().check(addresses) !== "ok") {
      throw new McpAuthError("private");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      const headers: Record<string, string> = {
        accept: "application/json",
        "user-agent": "BokyBot/0.1 (mcp-oauth)",
        ...(init.contentType !== undefined
          ? { "content-type": init.contentType }
          : {}),
        ...(init.authorization !== undefined
          ? { authorization: init.authorization }
          : {}),
      };
      const pinned: PinnedInit = {
        method: init.method,
        headers,
        redirect: "manual",
        signal: controller.signal,
        ...(init.body !== undefined ? { body: init.body } : {}),
      };
      response = await fetchFn(target.href, pinned, addresses);
    } catch {
      if (controller.signal.aborted) throw new McpAuthError("timeout");
      throw new McpAuthError("unreachable");
    }
    try {
      if (response.status >= 300 && response.status < 400) {
        throw new McpAuthError("redirect");
      }
      const text = await readCapped(response, controller.signal);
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
    } finally {
      clearTimeout(timer);
      void response.body?.cancel().catch(() => {});
    }
  }

  /** Reads up to the cap; a bigger body is refused, not buffered whole. */
  async function readCapped(
    response: Response,
    signal: AbortSignal,
  ): Promise<string> {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (signal.aborted) throw new McpAuthError("timeout");
        total += value.byteLength;
        if (total > MAX_OAUTH_BODY) {
          await reader.cancel().catch(() => {});
          throw new McpAuthError("too_large");
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof McpAuthError) throw error;
      throw new McpAuthError("unreachable");
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  }

  /** One JSON document, or `null` when the server doesn't serve it (404). */
  async function fetchDocument(url: string): Promise<unknown | null> {
    const answer = await sendJson(url, { method: "GET" });
    if (answer.status === 404) return null;
    if (answer.status < 200 || answer.status >= 300) {
      throw new McpAuthError("http");
    }
    return answer.json;
  }

  /** The protected-resource and authorization-server documents, checked against each other. */
  async function discover(input: {
    mcpUrl: string;
    resourceMetadata: string | null;
  }): Promise<McpAuthDiscovery> {
    const mcp = httpsUrl(input.mcpUrl);
    if (mcp === null) throw new McpAuthError("bad_metadata");
    const resource = identifier(`${mcp.origin}${mcp.pathname}`);
    const path = mcp.pathname.replace(/\/+$/, "");
    // RFC 9728 §3.1: the well-known path carries the resource's own path, and a bare one is
    // tried too for a server that publishes a single document.
    const fallbacks = [
      `${mcp.origin}/.well-known/oauth-protected-resource${path}`,
      `${mcp.origin}/.well-known/oauth-protected-resource`,
    ];
    const named = input.resourceMetadata;
    if (named !== null && httpsUrl(named)?.search !== "") {
      // A metadata URL with a query is refused: it is not a document's own address.
      throw new McpAuthError("bad_metadata");
    }
    const candidates = [...(named !== null ? [named] : []), ...fallbacks];
    let resourceDocument: unknown | null = null;
    let resourceMetadataUrl: string | null = null;
    for (const candidate of candidates) {
      const url = httpsUrl(candidate);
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
      // A document about another resource must not choose this one's authorization server.
      throw new McpAuthError("bad_metadata");
    }
    const server = prm.data.authorization_servers[0];
    if (server === undefined) throw new McpAuthError("bad_metadata");
    const serverUrl = httpsUrl(server);
    if (
      serverUrl === null ||
      serverUrl.search !== "" ||
      serverUrl.hash !== ""
    ) {
      throw new McpAuthError("bad_metadata");
    }
    const issuer = identifier(`${serverUrl.origin}${serverUrl.pathname}`);
    const asPath = serverUrl.pathname.replace(/\/+$/, "");
    const metadataUrls = [
      `${serverUrl.origin}/.well-known/oauth-authorization-server${asPath}`,
      `${serverUrl.origin}/.well-known/openid-configuration${asPath}`,
    ];
    let metadata: z.infer<typeof AuthServerMetadata> | null = null;
    for (const url of metadataUrls) {
      const found = await fetchDocument(url);
      if (found === null) continue;
      const parsed = AuthServerMetadata.safeParse(found);
      if (!parsed.success) throw new McpAuthError("bad_metadata");
      metadata = parsed.data;
      break;
    }
    if (metadata === null) throw new McpAuthError("no_metadata");
    // RFC 8414 §3.3: the issuer must be the one that was asked, or the document could move
    // every endpoint to a host nobody named.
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
      metadata.response_types_supported !== undefined &&
      !metadata.response_types_supported.includes("code")
    ) {
      throw new McpAuthError("bad_metadata");
    }
    if (
      metadata.grant_types_supported !== undefined &&
      !metadata.grant_types_supported.includes("authorization_code")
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
    const scopes = cleanScopes(
      prm.data.scopes_supported ?? metadata.scopes_supported ?? [],
    );
    return {
      resource,
      resourceMetadataUrl,
      authorizationServer: issuer,
      authorizationEndpoint,
      tokenEndpoint,
      ...(registrationEndpoint !== undefined ? { registrationEndpoint } : {}),
      scopes,
      supportsPublicClient,
      confidentialAuthMethods,
    };
  }

  /**
   * An endpoint on the issuer's own origin (or an explicitly allowlisted first-party
   * origin for that trusted issuer), https, without credentials, query or hash.
   */
  function endpointOf(value: string, issuer: string): string {
    const url = httpsUrl(value);
    if (url === null || url.search !== "" || url.hash !== "") {
      throw new McpAuthError("bad_metadata");
    }
    const issuerOrigin = new URL(issuer).origin;
    const allowed = TRUSTED_ISSUER_ORIGINS[identifier(issuer)];
    if (url.origin !== issuerOrigin && !allowed?.has(url.origin)) {
      throw new McpAuthError("bad_metadata");
    }
    return url.href;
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

  /** RFC 7591: one public client called BokyBot, with this Hub's callback. */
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

  /** One token-endpoint call, with the OAuth error code mapped and never echoed. */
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
    const body = new URLSearchParams(form).toString();
    const answer = await sendJson(input.tokenEndpoint, {
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body,
      ...(authorization !== undefined ? { authorization } : {}),
    });
    if (answer.status < 200 || answer.status >= 300) {
      const error =
        typeof answer.json === "object" && answer.json !== null
          ? (answer.json as { error?: unknown }).error
          : undefined;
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
    const accessToken = parsed.data.access_token;
    const refreshToken = parsed.data.refresh_token;
    if (!TOKEN.test(accessToken)) throw new McpAuthError("bad_metadata");
    if (refreshToken !== undefined && !TOKEN.test(refreshToken)) {
      throw new McpAuthError("bad_metadata");
    }
    // RFC 6749 §5.1 makes bearer the only token type this client can use.
    if (
      parsed.data.token_type !== undefined &&
      parsed.data.token_type.toLowerCase() !== "bearer"
    ) {
      throw new McpAuthError("bad_metadata");
    }
    const ttl = parsed.data.expires_in ?? DEFAULT_ACCESS_TTL_S;
    return {
      accessToken,
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      expiresAt: now() + ttl * 1000,
    };
  }

  return {
    discover,
    register,
    exchangeCode(input) {
      return token({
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
      });
    },
    refresh(input) {
      return token({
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
      });
    },
  };
}

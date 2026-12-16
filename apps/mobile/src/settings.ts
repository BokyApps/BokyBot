/**
 * The mobile app's Settings logic: the same sections as the web UI's Settings, over the
 * same Hub calls (client RPCs on the socket, `/api/auth/*` over HTTP for the account).
 *
 * - **Auth.** A browser build sends the `HttpOnly` cookie (same-origin, so the Hub's Origin
 *   check passes); a device sends its session token as `Authorization: Bearer`, which the
 *   Hub takes on every signed-in Settings route. The token is read from the secure store per
 *   call and never kept here.
 * - **Step-up.** A sensitive change answers `reauth_required` (HTTP) or `ReauthRequired`
 *   (RPC). `withStepUp` asks the person to confirm it's them, re-authenticates over
 *   `/api/auth/reauth` and retries once.
 * - **Errors.** Shown as our own fixed words per code, never the exception's text: a
 *   network or plugin error can carry a credential, and a Hub message is untrusted.
 *
 * The DOM lives in `web/settings.ts`; this module has none, so it is tested without a page.
 */
import {
  ClientError,
  type HubStore,
  RpcError,
  selectDevices,
  selectQuarantines,
} from "@bokybot/client";
import {
  type Device,
  ErrorCode,
  type SecretQuarantine,
} from "@bokybot/protocol";
import type { Credential, Fetch } from "./app.ts";

// ── Sections ─────────────────────────────────────────────────────────────────────

export type SectionId =
  | "account"
  | "notifications"
  | "bots"
  | "brains"
  | "devices"
  | "vault"
  | "connectors"
  | "memory"
  | "people"
  | "advanced";

export interface SectionInfo {
  id: SectionId;
  label: string;
  /** Shown to the Hub's owner only, as in the web UI's `boot.tsx`. */
  ownerOnly: boolean;
}

/** Every Settings section, in the web UI's order. */
export const SECTIONS: readonly SectionInfo[] = [
  { id: "account", label: "Account & Profile", ownerOnly: false },
  { id: "notifications", label: "Notifications", ownerOnly: false },
  { id: "bots", label: "Bots", ownerOnly: false },
  { id: "brains", label: "Brains & Providers", ownerOnly: true },
  { id: "devices", label: "Devices", ownerOnly: false },
  { id: "vault", label: "Secret Vault", ownerOnly: false },
  { id: "connectors", label: "Connectors", ownerOnly: false },
  { id: "memory", label: "Memory & Registry", ownerOnly: false },
  { id: "people", label: "People", ownerOnly: true },
  { id: "advanced", label: "Advanced", ownerOnly: true },
];

export type Role = "owner" | "member";

/** The sections a person may open: a member never sees an owner-only one. */
export function visibleSections(role: Role | undefined): SectionInfo[] {
  return SECTIONS.filter((s) => !s.ownerOnly || role === "owner");
}

// ── Errors ───────────────────────────────────────────────────────────────────────

/** A refused `/api/auth/*` call: the Hub's error code, and its message where one is safe. */
export class AuthError extends Error {
  constructor(
    readonly code: string,
    readonly hubMessage?: string,
  ) {
    super(code);
    this.name = "AuthError";
  }
}

const AUTH_TEXT: Record<string, string> = {
  invalid: "That didn't work. Check what you typed and try again.",
  totp_required: "Enter the 6-digit code from your authenticator app.",
  rate_limited: "Too many tries. Wait a few minutes, then try again.",
  reauth_required: "Confirm it's you first.",
  signed_out: "You've been signed out. Sign in again.",
  owner_only: "Only the Hub's owner can do that.",
  origin: "This request didn't come from the Hub's own page.",
  limit: "That limit is reached. Remove one first.",
  unknown: "That item no longer exists.",
  cancelled: "Cancelled.",
  unreachable:
    "The Hub could not be reached for this. Try again, or use the Hub's web page.",
};

const RPC_TEXT: Partial<Record<number, string>> = {
  [ErrorCode.Unauthenticated]: "You've been signed out. Sign in again.",
  [ErrorCode.Forbidden]: "You don't have permission to do that.",
  [ErrorCode.PermissionDenied]: "You don't have permission to do that.",
  [ErrorCode.NotFound]: "That item no longer exists.",
  [ErrorCode.RateLimited]: "Too many tries. Wait a moment, then try again.",
  [ErrorCode.Conflict]: "That changed somewhere else. Reload and try again.",
  [ErrorCode.InvalidParams]: "Check what you entered and try again.",
  [ErrorCode.PayloadTooLarge]: "That is too large.",
  [ErrorCode.ReauthRequired]: "Confirm it's you first.",
  [ErrorCode.MethodNotFound]: "This Hub doesn't offer that yet.",
};

/** What to tell the person about a failure. Never the value they typed, never `e.message`. */
export function settingsErrorText(e: unknown): string {
  if (e instanceof AuthError) {
    // Only the Hub's rule-naming messages (password length) are worth echoing.
    if (e.code === "invalid" && e.hubMessage?.includes(":"))
      return e.hubMessage;
    return AUTH_TEXT[e.code] ?? "Something went wrong. Try again.";
  }
  if (e instanceof RpcError)
    return RPC_TEXT[e.code] ?? "The Hub refused that. Try again.";
  if (e instanceof ClientError)
    return e.kind === "invalid"
      ? "Check what you entered and try again."
      : "The Hub could not be reached. Try again.";
  return "Something went wrong. Try again.";
}

/** True for the Hub's "confirm it's you first" answer, over HTTP or RPC. */
export function isReauthRequired(e: unknown): boolean {
  if (e instanceof AuthError) return e.code === "reauth_required";
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { code?: unknown }).code === ErrorCode.ReauthRequired
  );
}

// ── `/api/auth/*` ────────────────────────────────────────────────────────────────

export interface AuthState {
  claimed: boolean;
  signedIn: boolean;
  loginName?: string;
  totp?: boolean;
  recent?: boolean;
  role?: Role;
}

export interface Member {
  userId: string;
  loginName: string;
  role: Role;
  disabled: boolean;
  createdAt: number;
}

export interface Invite {
  inviteId: string;
  createdAt: number;
  expiresAt: number;
  status: "open" | "used" | "revoked" | "expired";
  usedBy: string | null;
}

export interface PasskeyInfo {
  id: string;
  label: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

const str = (v: unknown, max = 256): string | undefined =>
  typeof v === "string" && v.length <= max ? v : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/**
 * The account routes, with whichever credential this app signs in with. Every call goes to
 * the Hub's own address (`hubBase`), never a redirect, and a failure throws `AuthError`.
 */
export class SettingsAuth {
  readonly #hubBase: string;
  readonly #fetch: Fetch;
  readonly #credential: Credential;

  constructor(options: {
    hubBase: string;
    fetch: Fetch;
    credential: Credential;
  }) {
    this.#hubBase = options.hubBase;
    this.#fetch = options.fetch;
    this.#credential = options.credential;
  }

  /** Whether this app authenticates with a Bearer token (a device) or the cookie (a browser). */
  get bearer(): boolean {
    return this.#credential.kind === "token";
  }

  async #call(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {};
    const init: RequestInit = { method, headers, redirect: "error" };
    if (this.#credential.kind === "token") {
      const token = await this.#credential.token();
      if (!token) throw new AuthError("signed_out");
      headers.authorization = `Bearer ${token}`;
      // A device never sends a cookie with its token: the Hub would ignore it anyway.
      init.credentials = "omit";
    } else {
      init.credentials = "same-origin";
    }
    if (method === "POST") {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body ?? {});
    }
    let res: Response;
    try {
      res = await this.#fetch(new URL(path, this.#hubBase).toString(), init);
    } catch {
      // The transport's own text can name the URL or the token: say nothing of it.
      throw new AuthError("unreachable");
    }
    const parsed: unknown = await res.json().catch(() => ({}));
    const b =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    if (!res.ok) {
      const code = str(b.error, 64) ?? `http_${res.status}`;
      const message = str(b.message, 200);
      throw new AuthError(code, message);
    }
    return b;
  }

  async state(): Promise<AuthState> {
    const b = await this.#call("GET", "/api/auth/state");
    const loginName = str(b.loginName, 64);
    return {
      claimed: b.claimed === true,
      signedIn: b.signedIn === true,
      ...(loginName ? { loginName } : {}),
      ...(typeof b.totp === "boolean" ? { totp: b.totp } : {}),
      ...(typeof b.recent === "boolean" ? { recent: b.recent } : {}),
      ...(b.role === "owner" || b.role === "member" ? { role: b.role } : {}),
    };
  }

  async reauth(password: string, totp?: string): Promise<void> {
    await this.#call("POST", "/api/auth/reauth", {
      password,
      ...(totp ? { totp } : {}),
    });
  }

  /** Changes the password. The Hub then ends every session, this one included. */
  async changePassword(current: string, next: string): Promise<void> {
    await this.#call("POST", "/api/auth/password", { current, next });
  }

  /** A new TOTP seed, shown once until `enableTotp` confirms a code from it. */
  async beginTotp(): Promise<{ secret: string; uri: string }> {
    const b = await this.#call("POST", "/api/auth/totp/begin");
    const secret = str(b.secret, 128);
    const uri = str(b.uri, 1024);
    if (!secret || !uri) throw new AuthError("invalid");
    return { secret, uri };
  }

  async enableTotp(code: string): Promise<void> {
    await this.#call("POST", "/api/auth/totp/enable", { code });
  }

  async passkeys(): Promise<PasskeyInfo[]> {
    const b = await this.#call("GET", "/api/auth/passkeys");
    return (Array.isArray(b.passkeys) ? b.passkeys : []).flatMap((p) => {
      const id = str((p as { id?: unknown }).id, 1024);
      if (!id) return [];
      const o = p as Record<string, unknown>;
      return [
        {
          id,
          label: str(o.label, 64) ?? null,
          createdAt: num(o.createdAt) ?? 0,
          lastUsedAt: num(o.lastUsedAt) ?? null,
        },
      ];
    });
  }

  async removePasskey(id: string): Promise<void> {
    await this.#call("POST", "/api/auth/passkey/remove", { id });
  }

  /** Ends every session of this account, this one included. */
  async logoutEverywhere(): Promise<void> {
    await this.#call("POST", "/api/auth/logout-everywhere");
  }

  async members(): Promise<Member[]> {
    const b = await this.#call("GET", "/api/auth/members");
    return (Array.isArray(b.members) ? b.members : []).flatMap((m) => {
      const o = m as Record<string, unknown>;
      const userId = str(o.userId, 64);
      const loginName = str(o.loginName, 64);
      if (!userId || !loginName) return [];
      return [
        {
          userId,
          loginName,
          role: o.role === "owner" ? "owner" : "member",
          disabled: o.disabled === true,
          createdAt: num(o.createdAt) ?? 0,
        } satisfies Member,
      ];
    });
  }

  async setDisabled(userId: string, disabled: boolean): Promise<void> {
    await this.#call("POST", "/api/auth/members/disable", {
      userId,
      disabled,
    });
  }

  async invites(): Promise<Invite[]> {
    const b = await this.#call("GET", "/api/auth/invites");
    const statuses = new Set(["open", "used", "revoked", "expired"]);
    return (Array.isArray(b.invites) ? b.invites : []).flatMap((i) => {
      const o = i as Record<string, unknown>;
      const inviteId = str(o.inviteId, 64);
      const status = str(o.status, 16);
      if (!inviteId || !status || !statuses.has(status)) return [];
      return [
        {
          inviteId,
          createdAt: num(o.createdAt) ?? 0,
          expiresAt: num(o.expiresAt) ?? 0,
          status: status as Invite["status"],
          usedBy: str(o.usedBy, 64) ?? null,
        },
      ];
    });
  }

  /** A new invite link; its token rides in the fragment and is shown once. */
  async createInvite(): Promise<{ link: string; expiresAt: number }> {
    const b = await this.#call("POST", "/api/auth/invites");
    const link = str(b.link, 2048);
    if (!link) throw new AuthError("invalid");
    return { link, expiresAt: num(b.expiresAt) ?? 0 };
  }

  async revokeInvite(inviteId: string): Promise<void> {
    await this.#call("POST", "/api/auth/invites/revoke", { inviteId });
  }
}

// ── Step-up ──────────────────────────────────────────────────────────────────────

/** Asks the person to confirm it's them. Null means they cancelled. */
export type ReauthPrompt = (
  reason?: string,
) => Promise<{ password: string; totp?: string } | null>;

/**
 * Runs `work`; if the Hub wants a recent sign-in first, asks for one, re-authenticates and
 * runs it once more. A wrong password asks again (at most three times); a cancel throws
 * `AuthError("cancelled")`.
 */
export async function withStepUp<T>(
  work: () => Promise<T>,
  auth: Pick<SettingsAuth, "reauth">,
  prompt: ReauthPrompt,
): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (!isReauthRequired(e)) throw e;
  }
  let reason: string | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const proof = await prompt(reason);
    if (!proof) throw new AuthError("cancelled");
    try {
      await auth.reauth(proof.password, proof.totp);
    } catch (e) {
      if (
        e instanceof AuthError &&
        (e.code === "invalid" || e.code === "totp_required")
      ) {
        reason = settingsErrorText(e);
        continue;
      }
      throw e;
    }
    return work();
  }
  throw new AuthError("invalid");
}

// ── The service the screen uses ──────────────────────────────────────────────────

/** The slice of the client SDK Settings uses. `HubClient` fits; a test supplies its own. */
export interface SettingsClient {
  readonly store: HubStore;
  request(method: string, params: unknown): Promise<unknown>;
  /** The signed-in user, once `client.auth` answered (HubClient's getter). */
  readonly user?:
    | { id: string; role: Role; approvalMode?: ApprovalMode | undefined }
    | undefined;
}

/** The three approval modes (decisions.md 2026-12-16), strictest first. */
export type ApprovalMode = "paranoid" | "auto" | "yolo";
export const APPROVAL_MODES: readonly ApprovalMode[] = [
  "paranoid",
  "auto",
  "yolo",
];

/** How each mode is written, and what it means in plain English. */
export const APPROVAL_MODE_LABEL: Record<ApprovalMode, string> = {
  paranoid: "Paranoid — ask me before running actions",
  auto: "Auto — Boss approves; asks me only if it should be denied",
  yolo: "Yolo — no approvals at all",
};

/**
 * One place the screen calls the Hub through: every RPC and account call goes through
 * `withStepUp`, so a sensitive change asks for the password, then just works.
 */
export class SettingsService {
  readonly client: SettingsClient;
  readonly auth: SettingsAuth;
  readonly #prompt: ReauthPrompt;
  #state: AuthState | undefined;

  constructor(options: {
    client: SettingsClient;
    auth: SettingsAuth;
    prompt: ReauthPrompt;
  }) {
    this.client = options.client;
    this.auth = options.auth;
    this.#prompt = options.prompt;
  }

  /** An RPC, with step-up. The result is the Hub's, already validated by the client SDK. */
  rpc<T = Record<string, unknown>>(
    method: string,
    params: unknown = {},
  ): Promise<T> {
    return withStepUp(
      async () => (await this.client.request(method, params)) as T,
      this.auth,
      this.#prompt,
    );
  }

  /** An account call, with step-up. */
  account<T>(work: (auth: SettingsAuth) => Promise<T>): Promise<T> {
    return withStepUp(() => work(this.auth), this.auth, this.#prompt);
  }

  /**
   * Who is signed in. The role comes from the socket's own user when there is one (it works
   * on every platform); `/api/auth/state` adds the login name and 2FA, where reachable.
   */
  async refresh(): Promise<AuthState & { role?: Role }> {
    let state: AuthState = { claimed: true, signedIn: true };
    try {
      state = await this.auth.state();
    } catch {
      // A device build whose transport can't reach the account routes still has a role.
    }
    const role = this.client.user?.role ?? state.role;
    this.#state = { ...state, ...(role ? { role } : {}) };
    return this.#state;
  }

  get role(): Role | undefined {
    return this.client.user?.role ?? this.#state?.role;
  }

  get approvalMode(): ApprovalMode {
    return this.client.user?.approvalMode ?? "auto";
  }

  devices(): readonly Device[] {
    return selectDevices(this.client.store.getState()).filter(
      (d) => d.revokedAt === undefined,
    );
  }

  /** The secrets a run found and the Hub is holding for a decision, newest first. */
  heldSecrets(now = Date.now()): readonly SecretQuarantine[] {
    return pendingQuarantines(
      selectQuarantines(this.client.store.getState()),
      now,
    );
  }
}

/** Held secrets still waiting for keep or discard. */
export function pendingQuarantines(
  list: readonly SecretQuarantine[],
  now: number,
): SecretQuarantine[] {
  return list.filter((q) => q.status === "pending" && q.expiresAt > now);
}

// ── Small helpers the screen shares ──────────────────────────────────────────────

/**
 * Shows a revealed secret for `ms`, then hides it. `hide()` hides it at once. The value is
 * only ever held by the caller's `show`/`hide` pair, never here.
 */
export function autoHide(
  hide: () => void,
  ms = 30_000,
  timers: {
    set: (fn: () => void, ms: number) => unknown;
    clear: (id: unknown) => void;
  } = {
    set: (fn, t) => setTimeout(fn, t),
    clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  },
): { hide(): void } {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    timers.clear(id);
    hide();
  };
  const id = timers.set(finish, ms);
  return { hide: finish };
}

/** A timestamp as a short local date and time, or "never". */
export function when(ts: number | null | undefined): string {
  if (!ts) return "never";
  const d = new Date(ts);
  return Number.isNaN(d.getTime())
    ? "never"
    : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** A Hub config value as text; a redacted one never shows. */
export function configValueText(entry: {
  redacted: boolean;
  value: unknown;
}): string {
  if (entry.redacted) return "hidden";
  const v = entry.value;
  if (v === null || v === undefined) return "not set";
  if (typeof v === "string") return v.length > 200 ? `${v.slice(0, 200)}…` : v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(String).join(", ").slice(0, 200);
  return "set";
}

export const PUSH_CATEGORIES = [
  { key: "messages", label: "New messages" },
  { key: "approvals", label: "Approvals waiting" },
  { key: "errors", label: "Errors" },
  { key: "routines", label: "Routines" },
  { key: "tasks", label: "Background tasks" },
] as const;

export const FEATURE_SWITCHES = [
  { key: "sharing", label: "Sharing between people" },
  { key: "routines", label: "Routines" },
  { key: "projects", label: "Projects" },
  { key: "devices", label: "Devices" },
  { key: "runtimeSandbox", label: "Sandbox coding runtimes" },
] as const;

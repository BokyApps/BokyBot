/**
 * The web UI's side of H-10: first-run setup (W-01), sign in, re-authenticate, passkeys, TOTP.
 *
 * Everything goes over the Hub's same-origin `/api/auth/*` JSON routes. The session itself is
 * an `HttpOnly` cookie, so no credential ever passes through this module's return values: a
 * successful sign-in returns `ok`, and the WebSocket upgrade carries the cookie. Errors are the
 * Hub's error *code* (`invalid`, `totp_required`, `reauth_required`…), which the screens turn
 * into words; the Hub's message is shown only where it names a rule (password length).
 *
 * `fetch` and the WebAuthn entry points are injected so tests need neither a Hub nor a browser.
 */

export interface AuthState {
  claimed: boolean;
  signedIn: boolean;
  loginName?: string;
  displayName?: string;
  avatar?: string;
  totp?: boolean;
  mustChangePassword?: boolean;
  /** Signed in or re-authenticated in the last few minutes: sensitive changes are allowed. */
  recent?: boolean;
  role?: "owner" | "member";
}

export interface Member {
  userId: string;
  loginName: string;
  displayName?: string;
  avatar?: string;
  role: "owner" | "member";
  disabled: boolean;
  mustChangePassword?: boolean;
  createdAt: number;
}

export interface Invite {
  inviteId: string;
  createdAt: number;
  expiresAt: number;
  status: "open" | "used" | "revoked" | "expired";
  usedBy: string | null;
}

export type AuthResult =
  | { ok: true }
  | { ok: false; code: string; message?: string };

export interface PasskeyInfo {
  id: string;
  label: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

/** The browser's WebAuthn, narrowed to what this module calls. */
export interface WebAuthn {
  create(options: unknown): Promise<unknown>;
  get(options: unknown): Promise<unknown>;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Whether `hostname` is an IPv4 or IPv6 literal. Per W3C WebAuthn, IP literals cannot be
 * Relying Party IDs even though browsers treat `127.0.0.1` as a secure context.
 */
export function isIpLiteralHost(hostname: string): boolean {
  const h = hostname.trim();
  if (!h) return false;
  return (
    /^(\d{1,3}\.){3}\d{1,3}$/.test(h) || h.startsWith("[") || h.includes(":")
  );
}

/**
 * The browser's own WebAuthn JSON helpers (Baseline 2025: Chrome/Edge 129, Firefox 119,
 * Safari 18.4), or undefined where they are missing, the page isn't a secure context, or the
 * host is an IP literal (which WebAuthn refuses as an RP ID).
 */
export function browserWebAuthn(): WebAuthn | undefined {
  const hostname = (globalThis as { location?: { hostname?: string } }).location
    ?.hostname;
  if (hostname && isIpLiteralHost(hostname)) {
    return undefined;
  }
  const PKC = (globalThis as { PublicKeyCredential?: unknown })
    .PublicKeyCredential as
    | {
        parseCreationOptionsFromJSON?: (o: unknown) => unknown;
        parseRequestOptionsFromJSON?: (o: unknown) => unknown;
      }
    | undefined;
  const credentials = (
    globalThis as {
      navigator?: {
        credentials?: {
          create(o: unknown): Promise<unknown>;
          get(o: unknown): Promise<unknown>;
        };
      };
    }
  ).navigator?.credentials;
  if (
    !PKC?.parseCreationOptionsFromJSON ||
    !PKC.parseRequestOptionsFromJSON ||
    !credentials ||
    (globalThis as { isSecureContext?: boolean }).isSecureContext === false
  ) {
    return undefined;
  }
  const json = (c: unknown) => {
    if (!c || typeof (c as { toJSON?: unknown }).toJSON !== "function") {
      throw new DOMException("No passkey was selected.", "NotFoundError");
    }
    return (c as { toJSON(): unknown }).toJSON();
  };
  return {
    create: async (o) =>
      json(
        await credentials.create({
          publicKey: PKC.parseCreationOptionsFromJSON?.(o),
        }),
      ),
    get: async (o) =>
      json(
        await credentials.get({
          publicKey: PKC.parseRequestOptionsFromJSON?.(o),
        }),
      ),
  };
}

function classifyWebAuthnError(err: unknown): string {
  const name =
    err && typeof err === "object" && "name" in err
      ? String((err as { name?: unknown }).name ?? "")
      : "";
  const msg =
    err && typeof err === "object" && "message" in err
      ? String((err as { message?: unknown }).message ?? "")
      : "";
  if (name === "NotSupportedError") return "no_webauthn";
  if (name === "SecurityError") return "webauthn_security";
  if (name === "InvalidStateError") return "passkey_exists";
  if (name === "NotFoundError") return "no_passkey";
  if (name === "AbortError") return "cancelled";
  if (name === "NotAllowedError") {
    if (
      /asset ?link|privileged|not configured|not supported|origin/i.test(msg)
    ) {
      return "webauthn_security";
    }
    if (/no (matching )?(credentials?|passkeys?)/i.test(msg)) {
      return "no_passkey";
    }
    return "cancelled";
  }
  return "passkey_failed";
}

export function authApi(
  options: { fetch?: Fetch; webAuthn?: WebAuthn | undefined } = {},
) {
  const f: Fetch = options.fetch ?? ((i, init) => fetch(i, init));
  const webAuthn = options.webAuthn;

  async function post(path: string, body: unknown = {}): Promise<Response> {
    return f(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body),
    });
  }
  async function result(res: Response): Promise<AuthResult> {
    if (res.ok) return { ok: true };
    const b = (await res.json().catch(() => ({}))) as {
      error?: unknown;
      message?: unknown;
    };
    const code = typeof b.error === "string" ? b.error : `http_${res.status}`;
    return typeof b.message === "string"
      ? { ok: false, code, message: b.message.slice(0, 200) }
      : { ok: false, code };
  }
  /** A WebAuthn ceremony: options from the Hub, the authenticator, the answer back. */
  async function ceremony(
    optionsPath: string,
    verifyPath: string,
    run: (o: unknown) => Promise<unknown>,
    extra: Record<string, unknown> = {},
  ): Promise<AuthResult> {
    if (!webAuthn) return { ok: false, code: "no_webauthn" };
    const res = await post(optionsPath);
    if (!res.ok) return result(res);
    const o = (await res.json()) as { ceremony: string; options: unknown };
    let response: unknown;
    try {
      response = await run(o.options);
    } catch (err) {
      return { ok: false, code: classifyWebAuthnError(err) };
    }
    if (!response) return { ok: false, code: "no_passkey" };
    const verified = await result(
      await post(verifyPath, { ceremony: o.ceremony, response, ...extra }),
    );
    if (!verified.ok && verified.code === "invalid") {
      return { ...verified, code: "passkey_invalid" };
    }
    return verified;
  }

  return {
    passkeysAvailable: webAuthn !== undefined,

    /** Null when there is no Hub behind this page (the Vite dev server, a static preview). */
    async state(): Promise<AuthState | null> {
      try {
        const res = await f("/api/auth/state", { credentials: "same-origin" });
        if (!res.ok) return null;
        const b = (await res.json()) as Partial<AuthState>;
        if (typeof b.claimed !== "boolean" || typeof b.signedIn !== "boolean")
          return null;
        return {
          claimed: b.claimed,
          signedIn: b.signedIn,
          ...(typeof b.loginName === "string"
            ? { loginName: b.loginName }
            : {}),
          ...(typeof b.displayName === "string"
            ? { displayName: b.displayName }
            : {}),
          ...(typeof b.avatar === "string" ? { avatar: b.avatar } : {}),
          ...(typeof b.totp === "boolean" ? { totp: b.totp } : {}),
          ...(typeof b.mustChangePassword === "boolean"
            ? { mustChangePassword: b.mustChangePassword }
            : {}),
          ...(typeof b.recent === "boolean" ? { recent: b.recent } : {}),
          ...(b.role === "owner" || b.role === "member"
            ? { role: b.role }
            : {}),
        };
      } catch {
        return null;
      }
    },

    /** W-01: on an unclaimed Hub, create the first admin and sign in as them. */
    setupAdmin: async (username: string, password: string) =>
      result(await post("/api/setup/admin", { username, password })),

    login: async (loginName: string, password: string, totp?: string) =>
      result(
        await post("/api/auth/login", {
          loginName,
          password,
          ...(totp ? { totp } : {}),
        }),
      ),

    loginWithPasskey: () =>
      ceremony(
        "/api/auth/passkey/login/options",
        "/api/auth/passkey/login/verify",
        (o) => (webAuthn as WebAuthn).get(o),
      ),

    reauth: async (password: string, totp?: string) =>
      result(
        await post("/api/auth/reauth", {
          password,
          ...(totp ? { totp } : {}),
        }),
      ),

    reauthWithPasskey: () =>
      ceremony(
        "/api/auth/passkey/login/options",
        "/api/auth/reauth/passkey",
        (o) => (webAuthn as WebAuthn).get(o),
      ),

    addPasskey: (label: string) =>
      ceremony(
        "/api/auth/passkey/register/options",
        "/api/auth/passkey/register/verify",
        (o) => (webAuthn as WebAuthn).create(o),
        label ? { label } : {},
      ),

    async passkeySetup(): Promise<{ passkeys: number; skipped: boolean }> {
      const res = await f("/api/auth/passkey/setup", {
        credentials: "same-origin",
      });
      if (!res.ok) throw new Error("setup_check_failed");
      const b = (await res.json()) as { passkeys?: unknown; skipped?: unknown };
      if (
        typeof b.passkeys !== "number" ||
        !Number.isSafeInteger(b.passkeys) ||
        b.passkeys < 0 ||
        typeof b.skipped !== "boolean"
      ) {
        throw new Error("setup_check_failed");
      }
      return { passkeys: b.passkeys, skipped: b.skipped };
    },

    skipPasskey: async () => result(await post("/api/auth/passkey/skip")),

    async passkeys(): Promise<PasskeyInfo[]> {
      const res = await f("/api/auth/passkeys", { credentials: "same-origin" });
      if (!res.ok) return [];
      const b = (await res.json()) as { passkeys?: PasskeyInfo[] };
      return Array.isArray(b.passkeys) ? b.passkeys : [];
    },

    removePasskey: async (id: string) =>
      result(await post("/api/auth/passkey/remove", { id })),

    /** A new TOTP seed: shown once, as a QR and as text, until `enableTotp` confirms it. */
    async beginTotp(): Promise<
      | { ok: true; secret: string; uri: string }
      | Exclude<AuthResult, { ok: true }>
    > {
      const res = await post("/api/auth/totp/begin");
      if (!res.ok)
        return result(res) as Promise<Exclude<AuthResult, { ok: true }>>;
      const b = (await res.json()) as { secret: string; uri: string };
      return { ok: true, secret: b.secret, uri: b.uri };
    },

    enableTotp: async (code: string) =>
      result(await post("/api/auth/totp/enable", { code })),

    async changePassword(
      current: string,
      next: string,
    ): Promise<
      { ok: true; sessionRotated?: boolean } | Exclude<AuthResult, { ok: true }>
    > {
      const res = await post("/api/auth/password", { current, next });
      if (!res.ok)
        return result(res) as Promise<Exclude<AuthResult, { ok: true }>>;
      const b = (await res.json().catch(() => ({}))) as {
        sessionRotated?: boolean;
      };
      return {
        ok: true,
        ...(b.sessionRotated ? { sessionRotated: true } : {}),
      };
    },

    // ── Invites and members (H-11) ───────────────────────────────────────────

    acceptInvite: async (token: string, loginName: string, password: string) =>
      result(
        await post("/api/auth/invite/accept", { token, loginName, password }),
      ),

    /** Create a new member account with an auto-generated 3-word temporary passphrase. */
    async createMember(
      loginName: string,
      displayName?: string,
    ): Promise<
      | { ok: true; member: Member; temporaryPassphrase: string }
      | Exclude<AuthResult, { ok: true }>
    > {
      const res = await post("/api/auth/members", {
        loginName,
        ...(displayName ? { displayName } : {}),
      });
      if (!res.ok)
        return result(res) as Promise<Exclude<AuthResult, { ok: true }>>;
      const b = (await res.json()) as {
        member: Member;
        temporaryPassphrase: string;
      };
      return {
        ok: true,
        member: b.member,
        temporaryPassphrase: b.temporaryPassphrase,
      };
    },

    /** Reset a member's password to a fresh temporary 3-word passphrase. */
    async resetMemberPassword(
      userId: string,
      options?: { clearTotp?: boolean },
    ): Promise<
      | { ok: true; temporaryPassphrase: string }
      | Exclude<AuthResult, { ok: true }>
    > {
      const res = await post("/api/auth/members/reset-password", {
        userId,
        ...(options?.clearTotp ? { clearTotp: true } : {}),
      });
      if (!res.ok)
        return result(res) as Promise<Exclude<AuthResult, { ok: true }>>;
      const b = (await res.json()) as { temporaryPassphrase: string };
      return { ok: true, temporaryPassphrase: b.temporaryPassphrase };
    },

    deleteMember: async (userId: string) =>
      result(await post("/api/auth/members/delete", { userId })),

    /** A new invite link (owner, step-up). The token rides in its fragment. */
    async createInvite(): Promise<
      | { ok: true; link: string; expiresAt: number }
      | Exclude<AuthResult, { ok: true }>
    > {
      const res = await post("/api/auth/invites");
      if (!res.ok)
        return result(res) as Promise<Exclude<AuthResult, { ok: true }>>;
      const b = (await res.json()) as { link: string; expiresAt: number };
      return { ok: true, link: b.link, expiresAt: b.expiresAt };
    },

    async invites(): Promise<Invite[]> {
      const res = await f("/api/auth/invites", { credentials: "same-origin" });
      if (!res.ok) return [];
      const b = (await res.json()) as { invites?: Invite[] };
      return Array.isArray(b.invites) ? b.invites : [];
    },

    revokeInvite: async (inviteId: string) =>
      result(await post("/api/auth/invites/revoke", { inviteId })),

    async members(): Promise<Member[]> {
      const res = await f("/api/auth/members", { credentials: "same-origin" });
      if (!res.ok) return [];
      const b = (await res.json()) as { members?: Member[] };
      return Array.isArray(b.members) ? b.members : [];
    },

    setDisabled: async (userId: string, disabled: boolean) =>
      result(await post("/api/auth/members/disable", { userId, disabled })),

    logout: async () => result(await post("/api/auth/logout")),
    logoutEverywhere: async () =>
      result(await post("/api/auth/logout-everywhere")),
  };
}

export type AuthApi = ReturnType<typeof authApi>;

/** What to tell a person for each error code. Never the value they typed. */
export const AUTH_ERROR: Record<string, string> = {
  invalid: "That didn't work. Check what you typed and try again.",
  claimed: "Someone has just set up this Hub. Sign in instead.",
  totp_required: "Enter the 6-digit code from your authenticator app.",
  rate_limited: "Too many tries. Wait a few minutes, then try again.",
  reauth_required: "Confirm it's you first.",
  signed_out: "You've been signed out. Sign in again.",
  no_passkeys:
    "Passkeys need the Hub's name in the address bar (localhost or a domain), not an IP address.",
  no_webauthn: "This browser can't use passkeys here.",
  webauthn_security:
    "Passkeys aren't allowed in this view or address. Open BokyBot in your browser or use your password.",
  no_passkey:
    "No matching passkey was found on this device. Use your password instead.",
  passkey_exists: "This passkey is already saved on this device.",
  passkey_invalid:
    "That passkey wasn't recognized for this account. Try another passkey or use your password.",
  passkey_failed:
    "Couldn't finish the passkey check. Try again or use your password.",
  android_reauth_update:
    "In-app passkey confirmation needs the latest BokyBot Android app. Update the app or use your password above.",
  reauth_unavailable:
    "Couldn't open your browser to confirm with a passkey. Use your password instead.",
  reauth_timeout:
    "Passkey confirmation timed out. Try again or use your password.",
  reauth_network:
    "Couldn't reach the Hub to finish confirming. Check your connection and try again.",
  internal_error:
    "The Hub ran into a server error. Try again, or use your password.",
  cancelled: "Cancelled.",
  limit: "You have the most passkeys allowed. Remove one first.",
  bad_invite: "This invite link doesn't work any more. Ask for a new one.",
  taken: "That login name is taken. Pick another.",
  owner_only: "Only the Hub's owner can do that.",
  owner_protected: "That action isn't allowed for the Hub owner.",
  unknown: "That user wasn't found.",
  conflict:
    "Your password was changed or reset while you were updating it. Sign in again.",
  password_change_required:
    "You must change your temporary password before continuing.",
  origin: "This request didn't come from the Hub's own page.",
};

export const authError = (r: { code: string; message?: string }): string => {
  // Only the rule-naming messages (password length, login name) are worth echoing.
  if (r.code === "invalid" && r.message?.includes(":")) return r.message;
  if (/^http_5\d\d$/.test(r.code)) return AUTH_ERROR.internal_error as string;
  return AUTH_ERROR[r.code] ?? "Something went wrong. Try again.";
};

/** The invite token from `#token=…` on `/invite`, if it looks like one. */
export function fragmentInviteToken(hash: string): string | undefined {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const token = new URLSearchParams(raw).get("token")?.trim();
  return token && /^[A-Za-z0-9_-]{20,128}$/.test(token) ? token : undefined;
}

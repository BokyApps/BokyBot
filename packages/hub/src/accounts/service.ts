/**
 * Accounts, sessions, invites, and argon2id throttling (H-10, H-11, OB-94).
 */
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { newId, type UserId } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { addressGroup } from "../net/client-address.ts";
import type { Vault } from "../vault/index.ts";
import { generateTemporaryPassphrase } from "./passphrase.ts";
import { newTotpSecret, totpUri, verifyTotp } from "./totp.ts";

export const SESSION_TTL_MS = 30 * 24 * 3600_000;
export const SESSION_IDLE_MS = 3 * 24 * 3600_000;
export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 1024;
export const MAX_DISPLAY_NAME = 80;
export const INVITE_TTL_MS = 7 * 24 * 3600_000;
export const REAUTH_MS = 10 * 60_000;

const MAX_OPEN_INVITES = 20;
const LOGIN_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CONTROL_CHARS = /[\p{Cc}\p{Cf}]/u;
const INVITE_TRIES = 10;
const MAX_TRACKED = 10_000;
const MAX_HASHING = 4;
const MAX_HASH_QUEUE = 64;
const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60_000;
const PER_IP_PER_MIN = 20;
const DUMMY_VERIFIER = await Bun.password.hash("bokybot-dummy-password", {
  algorithm: "argon2id",
});

interface AccountRow {
  user_id: string;
  login_name: string;
  login_verifier: string | null;
  totp_vault_ref: string | null;
  totp_enabled: number;
  totp_last_step: number | null;
  must_change_password: number;
}

export type LoginFailure = "invalid" | "totp_required" | "rate_limited";
export type LoginResult =
  | { ok: true; token: string; userId: UserId; mustChangePassword: boolean }
  | { ok: false; code: LoginFailure };

export interface MemberSummary {
  userId: UserId;
  loginName: string;
  displayName: string;
  avatar?: string;
  role: "owner" | "member";
  disabled: boolean;
  mustChangePassword: boolean;
  createdAt: number;
}

export interface AccountsOptions {
  db: Database;
  vault: Pick<Vault, "put" | "get" | "delete">;
  logger: Logger;
  ownerId: UserId;
  now?: () => number;
  onClaimed?: () => void;
  onMemberCreated?: (userId: UserId) => void;
  onUserDisabled?: (userId: UserId) => void;
  onUserDeleted?: (userId: UserId) => boolean;
  onRevoke?: (digests: readonly string[]) => void;
  liveSessionDigests?: () => Iterable<string>;
}

const digestOf = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export function createAccounts(options: AccountsOptions) {
  const { db, vault, logger, ownerId } = options;
  const now = options.now ?? Date.now;

  const accountByLogin = db.query<AccountRow, [string]>(
    "SELECT user_id, login_name, login_verifier, totp_vault_ref, totp_enabled, totp_last_step, must_change_password FROM accounts WHERE login_name = ?",
  );
  const accountByUser = db.query<AccountRow, [string]>(
    "SELECT user_id, login_name, login_verifier, totp_vault_ref, totp_enabled, totp_last_step, must_change_password FROM accounts WHERE user_id = ?",
  );
  const ownerAccount = db.query<{ n: number }, [string]>(
    "SELECT count(*) AS n FROM accounts WHERE user_id = ?",
  );
  const claimed = () => (ownerAccount.get(ownerId)?.n ?? 0) > 0;

  const failures = new Map<string, { n: number; until: number }>();
  const perIp = new Map<string, { n: number; windowStart: number }>();
  const inviteFailures = new Map<string, { n: number; until: number }>();

  function keep<V>(m: Map<string, V>, key: string, value: V): void {
    m.delete(key);
    m.set(key, value);
    if (m.size > MAX_TRACKED) {
      const oldest = m.keys().next().value;
      if (oldest !== undefined) m.delete(oldest);
    }
  }

  const ipKey = (ip: string) => addressGroup(ip);
  function ipAllowed(address: string): boolean {
    const ip = ipKey(address);
    const t = now();
    const w = perIp.get(ip);
    if (!w || t - w.windowStart > 60_000) {
      keep(perIp, ip, { n: 1, windowStart: t });
      return true;
    }
    w.n++;
    return w.n <= PER_IP_PER_MIN;
  }

  const lockKey = (loginName: string, ip: string) =>
    `${loginName}\u0000${ipKey(ip)}`;
  const isLocked = (
    m: Map<string, { n: number; until: number }>,
    key: string,
    after: number,
  ) => {
    const f = m.get(key);
    return f !== undefined && f.n >= after && now() < f.until;
  };
  const countFailure = (
    m: Map<string, { n: number; until: number }>,
    key: string,
  ) => {
    const f = m.get(key);
    keep(m, key, {
      n: f && now() < f.until ? f.n + 1 : 1,
      until: now() + LOCK_MS,
    });
  };
  const locked = (loginName: string, ip: string) =>
    isLocked(failures, lockKey(loginName, ip), LOCK_AFTER);
  const failed = (loginName: string, ip: string) =>
    countFailure(failures, lockKey(loginName, ip));

  let hashing = 0;
  const hashQueue: (() => void)[] = [];
  async function withHashSlot<T>(work: () => Promise<T>): Promise<T | null> {
    if (hashing >= MAX_HASHING) {
      if (hashQueue.length >= MAX_HASH_QUEUE) return null;
      await new Promise<void>((resolve) => hashQueue.push(resolve));
    } else {
      hashing++;
    }
    try {
      return await work();
    } finally {
      const next = hashQueue.shift();
      if (next) next();
      else hashing--;
    }
  }

  function startSession(
    userId: UserId,
    userAgent: string | null,
    authAt?: number,
  ): string {
    const token = randomBytes(32).toString("base64url");
    const t = now();
    db.query(
      "INSERT INTO sessions (digest, user_id, created_at, last_seen_at, expires_at, user_agent, auth_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      digestOf(token),
      userId,
      t,
      t,
      t + SESSION_TTL_MS,
      userAgent?.slice(0, 256) ?? null,
      authAt ?? null,
    );
    return token;
  }

  const isAlive = (
    row: { last_seen_at: number; expires_at: number },
    t: number,
  ): boolean => t < row.expires_at && t - row.last_seen_at < SESSION_IDLE_MS;

  function expireSession(digest: string): void {
    db.query("DELETE FROM sessions WHERE digest = ?").run(digest);
    options.onRevoke?.([digest]);
  }

  function lookupSessionRaw(
    digest: string,
    touch: boolean,
  ): { userId: UserId; mustChangePassword: boolean } | null {
    const row = db
      .query<
        { user_id: string; last_seen_at: number; expires_at: number },
        [string]
      >(
        "SELECT user_id, last_seen_at, expires_at FROM sessions WHERE digest = ?",
      )
      .get(digest);
    if (!row) return null;
    const t = now();
    if (!isAlive(row, t)) {
      expireSession(digest);
      return null;
    }
    if (isDisabled(row.user_id)) return null;
    if (touch && t - row.last_seen_at > 60_000) {
      db.query("UPDATE sessions SET last_seen_at = ? WHERE digest = ?").run(
        t,
        digest,
      );
    }
    const acct = accountByUser.get(row.user_id);
    return {
      userId: row.user_id as UserId,
      mustChangePassword: acct?.must_change_password === 1,
    };
  }

  function sessionUserAllowingPasswordChange(
    token: string,
  ): { userId: UserId; mustChangePassword: boolean } | null {
    if (token.length < 20 || token.length > 256) return null;
    return lookupSessionRaw(digestOf(token), true);
  }

  function sessionUser(token: string): UserId | null {
    const found = sessionUserAllowingPasswordChange(token);
    return found && !found.mustChangePassword ? found.userId : null;
  }

  function pendingPasswordChangeUser(token: string): UserId | null {
    const found = sessionUserAllowingPasswordChange(token);
    return found?.mustChangePassword ? found.userId : null;
  }

  function mustChangePassword(userId: UserId): boolean {
    return accountByUser.get(userId)?.must_change_password === 1;
  }

  function checkSession(digest: string, opts?: { touch?: boolean }): boolean {
    const found = lookupSessionRaw(digest, opts?.touch === true);
    return found !== null && !found.mustChangePassword;
  }

  function endSession(token: string): void {
    expireSession(digestOf(token));
  }

  function endAllSessions(userId: UserId): void {
    const rows = db
      .query<{ digest: string }, [string]>(
        "SELECT digest FROM sessions WHERE user_id = ?",
      )
      .all(userId);
    db.query("DELETE FROM sessions WHERE user_id = ?").run(userId);
    options.onRevoke?.(rows.map((r) => r.digest));
  }

  async function checkFactors(
    row: AccountRow | null | undefined,
    password: string,
    totp: string | undefined,
  ): Promise<"ok" | LoginFailure> {
    const verifier = row?.login_verifier ?? DUMMY_VERIFIER;
    if (password.length > MAX_PASSWORD) return "invalid";
    const passwordOk = await withHashSlot(() =>
      Bun.password.verify(password, verifier),
    );
    if (passwordOk === null) return "rate_limited";
    if (!row?.login_verifier || !passwordOk) return "invalid";
    if (row.totp_enabled !== 1) return "ok";
    if (!totp) return "totp_required";
    const seed = row.totp_vault_ref
      ? vault.get(row.user_id as UserId, row.totp_vault_ref)
      : null;
    const step = seed
      ? verifyTotp(seed, totp, now(), row.totp_last_step)
      : null;
    const used =
      step !== null &&
      db
        .query(
          "UPDATE accounts SET totp_last_step = ? WHERE user_id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)",
        )
        .run(step, row.user_id, step).changes === 1;
    return used ? "ok" : "invalid";
  }

  const isDisabled = (userId: string): boolean =>
    db
      .query<{ disabled: number }, [string]>(
        "SELECT disabled FROM users WHERE id = ?",
      )
      .get(userId)?.disabled !== 0;

  function sessionAuthTime(digest: string): number | null {
    const row = db
      .query<
        {
          created_at: number;
          auth_at: number | null;
          last_seen_at: number;
          expires_at: number;
        },
        [string]
      >(
        "SELECT created_at, auth_at, last_seen_at, expires_at FROM sessions WHERE digest = ?",
      )
      .get(digest);
    if (!row || !isAlive(row, now())) return null;
    return row.auth_at ?? row.created_at;
  }

  function recentAuth(digest: string): boolean {
    const authAt = sessionAuthTime(digest);
    return authAt !== null && now() - authAt < REAUTH_MS;
  }

  function trustedSession(digest: string): boolean {
    return checkSession(digest, { touch: false });
  }

  function markRecent(digest: string, authAt = now()): void {
    db.query(
      "UPDATE sessions SET auth_at = MAX(COALESCE(auth_at, created_at), ?) WHERE digest = ?",
    ).run(authAt, digest);
  }

  function sweepSessions(): void {
    const t = now();
    const rows = db
      .query<{ digest: string }, [number, number]>(
        "SELECT digest FROM sessions WHERE expires_at <= ? OR last_seen_at <= ?",
      )
      .all(t, t - SESSION_IDLE_MS);
    const ended = new Set(rows.map((r) => r.digest));
    if (ended.size > 0) {
      const del = db.query("DELETE FROM sessions WHERE digest = ?");
      for (const d of ended) del.run(d);
    }
    if (options.liveSessionDigests) {
      const exists = db.query<{ one: number }, [string]>(
        "SELECT 1 AS one FROM sessions WHERE digest = ?",
      );
      for (const d of options.liveSessionDigests()) {
        if (!ended.has(d) && !exists.get(d)) ended.add(d);
      }
    }
    if (ended.size > 0) options.onRevoke?.([...ended]);
  }

  async function verifyLogin(input: {
    loginName: string;
    password: string;
    totp?: string | undefined;
    ip: string;
  }): Promise<
    { ok: true; userId: UserId } | { ok: false; code: LoginFailure }
  > {
    const loginName = input.loginName.trim().toLowerCase().slice(0, 64);
    if (!ipAllowed(input.ip) || locked(loginName, input.ip)) {
      return { ok: false, code: "rate_limited" };
    }
    const row = accountByLogin.get(loginName);
    const r = await checkFactors(row, input.password, input.totp);
    if (r !== "ok" || !row) {
      if (r === "invalid") failed(loginName, input.ip);
      return { ok: false, code: r === "ok" ? "invalid" : r };
    }
    failures.delete(lockKey(loginName, input.ip));
    if (isDisabled(row.user_id)) return { ok: false, code: "invalid" };
    return { ok: true, userId: row.user_id as UserId };
  }

  function checkPassword(password: string): string | null {
    if (password.length < MIN_PASSWORD) {
      return `password: at least ${MIN_PASSWORD} characters`;
    }
    if (password.length > MAX_PASSWORD) return "password: too long";
    return null;
  }

  return {
    passkeySetupSkipped: (userId: UserId): boolean =>
      db
        .query<{ skipped: number }, [string]>(
          "SELECT passkey_setup_skipped AS skipped FROM accounts WHERE user_id = ?",
        )
        .get(userId)?.skipped === 1,

    skipPasskeySetup(userId: UserId): void {
      db.query(
        "UPDATE accounts SET passkey_setup_skipped = 1 WHERE user_id = ?",
      ).run(userId);
    },

    claimed,
    digestOf,
    startSession,
    sessionAuthTime,
    sessionUser,
    sessionUserAllowingPasswordChange,
    pendingPasswordChangeUser,
    mustChangePassword,
    endSession,
    endAllSessions,

    async setupAdmin(input: {
      loginName: string;
      password: string;
      ip: string;
      userAgent: string | null;
    }): Promise<
      | { ok: true; token: string; userId: UserId }
      | {
          ok: false;
          code: "claimed" | "invalid" | "taken" | "rate_limited";
          message: string;
        }
    > {
      if (claimed()) {
        return { ok: false, code: "claimed", message: "this Hub has an owner" };
      }
      if (!ipAllowed(input.ip)) {
        return {
          ok: false,
          code: "rate_limited",
          message: "too many tries from this address",
        };
      }
      const loginName = input.loginName.trim().toLowerCase();
      if (!LOGIN_NAME.test(loginName)) {
        return {
          ok: false,
          code: "invalid",
          message: "username: letters, digits, dot, dash or underscore",
        };
      }
      const weak = checkPassword(input.password);
      if (weak) return { ok: false, code: "invalid", message: weak };
      const verifier = await withHashSlot(() =>
        Bun.password.hash(input.password, { algorithm: "argon2id" }),
      );
      if (verifier === null) {
        return { ok: false, code: "rate_limited", message: "busy, try again" };
      }
      const t = now();
      const outcome = db
        .transaction(() => {
          if (accountByLogin.get(loginName)) return "taken" as const;
          const inserted = db
            .query(
              "INSERT INTO accounts (user_id, login_name, login_verifier, totp_vault_ref, totp_enabled, totp_last_step, created_at, updated_at) SELECT ?, ?, ?, NULL, 0, NULL, ?, ? WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE user_id = ?)",
            )
            .run(ownerId, loginName, verifier, t, t, ownerId);
          return inserted.changes === 1
            ? ("ok" as const)
            : ("claimed" as const);
        })
        .immediate();
      if (outcome === "claimed") {
        return { ok: false, code: "claimed", message: "this Hub has an owner" };
      }
      if (outcome === "taken") {
        return {
          ok: false,
          code: "taken",
          message: "username: that name is taken",
        };
      }
      logger.info("the first admin was created", { loginName });
      options.onClaimed?.();
      return {
        ok: true,
        token: startSession(ownerId, input.userAgent),
        userId: ownerId,
      };
    },

    async login(input: {
      loginName: string;
      password: string;
      totp?: string | undefined;
      ip: string;
      userAgent: string | null;
    }): Promise<LoginResult> {
      const r = await verifyLogin(input);
      return r.ok
        ? {
            ok: true,
            token: startSession(r.userId, input.userAgent),
            userId: r.userId,
            mustChangePassword: mustChangePassword(r.userId),
          }
        : r;
    },

    verifyLogin,

    async reauth(input: {
      token: string;
      password: string;
      totp?: string | undefined;
      ip: string;
    }): Promise<{ ok: true } | { ok: false; code: LoginFailure }> {
      const userId = sessionUser(input.token);
      const row = userId ? accountByUser.get(userId) : undefined;
      if (!row) return { ok: false, code: "invalid" };
      if (!ipAllowed(input.ip) || locked(row.login_name, input.ip)) {
        return { ok: false, code: "rate_limited" };
      }
      const r = await checkFactors(row, input.password, input.totp);
      if (r !== "ok") {
        if (r === "invalid") failed(row.login_name, input.ip);
        return { ok: false, code: r };
      }
      failures.delete(lockKey(row.login_name, input.ip));
      markRecent(digestOf(input.token));
      return { ok: true };
    },

    recentAuth,
    trustedSession,
    checkSession,
    markRecent,
    attemptAllowed: ipAllowed,
    sweepSessions,

    profile(userId: UserId): {
      loginName: string;
      displayName: string;
      totp: boolean;
      mustChangePassword: boolean;
      avatar?: string;
    } | null {
      const row = accountByUser.get(userId);
      if (!row) return null;
      const user = db
        .query<{ avatar: string | null; display_name: string }, [string]>(
          "SELECT avatar, display_name FROM users WHERE id = ?",
        )
        .get(userId);
      return {
        loginName: row.login_name,
        displayName: user?.display_name ?? row.login_name,
        totp: row.totp_enabled === 1,
        mustChangePassword: row.must_change_password === 1,
        ...(user?.avatar ? { avatar: user.avatar } : {}),
      };
    },

    beginTotp(userId: UserId): { secret: string; uri: string } | null {
      const row = accountByUser.get(userId);
      if (!row) return null;
      if (row.totp_vault_ref) vault.delete(userId, row.totp_vault_ref);
      const secret = newTotpSecret();
      const ref = vault.put(userId, "totp_seed", secret);
      db.query(
        "UPDATE accounts SET totp_vault_ref = ?, totp_enabled = 0, totp_last_step = NULL, updated_at = ? WHERE user_id = ?",
      ).run(ref, now(), userId);
      return { secret, uri: totpUri(secret, row.login_name) };
    },

    enableTotp(userId: UserId, code: string): boolean {
      const row = accountByUser.get(userId);
      if (!row?.totp_vault_ref || row.totp_enabled === 1) return false;
      const seed = vault.get(userId, row.totp_vault_ref);
      const step = seed ? verifyTotp(seed, code, now(), null) : null;
      if (step === null) return false;
      db.query(
        "UPDATE accounts SET totp_enabled = 1, totp_last_step = ?, updated_at = ? WHERE user_id = ?",
      ).run(step, now(), userId);
      return true;
    },

    async changePassword(
      userId: UserId,
      current: string,
      next: string,
      ip: string,
      userAgent: string | null = null,
    ): Promise<
      | { ok: true; sessionRotated: boolean; token?: string }
      | {
          ok: false;
          code: "invalid" | "rate_limited" | "conflict";
          message: string;
        }
    > {
      const row = accountByUser.get(userId);
      if (!row) {
        return { ok: false, code: "invalid", message: "no such account" };
      }
      if (!ipAllowed(ip) || locked(row.login_name, ip)) {
        return { ok: false, code: "rate_limited", message: "too many tries" };
      }
      const oldVerifier = row.login_verifier;
      const verified =
        oldVerifier !== null && current.length <= MAX_PASSWORD
          ? await withHashSlot(() => Bun.password.verify(current, oldVerifier))
          : false;
      if (verified === null) {
        return { ok: false, code: "rate_limited", message: "busy, try again" };
      }
      if (!verified) {
        failed(row.login_name, ip);
        return {
          ok: false,
          code: "invalid",
          message: "the current password is wrong",
        };
      }
      failures.delete(lockKey(row.login_name, ip));
      if (next === current) {
        return {
          ok: false,
          code: "invalid",
          message:
            "password: new password must be different from your current password",
        };
      }
      const weak = checkPassword(next);
      if (weak) return { ok: false, code: "invalid", message: weak };
      const verifier = await withHashSlot(() =>
        Bun.password.hash(next, { algorithm: "argon2id" }),
      );
      if (verifier === null) {
        return { ok: false, code: "rate_limited", message: "busy, try again" };
      }
      const updated = db
        .transaction(() => {
          const latest = accountByUser.get(userId);
          if (!latest || latest.login_verifier !== oldVerifier) {
            return { ok: false as const };
          }
          const wasForced = latest.must_change_password === 1;
          const res = db
            .query(
              "UPDATE accounts SET login_verifier = ?, must_change_password = 0, updated_at = ? WHERE user_id = ? AND login_verifier = ?",
            )
            .run(verifier, now(), userId, oldVerifier);
          if (res.changes !== 1) return { ok: false as const };
          return { ok: true as const, wasForced };
        })
        .immediate();
      if (!updated.ok) {
        return {
          ok: false,
          code: "conflict",
          message:
            "your password was changed or reset while you were updating it; sign in again",
        };
      }
      endAllSessions(userId);
      if (updated.wasForced) {
        const token = startSession(userId, userAgent);
        return { ok: true, sessionRotated: true, token };
      }
      return { ok: true, sessionRotated: false };
    },

    createInvite(
      ownerId: UserId,
    ):
      | { ok: true; token: string; inviteId: string; expiresAt: number }
      | { ok: false; message: string } {
      const t = now();
      const open = db
        .query<{ n: number }, [string, number]>(
          "SELECT count(*) AS n FROM invites WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
        )
        .get(ownerId, t);
      if ((open?.n ?? 0) >= MAX_OPEN_INVITES) {
        return { ok: false, message: "too many open invites; revoke some" };
      }
      const token = randomBytes(32).toString("base64url");
      const inviteId = `inv_${randomBytes(12).toString("hex")}`;
      db.query(
        "INSERT INTO invites (invite_id, user_id, digest, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      ).run(inviteId, ownerId, digestOf(token), t, t + INVITE_TTL_MS);
      logger.info("an invite was created", { inviteId });
      return { ok: true, token, inviteId, expiresAt: t + INVITE_TTL_MS };
    },

    listInvites(ownerId: UserId) {
      const t = now();
      return db
        .query<
          {
            invite_id: string;
            created_at: number;
            expires_at: number;
            used_at: number | null;
            revoked_at: number | null;
            used_by: string | null;
          },
          [string]
        >(
          `SELECT i.invite_id, i.created_at, i.expires_at, i.used_at, i.revoked_at, a.login_name AS used_by
           FROM invites i LEFT JOIN accounts a ON a.user_id = i.used_by_user_id
           WHERE i.user_id = ? ORDER BY i.created_at DESC LIMIT 100`,
        )
        .all(ownerId)
        .map((r) => ({
          inviteId: r.invite_id,
          createdAt: r.created_at,
          expiresAt: r.expires_at,
          status:
            r.used_at !== null
              ? ("used" as const)
              : r.revoked_at !== null
                ? ("revoked" as const)
                : r.expires_at <= t
                  ? ("expired" as const)
                  : ("open" as const),
          usedBy: r.used_by,
        }));
    },

    revokeInvite: (ownerId: UserId, inviteId: string): boolean =>
      db
        .query(
          "UPDATE invites SET revoked_at = ? WHERE invite_id = ? AND user_id = ? AND used_at IS NULL AND revoked_at IS NULL",
        )
        .run(now(), inviteId, ownerId).changes === 1,

    async acceptInvite(input: {
      token: string;
      loginName: string;
      password: string;
      ip: string;
      userAgent: string | null;
    }): Promise<
      | { ok: true; token: string; userId: UserId }
      | {
          ok: false;
          code: "bad_invite" | "invalid" | "taken" | "rate_limited";
          message: string;
        }
    > {
      if (isLocked(inviteFailures, `invite:${ipKey(input.ip)}`, INVITE_TRIES)) {
        return {
          ok: false,
          code: "rate_limited",
          message: "too many wrong invite links from this address",
        };
      }
      const digest = digestOf(input.token);
      const live = db
        .query<{ invite_id: string }, [string, number]>(
          "SELECT invite_id FROM invites WHERE digest = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
        )
        .get(digest, now());
      if (!live || input.token.length > 128) {
        countFailure(inviteFailures, `invite:${ipKey(input.ip)}`);
        return {
          ok: false,
          code: "bad_invite",
          message: "this invite link isn't valid any more; ask for a new one",
        };
      }
      const loginName = input.loginName.trim().toLowerCase();
      if (!LOGIN_NAME.test(loginName)) {
        return {
          ok: false,
          code: "invalid",
          message: "loginName: letters, digits, dot, dash or underscore",
        };
      }
      const weak = checkPassword(input.password);
      if (weak) return { ok: false, code: "invalid", message: weak };
      if (accountByLogin.get(loginName)) {
        countFailure(inviteFailures, `invite:${ipKey(input.ip)}`);
        return { ok: false, code: "taken", message: "that name is taken" };
      }
      const verifier = await withHashSlot(() =>
        Bun.password.hash(input.password, { algorithm: "argon2id" }),
      );
      if (verifier === null) {
        return { ok: false, code: "rate_limited", message: "busy, try again" };
      }
      const userId = newId("user") as UserId;
      const created = db.transaction(() => {
        if (accountByLogin.get(loginName)) return "taken" as const;
        const at = now();
        const spent = db
          .query(
            "UPDATE invites SET used_at = ? WHERE invite_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
          )
          .run(at, live.invite_id, at).changes;
        if (spent !== 1) return "gone" as const;
        db.query(
          "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, ?, 'member', ?, 0)",
        ).run(userId, loginName, at);
        db.query(
          "INSERT INTO accounts (user_id, login_name, login_verifier, totp_vault_ref, totp_enabled, totp_last_step, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, NULL, ?, ?)",
        ).run(userId, loginName, verifier, at, at);
        db.query(
          "UPDATE invites SET used_by_user_id = ? WHERE invite_id = ?",
        ).run(userId, live.invite_id);
        return "ok" as const;
      })();
      if (created === "taken") {
        return { ok: false, code: "taken", message: "that name is taken" };
      }
      if (created === "gone") {
        return {
          ok: false,
          code: "bad_invite",
          message: "this invite link isn't valid any more; ask for a new one",
        };
      }
      logger.info("a member joined", { userId });
      try {
        options.onMemberCreated?.(userId);
      } catch (err) {
        logger.error("setting up a new member failed", { userId, err });
      }
      return {
        ok: true,
        token: startSession(userId, input.userAgent),
        userId,
      };
    },

    listMembers(): MemberSummary[] {
      return db
        .query<
          {
            user_id: string;
            login_name: string;
            display_name: string;
            avatar: string | null;
            role: string;
            disabled: number;
            must_change_password: number;
            created_at: number;
          },
          []
        >(
          `SELECT a.user_id, a.login_name, u.display_name, u.avatar, u.role, u.disabled,
                  a.must_change_password, a.created_at
           FROM accounts a JOIN users u ON u.id = a.user_id
           WHERE u.deleted_at IS NULL
           ORDER BY a.created_at`,
        )
        .all()
        .map((r) => ({
          userId: r.user_id as UserId,
          loginName: r.login_name,
          displayName: r.display_name,
          ...(r.avatar !== null ? { avatar: r.avatar } : {}),
          role: r.role === "owner" ? ("owner" as const) : ("member" as const),
          disabled: r.disabled === 1,
          mustChangePassword: r.must_change_password === 1,
          createdAt: r.created_at,
        }));
    },

    async createMember(input: {
      loginName: string;
      displayName?: string | undefined;
    }): Promise<
      | { ok: true; member: MemberSummary; temporaryPassphrase: string }
      | {
          ok: false;
          code: "invalid" | "taken" | "rate_limited";
          message: string;
        }
    > {
      const loginName = input.loginName.trim().toLowerCase();
      if (!LOGIN_NAME.test(loginName)) {
        return {
          ok: false,
          code: "invalid",
          message: "loginName: letters, digits, dot, dash or underscore",
        };
      }
      const rawDisplay = (input.displayName ?? "").trim();
      const displayName = rawDisplay.length > 0 ? rawDisplay : loginName;
      if (
        displayName.length > MAX_DISPLAY_NAME ||
        CONTROL_CHARS.test(displayName)
      ) {
        return {
          ok: false,
          code: "invalid",
          message: `displayName: up to ${MAX_DISPLAY_NAME} printable characters`,
        };
      }
      if (accountByLogin.get(loginName)) {
        return { ok: false, code: "taken", message: "that name is taken" };
      }
      const temporaryPassphrase = generateTemporaryPassphrase();
      const verifier = await withHashSlot(() =>
        Bun.password.hash(temporaryPassphrase, { algorithm: "argon2id" }),
      );
      if (verifier === null) {
        return { ok: false, code: "rate_limited", message: "busy, try again" };
      }
      const userId = newId("user") as UserId;
      const at = now();
      const outcome = db
        .transaction(() => {
          if (accountByLogin.get(loginName)) return "taken" as const;
          db.query(
            "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, ?, 'member', ?, 0)",
          ).run(userId, displayName, at);
          db.query(
            "INSERT INTO accounts (user_id, login_name, login_verifier, totp_vault_ref, totp_enabled, totp_last_step, must_change_password, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, NULL, 1, ?, ?)",
          ).run(userId, loginName, verifier, at, at);
          return "ok" as const;
        })
        .immediate();
      if (outcome === "taken") {
        return { ok: false, code: "taken", message: "that name is taken" };
      }
      logger.info("a member account was created", { userId });
      try {
        options.onMemberCreated?.(userId);
      } catch (err) {
        logger.error("setting up a new member failed", { userId, err });
      }
      return {
        ok: true,
        member: {
          userId,
          loginName,
          displayName,
          role: "member",
          disabled: false,
          mustChangePassword: true,
          createdAt: at,
        },
        temporaryPassphrase,
      };
    },

    async resetMemberPassword(
      userId: UserId,
      opts?: { clearTotp?: boolean },
    ): Promise<
      | { ok: true; temporaryPassphrase: string }
      | {
          ok: false;
          code: "owner_protected" | "unknown" | "rate_limited";
          message: string;
        }
    > {
      if (userId === ownerId) {
        return {
          ok: false,
          code: "owner_protected",
          message: "cannot reset the Hub owner's password here",
        };
      }
      const user = db
        .query<{ role: string; deleted_at: number | null }, [string]>(
          "SELECT role, deleted_at FROM users WHERE id = ?",
        )
        .get(userId);
      const acct = accountByUser.get(userId);
      if (!user || user.deleted_at !== null || !acct) {
        return { ok: false, code: "unknown", message: "no such user" };
      }
      if (user.role === "owner") {
        return {
          ok: false,
          code: "owner_protected",
          message: "cannot reset the Hub owner's password here",
        };
      }
      const temporaryPassphrase = generateTemporaryPassphrase();
      const verifier = await withHashSlot(() =>
        Bun.password.hash(temporaryPassphrase, { algorithm: "argon2id" }),
      );
      if (verifier === null) {
        return { ok: false, code: "rate_limited", message: "busy, try again" };
      }
      const clearTotp = opts?.clearTotp === true;
      const result = db
        .transaction(() => {
          const currentUser = db
            .query<{ role: string; deleted_at: number | null }, [string]>(
              "SELECT role, deleted_at FROM users WHERE id = ?",
            )
            .get(userId);
          const currentAcct = accountByUser.get(userId);
          if (!currentUser || currentUser.deleted_at !== null || !currentAcct) {
            return { ok: false as const, code: "unknown" as const };
          }
          if (currentUser.role === "owner") {
            return { ok: false as const, code: "owner_protected" as const };
          }
          if (clearTotp) {
            db.query(
              `UPDATE accounts
                  SET login_verifier = ?,
                      must_change_password = 1,
                      totp_vault_ref = NULL,
                      totp_enabled = 0,
                      totp_last_step = NULL,
                      updated_at = ?
                WHERE user_id = ?`,
            ).run(verifier, now(), userId);
          } else {
            db.query(
              "UPDATE accounts SET login_verifier = ?, must_change_password = 1, updated_at = ? WHERE user_id = ?",
            ).run(verifier, now(), userId);
          }
          return {
            ok: true as const,
            loginName: currentAcct.login_name,
            oldTotpRef: clearTotp ? currentAcct.totp_vault_ref : null,
          };
        })
        .immediate();
      if (!result.ok) {
        return result.code === "owner_protected"
          ? {
              ok: false,
              code: "owner_protected",
              message: "cannot reset the Hub owner's password here",
            }
          : { ok: false, code: "unknown", message: "no such user" };
      }
      if (result.oldTotpRef) {
        vault.delete(userId, result.oldTotpRef);
      }
      const lockPrefix = `${result.loginName}\u0000`;
      for (const key of [...failures.keys()]) {
        if (key.startsWith(lockPrefix)) failures.delete(key);
      }
      endAllSessions(userId);
      options.onUserDisabled?.(userId);
      logger.info("a member password was reset", { userId, clearTotp });
      return { ok: true, temporaryPassphrase };
    },

    deleteMember(
      userId: UserId,
    ):
      | { ok: true }
      | { ok: false; code: "owner_protected" | "unknown"; message: string } {
      if (userId === ownerId) {
        return {
          ok: false,
          code: "owner_protected",
          message: "cannot delete the Hub owner",
        };
      }
      const user = db
        .query<{ role: string; deleted_at: number | null }, [string]>(
          "SELECT role, deleted_at FROM users WHERE id = ?",
        )
        .get(userId);
      if (!user || user.deleted_at !== null) {
        return { ok: false, code: "unknown", message: "no such user" };
      }
      if (user.role === "owner") {
        return {
          ok: false,
          code: "owner_protected",
          message: "cannot delete the Hub owner",
        };
      }
      const acct = accountByUser.get(userId);
      const sessionDigests = db
        .query<{ digest: string }, [string]>(
          "SELECT digest FROM sessions WHERE user_id = ?",
        )
        .all(userId)
        .map((r) => r.digest);
      const deleted = options.onUserDeleted
        ? options.onUserDeleted(userId)
        : db
            .query(
              "DELETE FROM users WHERE id = ? AND role != 'owner' AND deleted_at IS NULL",
            )
            .run(userId).changes === 1;
      if (!deleted) {
        return { ok: false, code: "unknown", message: "no such user" };
      }
      if (acct?.login_name) {
        const lockPrefix = `${acct.login_name}\u0000`;
        for (const key of [...failures.keys()]) {
          if (key.startsWith(lockPrefix)) failures.delete(key);
        }
      }
      if (sessionDigests.length > 0) {
        options.onRevoke?.(sessionDigests);
      }
      options.onUserDisabled?.(userId);
      logger.info("a member was deleted", { userId });
      return { ok: true };
    },

    setDisabled(userId: UserId, disabled: boolean): boolean {
      if (userId === ownerId) return false;
      const changed =
        db
          .query(
            "UPDATE users SET disabled = ? WHERE id = ? AND role != 'owner' AND deleted_at IS NULL AND disabled != ?",
          )
          .run(disabled ? 1 : 0, userId, disabled ? 1 : 0).changes === 1;
      if (changed && disabled) {
        endAllSessions(userId);
        options.onUserDisabled?.(userId);
        logger.info("a member was disabled", { userId });
      }
      return changed;
    },

    roleOf(userId: UserId): "owner" | "member" | null {
      const row = db
        .query<
          { role: string; disabled: number; deleted_at: number | null },
          [string]
        >("SELECT role, disabled, deleted_at FROM users WHERE id = ?")
        .get(userId);
      if (!row || row.disabled === 1 || row.deleted_at !== null) return null;
      return row.role === "owner" ? "owner" : "member";
    },

    resetOwner(): void {
      const row = accountByUser.get(ownerId);
      if (row?.totp_vault_ref) vault.delete(ownerId, row.totp_vault_ref);
      db.query("DELETE FROM passkeys WHERE user_id = ?").run(ownerId);
      db.query("DELETE FROM accounts WHERE user_id = ?").run(ownerId);
      endAllSessions(ownerId);
    },
  };
}

export type Accounts = ReturnType<typeof createAccounts>;

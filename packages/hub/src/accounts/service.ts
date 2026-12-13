/**
 * Accounts and sessions (H-10). Sign-in is **password + optional TOTP** (decided 2026-10-08),
 * or a passkey (`passkeys.ts`). Rules that hold throughout:
 *
 * - **First admin (W-01).** On a Hub whose owner has no login, the first visitor creates it
 *   (`setupAdmin`): one compare-and-set insert, so two racing visitors make exactly one owner.
 *   There is no claim code; a new Hub stays private until set up (threat model T1.01). The
 *   owner is M1's bootstrap user, so its data carries over.
 * - **Secrets at rest.** The password only as an argon2id verifier (`Bun.password`), the TOTP
 *   seed only in the vault, a session only as the SHA-256 digest of its token.
 * - **Sessions** are 256-bit random tokens, expire (absolute and idle), and are revoked one by
 *   one or all at once; `onRevoke` closes their live connections (INV-17).
 * - **Guessing** is slowed per address and per login name, and a wrong login name costs the
 *   same password hash as a right one, so timing doesn't tell which names exist.
 * - Errors name the outcome, never the value.
 */
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { newId, type UserId } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { addressGroup } from "../net/client-address.ts";
import type { Vault } from "../vault/index.ts";
import { newTotpSecret, totpUri, verifyTotp } from "./totp.ts";

export const SESSION_TTL_MS = 30 * 24 * 3600_000;
/** OB-94 (Sarel 2026-11-05): a browser left unused for 3 days signs in again. */
export const SESSION_IDLE_MS = 3 * 24 * 3600_000;
export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 1024;
/** How long an invite link works (H-11). */
export const INVITE_TTL_MS = 7 * 24 * 3600_000;
/** Open invites one owner may have at once. */
const MAX_OPEN_INVITES = 20;
/**
 * How long a sign-in or re-authentication counts for the changes that give someone a lasting
 * way in or send the user's data somewhere new (step-up, T1.02; OB-94 `STRICT_STEP_UP`).
 */
export const REAUTH_MS = 10 * 60_000;
const LOGIN_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Wrong invite links (or taken names probed through one) one address gets. */
const INVITE_TRIES = 10;
/** Entries kept per throttle map; past it the oldest goes, never the whole map. */
const MAX_TRACKED = 10_000;
/** argon2id costs ~64 MiB and real CPU: at most this many at once, this many queued. */
const MAX_HASHING = 4;
const MAX_HASH_QUEUE = 64;
const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60_000;
const PER_IP_PER_MIN = 20;
/** Spent on an unknown login name, so it takes as long as a wrong password. */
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
}

export type LoginFailure = "invalid" | "totp_required" | "rate_limited";
export type LoginResult =
  | { ok: true; token: string; userId: UserId }
  | { ok: false; code: LoginFailure };

export interface AccountsOptions {
  db: Database;
  vault: Pick<Vault, "put" | "get" | "delete">;
  logger: Logger;
  /** The user the first admin's login is for: M1's bootstrap owner. */
  ownerId: UserId;
  now?: () => number;
  /** The first admin was just created: close token-signed-in connections (R11). */
  onClaimed?: () => void;
  /** A member account was created from an invite (H-11): give them their defaults. */
  onMemberCreated?: (userId: UserId) => void;
  /** A user was disabled: cut off what isn't a session (their devices' connections). */
  onUserDisabled?: (userId: UserId) => void;
  /** Close live connections of these session digests (INV-17). */
  onRevoke?: (digests: readonly string[]) => void;
  /**
   * OB-94: digests with currently open WebSocket connections, so `sweepSessions` can also
   * close any socket whose session row was already removed.
   */
  liveSessionDigests?: () => Iterable<string>;
}

const digestOf = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export function createAccounts(options: AccountsOptions) {
  const { db, vault, logger, ownerId } = options;
  const now = options.now ?? Date.now;

  const accountByLogin = db.query<AccountRow, [string]>(
    "SELECT user_id, login_name, login_verifier, totp_vault_ref, totp_enabled, totp_last_step FROM accounts WHERE login_name = ?",
  );
  const accountByUser = db.query<AccountRow, [string]>(
    "SELECT user_id, login_name, login_verifier, totp_vault_ref, totp_enabled, totp_last_step FROM accounts WHERE user_id = ?",
  );

  // ── Claim ─────────────────────────────────────────────────────────────────────
  // Claimed means the owner has a login, not that anyone does: with members present, owner
  // recovery must still reopen the claim (H-11 review MEDIUM 2).
  const ownerAccount = db.query<{ n: number }, [string]>(
    "SELECT count(*) AS n FROM accounts WHERE user_id = ?",
  );
  const claimed = () => (ownerAccount.get(ownerId)?.n ?? 0) > 0;

  // ── Throttling ────────────────────────────────────────────────────────────────
  // Locks are per (login name, address), so a stranger guessing elsewhere can't lock the owner
  // out (review F2). Maps evict their oldest entry, so a flood can't reset a lock by filling one.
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
  /**
   * The throttles' key for an address: an IPv6 caller by its /64 (one host holds a whole
   * prefix), an IPv4 one as is. Done here, once, so every caller (the web sign-in and a
   * device's `device.enroll`, RA-02) shares the same counters whatever form it passes
   * (Sol's review of #418).
   */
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
  function isLocked(
    m: Map<string, { n: number; until: number }>,
    key: string,
    after: number,
  ): boolean {
    const f = m.get(key);
    return f !== undefined && f.n >= after && now() < f.until;
  }
  function countFailure(
    m: Map<string, { n: number; until: number }>,
    key: string,
  ): void {
    const f = m.get(key);
    const n = f && now() < f.until ? f.n + 1 : 1;
    keep(m, key, { n, until: now() + LOCK_MS });
  }
  const locked = (loginName: string, ip: string) =>
    isLocked(failures, lockKey(loginName, ip), LOCK_AFTER);
  const failed = (loginName: string, ip: string) =>
    countFailure(failures, lockKey(loginName, ip));

  // Unauthenticated requests can each start an argon2id hash: bound how many run at once,
  // and refuse (as rate limited) past a short queue, so a flood costs time, not memory.
  let hashing = 0;
  const hashQueue: (() => void)[] = [];
  async function withHashSlot<T>(work: () => Promise<T>): Promise<T | null> {
    if (hashing >= MAX_HASHING) {
      if (hashQueue.length >= MAX_HASH_QUEUE) return null;
      // The slot is handed over by the finishing hash, so the count never overshoots.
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

  // ── Sessions ──────────────────────────────────────────────────────────────────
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

  /** OB-94: one liveness rule across HTTP, WebSocket and sweep (3d idle, 30d absolute). */
  const isAlive = (
    row: { last_seen_at: number; expires_at: number },
    t: number,
  ): boolean => t < row.expires_at && t - row.last_seen_at < SESSION_IDLE_MS;

  /**
   * Deletes an expired session row and notifies `onRevoke` so every live socket for that
   * session is closed and push subscriptions are removed immediately (INV-17, OB-94).
   */
  function expireSession(digest: string): void {
    db.query("DELETE FROM sessions WHERE digest = ?").run(digest);
    options.onRevoke?.([digest]);
  }

  /**
   * The user a session token belongs to, or null (unknown, expired or idle too long).
   * HTTP-time idle or absolute expiry closes the session's live sockets too (OB-94).
   */
  function sessionUser(token: string): UserId | null {
    if (token.length < 20 || token.length > 256) return null;
    const digest = digestOf(token);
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
    if (t - row.last_seen_at > 60_000) {
      db.query("UPDATE sessions SET last_seen_at = ? WHERE digest = ?").run(
        t,
        digest,
      );
    }
    return row.user_id as UserId;
  }

  /**
   * OB-94: checks whether a session digest is still alive (within both `SESSION_IDLE_MS`
   * and `SESSION_TTL_MS`). If it has expired, deletes the row and closes its live sockets
   * immediately. When `touch` is true (user-originated requests — never heartbeats/pings
   * or background polls), refreshes `last_seen_at` with the same 60-second write throttle
   * as `sessionUser`.
   */
  function checkSession(digest: string, opts?: { touch?: boolean }): boolean {
    const row = db
      .query<{ last_seen_at: number; expires_at: number }, [string]>(
        "SELECT last_seen_at, expires_at FROM sessions WHERE digest = ?",
      )
      .get(digest);
    if (!row) return false;
    const t = now();
    if (!isAlive(row, t)) {
      expireSession(digest);
      return false;
    }
    if (opts?.touch && t - row.last_seen_at > 60_000) {
      db.query("UPDATE sessions SET last_seen_at = ? WHERE digest = ?").run(
        t,
        digest,
      );
    }
    return true;
  }

  function endSession(token: string): void {
    const digest = digestOf(token);
    db.query("DELETE FROM sessions WHERE digest = ?").run(digest);
    options.onRevoke?.([digest]);
  }

  /** Every session of a user, for "sign out everywhere" and a password change. */
  function endAllSessions(userId: UserId): void {
    const rows = db
      .query<{ digest: string }, [string]>(
        "SELECT digest FROM sessions WHERE user_id = ?",
      )
      .all(userId);
    db.query("DELETE FROM sessions WHERE user_id = ?").run(userId);
    options.onRevoke?.(rows.map((r) => r.digest));
  }

  /**
   * Password, then TOTP when it is on. A missing account costs the same hash as a wrong
   * password, so timing doesn't tell which names exist. A TOTP step is spent by
   * compare-and-set, so a code can't be used twice even by two racing requests.
   */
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

  /** The session proved who it is within `REAUTH_MS` (at sign-in or by `reauth`). */
  function recentAuth(digest: string): boolean {
    const authAt = sessionAuthTime(digest);
    return authAt !== null && now() - authAt < REAUTH_MS;
  }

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

  /**
   * OB-94: a live session (within both `SESSION_IDLE_MS` and `SESSION_TTL_MS`) is a trusted
   * browser for everyday / narrowing step-up changes. An idle or expired session is ended
   * and its live sockets closed immediately.
   */
  function trustedSession(digest: string): boolean {
    return checkSession(digest, { touch: false });
  }

  /** Only after the session's user proved who they are again (password or passkey). */
  function markRecent(digest: string, authAt = now()): void {
    db.query(
      "UPDATE sessions SET auth_at = MAX(COALESCE(auth_at, created_at), ?) WHERE digest = ?",
    ).run(authAt, digest);
  }

  /**
   * OB-94: ends every session past its absolute expiry (`SESSION_TTL_MS`) or idle for
   * `SESSION_IDLE_MS`, and closes its live sockets (review F4, INV-17). An open socket that
   * only answers heartbeats is NOT exempt: user-originated HTTP and WebSocket requests refresh
   * `last_seen_at` via `sessionUser` / `checkSession`, while pings/heartbeats do not. Also
   * closes any live socket whose session row is already missing.
   */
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
    // A disabled member's right password still signs nobody in (H-11).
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
    passkeySetupSkipped(userId: UserId): boolean {
      return (
        db
          .query<{ skipped: number }, [string]>(
            "SELECT passkey_setup_skipped AS skipped FROM accounts WHERE user_id = ?",
          )
          .get(userId)?.skipped === 1
      );
    },

    skipPasskeySetup(userId: UserId): void {
      db.query(
        "UPDATE accounts SET passkey_setup_skipped = 1 WHERE user_id = ?",
      ).run(userId);
    },

    claimed,
    digestOf,
    /** Only after a credential was verified for `userId` (the passkey routes). */
    startSession,
    sessionAuthTime,
    sessionUser,
    endSession,
    endAllSessions,

    /**
     * W-01: the first visitor to an unclaimed Hub creates the owner's login and is signed in.
     * Throttled like a login. The insert is a compare-and-set on "the owner has no login" in
     * an immediate transaction, so of two racing visitors (or two Hub processes) exactly one
     * becomes the owner and the other gets `claimed`.
     */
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
          // After owner recovery, members keep their names (H-11).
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
      // Token connections opened before the claim were the owner during setup; the token is
      // no owner now (R11), so they go too (review F1).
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
      if (!r.ok) return r;
      return {
        ok: true,
        token: startSession(r.userId, input.userAgent),
        userId: r.userId,
      };
    },

    /**
     * The sign-in check without a session (RA-02: a device joining with the account's
     * password). Same throttle, lockout and answers as `login`, so it is no softer a target.
     */
    verifyLogin,

    /**
     * Step-up (T1.02): the signed-in user proves it again with their password (and TOTP),
     * which makes the session `recentAuth` for `REAUTH_MS`. Throttled like a login.
     */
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
    /** Counts one unauthenticated attempt from `ip` (passkey sign-in starts share the budget). */
    attemptAllowed: ipAllowed,
    sweepSessions,

    /** What the account page shows. Never a secret. */
    profile(
      userId: UserId,
    ): { loginName: string; totp: boolean; avatar?: string } | null {
      const row = accountByUser.get(userId);
      if (!row) return null;
      const user = db
        .query<{ avatar: string | null }, [string]>(
          "SELECT avatar FROM users WHERE id = ?",
        )
        .get(userId);
      return {
        loginName: row.login_name,
        totp: row.totp_enabled === 1,
        ...(user?.avatar ? { avatar: user.avatar } : {}),
      };
    },

    /** Starts TOTP enrolment: a new seed, not yet required until `enableTotp` confirms it. */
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

    /** Turns TOTP on once the user shows a code from the new seed. */
    enableTotp(userId: UserId, code: string): boolean {
      const row = accountByUser.get(userId);
      // Once on, re-confirming would reset the replay guard (review F7): begin again instead.
      if (!row?.totp_vault_ref || row.totp_enabled === 1) return false;
      const seed = vault.get(userId, row.totp_vault_ref);
      const step = seed ? verifyTotp(seed, code, now(), null) : null;
      if (step === null) return false;
      db.query(
        "UPDATE accounts SET totp_enabled = 1, totp_last_step = ?, updated_at = ? WHERE user_id = ?",
      ).run(step, now(), userId);
      return true;
    },

    /** Changes the password and signs out every session, this one included. */
    async changePassword(
      userId: UserId,
      current: string,
      next: string,
      ip: string,
    ): Promise<
      | { ok: true }
      | { ok: false; code: "invalid" | "rate_limited"; message: string }
    > {
      const row = accountByUser.get(userId);
      if (!row) {
        return { ok: false, code: "invalid", message: "no such account" };
      }
      // A stolen session must not get a free password oracle (review F3): throttled and
      // locked like a login.
      if (!ipAllowed(ip) || locked(row.login_name, ip)) {
        return { ok: false, code: "rate_limited", message: "too many tries" };
      }
      const verified =
        row.login_verifier !== null && current.length <= MAX_PASSWORD
          ? await withHashSlot(() =>
              Bun.password.verify(current, row.login_verifier ?? ""),
            )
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
      const weak = checkPassword(next);
      if (weak) return { ok: false, code: "invalid", message: weak };
      const verifier = await withHashSlot(() =>
        Bun.password.hash(next, { algorithm: "argon2id" }),
      );
      if (verifier === null) {
        return { ok: false, code: "rate_limited", message: "busy, try again" };
      }
      db.query(
        "UPDATE accounts SET login_verifier = ?, updated_at = ? WHERE user_id = ?",
      ).run(verifier, now(), userId);
      endAllSessions(userId);
      return { ok: true };
    },

    // ── Invites and members (H-11) ──────────────────────────────────────────────

    /** A new single-use invite. The token is shown once, to the owner; only its digest stays. */
    createInvite(ownerId: UserId):
      | { ok: true; token: string; inviteId: string; expiresAt: number }
      | {
          ok: false;
          message: string;
        } {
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

    /** This owner's invites, newest first. Never the token (only its digest exists). */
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

    revokeInvite(ownerId: UserId, inviteId: string): boolean {
      return (
        db
          .query(
            "UPDATE invites SET revoked_at = ? WHERE invite_id = ? AND user_id = ? AND used_at IS NULL AND revoked_at IS NULL",
          )
          .run(now(), inviteId, ownerId).changes === 1
      );
    },

    /**
     * Creates a member from an invite and signs them in. The invite is spent in the same
     * transaction that creates the account, so it works once even under races, and a
     * refused account (a taken name) leaves it usable. Wrong tokens are throttled per address.
     */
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
      const t = now();
      const live = db
        .query<{ invite_id: string }, [string, number]>(
          "SELECT invite_id FROM invites WHERE digest = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
        )
        .get(digest, t);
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
        // Counted like a wrong token: an invite link must not list who has an account
        // (H-11 review LOW 2).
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

    /** Everyone with an account, for the owner's People page. */
    listMembers() {
      return db
        .query<
          {
            user_id: string;
            login_name: string;
            avatar: string | null;
            role: string;
            disabled: number;
            created_at: number;
          },
          []
        >(
          `SELECT a.user_id, a.login_name, u.avatar, u.role, u.disabled, a.created_at
           FROM accounts a JOIN users u ON u.id = a.user_id ORDER BY a.created_at`,
        )
        .all()
        .map((r) => ({
          userId: r.user_id as UserId,
          loginName: r.login_name,
          ...(r.avatar !== null ? { avatar: r.avatar } : {}),
          role: r.role === "owner" ? ("owner" as const) : ("member" as const),
          disabled: r.disabled === 1,
          createdAt: r.created_at,
        }));
    },

    /**
     * Disables or re-enables a member. Disabling ends every session and live connection of
     * theirs at once (INV-17). The owner can't be disabled: recovery is `BOKY_RECOVER_OWNER`.
     */
    setDisabled(userId: UserId, disabled: boolean): boolean {
      if (userId === ownerId) return false;
      const changed =
        db
          .query(
            "UPDATE users SET disabled = ? WHERE id = ? AND role != 'owner' AND disabled != ?",
          )
          .run(disabled ? 1 : 0, userId, disabled ? 1 : 0).changes === 1;
      if (changed && disabled) {
        endAllSessions(userId);
        options.onUserDisabled?.(userId);
        logger.info("a member was disabled", { userId });
      }
      return changed;
    },

    /** The role of a signed-in user, for owner-only routes. */
    roleOf(userId: UserId): "owner" | "member" | null {
      const row = db
        .query<{ role: string; disabled: number }, [string]>(
          "SELECT role, disabled FROM users WHERE id = ?",
        )
        .get(userId);
      if (!row || row.disabled === 1) return null;
      return row.role === "owner" ? "owner" : "member";
    },

    /**
     * Owner recovery (OQ-11): drops the owner's login, so the Hub is open for setup again and
     * the next visitor becomes its admin (W-01). Only someone who can restart the Hub with
     * `BOKY_RECOVER_OWNER=1` can do this, which makes "can restart the Hub" equal "is owner":
     * written down in the threat model.
     */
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

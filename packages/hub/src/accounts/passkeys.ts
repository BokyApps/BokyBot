/**
 * Passkeys (H-10 stage 2): WebAuthn credentials as a sign-in method beside the password.
 *
 * - A signed-in user registers one; anyone can then sign in with it (discoverable
 *   credentials, so no login name is typed and none is revealed).
 * - Every ceremony is bound to this Hub: the RP ID is the request's host name and the origin
 *   its `Origin`, which the routes have already checked against `Host` (T1.04). A credential
 *   made for another site, or an assertion signed for another origin, fails verification.
 * - User verification is required, so a passkey stands alone: it is the second factor too,
 *   and replaces password + TOTP rather than adding to it.
 * - A challenge is random, single use (taken out before verifying) and expires.
 * - A signature counter that goes backwards means a cloned authenticator: refused (T1.02).
 * - Browsers refuse WebAuthn on an IP-address origin, so a Hub reached as `127.0.0.1` or a
 *   LAN IP has no passkeys; `localhost` and real host names do.
 */
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { UserId } from "@bokybot/protocol";
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_PENDING = 1000;
export const MAX_PASSKEYS = 20;
const RP_NAME = "BokyBot";

/** Where a ceremony runs: from the request's `Host` and `Origin`. */
export interface RelyingParty {
  id: string;
  origin: string;
}

/** The RP for a request, or null when its host can't carry passkeys (an IP address). */
export function relyingParty(origin: string): RelyingParty | null {
  try {
    const u = new URL(origin);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (!host || isIP(host) !== 0) return null;
    return { id: host, origin: u.origin };
  } catch {
    return null;
  }
}

export interface PasskeyInfo {
  id: string;
  label: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

interface PasskeyRow {
  passkey_id: string;
  user_id: string;
  public_key: Uint8Array;
  sign_count: number;
  transports: string | null;
}

interface Pending {
  challenge: string;
  rp: RelyingParty;
  userId: UserId | null;
  expires: number;
}

export interface PasskeysOptions {
  db: Database;
  now?: () => number;
}

export function createPasskeys(options: PasskeysOptions) {
  const { db } = options;
  const now = options.now ?? Date.now;
  // Sign-in ceremonies can be opened by anyone; registrations only by a signed-in user. Kept
  // apart so a flood of the first can't push out the second (review F6).
  const pendingLogin = new Map<string, Pending>();
  const pendingRegister = new Map<string, Pending>();
  const mapFor = (userId: UserId | null) =>
    userId === null ? pendingLogin : pendingRegister;

  const byId = db.query<PasskeyRow, [string]>(
    "SELECT passkey_id, user_id, public_key, sign_count, transports FROM passkeys WHERE passkey_id = ?",
  );
  const ofUser = db.query<
    PasskeyRow & {
      label: string | null;
      created_at: number;
      last_used_at: number | null;
    },
    [string]
  >(
    "SELECT passkey_id, user_id, public_key, sign_count, transports, label, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at",
  );
  const loginName = db.query<{ login_name: string }, [string]>(
    "SELECT login_name FROM accounts WHERE user_id = ?",
  );

  function hold(p: Omit<Pending, "expires">): string {
    const t = now();
    const pending = mapFor(p.userId);
    for (const [k, v] of pending) if (v.expires <= t) pending.delete(k);
    // Unauthenticated callers can open login ceremonies: bound the memory they cost.
    if (pending.size >= MAX_PENDING) {
      const oldest = pending.keys().next().value;
      if (oldest !== undefined) pending.delete(oldest);
    }
    const id = randomBytes(16).toString("base64url");
    pending.set(id, { ...p, expires: t + CHALLENGE_TTL_MS });
    return id;
  }
  /** Takes a ceremony out (single use), if it is live and matches. */
  function take(id: string, rp: RelyingParty, userId: UserId | null) {
    const pending = mapFor(userId);
    const p = pending.get(id);
    pending.delete(id);
    if (!p || p.expires <= now()) return null;
    if (p.rp.id !== rp.id || p.rp.origin !== rp.origin) return null;
    if (p.userId !== userId) return null;
    return p;
  }
  const transportsOf = (row: PasskeyRow) => {
    try {
      const t: unknown = row.transports ? JSON.parse(row.transports) : null;
      return Array.isArray(t)
        ? (t.filter((x) => typeof x === "string") as string[])
        : [];
    } catch {
      return [];
    }
  };

  return {
    list(userId: UserId): PasskeyInfo[] {
      return ofUser.all(userId).map((r) => ({
        id: r.passkey_id,
        label: r.label,
        createdAt: r.created_at,
        lastUsedAt: r.last_used_at,
      }));
    },

    remove(userId: UserId, passkeyId: string): boolean {
      return (
        db
          .query("DELETE FROM passkeys WHERE passkey_id = ? AND user_id = ?")
          .run(passkeyId, userId).changes === 1
      );
    },

    async registerOptions(userId: UserId, rp: RelyingParty) {
      const name = loginName.get(userId)?.login_name;
      if (!name) return null;
      const existing = ofUser.all(userId);
      if (existing.length >= MAX_PASSKEYS) return null;
      const options = await generateRegistrationOptions({
        rpName: RP_NAME,
        rpID: rp.id,
        userName: name,
        userID: new TextEncoder().encode(userId),
        attestationType: "none",
        excludeCredentials: existing.map((r) => ({
          id: r.passkey_id,
          transports: transportsOf(r),
        })),
        authenticatorSelection: {
          residentKey: "required",
          userVerification: "required",
        },
      });
      const ceremony = hold({ challenge: options.challenge, rp, userId });
      return { ceremony, options };
    },

    async registerVerify(
      userId: UserId,
      ceremony: string,
      response: RegistrationResponseJSON,
      rp: RelyingParty,
      label: string | null,
    ): Promise<boolean> {
      const p = take(ceremony, rp, userId);
      if (!p) return false;
      try {
        const r = await verifyRegistrationResponse({
          response,
          expectedChallenge: p.challenge,
          expectedOrigin: rp.origin,
          expectedRPID: rp.id,
          requireUserVerification: true,
        });
        if (!r.verified) return false;
        const { credential } = r.registrationInfo;
        if (byId.get(credential.id)) return false;
        if (ofUser.all(userId).length >= MAX_PASSKEYS) return false;
        db.query(
          "INSERT INTO passkeys (passkey_id, user_id, public_key, sign_count, transports, label, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
        ).run(
          credential.id,
          userId,
          credential.publicKey,
          credential.counter,
          credential.transports
            ? JSON.stringify(credential.transports.slice(0, 8))
            : null,
          label?.slice(0, 64) ?? null,
          now(),
        );
        return true;
      } catch {
        return false;
      }
    },

    async loginOptions(rp: RelyingParty) {
      const options = await generateAuthenticationOptions({
        rpID: rp.id,
        userVerification: "required",
      });
      const ceremony = hold({ challenge: options.challenge, rp, userId: null });
      return { ceremony, options };
    },

    /** The user a passkey assertion signs in, or null. */
    async loginVerify(
      ceremony: string,
      response: AuthenticationResponseJSON,
      rp: RelyingParty,
    ): Promise<UserId | null> {
      const p = take(ceremony, rp, null);
      if (!p || typeof response?.id !== "string") return null;
      const row = byId.get(response.id);
      if (!row) return null;
      try {
        const r = await verifyAuthenticationResponse({
          response,
          expectedChallenge: p.challenge,
          expectedOrigin: rp.origin,
          expectedRPID: rp.id,
          requireUserVerification: true,
          credential: {
            id: row.passkey_id,
            publicKey: new Uint8Array(row.public_key),
            counter: row.sign_count,
            transports: transportsOf(row),
          },
        });
        if (!r.verified) return null;
        const next = r.authenticationInfo.newCounter;
        // Compare-and-set: a counter that doesn't move forward (when the authenticator keeps
        // one) is a clone or a race, and loses.
        const moved = db
          .query(
            "UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE passkey_id = ? AND (sign_count < ? OR (sign_count = 0 AND ? = 0))",
          )
          .run(next, now(), row.passkey_id, next, next).changes;
        return moved === 1 ? (row.user_id as UserId) : null;
      } catch {
        return null;
      }
    },
  };
}

export type Passkeys = ReturnType<typeof createPasskeys>;

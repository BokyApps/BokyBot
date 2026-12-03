import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  DeviceId,
  type DeviceInfo,
  LIMITS,
  type User,
  UserId,
} from "@bokybot/protocol";

/**
 * Who a connection is, as decided by the `Authenticator` at `*.auth` time. The connection
 * is bound to this identity for its whole life: nothing a peer sends afterwards (no
 * param, no header) can change it (PR-11, PR-21).
 */
export interface ClientIdentity {
  role: "client";
  userId: UserId;
  user: User;
  /** The digest of the session this connection signed in with (H-10), for revocation. */
  session?: string;
}
export interface NodeIdentity {
  role: "node";
  userId: UserId;
  /** Assigned by the Hub. Never taken from anything the node sends after auth. */
  deviceId: DeviceId;
  deviceName: string;
  /** Signed in with the shared bootstrap token, not a device key: ended once claimed (R11). */
  bootstrap?: boolean;
}
export type Identity = ClientIdentity | NodeIdentity;

/** Which endpoint a connection came in on: `/ws/client` or `/ws/node`. */
export type ConnectionRole = Identity["role"];

/** What the Hub knows about the connection when it asks the `Authenticator` to decide. */
export interface AuthContext {
  /** Which `*.auth` method the credential came with (H-10 adds `session`, H-12 `device-sig`). */
  method?: "token" | "session" | "device-sig";
  /**
   * For `device-sig` (H-12): the node's claim and its signature over this connection's
   * nonce. The credential string is empty then; the authenticator checks the signature
   * against the device registry, which decides who the device belongs to.
   */
  deviceSig?: { deviceId: string; nodeNonce: string; sig: string };
  /** The nonce this connection got in `*.hello`. Signature auth (H-12) signs over it. */
  nonce: string;
  remoteAddress: string;
  /** Present for nodes: what the node said about itself in `node.hello` (untrusted). */
  device?: DeviceInfo;
}

/**
 * The pluggable part of authentication. M1 uses one bootstrap token for everything
 * (`createTokenAuthenticator`); H-07 hardens that, H-10 (users and sessions) and H-12
 * (device signatures) replace it.
 *
 * Contract:
 * - Resolve `null` for any credential that doesn't check out. Never throw for bad input,
 *   and never put the credential in an error message (a throw is treated as a failure
 *   and logged).
 * - The returned identity's `role` must equal the `role` asked for.
 * - Compare secrets in constant time.
 */
export interface Authenticator {
  authenticate(
    role: ConnectionRole,
    token: string,
    ctx: AuthContext,
  ): Promise<Identity | null>;
}

/** A fresh random token: 256 bits, URL-safe. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Constant-time string comparison. Both sides are hashed first, so the comparison runs
 * over equal-length digests and doesn't leak the length of the expected value.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const da = createHash("sha256").update(a).digest();
  const db = createHash("sha256").update(b).digest();
  return timingSafeEqual(da, db);
}

/** The single user M1 has. H-10 replaces it with real accounts. */
export const BOOTSTRAP_USER_ID = UserId.parse("usr_bootstrapowner");

export interface TokenAuthenticatorOptions {
  token: string;
  /** The user every client authenticates as. Default: a fixed owner (`BOOTSTRAP_USER_ID`). */
  user?: User;
  now?: () => number;
}

/**
 * M1's authenticator: one shared bootstrap token for clients and nodes. The role comes from
 * the endpoint, never from the token, so the Hub still treats the two as different (INV-03).
 *
 * A node has no registered identity yet, so its device id is derived from what it reports
 * (hostname, user, OS, home): stable across reconnects, so the node registry (H-06) can
 * tell a reconnect from a new device. It is self-reported, which is acceptable only because
 * holding the token already grants everything in M1. H-12 replaces it with a Hub-assigned
 * id bound to a device key.
 */
export function createTokenAuthenticator(
  options: TokenAuthenticatorOptions,
): Authenticator {
  const { token } = options;
  if (token.length < 1 || token.length > LIMITS.token) {
    throw new Error("bootstrap token has an invalid length");
  }
  const now = options.now ?? Date.now;
  const user: User = options.user ?? {
    id: BOOTSTRAP_USER_ID,
    displayName: "Owner",
    role: "owner",
    createdAt: now(),
    disabled: false,
  };

  return {
    async authenticate(role, given, ctx) {
      // A signature is not a token (H-12): never compared against one.
      if (ctx.method === "device-sig") return null;
      // Always compare, so a wrong token costs the same as a right one.
      const ok = constantTimeEqual(given, token);
      if (!ok || user.disabled) return null;
      if (role === "client") return { role, userId: user.id, user };
      if (!ctx.device) return null;
      return {
        role,
        userId: user.id,
        deviceId: bootstrapDeviceId(user.id, ctx.device),
        deviceName: ctx.device.hostname.slice(0, LIMITS.name) || "node",
      };
    },
  };
}

function bootstrapDeviceId(userId: UserId, device: DeviceInfo): DeviceId {
  const digest = createHash("sha256")
    .update(
      [
        "bokybot.bootstrap-device.v1",
        userId,
        device.os,
        device.hostname,
        device.username,
        device.homeDir,
      ].join("\0"),
    )
    .digest("hex");
  return DeviceId.parse(`dev_${digest.slice(0, 32)}`);
}

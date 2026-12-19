import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  DeviceId,
  type DeviceInfo,
  LIMITS,
  type User,
  UserId,
} from "@bokybot/protocol";

export interface ClientIdentity {
  role: "client";
  userId: UserId;
  user: User;
  session?: string;
}

export interface NodeIdentity {
  role: "node";
  userId: UserId;
  deviceId: DeviceId;
  deviceName: string;
  bootstrap?: boolean;
}

export type Identity = ClientIdentity | NodeIdentity;
export type ConnectionRole = Identity["role"];

export interface AuthContext {
  method?: "token" | "session" | "device-sig";
  deviceSig?: { deviceId: string; nodeNonce: string; sig: string };
  nonce: string;
  remoteAddress: string;
  device?: DeviceInfo;
}

export interface Authenticator {
  authenticate(
    role: ConnectionRole,
    token: string,
    ctx: AuthContext,
  ): Promise<Identity | null>;
}

export const generateToken = (): string =>
  randomBytes(32).toString("base64url");

/** SHA-256 constant-time equality so length is never leaked. */
export function constantTimeEqual(a: string, b: string): boolean {
  const da = createHash("sha256").update(a).digest();
  const db = createHash("sha256").update(b).digest();
  return timingSafeEqual(da, db);
}

export const BOOTSTRAP_USER_ID = UserId.parse("usr_bootstrapowner");

export interface TokenAuthenticatorOptions {
  token: string;
  user?: User;
  now?: () => number;
}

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
      if (ctx.method === "device-sig") return null;
      const ok = constantTimeEqual(given, token);
      if (!ok || user.disabled) return null;
      if (role === "client") return { role, userId: user.id, user };
      if (!ctx.device) return null;
      const digest = createHash("sha256")
        .update(
          [
            "bokybot.bootstrap-device.v1",
            user.id,
            ctx.device.os,
            ctx.device.hostname,
            ctx.device.username,
            ctx.device.homeDir,
          ].join("\0"),
        )
        .digest("hex");
      return {
        role,
        userId: user.id,
        deviceId: DeviceId.parse(`dev_${digest.slice(0, 32)}`),
        deviceName: ctx.device.hostname.slice(0, LIMITS.name) || "node",
      };
    },
  };
}

/**
 * Joining a device by signing in (H-12; protocol in `@bokybot/protocol`'s pairing.ts).
 *
 * - **register** (pre-auth, node): the node proves it holds a new key, for this connection's
 *   nonce and this Hub's key, and gets a short user code. Nothing is trusted yet: the code
 *   only points at a pending request.
 * - **lookup / approve / deny** (signed-in user): the user sees the device's name and key
 *   fingerprint, and approves with the device's check code (carried in the link's fragment
 *   from the device in OB-104, or typed manually for older nodes), which the Hub still never
 *   sends (P-07 review M3). Approval needs a recent sign-in (step-up) and binds the device to
 *   the approving user's account, with a certificate signed by the Hub key.
 * - **poll** (pre-auth, node): the node collects its certificate once, then authenticates
 *   with `node.auth { method: "device-sig" }` (see `deviceSigAuthenticator`).
 * - **revoke** (user): the key stops working at once and the live connection closes.
 *
 * Abuse limits (T1.03): pending requests are capped per address (IPv6 per /64, behind a proxy
 * the client's address) and Hub-wide, where the oldest request nobody opened makes room;
 * they expire, and polling is paced. A wrong check code counts against the request; five end it.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { NodeToHub } from "@bokybot/protocol";
import {
  type Device,
  type DeviceId,
  type DeviceInfo,
  type DevicePolicy,
  deviceCertificateSigningInput,
  deviceCheckCode,
  deviceEnrollSigningInput,
  devicePollSigningInput,
  deviceRegisterSigningInput,
  ErrorCode,
  enrollKeySigningInput,
  type KeyCheckCode,
  type KeyFingerprint,
  keyFingerprint,
  newId,
  newSealKeyPair,
  openCredentials,
  type ParamsOf,
  publicKeyBytes,
  type ResultOf,
  RpcError,
  USER_CODE_ALPHABET,
  type UserCode,
  type UserId,
  verify,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import { type Logger, silentLogger } from "../log.ts";
import { addressGroup } from "../net/client-address.ts";
import {
  audienceOf,
  type DeviceEventSink,
  kindFor,
} from "../nodes/registry.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { HubKey } from "./hub-key.ts";

export const JOIN_TTL_MS = 10 * 60_000;
export const POLL_INTERVAL_MS = 5_000;
const MAX_PENDING = 500;
const MAX_PENDING_PER_ADDRESS = 5;
const MAX_CHECK_TRIES = 5;

type RegisterParams = ParamsOf<typeof NodeToHub, "device.register">;
type RegisterResult = ResultOf<typeof NodeToHub, "device.register">;
type PollParams = ParamsOf<typeof NodeToHub, "device.poll">;
type PollResult = ResultOf<typeof NodeToHub, "device.poll">;
type EnrollParams = ParamsOf<typeof NodeToHub, "device.enroll">;
type EnrollResult = ResultOf<typeof NodeToHub, "device.enroll">;

/** The sign-in check `device.enroll` uses: the accounts service's `verifyLogin` (RA-02). */
export type VerifyLogin = (input: {
  loginName: string;
  password: string;
  totp?: string | undefined;
  ip: string;
}) => Promise<
  | { ok: true; userId: UserId }
  | { ok: false; code: "invalid" | "totp_required" | "rate_limited" }
>;

/** What the connection layer knows about a pre-auth node connection. */
export interface JoinContext {
  /** This connection's `node.hello` nonce. */
  nonce: string;
  remoteAddress: string;
  /** What the node said about itself in `node.hello`. Untrusted. */
  device?: DeviceInfo | undefined;
  /** The request this connection registered, for a poll without proof. */
  joining?: UserCode | undefined;
  /** RA-02: this connection's `device.enrollKey`, whose private half never leaves it. */
  seal?: { privateKey: CryptoKey; sealKey: string } | undefined;
}

interface Join {
  userCode: UserCode;
  publicKey: string;
  fingerprint: KeyFingerprint;
  checkCode: KeyCheckCode;
  name: string;
  info: DeviceInfo | undefined;
  address: string;
  requestedAt: number;
  expiresAt: number;
  lastPollAt: number | undefined;
  checkTries: number;
  /** A signed-in user opened it: an honest request someone is acting on. */
  lookedUp: boolean;
  status: "pending" | "approved" | "denied";
  approved?: Extract<PollResult, { status: "approved" }>;
}

export interface PairingOptions {
  devices: DevicesRepo;
  hubKey: HubKey;
  /** Shown on the node next to the Hub's fingerprint. */
  hubName: string;
  /** Where the approval page is: `<origin>/device`. */
  pageOrigin: () => string;
  events?: DeviceEventSink;
  /** Ends a revoked or deleted device's live connection. */
  disconnect: (deviceId: DeviceId) => void;
  /** Runs after a device row is deleted from storage. */
  onDelete?: (device: Device, ts: number) => void;
  logger?: Logger;
  now?: () => number;
  /** Pending requests Hub-wide. Default 500. */
  maxPending?: number;
  /** The policy a new device starts with: its user's approval mode (H-13). */
  newDevicePolicy?: (userId: UserId) => DevicePolicy;
  /** Checks a password sign-in for `device.enroll` (RA-02). Unset: enrolling is refused. */
  verifyLogin?: VerifyLogin;
}

const unauthenticated = () =>
  new RpcError(ErrorCode.Unauthenticated, "invalid signature");
const notFound = () => new RpcError(ErrorCode.NotFound, "no such join request");

/** Constant time, so a wrong check code doesn't leak how much of it was right. */
const sameCode = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function createPairing(options: PairingOptions) {
  const { devices, hubKey } = options;
  const log = options.logger ?? silentLogger;
  const now = options.now ?? Date.now;
  const joins = new Map<UserCode, Join>();

  const purge = () => {
    const t = now();
    for (const [code, j] of joins) {
      // Approved and denied requests wait for one more poll, but no longer than they'd live.
      if (t > j.expiresAt) joins.delete(code);
    }
  };
  const newUserCode = (): UserCode => {
    for (;;) {
      const bytes = randomBytes(8);
      const chars = [...bytes].map(
        (b) => USER_CODE_ALPHABET[b % USER_CODE_ALPHABET.length],
      );
      const code =
        `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}` as UserCode;
      if (!joins.has(code)) return code;
    }
  };
  /** A request a signed-in user may act on: pending and not expired. */
  const pendingJoin = (code: UserCode): Join | undefined => {
    purge();
    const j = joins.get(code);
    return j && j.status === "pending" ? j : undefined;
  };

  async function register(
    ctx: JoinContext,
    p: RegisterParams,
  ): Promise<{ result: RegisterResult; userCode: UserCode }> {
    if (!publicKeyBytes(p.publicKey)) {
      throw new RpcError(ErrorCode.InvalidParams, "unusable public key");
    }
    const valid = await verify(
      p.publicKey,
      deviceRegisterSigningInput({
        hubNonce: ctx.nonce,
        nodeNonce: p.nodeNonce,
        hubKeyId: hubKey.keyId,
        publicKey: p.publicKey,
        name: p.name,
      }),
      p.sig,
    );
    if (!valid) throw unauthenticated();
    const fingerprint = await keyFingerprint(p.publicKey);
    if (!fingerprint) {
      throw new RpcError(ErrorCode.InvalidParams, "unusable public key");
    }
    purge();
    // One request per key: registering again replaces the earlier one.
    for (const [code, j] of joins) {
      if (j.publicKey === p.publicKey) joins.delete(code);
    }
    const pending = [...joins.values()].filter((j) => j.status === "pending");
    const group = addressGroup(ctx.remoteAddress);
    if (
      pending.filter((j) => j.address === group).length >=
      MAX_PENDING_PER_ADDRESS
    ) {
      throw new RpcError(ErrorCode.RateLimited, "too many devices are joining");
    }
    if (pending.length >= (options.maxPending ?? MAX_PENDING)) {
      // Full: strangers must not be able to wall off joining (review M1). The oldest request
      // nobody has opened goes; one a user is looking at stays.
      const idle = pending.find((j) => !j.lookedUp);
      if (!idle) {
        throw new RpcError(
          ErrorCode.RateLimited,
          "too many devices are joining",
        );
      }
      joins.delete(idle.userCode);
    }
    const requestedAt = now();
    const join: Join = {
      userCode: newUserCode(),
      publicKey: p.publicKey,
      fingerprint,
      checkCode: await deviceCheckCode(p.publicKey),
      name: p.name,
      info: ctx.device,
      address: group,
      requestedAt,
      expiresAt: requestedAt + JOIN_TTL_MS,
      lastPollAt: undefined,
      checkTries: 0,
      lookedUp: false,
      status: "pending",
    };
    joins.set(join.userCode, join);
    log.info("a device asked to join", { fingerprint });
    return {
      userCode: join.userCode,
      result: {
        userCode: join.userCode,
        verificationUri: `${options.pageOrigin()}/device`,
        expiresAt: join.expiresAt,
        intervalMs: POLL_INTERVAL_MS,
        hub: {
          name: options.hubName,
          publicKey: hubKey.publicKey,
          keyId: hubKey.keyId,
        },
      },
    };
  }

  async function poll(ctx: JoinContext, p: PollParams): Promise<PollResult> {
    let join: Join | undefined;
    if (p.proof) {
      // From a new connection: proof of the registered key, for this connection's nonce.
      const { proof } = p;
      const valid = await verify(
        proof.publicKey,
        devicePollSigningInput({
          hubNonce: ctx.nonce,
          nodeNonce: proof.nodeNonce,
          hubKeyId: hubKey.keyId,
          publicKey: proof.publicKey,
        }),
        proof.sig,
      );
      if (!valid) throw unauthenticated();
      join = [...joins.values()].find((j) => j.publicKey === proof.publicKey);
    } else if (ctx.joining) {
      join = joins.get(ctx.joining);
    }
    if (!join) throw notFound();
    const t = now();
    if (
      join.lastPollAt !== undefined &&
      t - join.lastPollAt < POLL_INTERVAL_MS
    ) {
      throw new RpcError(ErrorCode.RateLimited, "slow down");
    }
    join.lastPollAt = t;
    if (join.status === "approved" && join.approved) {
      // Handed over once.
      joins.delete(join.userCode);
      return join.approved;
    }
    if (join.status === "denied") {
      joins.delete(join.userCode);
      return { status: "denied" };
    }
    if (t > join.expiresAt) {
      joins.delete(join.userCode);
      return { status: "expired" };
    }
    return { status: "pending", expiresAt: join.expiresAt };
  }

  async function approve(
    userId: UserId,
    p: {
      userCode: UserCode;
      checkCode: KeyCheckCode;
      name?: string | undefined;
    },
  ): Promise<DeviceId> {
    const join = pendingJoin(p.userCode);
    if (!join) throw notFound();
    if (!sameCode(p.checkCode, join.checkCode)) {
      join.checkTries++;
      if (join.checkTries >= MAX_CHECK_TRIES) {
        // Five wrong check codes: someone is guessing. The device has to ask again.
        join.status = "denied";
        log.warn("a join request was refused after wrong check codes", {
          fingerprint: join.fingerprint,
        });
      }
      throw new RpcError(
        ErrorCode.InvalidParams,
        "the check code doesn't match the device",
      );
    }
    // Claim it first, so two approvals racing can't both register the device.
    join.status = "approved";
    try {
      const issued = await issue(userId, {
        publicKey: join.publicKey,
        name: p.name ?? join.name,
        info: join.info,
      });
      join.approved = { status: "approved", ...issued };
      return issued.deviceId;
    } catch (err) {
      // A clash (the same key already registered) or a storage failure: nothing was granted.
      join.status = "denied";
      throw err;
    }
  }

  /** Makes the device and its certificate: the one place a device key is granted. */
  async function issue(
    userId: UserId,
    d: { publicKey: string; name: string; info: DeviceInfo | undefined },
  ): Promise<Omit<Extract<PollResult, { status: "approved" }>, "status">> {
    const issuedAt = now();
    const deviceId = newId("device") as DeviceId;
    const serial = randomBytes(16).toString("hex");
    const unsigned = {
      v: 0 as const,
      serial,
      deviceId,
      userId,
      publicKey: d.publicKey,
      hubKeyId: hubKey.keyId,
      issuedAt,
    };
    try {
      const sig = await hubKey.sign(deviceCertificateSigningInput(unsigned));
      const name = d.name.trim() || "New device";
      const device = devices.create(userId, {
        id: deviceId,
        name,
        kind: d.info ? kindFor(d.info) : "desktop",
        ...(d.info ? { info: d.info } : {}),
        status: "offline",
        createdAt: issuedAt,
        publicKey: d.publicKey,
        certSerial: serial,
        ...(options.newDevicePolicy
          ? { policy: options.newDevicePolicy(userId) }
          : {}),
      });
      options.events?.publish(userId, {
        ts: issuedAt,
        type: "device.updated",
        data: { device },
      });
      log.info("a device joined", { deviceId, userId });
      return {
        deviceId,
        userId,
        deviceName: device.name,
        certificate: { ...unsigned, sig },
      };
    } catch (err) {
      log.warn("approving a device failed", { err });
      throw new RpcError(ErrorCode.Conflict, "this device can't be added");
    }
  }

  /**
   * RA-02: this connection's sealing key for `device.enroll`, fresh, signed with the Hub
   * key so the node can tell it from an impostor's. The caller keeps the private half.
   */
  async function enrollKey(ctx: JoinContext): Promise<{
    result: ResultOf<typeof NodeToHub, "device.enrollKey">;
    privateKey: CryptoKey;
  }> {
    const pair = await newSealKeyPair();
    const sig = await hubKey.sign(
      enrollKeySigningInput({
        hubNonce: ctx.nonce,
        hubKeyId: hubKey.keyId,
        sealKey: pair.publicKey,
      }),
    );
    return {
      result: { hubPublicKey: hubKey.publicKey, sealKey: pair.publicKey, sig },
      privateKey: pair.privateKey,
    };
  }

  /**
   * RA-02: joining by signing in on the device. The proof is checked before the password,
   * so a request that can't even sign costs no password hash; the password then goes
   * through the same check as a web sign-in, with this connection's address for the
   * throttle. The password is never kept, logged or put in an error.
   */
  async function enroll(
    ctx: JoinContext,
    p: EnrollParams,
  ): Promise<EnrollResult> {
    if (!options.verifyLogin) {
      throw new RpcError(ErrorCode.MethodNotFound, "not implemented");
    }
    if (!publicKeyBytes(p.publicKey)) {
      throw new RpcError(ErrorCode.InvalidParams, "unusable public key");
    }
    const valid = await verify(
      p.publicKey,
      deviceEnrollSigningInput({
        hubNonce: ctx.nonce,
        nodeNonce: p.nodeNonce,
        hubKeyId: hubKey.keyId,
        publicKey: p.publicKey,
        name: p.name,
        loginName: p.loginName,
      }),
      p.sig,
    );
    if (!valid) throw unauthenticated();
    // The credentials were sealed to this connection's key for this very enrolment; any
    // other key, field or byte opens nothing (Sol's review of #418).
    if (!ctx.seal) {
      throw new RpcError(
        ErrorCode.InvalidRequest,
        "ask for the enrolment key first",
      );
    }
    const creds = await openCredentials(
      ctx.seal.privateKey,
      ctx.seal.sealKey,
      {
        hubNonce: ctx.nonce,
        hubKeyId: hubKey.keyId,
        publicKey: p.publicKey,
        name: p.name,
        loginName: p.loginName,
      },
      p.sealed,
    );
    if (!creds) throw unauthenticated();
    const fingerprint = await keyFingerprint(p.publicKey);
    const login = await options.verifyLogin({
      loginName: p.loginName,
      password: creds.password,
      totp: creds.totp,
      // The raw address: the accounts service keys its throttles (by /64 for IPv6) itself.
      ip: ctx.remoteAddress,
    });
    if (!login.ok) {
      if (login.code === "rate_limited") {
        throw new RpcError(ErrorCode.RateLimited, "too many sign-in attempts");
      }
      // One answer for a wrong name and a wrong password (as `/api/auth/login`).
      throw new RpcError(
        ErrorCode.Unauthenticated,
        login.code === "totp_required"
          ? "a one-time code is required"
          : "wrong login name or password",
        { reason: login.code },
      );
    }
    // A browser request for the same key is superseded: this one is decided.
    purge();
    for (const [code, j] of joins) {
      if (j.publicKey === p.publicKey) joins.delete(code);
    }
    const issued = await issue(login.userId, {
      publicKey: p.publicKey,
      name: p.name,
      info: ctx.device,
    });
    log.info("a device joined by signing in on it", {
      fingerprint,
      deviceId: issued.deviceId,
    });
    return {
      ...issued,
      hub: {
        name: options.hubName,
        publicKey: hubKey.publicKey,
        keyId: hubKey.keyId,
      },
    };
  }

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "device.lookup": (conn: ClientConnection, p) => {
          void conn;
          const join = pendingJoin(p.userCode);
          if (!join) throw notFound();
          join.lookedUp = true;
          return {
            request: {
              name: join.name,
              keyFingerprint: join.fingerprint,
              requestedAt: join.requestedAt,
              expiresAt: join.expiresAt,
            },
          };
        },
        "device.approve": async (conn: ClientConnection, p) => ({
          deviceId: await approve(conn.identity.userId, p),
        }),
        "device.deny": (conn: ClientConnection, p) => {
          void conn;
          const join = pendingJoin(p.userCode);
          if (!join) return { denied: false };
          join.status = "denied";
          return { denied: true };
        },
        "device.revoke": (conn: ClientConnection, p) => {
          const { userId } = conn.identity;
          const device = devices.get(userId, p.deviceId);
          if (!device || device.revokedAt !== undefined) {
            return { revoked: false };
          }
          const ts = now();
          const updated = devices.update(userId, p.deviceId, {
            revokedAt: ts,
            status: "offline",
          });
          options.disconnect(p.deviceId);
          if (updated) {
            options.events?.publish(userId, {
              ts,
              type: "device.updated",
              data: { device: updated },
            });
          }
          log.info("a device was revoked", { deviceId: p.deviceId, userId });
          return { revoked: true };
        },
        "device.delete": (conn: ClientConnection, p) => {
          const { userId } = conn.identity;
          const device = devices.get(userId, p.deviceId);
          if (!device) {
            return { deleted: false };
          }
          const ts = now();
          // Capture audience before `devices.delete` cascades `device_shares`.
          const audience = audienceOf(device);
          if (!devices.delete(userId, p.deviceId)) {
            return { deleted: false };
          }
          // Disconnect after delete so `nodes.registry.close` sees the device is gone and
          // emits no trailing `device.status`, and any immediate reconnect sees no authRecord.
          options.disconnect(p.deviceId);
          options.onDelete?.(device, ts);
          for (const recipient of audience) {
            options.events?.publish(recipient, {
              ts,
              type: "device.deleted",
              data: { deviceId: p.deviceId },
            });
          }
          log.info("a device was deleted", { deviceId: p.deviceId, userId });
          return { deleted: true };
        },
      },
    },
  };

  return {
    register,
    poll,
    enroll,
    enrollKey,
    handler,
    /** For tests and the console: requests waiting for a decision. */
    pendingCount: () => {
      purge();
      return [...joins.values()].filter((j) => j.status === "pending").length;
    },
  };
}

export type Pairing = ReturnType<typeof createPairing>;

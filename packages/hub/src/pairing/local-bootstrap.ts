/**
 * Loopback-only one-time automatic node enrollment for Desktop App Local Hub mode.
 *
 * Security invariants:
 * - Mounted ONLY when the Desktop App parent process starts the Hub with both
 *   `BOKY_DESKTOP_BOOT_ID` and a high-entropy `BOKY_LOCAL_NODE_BOOTSTRAP_SECRET`
 *   (which `main.ts` strips from `process.env` immediately via `dropSecretEnv`).
 * - Direct TCP peer IP must be loopback (`127.0.0.1`, `::1`, IPv4-mapped loopback),
 *   never trusting `X-Forwarded-For` and actively rejecting any proxy forwarding header
 *   (`x-forwarded-for`, `forwarded`, `x-real-ip`), any browser `Origin`/`Sec-Fetch-Site`
 *   header, or any non-loopback `Host` header.
 * - Constant-time secret verification with 5-attempt permanent lockout, strictly one-time
 *   consumption upon successful enrollment, and zero secret logging.
 * - Refuses enrollment until the owner account is claimed (`409 unclaimed`) and honors
 *   the `devices` feature flag and normal `policyForNewDevice` approval rules.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
  type DeviceCertificate,
  type DeviceId,
  DeviceInfo,
  deviceLocalBootstrapSigningInput,
  Ed25519PublicKey,
  Ed25519Signature,
  type HubFeature,
  keyFingerprint,
  publicKeyBytes,
  type UserId,
  verify,
} from "@bokybot/protocol";
import type { Context } from "hono";
import { z } from "zod";
import { isLoopbackHost } from "../config.ts";
import { type HubApp, type HubEnv, hostnameOf } from "../http.ts";
import { type Logger, silentLogger } from "../log.ts";
import type { HubKey } from "./hub-key.ts";

export const LOCAL_NODE_BOOTSTRAP_PATH = "/api/internal/local-node/enroll";
export const LOCAL_NODE_BOOTSTRAP_HEADER = "x-boky-local-bootstrap";
export const LOCAL_NODE_BOOTSTRAP_SECRET_ENV =
  "BOKY_LOCAL_NODE_BOOTSTRAP_SECRET";
export const MIN_LOCAL_BOOTSTRAP_SECRET_LEN = 32;
export const MAX_LOCAL_BOOTSTRAP_SECRET_LEN = 256;
export const MAX_LOCAL_BOOTSTRAP_FAILURES = 5;

const NO_STORE = { "cache-control": "no-store" } as const;
const MAX_ENROLL_BODY_BYTES = 32 * 1024;

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return /\s/.test(value);
}

const LocalBootstrapBody = z.object({
  publicKey: Ed25519PublicKey,
  name: z.string().trim().min(1).max(200),
  nodeNonce: z.string().min(16).max(128),
  sig: Ed25519Signature,
  info: DeviceInfo.optional(),
});

export interface LocalNodeBootstrapConfig {
  secret: string;
  bootId: string;
}

export interface IssuedLocalDevice {
  deviceId: DeviceId;
  userId: UserId;
  deviceName: string;
  certificate: DeviceCertificate;
}

export interface LocalNodeBootstrapOptions {
  bootstrap: LocalNodeBootstrapConfig;
  ownerId: UserId;
  hubKey: Pick<HubKey, "publicKey" | "keyId">;
  hubName: string;
  claimed: () => boolean;
  feature: (name: HubFeature) => boolean;
  issueDevice: (
    userId: UserId,
    d: { publicKey: string; name: string; info: DeviceInfo | undefined },
  ) => Promise<IssuedLocalDevice>;
  logger?: Logger;
  /** Override peer IP lookup in tests. Production reads direct TCP peer IP. */
  peerAddress?: (c: Context<HubEnv>) => string | undefined;
}

/**
 * Extracts and validates the Desktop Local Hub bootstrap config from process env.
 * Returns `undefined` unless BOTH `BOKY_DESKTOP_BOOT_ID` and a valid high-entropy
 * `BOKY_LOCAL_NODE_BOOTSTRAP_SECRET` are present (fail closed).
 */
export function parseLocalBootstrapEnv(
  env: Readonly<Record<string, string | undefined>>,
): LocalNodeBootstrapConfig | undefined {
  const bootId = env.BOKY_DESKTOP_BOOT_ID?.trim();
  const secret = env[LOCAL_NODE_BOOTSTRAP_SECRET_ENV]?.trim();
  if (!bootId || !secret) return undefined;
  if (bootId.length < 8 || bootId.length > 256 || hasControlOrSpace(bootId))
    return undefined;
  if (
    secret.length < MIN_LOCAL_BOOTSTRAP_SECRET_LEN ||
    secret.length > MAX_LOCAL_BOOTSTRAP_SECRET_LEN ||
    hasControlOrSpace(secret)
  ) {
    return undefined;
  }
  return { secret, bootId };
}

function secretMatches(expected: string, presented: string): boolean {
  const a = createHash("sha256").update(expected, "utf8").digest();
  const b = createHash("sha256").update(presented, "utf8").digest();
  return timingSafeEqual(a, b);
}

function refuse(
  c: Context<HubEnv>,
  status: 400 | 401 | 403 | 409 | 410 | 413,
  error: string,
) {
  return c.json({ error }, status, NO_STORE);
}

export function localNodeBootstrapRoutes(
  options: LocalNodeBootstrapOptions,
): (app: HubApp) => void {
  const log = options.logger ?? silentLogger;
  const bootId = options.bootstrap.bootId;
  let activeSecret: string | null = options.bootstrap.secret;
  let consumed = false;
  let failures = 0;
  let inFlight = false;

  return (app: HubApp) => {
    app.post(LOCAL_NODE_BOOTSTRAP_PATH, async (c) => {
      // 1. Direct loopback TCP peer IP required — never trust proxy headers.
      const peer = options.peerAddress
        ? options.peerAddress(c)
        : (c.env?.peerAddress ??
          c.env?.server?.requestIP?.(c.req.raw)?.address);
      if (!peer || !isLoopbackHost(peer)) {
        log.warn("rejected non-loopback local node bootstrap attempt");
        return refuse(c, 403, "loopback_only");
      }

      // 2. Reject any reverse-proxy forwarding headers so a local proxy cannot relay remote calls.
      if (
        c.req.header("x-forwarded-for") !== undefined ||
        c.req.header("forwarded") !== undefined ||
        c.req.header("x-real-ip") !== undefined
      ) {
        log.warn("rejected proxied local node bootstrap attempt");
        return refuse(c, 403, "loopback_only");
      }

      // 3. Reject browser-originated requests (CSRF / page fetch defense).
      if (
        c.req.header("origin") !== undefined ||
        c.req.header("sec-fetch-site") !== undefined
      ) {
        log.warn("rejected browser-originated local node bootstrap attempt");
        return refuse(c, 403, "forbidden_origin");
      }

      // 4. Require loopback Host header even when Hub runs with custom bind/origins.
      const host = hostnameOf(c.req.header("host") ?? "");
      if (!host || !isLoopbackHost(host)) {
        log.warn("rejected non-loopback host on local node bootstrap attempt");
        return refuse(c, 403, "loopback_only");
      }

      // 5. Verify one-time high-entropy bootstrap secret in constant time.
      if (consumed) {
        return refuse(c, 410, "consumed");
      }
      if (activeSecret === null) {
        return refuse(c, 403, "invalid_secret");
      }
      const presented = c.req.header(LOCAL_NODE_BOOTSTRAP_HEADER);
      if (
        !presented ||
        presented.length > MAX_LOCAL_BOOTSTRAP_SECRET_LEN ||
        !secretMatches(activeSecret, presented)
      ) {
        failures += 1;
        if (failures >= MAX_LOCAL_BOOTSTRAP_FAILURES) {
          activeSecret = null;
          log.warn("local node bootstrap locked out after repeated failures");
        }
        return refuse(c, 403, "invalid_secret");
      }

      // 6. Wait for owner account claim before enrolling (do not consume secret yet).
      if (!options.claimed()) {
        return refuse(c, 409, "unclaimed");
      }

      // 7. Honor the devices feature gate (do not consume secret while disabled).
      if (!options.feature("devices")) {
        return refuse(c, 403, "devices_disabled");
      }

      // 8. Parse and verify JSON body + Ed25519 proof of possession bound to this bootId.
      const rawText = await c.req.text().catch(() => null);
      if (rawText === null) return refuse(c, 400, "invalid_body");
      if (Buffer.byteLength(rawText, "utf8") > MAX_ENROLL_BODY_BYTES) {
        return refuse(c, 413, "payload_too_large");
      }
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawText);
      } catch {
        return refuse(c, 400, "invalid_body");
      }
      const parsed = LocalBootstrapBody.safeParse(rawJson);
      if (!parsed.success) {
        return refuse(c, 400, "invalid_body");
      }
      const body = parsed.data;
      if (
        !publicKeyBytes(body.publicKey) ||
        !(await keyFingerprint(body.publicKey))
      ) {
        return refuse(c, 400, "invalid_public_key");
      }
      const sigOk = await verify(
        body.publicKey,
        deviceLocalBootstrapSigningInput({
          bootId,
          nodeNonce: body.nodeNonce,
          publicKey: body.publicKey,
          name: body.name,
        }),
        body.sig,
      );
      if (!sigOk) {
        return refuse(c, 401, "invalid_signature");
      }

      // 9. Issue certificate atomically under the owner account and consume the secret once.
      if (inFlight) {
        return refuse(c, 409, "in_progress");
      }
      inFlight = true;
      try {
        if (consumed || activeSecret === null) {
          return refuse(c, 410, "consumed");
        }
        const issued = await options.issueDevice(options.ownerId, {
          publicKey: body.publicKey,
          name: body.name,
          info: body.info,
        });
        activeSecret = null;
        consumed = true;
        log.info("local desktop node enrolled", { deviceId: issued.deviceId });
        return c.json(
          {
            ...issued,
            hub: {
              name: options.hubName,
              publicKey: options.hubKey.publicKey,
              keyId: options.hubKey.keyId,
            },
          },
          201,
          NO_STORE,
        );
      } finally {
        inFlight = false;
      }
    });
  };
}

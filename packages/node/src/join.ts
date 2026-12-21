/**
 * `bokybot-node login`: joining a Hub by signing in (N-05, H-12; RFC 8628 style).
 *
 * 1. Make a new Ed25519 key, here, never sent anywhere but its public half.
 * 2. `device.register` on a fresh connection: proof of the key for this connection's nonce
 *    and the Hub key it is about to trust. The Hub answers with a short user code.
 * 3. Show the user what to do: the approval link (built from the address *we* connected to,
 *    never the Hub's word for it) carrying both the user code and this device's check code in
 *    its fragment (OB-104), a short manual fallback, and both key fingerprints (T2.02).
 * 4. Poll, each time on a new connection with a fresh proof, until a decision.
 * 5. Check the certificate against the Hub key we pinned, then save everything (identity.ts).
 *
 * Every Hub string we print is untrusted (a Hub name could carry terminal escapes): it goes
 * through `printable` first.
 */
import {
  buildVerificationLink,
  DeviceCertificate,
  type DeviceInfo,
  decodeFrame,
  deviceCertificateSigningInput,
  deviceCheckCode,
  deviceEnrollSigningInput,
  deviceLocalBootstrapSigningInput,
  devicePollSigningInput,
  deviceRegisterSigningInput,
  Ed25519PublicKey,
  ErrorCode,
  encodeRequest,
  enrollKeySigningInput,
  exportPublicKey,
  generateSigningKeyPair,
  KeyFingerprint,
  keyFingerprint,
  NodeToHub,
  newNonce,
  type ParamsIn,
  PROTOCOL_VERSION,
  parseResult,
  type RequestMethods,
  type ResultOf,
  RpcError,
  sealCredentials,
  sign,
  verify,
} from "@bokybot/protocol";
import { z } from "zod";
import type { DeviceIdentity } from "./identity.ts";
import { isLoopbackHost, resolveHubUrl } from "./url.ts";

export const LOCAL_BOOTSTRAP_PATH = "/api/internal/local-node/enroll";
export const LOCAL_BOOTSTRAP_HEADER = "x-boky-local-bootstrap";
export const LOCAL_BOOTSTRAP_SECRET_ENV = "BOKY_LOCAL_NODE_BOOTSTRAP_SECRET";
export const LOCAL_BOOTSTRAP_BOOT_ID_ENV = "BOKY_DESKTOP_BOOT_ID";

/** Why a join failed, for a caller (the install wizard) that reacts to the reason. */
export type JoinErrorCode =
  | "unreachable"
  | "unsupported"
  | "invalid_credentials"
  | "totp_required"
  | "rate_limited"
  | "hub_key_changed"
  | "unclaimed"
  | "consumed"
  | "devices_disabled"
  | "refused";

export class JoinError extends Error {
  constructor(
    message: string,
    readonly code: JoinErrorCode = "refused",
  ) {
    super(message);
    this.name = "JoinError";
  }
}

export interface JoinPromptInfo {
  userCode: string;
  checkCode: string;
  fingerprint: string;
  hubKeyId: string;
  link: string;
}

export interface JoinOptions {
  /** The Hub, as the user typed it. */
  hub: string;
  /** The name to suggest; the approving user can change it. */
  name: string;
  deviceInfo: () => DeviceInfo | Promise<DeviceInfo>;
  /** Where to tell the user what to do. */
  out: (text: string) => void;
  /** Structured approval prompt details (e.g. for `--json` output). */
  onPrompt?: (prompt: JoinPromptInfo) => void;
  /** Give up after this long without a decision. Default: the request's own expiry. */
  signal?: AbortSignal;
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
  webSocket?: (url: string) => WebSocket;
}

/** Strips control characters and caps length: Hub text is shown in a terminal. */
export function printable(text: string, max = 80): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, max);
}

/** One short-lived connection: hello, then a few requests. */
async function session(
  url: string,
  options: Pick<JoinOptions, "webSocket">,
  info: DeviceInfo,
): Promise<{
  hello: ResultOf<typeof NodeToHub, "node.hello">;
  call<M extends RequestMethods<typeof NodeToHub>>(
    method: M,
    params: ParamsIn<typeof NodeToHub, M>,
  ): Promise<ResultOf<typeof NodeToHub, M>>;
  close(): void;
}> {
  const ws = options.webSocket ? options.webSocket(url) : new WebSocket(url);
  const waiting = new Map<
    number,
    { method: string; resolve(v: unknown): void; reject(e: Error): void }
  >();
  let nextId = 1;
  const fail = (e: Error) => {
    for (const w of waiting.values()) w.reject(e);
    waiting.clear();
  };
  ws.onmessage = (ev) => {
    const frame = decodeFrame(String(ev.data));
    if (frame.kind === "result") {
      const w = waiting.get(frame.id as number);
      if (!w) return;
      waiting.delete(frame.id as number);
      const parsed = parseResult(NodeToHub, w.method as never, frame.result);
      if (parsed.ok) w.resolve(parsed.result);
      else w.reject(parsed.error);
    } else if (frame.kind === "error" && typeof frame.id === "number") {
      const w = waiting.get(frame.id);
      if (!w) return;
      waiting.delete(frame.id);
      w.reject(
        new RpcError(frame.error.code, frame.error.message, frame.error.data),
      );
    }
  };
  ws.onclose = () => fail(new JoinError("the Hub closed the connection"));
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () =>
      reject(new JoinError("can't reach the Hub", "unreachable"));
  });
  const call = <M extends RequestMethods<typeof NodeToHub>>(
    method: M,
    params: ParamsIn<typeof NodeToHub, M>,
  ) =>
    new Promise<ResultOf<typeof NodeToHub, M>>((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      const timer = setTimeout(() => {
        if (waiting.delete(id)) reject(new JoinError("the Hub didn't answer"));
      }, 15_000);
      timer.unref?.();
      ws.send(encodeRequest(NodeToHub, method, id, params));
    });
  const hello = await call("node.hello", {
    protocolVersion: PROTOCOL_VERSION,
    device: info,
    tools: [],
  });
  return { hello, call, close: () => ws.close() };
}

/** Joins the Hub and returns the identity to save. Throws `JoinError` with a reason. */
export async function joinHub(
  options: JoinOptions,
): Promise<Omit<DeviceIdentity, "deviceId" | "userId">> {
  const url = resolveHubUrl(options.hub);
  const origin = `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}`;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const info = await options.deviceInfo();
  const keys = await generateSigningKeyPair(true);
  const publicKey = await exportPublicKey(keys.publicKey);
  const name = options.name.slice(0, 200);

  // ── Register ────────────────────────────────────────────────────────────────
  const first = await session(url.toString(), options, info);
  const hubKeyId = first.hello.hubKeyId;
  if (!hubKeyId) {
    first.close();
    throw new JoinError(
      "this Hub doesn't support joining by sign-in",
      "unsupported",
    );
  }
  const nodeNonce = newNonce();
  let reg: ResultOf<typeof NodeToHub, "device.register">;
  try {
    reg = await first.call("device.register", {
      publicKey,
      nodeNonce,
      name,
      sig: await sign(
        keys.privateKey,
        deviceRegisterSigningInput({
          hubNonce: first.hello.nonce,
          nodeNonce,
          hubKeyId,
          publicKey,
          name,
        }),
      ),
    });
  } catch (e) {
    first.close();
    if (e instanceof RpcError && e.code === ErrorCode.RateLimited) {
      throw new JoinError("too many devices are joining; try again later");
    }
    throw new JoinError("the Hub refused to register this device");
  } finally {
    first.close();
  }
  // The key the Hub signs with must be the one its hello named.
  if (
    reg.hub.keyId !== hubKeyId ||
    (await keyFingerprint(reg.hub.publicKey)) !== hubKeyId
  ) {
    throw new JoinError("the Hub's key doesn't match its fingerprint");
  }

  const fingerprint = await keyFingerprint(publicKey);
  if (!fingerprint) {
    throw new JoinError("could not compute this device's key fingerprint");
  }
  const checkCode = await deviceCheckCode(publicKey);
  // OB-104: carry the check code in the link's fragment so opening it is one tap;
  // the Hub still never sends it and still checks it on approve.
  const link = buildVerificationLink(origin, reg.userCode, checkCode);
  options.out(
    [
      "",
      `To add this device to ${printable(reg.hub.name)}, open this link and sign in:`,
      "",
      `  ${link}`,
      "",
      `Manual fallback: open ${origin}/device, enter the code ${reg.userCode}.`,
      "If asked for a check code:",
      "",
      `  ${checkCode}`,
      "",
      `This device's key:  ${fingerprint}`,
      `The Hub's key:      ${hubKeyId}`,
      "",
      "Waiting for approval...",
      "",
    ].join("\n"),
  );
  options.onPrompt?.({
    userCode: reg.userCode,
    checkCode,
    fingerprint,
    hubKeyId,
    link,
  });

  // ── Poll ────────────────────────────────────────────────────────────────────
  let interval = reg.intervalMs;
  for (;;) {
    if (options.signal?.aborted) throw new JoinError("cancelled");
    await sleep(interval);
    if (options.signal?.aborted) throw new JoinError("cancelled");
    let s: Awaited<ReturnType<typeof session>>;
    try {
      s = await session(url.toString(), options, info);
    } catch {
      continue; // The Hub is restarting or the network blinked: keep waiting.
    }
    let result: ResultOf<typeof NodeToHub, "device.poll">;
    try {
      if (s.hello.hubKeyId !== hubKeyId) {
        throw new JoinError("the Hub's key changed while waiting; not joining");
      }
      const pollNonce = newNonce();
      result = await s.call("device.poll", {
        proof: {
          publicKey,
          nodeNonce: pollNonce,
          sig: await sign(
            keys.privateKey,
            devicePollSigningInput({
              hubNonce: s.hello.nonce,
              nodeNonce: pollNonce,
              hubKeyId,
              publicKey,
            }),
          ),
        },
      });
    } catch (e) {
      s.close();
      if (e instanceof JoinError) throw e;
      if (e instanceof RpcError && e.code === ErrorCode.RateLimited) {
        interval = Math.min(interval * 2, 60_000);
        continue;
      }
      if (e instanceof RpcError && e.code === ErrorCode.NotFound) {
        throw new JoinError("the request is gone; run login again");
      }
      continue;
    }
    s.close();
    switch (result.status) {
      case "pending":
        continue;
      case "denied":
        throw new JoinError("the request was refused");
      case "expired":
        throw new JoinError("nobody approved it in time; run login again");
      case "approved": {
        const cert = DeviceCertificate.parse(result.certificate);
        const { sig, ...unsigned } = cert;
        const genuine =
          cert.publicKey === publicKey &&
          cert.hubKeyId === hubKeyId &&
          cert.deviceId === result.deviceId &&
          cert.userId === result.userId &&
          (await verify(
            reg.hub.publicKey,
            deviceCertificateSigningInput(unsigned),
            sig,
          ));
        if (!genuine) {
          throw new JoinError("the Hub's certificate doesn't check out");
        }
        return {
          hub: options.hub,
          hubPublicKey: reg.hub.publicKey,
          hubKeyId,
          publicKey,
          deviceName: result.deviceName,
          certificate: cert,
          privateKey: keys.privateKey,
        };
      }
    }
  }
}

export interface EnrollOptions
  extends Pick<JoinOptions, "hub" | "name" | "deviceInfo" | "webSocket"> {
  loginName: string;
  password: string;
  totp?: string | undefined;
  /**
   * The Hub key fingerprint the user was shown and accepted (`hubKeyId`). When set, a Hub
   * that now shows another key gets no password: the credentials go only to the Hub the
   * user saw (RA-02).
   */
  expectHubKeyId?: string | undefined;
}

/** What a Hub says about itself before anything is trusted: its key's fingerprint. */
export async function hubInfo(
  options: Pick<JoinOptions, "hub" | "deviceInfo" | "webSocket">,
): Promise<{ hubKeyId: string }> {
  const url = resolveHubUrl(options.hub);
  const s = await session(url.toString(), options, await options.deviceInfo());
  s.close();
  if (!s.hello.hubKeyId) {
    throw new JoinError(
      "this Hub doesn't support joining by sign-in",
      "unsupported",
    );
  }
  return { hubKeyId: s.hello.hubKeyId };
}

/**
 * Joins by signing in on this device (RA-02, `device.enroll`): one connection, the new key's
 * proof plus the account's credentials, and the certificate straight back. The password is
 * only sent over TLS (`resolveHubUrl` allows plain ws:// for loopback alone, INV-18) and only
 * to the Hub key the caller expects, if it named one.
 */
export async function enrollHub(
  options: EnrollOptions,
): Promise<Omit<DeviceIdentity, "deviceId" | "userId">> {
  const url = resolveHubUrl(options.hub);
  const info = await options.deviceInfo();
  const keys = await generateSigningKeyPair(true);
  const publicKey = await exportPublicKey(keys.publicKey);
  const name = options.name.slice(0, 128);
  const loginName = options.loginName.trim().toLowerCase().slice(0, 64);
  const s = await session(url.toString(), options, info);
  let result: ResultOf<typeof NodeToHub, "device.enroll">;
  try {
    const hubKeyId = s.hello.hubKeyId;
    if (!hubKeyId) {
      throw new JoinError(
        "this Hub doesn't support joining by sign-in",
        "unsupported",
      );
    }
    if (options.expectHubKeyId && options.expectHubKeyId !== hubKeyId) {
      throw new JoinError(
        "the Hub's key isn't the one you were shown; not sending your password",
        "hub_key_changed",
      );
    }
    // Sol's review of #418: the fingerprint in the hello is a claim anyone can copy. The Hub
    // has to sign a fresh sealing key with the key behind it, and the credentials go sealed
    // to that key, before anything secret leaves this device.
    const offer = await s.call("device.enrollKey", {}).catch((e: unknown) => {
      if (e instanceof RpcError && e.code === ErrorCode.MethodNotFound) {
        throw new JoinError(
          "this Hub doesn't support joining by sign-in",
          "unsupported",
        );
      }
      throw e;
    });
    const proven =
      (await keyFingerprint(offer.hubPublicKey)) === hubKeyId &&
      (await verify(
        offer.hubPublicKey,
        enrollKeySigningInput({
          hubNonce: s.hello.nonce,
          hubKeyId,
          sealKey: offer.sealKey,
        }),
        offer.sig,
      ));
    if (!proven) {
      throw new JoinError(
        "this Hub couldn't prove it holds the key it named; not sending your password",
        "hub_key_changed",
      );
    }
    const sealed = await sealCredentials(
      offer.sealKey,
      { hubNonce: s.hello.nonce, hubKeyId, publicKey, name, loginName },
      { password: options.password, totp: options.totp },
    );
    const nodeNonce = newNonce();
    try {
      result = await s.call("device.enroll", {
        publicKey,
        nodeNonce,
        name,
        loginName,
        sealed,
        sig: await sign(
          keys.privateKey,
          deviceEnrollSigningInput({
            hubNonce: s.hello.nonce,
            nodeNonce,
            hubKeyId,
            publicKey,
            name,
            loginName,
          }),
        ),
      });
    } catch (e) {
      if (e instanceof JoinError) throw e;
      if (e instanceof RpcError && e.code === ErrorCode.RateLimited) {
        throw new JoinError(
          "too many sign-in attempts; try again later",
          "rate_limited",
        );
      }
      if (e instanceof RpcError && e.code === ErrorCode.Unauthenticated) {
        const reason = (e.data as { reason?: unknown } | undefined)?.reason;
        if (reason === "totp_required") {
          throw new JoinError(
            "this account needs its one-time code",
            "totp_required",
          );
        }
        throw new JoinError(
          "wrong login name, password or code",
          "invalid_credentials",
        );
      }
      if (e instanceof RpcError && e.code === ErrorCode.MethodNotFound) {
        throw new JoinError(
          "this Hub doesn't support joining with a password; use 'login' without --user",
          "unsupported",
        );
      }
      throw new JoinError("the Hub refused to add this device");
    }
    // The key the Hub signs with must be the one its hello named.
    if (
      result.hub.keyId !== hubKeyId ||
      (await keyFingerprint(result.hub.publicKey)) !== hubKeyId
    ) {
      throw new JoinError("the Hub's key doesn't match its fingerprint");
    }
    const cert = DeviceCertificate.parse(result.certificate);
    const { sig, ...unsigned } = cert;
    const genuine =
      cert.publicKey === publicKey &&
      cert.hubKeyId === hubKeyId &&
      cert.deviceId === result.deviceId &&
      cert.userId === result.userId &&
      (await verify(
        result.hub.publicKey,
        deviceCertificateSigningInput(unsigned),
        sig,
      ));
    if (!genuine) {
      throw new JoinError("the Hub's certificate doesn't check out");
    }
    return {
      hub: options.hub,
      hubPublicKey: result.hub.publicKey,
      hubKeyId,
      publicKey,
      deviceName: result.deviceName,
      certificate: cert,
      privateKey: keys.privateKey,
    };
  } finally {
    s.close();
  }
}

export interface LocalBootstrapOptions
  extends Pick<JoinOptions, "hub" | "name" | "deviceInfo"> {
  secret: string;
  bootId: string;
  fetch?: typeof globalThis.fetch;
}

const LocalBootstrapResponse = z.object({
  deviceId: z.string().min(1),
  userId: z.string().min(1),
  deviceName: z.string().max(200),
  certificate: DeviceCertificate,
  hub: z.object({
    name: z.string().max(200),
    publicKey: Ed25519PublicKey,
    keyId: KeyFingerprint,
  }),
});

/**
 * Silent loopback-only enrollment for Desktop App Local Hub mode.
 * Generates the node's own Ed25519 keypair locally, proves private-key possession bound to
 * this Local Hub boot, authenticates with the parent-issued one-time bootstrap secret, and
 * verifies the returned Hub-signed device certificate before returning the identity to save.
 */
export async function enrollLocalHub(
  options: LocalBootstrapOptions,
): Promise<Omit<DeviceIdentity, "deviceId" | "userId">> {
  const url = resolveHubUrl(options.hub);
  if (url.protocol !== "ws:" || !isLoopbackHost(url.hostname)) {
    throw new JoinError(
      "local bootstrap enrollment is only permitted against a loopback Local Hub",
      "refused",
    );
  }
  const secret = options.secret.trim();
  const bootId = options.bootId.trim();
  if (!secret || !bootId) {
    throw new JoinError("local bootstrap credentials are missing", "refused");
  }

  const info = await options.deviceInfo();
  const keys = await generateSigningKeyPair(true);
  const publicKey = await exportPublicKey(keys.publicKey);
  const name = options.name.trim().slice(0, 200) || "node";
  const nodeNonce = newNonce();
  const sig = await sign(
    keys.privateKey,
    deviceLocalBootstrapSigningInput({ bootId, nodeNonce, publicKey, name }),
  );

  const enrollUrl = `http://${url.host}${LOCAL_BOOTSTRAP_PATH}`;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  let resp: Response;
  try {
    resp = await fetchImpl(enrollUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_BOOTSTRAP_HEADER]: secret,
      },
      body: JSON.stringify({ publicKey, name, nodeNonce, sig, info }),
      redirect: "error",
    });
  } catch {
    throw new JoinError("could not reach the local Hub", "unreachable");
  }

  let body: unknown = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }

  if (!resp.ok) {
    const errCode =
      body && typeof body === "object"
        ? (body as { error?: unknown }).error
        : undefined;
    if (resp.status === 409 && errCode === "unclaimed") {
      throw new JoinError(
        "waiting for the local Hub owner account to be created",
        "unclaimed",
      );
    }
    if (resp.status === 410 || errCode === "consumed") {
      throw new JoinError(
        "the local Hub bootstrap secret was already used",
        "consumed",
      );
    }
    if (resp.status === 403 && errCode === "devices_disabled") {
      throw new JoinError(
        "devices are turned off in Hub settings",
        "devices_disabled",
      );
    }
    if (resp.status === 404) {
      throw new JoinError(
        "this Hub does not support local bootstrap enrollment",
        "unsupported",
      );
    }
    throw new JoinError("the local Hub refused device enrollment", "refused");
  }

  const parsed = LocalBootstrapResponse.safeParse(body);
  if (!parsed.success) {
    throw new JoinError("the local Hub returned an invalid certificate");
  }
  const res = parsed.data;
  if ((await keyFingerprint(res.hub.publicKey)) !== res.hub.keyId) {
    throw new JoinError("the Hub's key doesn't match its fingerprint");
  }
  const cert = res.certificate;
  const { sig: certSig, ...unsigned } = cert;
  const genuine =
    cert.publicKey === publicKey &&
    cert.hubKeyId === res.hub.keyId &&
    cert.deviceId === res.deviceId &&
    cert.userId === res.userId &&
    (await verify(
      res.hub.publicKey,
      deviceCertificateSigningInput(unsigned),
      certSig,
    ));
  if (!genuine) {
    throw new JoinError("the Hub's certificate doesn't check out");
  }
  return {
    hub: options.hub,
    hubPublicKey: res.hub.publicKey,
    hubKeyId: res.hub.keyId,
    publicKey,
    deviceName: res.deviceName,
    certificate: cert,
    privateKey: keys.privateKey,
  };
}

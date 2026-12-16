/**
 * H-12 against the real assembled Hub: joining by sign-in, signature auth, signed tool calls,
 * revocation, and the end of the bootstrap token for nodes (T1.03, T2.01–T2.04, PR-10,
 * PR-12, INV-17, R11). The honest node is the real one (`@bokybot/node`'s `joinHub` and
 * `Node`); attackers speak raw frames.
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createLogger,
  REAUTH_MS,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TEST_TOKEN,
  testConfig,
} from "@bokybot/hub/testing";
import {
  type DeviceIdentity,
  joinHub,
  Node,
  registerFilesTools,
  silentLogger,
} from "@bokybot/node";
import {
  buildVerificationLink,
  ClientToHub,
  deviceCheckCode,
  devicePollSigningInput,
  deviceRegisterSigningInput,
  ErrorCode,
  exportPublicKey,
  generateSigningKeyPair,
  NodeToHub,
  newId,
  newNonce,
  nodeAuthSigningInput,
  PROTOCOL_VERSION,
  parseVerificationLinkParts,
  sign,
  type UserId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { RawPeer } from "./harness/index.ts";
import { SoftAuthenticator } from "./harness/webauthn.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";

// INV-17 waits 5 s for a revoked node to be cut off and refuse to come back. The node's
// default first-reconnect delay is 1 s, which leaves too little headroom on a loaded
// runner; reconnect at once so the test measures the Hub, not the backoff.
const FAST_RECONNECT = {
  initialDelayMs: 20,
  maxDelayMs: 100,
  jitter: 0,
  stableMs: 0,
};

async function hub(options: { claim?: boolean; captureLogs?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "h12-"));
  const logLines: string[] = [];
  const logger = createLogger({
    level: options.captureLogs ? "debug" : "error",
    sink: options.captureLogs
      ? (line) => {
          logLines.push(line);
        }
      : () => {},
  });
  const clock = { t: Date.now() };
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, { logger, now: () => clock.t });
  // DF-65: this suite exercises areas a fresh Hub has turned off.
  enableAllFeatures(assembled.storage);
  const server = await startHub(config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const nodeUrl = `${server.url.replace(/^http/, "ws")}/ws/node`;
  let cookie = "";
  let ownerId = BOOTSTRAP_USER_ID;
  if (options.claim !== false) {
    const r = await fetch(`${server.url}/api/setup/admin`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.url },
      body: JSON.stringify({
        username: "sarel",
        password: PASSWORD,
      }),
    });
    cookie = (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const body = (await r.json()) as { user?: { id?: typeof ownerId } };
    if (body.user?.id) ownerId = body.user.id;
  }
  /** A signed-in browser's socket. */
  const client = async (withCookie = cookie) => {
    const peer = await RawPeer.open(
      `${server.url.replace(/^http/, "ws")}/ws/client`,
      { headers: { cookie: withCookie } },
    );
    cleanups.push(() => peer.close());
    await peer.clientHello();
    const auth = await peer.callRaw("client.auth", { method: "session" });
    if (auth.kind !== "result") throw new Error("session sign-in failed");
    return peer;
  };
  return {
    server,
    assembled,
    nodeUrl,
    client,
    clock,
    cookie,
    logLines,
    ownerId,
  };
}

/** A raw joining node: hello and a well-signed `device.register`. */
async function register(nodeUrl: string, name = "laptop") {
  const keys = await generateSigningKeyPair();
  const publicKey = await exportPublicKey(keys.publicKey);
  const peer = await RawPeer.open(nodeUrl, { label: "joining" });
  cleanups.push(() => peer.close());
  const hello = await peer.nodeHello(fixtures.pcInfo);
  const hubNonce = RawPeer.nonceOf(hello);
  const hubKeyId = (hello as { result: { hubKeyId: string } }).result.hubKeyId;
  const nodeNonce = newNonce();
  const res = await peer.call(NodeToHub, "device.register", {
    publicKey,
    nodeNonce,
    name,
    sig: await sign(
      keys.privateKey,
      deviceRegisterSigningInput({
        hubNonce,
        nodeNonce,
        hubKeyId,
        publicKey,
        name,
      }),
    ),
  });
  const userCode =
    res.kind === "result" ? (res.result as { userCode: string }).userCode : "";
  return { keys, publicKey, peer, res, userCode, hubKeyId };
}

/** The honest path, end to end: the real node joins, a signed-in user approves it. */
async function joinedNode(h: Awaited<ReturnType<typeof hub>>) {
  let printed = "";
  const joining = joinHub({
    hub: h.nodeUrl,
    name: "Test laptop",
    deviceInfo: () => fixtures.pcInfo,
    out: (t) => {
      printed += t;
    },
    sleep: () => Bun.sleep(20),
  });
  for (let i = 0; i < 300 && !printed.includes("Waiting"); i++) {
    await Bun.sleep(10);
  }
  const userCode = /code ([A-Z]{4}-[A-Z]{4})\./.exec(printed)?.[1] ?? "";
  const checkCode =
    /check code[^\n]*\n\n {2}([0-9A-Z]{4}-[0-9A-Z]{4})/.exec(printed)?.[1] ??
    "";
  const browser = await h.client();
  const approved = await browser.call(ClientToHub, "device.approve", {
    userCode,
    checkCode,
  });
  expect(approved.kind).toBe("result");
  const joined = await joining;
  const device: DeviceIdentity = {
    ...joined,
    deviceId: joined.certificate.deviceId,
    userId: joined.certificate.userId,
  };
  return { device, browser };
}

async function runNode(
  h: Awaited<ReturnType<typeof hub>>,
  device: DeviceIdentity,
) {
  const node = new Node({
    hubUrl: h.nodeUrl,
    device,
    logger: silentLogger,
    deviceInfo: () => fixtures.pcInfo,
    reconnect: FAST_RECONNECT,
  });
  const home = mkdtempSync(join(tmpdir(), "h12-home-"));
  registerFilesTools(node, { home });
  cleanups.push(async () => {
    await node.stop();
    rmSync(home, { recursive: true, force: true });
  });
  node.start();
  await node.whenReady(5000);
  return Object.assign(node, { home });
}

test("the honest path: join, approve with the check code, sign in by key, and run a call the Hub signed", async () => {
  const h = await hub();
  const { device } = await joinedNode(h);
  expect(device.hubKeyId).toBe(h.assembled.hubKey.keyId);
  const node = await runNode(h, device);
  expect(node.device?.deviceId).toBe(device.deviceId);
  // The node refuses unsigned calls, so a result proves the Hub signed it for this connection.
  const result = await h.assembled.nodes.router.call({
    userId: device.userId,
    deviceId: device.deviceId,
    allowedDevices: "all",
    tool: "files_write",
    args: { path: "~/signed.txt", content: "signed\n" },
    risk: "write",
  });
  expect(result.status).toBe("ok");
  expect(readFileSync(join(node.home, "signed.txt"), "utf8")).toBe("signed\n");
});

test("T1.03: a register signature made for another connection or Hub key is refused", async () => {
  const h = await hub();
  const keys = await generateSigningKeyPair();
  const publicKey = await exportPublicKey(keys.publicKey);
  const peer = await RawPeer.open(h.nodeUrl);
  cleanups.push(() => peer.close());
  const hello = await peer.nodeHello(fixtures.pcInfo);
  const hubKeyId = (hello as { result: { hubKeyId: string } }).result.hubKeyId;
  const nodeNonce = newNonce();
  const res = await peer.call(NodeToHub, "device.register", {
    publicKey,
    nodeNonce,
    name: "x",
    // Signed over a nonce this connection never got.
    sig: await sign(
      keys.privateKey,
      deviceRegisterSigningInput({
        hubNonce: "f".repeat(48),
        nodeNonce,
        hubKeyId,
        publicKey,
        name: "x",
      }),
    ),
  });
  expect(res.kind === "error" && res.error.code).toBe(
    ErrorCode.Unauthenticated,
  );
  expect(h.assembled.pairing.pendingCount()).toBe(0);
});

test("T2.01: approving needs the check code from the device; five wrong ones end the request", async () => {
  const h = await hub();
  const joining = await register(h.nodeUrl);
  const browser = await h.client();
  const lookup = await browser.call(ClientToHub, "device.lookup", {
    userCode: joining.userCode,
  });
  // The lookup shows the fingerprint, never the check code.
  const right = await deviceCheckCode(joining.publicKey);
  expect(JSON.stringify(lookup)).not.toContain(right);
  for (let i = 0; i < 5; i++) {
    const wrong = await browser.call(ClientToHub, "device.approve", {
      userCode: joining.userCode,
      checkCode: `000${i}-0000`,
    });
    expect(wrong.kind === "error" && wrong.error.code).toBe(
      ErrorCode.InvalidParams,
    );
  }
  const late = await browser.call(ClientToHub, "device.approve", {
    userCode: joining.userCode,
    checkCode: right,
  });
  expect(late.kind === "error" && late.error.code).toBe(ErrorCode.NotFound);
});

test("approving needs an active signed-in session, not a recent sign-in", async () => {
  const h = await hub();
  const browser = await h.client();
  // Past the old 10-minute window: the session is old but active, which is enough.
  // Register after advancing the clock so the 10-minute join request itself is fresh.
  h.clock.t += REAUTH_MS + 1000;
  const joining = await register(h.nodeUrl);
  const later = await browser.call(ClientToHub, "device.approve", {
    userCode: joining.userCode,
    checkCode: await deviceCheckCode(joining.publicKey),
  });
  expect(later.kind).toBe("result");
  const receipt = await joining.peer.call(NodeToHub, "device.poll", {});
  expect(receipt.kind === "result" && receipt.result).toMatchObject({
    status: "approved",
  });
});

test("an app token from an old-but-active browser session approves at once; the passkey reauth exchange still works", async () => {
  const h = await hub();
  const host = `localhost:${new URL(h.server.url).port}`;
  const origin = `http://${host}`;
  const state = "abcdefghijklmnop";
  const verifier = "v".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${h.server.url}/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, host, ...headers },
      body: JSON.stringify(body),
    });
  const a = new SoftAuthenticator();
  const options = async (path: string) =>
    (await (await post(path, {}, { cookie: h.cookie })).json()) as {
      ceremony: string;
      options: { challenge: string };
    };
  const enrollment = await options("passkey/register/options");
  expect(
    (
      await post(
        "passkey/register/verify",
        {
          ceremony: enrollment.ceremony,
          response: a.create(enrollment.options.challenge, "localhost", origin),
        },
        { cookie: h.cookie },
      )
    ).status,
  ).toBe(201);

  h.clock.t += REAUTH_MS + 1_000;
  const joining = await register(h.nodeUrl, "Android phone");
  const pairing = {
    userCode: joining.userCode,
    checkCode: await deviceCheckCode(joining.publicKey),
  };

  // A new native token from a stale browser cookie inherits the last real proof.
  const bearerCode = async () => {
    const response = await post(
      "app/code",
      { state, challenge },
      { cookie: h.cookie },
    );
    expect(response.status).toBe(200);
    return ((await response.json()) as { code: string }).code;
  };
  const bypass = await post("app/exchange", {
    code: await bearerCode(),
    verifier,
    reauth: true,
  });
  expect(bypass.status).toBe(400);
  const regular = await post("app/exchange", {
    code: await bearerCode(),
    verifier,
  });
  const { token } = (await regular.json()) as { token: string };
  const mobile = await RawPeer.open(
    `${h.server.url.replace(/^http/, "ws")}/ws/client`,
  );
  cleanups.push(() => mobile.close());
  await mobile.clientHello();
  expect(
    (await mobile.callRaw("client.auth", { method: "session", token })).kind,
  ).toBe("result");
  // No recent-sign-in wall: the active app session approves straight away.
  const approved = await mobile.call(ClientToHub, "device.approve", pairing);
  expect(approved.kind).toBe("result");
  const receipt = await joining.peer.call(NodeToHub, "device.poll", {});
  expect(receipt.kind === "result" && receipt.result).toMatchObject({
    status: "approved",
    deviceName: "Android phone",
  });

  const passkeyCode = async () => {
    const login = await options("passkey/login/options");
    const verified = await post(
      "passkey/login/verify",
      {
        ceremony: login.ceremony,
        response: a.get(login.options.challenge, "localhost", origin),
        app: { state, challenge },
      },
      { cookie: h.cookie },
    );
    expect(verified.status).toBe(200);
    expect(verified.headers.get("set-cookie")).toBeNull();
    return ((await verified.json()) as { code: string }).code;
  };
  const withoutBearer = await post(
    "app/exchange",
    { code: await passkeyCode(), verifier, reauth: true },
    { cookie: h.cookie },
  );
  expect(withoutBearer.status).toBe(401);

  const { accounts } = h.assembled;
  const owner = accounts.sessionUser(h.cookie.split("=")[1] ?? "");
  if (!owner) throw new Error("could not authenticate the test owner");
  const invite = accounts.createInvite(owner);
  if (!invite.ok) throw new Error("could not create test invite");
  const member = await accounts.acceptInvite({
    token: invite.token,
    loginName: "another-user",
    password: PASSWORD,
    ip: "192.0.2.1",
    userAgent: null,
  });
  if (!member.ok) throw new Error("could not create a second test account");
  const anotherAccount = await post(
    "app/exchange",
    { code: await passkeyCode(), verifier, reauth: true },
    { authorization: `Bearer ${member.token}` },
  );
  expect(anotherAccount.status).toBe(401);

  const code = await passkeyCode();
  const exchange = { code, verifier, reauth: true };
  const authorization = `Bearer ${token}`;
  h.clock.t += 60_000;
  const renewed = await post("app/exchange", exchange, { authorization });
  expect(renewed.status).toBe(200);
  expect(await renewed.json()).toEqual({ token });
  expect((await post("app/exchange", exchange, { authorization })).status).toBe(
    400,
  );

  // The browser session, long past its sign-in but active, approves another device too.
  const browser = await h.client();
  const next = await register(h.nodeUrl);
  const otherPair = {
    userCode: next.userCode,
    checkCode: await deviceCheckCode(next.publicKey),
  };
  const fromBrowser = await browser.call(
    ClientToHub,
    "device.approve",
    otherPair,
  );
  expect(fromBrowser.kind).toBe("result");
});

test("T2.03: a poll proof made for one connection is no good on another", async () => {
  const h = await hub();
  const joining = await register(h.nodeUrl);
  const a = await RawPeer.open(h.nodeUrl);
  cleanups.push(() => a.close());
  const helloA = await a.nodeHello(fixtures.pcInfo);
  const nodeNonce = newNonce();
  const proof = {
    publicKey: joining.publicKey,
    nodeNonce,
    sig: await sign(
      joining.keys.privateKey,
      devicePollSigningInput({
        hubNonce: RawPeer.nonceOf(helloA),
        nodeNonce,
        hubKeyId: joining.hubKeyId,
        publicKey: joining.publicKey,
      }),
    ),
  };
  const b = await RawPeer.open(h.nodeUrl);
  cleanups.push(() => b.close());
  await b.nodeHello(fixtures.pcInfo);
  const replayed = await b.call(NodeToHub, "device.poll", { proof });
  expect(replayed.kind === "error" && replayed.error.code).toBe(
    ErrorCode.Unauthenticated,
  );
  const own = await a.call(NodeToHub, "device.poll", { proof });
  expect(
    own.kind === "result" && (own.result as { status: string }).status,
  ).toBe("pending");
});

test("PR-10: a node.auth signature is bound to its connection, its key and its device id", async () => {
  const h = await hub();
  const { device } = await joinedNode(h);
  // Captured from one connection...
  const first = await RawPeer.open(h.nodeUrl);
  cleanups.push(() => first.close());
  const hello1 = await first.nodeHello(fixtures.pcInfo);
  const nodeNonce = newNonce();
  const sig = await sign(
    device.privateKey,
    nodeAuthSigningInput({
      hubNonce: RawPeer.nonceOf(hello1),
      nodeNonce,
      hubKeyId: device.hubKeyId,
      deviceId: device.deviceId,
      protocolVersion: PROTOCOL_VERSION,
    }),
  );
  // ...and replayed on another: refused.
  const second = await RawPeer.open(h.nodeUrl);
  cleanups.push(() => second.close());
  await second.nodeHello(fixtures.pcInfo);
  const replay = await second.callRaw("node.auth", {
    method: "device-sig",
    deviceId: device.deviceId,
    nodeNonce,
    sig,
  });
  expect(replay.kind === "error" && replay.error.code).toBe(
    ErrorCode.Unauthenticated,
  );
  // Another key claiming this device id: refused.
  const stranger = await generateSigningKeyPair();
  const third = await RawPeer.open(h.nodeUrl);
  cleanups.push(() => third.close());
  const hello3 = await third.nodeHello(fixtures.pcInfo);
  const n3 = newNonce();
  const forged = await third.callRaw("node.auth", {
    method: "device-sig",
    deviceId: device.deviceId,
    nodeNonce: n3,
    sig: await sign(
      stranger.privateKey,
      nodeAuthSigningInput({
        hubNonce: RawPeer.nonceOf(hello3),
        nodeNonce: n3,
        hubKeyId: device.hubKeyId,
        deviceId: device.deviceId,
        protocolVersion: PROTOCOL_VERSION,
      }),
    ),
  });
  expect(forged.kind === "error" && forged.error.code).toBe(
    ErrorCode.Unauthenticated,
  );
});

test("INV-17: revoking a device closes its connection at once, and its key stops working", async () => {
  const h = await hub();
  const { device, browser } = await joinedNode(h);
  const node = await runNode(h, device);
  const revoked = await browser.call(ClientToHub, "device.revoke", {
    deviceId: device.deviceId,
  });
  expect(revoked.kind === "result" && revoked.result).toEqual({
    revoked: true,
  });
  const exit = await Promise.race([
    node.finished,
    Bun.sleep(5000).then(() => "timeout" as const),
  ]);
  expect(exit).not.toBe("timeout");
  // A fresh sign-in with the same key: refused.
  const again = new Node({
    hubUrl: h.nodeUrl,
    device,
    logger: silentLogger,
    deviceInfo: () => fixtures.pcInfo,
  });
  cleanups.push(() => again.stop());
  again.start();
  expect(await again.finished).toMatchObject({
    reason: "fatal",
    error: { reason: "auth_rejected" },
  });
});

test("R11: once the Hub is claimed, the bootstrap token signs no node in, and token nodes are cut off", async () => {
  const h = await hub({ claim: false });
  const early = await RawPeer.open(h.nodeUrl);
  cleanups.push(() => early.close());
  await early.nodeHello(fixtures.pcInfo);
  const ok = await early.auth("node", TEST_TOKEN);
  expect(ok.kind).toBe("result");
  // Claim.
  const r = await fetch(`${h.server.url}/api/setup/admin`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: h.server.url },
    body: JSON.stringify({
      username: "sarel",
      password: PASSWORD,
    }),
  });
  expect(r.status).toBe(201);
  const closed = await early.closed();
  expect(closed.code).toBeGreaterThan(1000);
  const late = await RawPeer.open(h.nodeUrl);
  cleanups.push(() => late.close());
  await late.nodeHello(fixtures.pcInfo);
  const refused = await late.auth("node", TEST_TOKEN);
  expect(refused.kind === "error" && refused.error.code).toBe(
    ErrorCode.Unauthenticated,
  );
});

test("T1.03: one address can't hold more than a few join requests", async () => {
  const h = await hub();
  const answers: string[] = [];
  for (let i = 0; i < 7; i++) {
    const j = await register(h.nodeUrl, `n${i}`);
    answers.push(j.res.kind === "error" ? String(j.res.error.code) : "ok");
  }
  expect(answers.filter((a) => a === "ok")).toHaveLength(5);
  expect(answers.slice(5)).toEqual([
    String(ErrorCode.RateLimited),
    String(ErrorCode.RateLimited),
  ]);
});

test("R11 (H-12 review M1): the bootstrap token can't approve a device, so none outlives the claim", async () => {
  const h = await hub({ claim: false });
  const joining = await register(h.nodeUrl);
  const setup = await RawPeer.open(
    `${h.server.url.replace(/^http/, "ws")}/ws/client`,
  );
  cleanups.push(() => setup.close());
  await setup.clientHello();
  const authed = await setup.auth("client", TEST_TOKEN);
  expect(authed.kind).toBe("result");
  const approved = await setup.call(ClientToHub, "device.approve", {
    userCode: joining.userCode,
    checkCode: await deviceCheckCode(joining.publicKey),
  });
  expect(approved.kind === "error" && approved.error.code).toBe(
    ErrorCode.Forbidden,
  );
  expect(
    h.assembled.storage.devices
      .list(BOOTSTRAP_USER_ID)
      .some((d) => d.publicKey === joining.publicKey),
  ).toBe(false);
});

test("revoking a device needs only a trusted browser: it takes access away (OB-94)", async () => {
  const h = await hub();
  const browser = await h.client();
  h.clock.t += REAUTH_MS + 1000;
  const stale = await browser.call(ClientToHub, "device.revoke", {
    deviceId: "dev_00000000000000000000000000",
  });
  // Past the gate: the Hub answers about the device itself.
  expect(stale.kind === "error" && stale.error.code).not.toBe(
    ErrorCode.ReauthRequired,
  );
});

test("OB-104 (a): a link carrying a wrong check code is refused, the device never joins, and five wrong tries end the request", async () => {
  const h = await hub();
  const joining = await register(h.nodeUrl, "Tampered laptop");
  const right = await deviceCheckCode(joining.publicKey);
  const browser = await h.client();
  // Five tampered links carrying wrong check codes in the fragment.
  for (let i = 0; i < 5; i++) {
    const candidate = `000${i}-0000`;
    const wrongCheck = candidate === right ? `111${i}-1111` : candidate;
    const tamperedLink = buildVerificationLink(
      h.server.url,
      joining.userCode,
      wrongCheck,
    );
    const parsed = parseVerificationLinkParts(tamperedLink, {
      origin: h.server.url,
    });
    expect(parsed).toEqual({
      userCode: joining.userCode,
      checkCode: wrongCheck,
    });
    const res = await browser.call(ClientToHub, "device.approve", {
      userCode: parsed?.userCode ?? "",
      checkCode: parsed?.checkCode ?? "",
    });
    expect(res.kind === "error" && res.error.code).toBe(
      ErrorCode.InvalidParams,
    );
  }
  // After 5 wrong tries the request is ended: even the true check code is now NotFound
  // and no device with that key joined.
  const late = await browser.call(ClientToHub, "device.approve", {
    userCode: joining.userCode,
    checkCode: right,
  });
  expect(late.kind === "error" && late.error.code).toBe(ErrorCode.NotFound);
  const poll = await joining.peer.call(NodeToHub, "device.poll", {});
  expect(
    poll.kind === "error" ||
      (poll.kind === "result" &&
        (poll.result as { status: string }).status !== "approved"),
  ).toBe(true);
  expect(
    h.assembled.storage.devices
      .list(h.ownerId)
      .some((d) => d.publicKey === joining.publicKey),
  ).toBe(false);
});

test("OB-104 (b): a link with only code= (no check) cannot be approved without the right check code", async () => {
  const h = await hub();
  const joining = await register(h.nodeUrl, "Hand-made link device");
  const codeOnlyLink = buildVerificationLink(h.server.url, joining.userCode);
  const parsed = parseVerificationLinkParts(codeOnlyLink, {
    origin: h.server.url,
  });
  expect(parsed).toEqual({
    userCode: joining.userCode,
    checkCode: null,
  });
  const browser = await h.client();
  // Omitting checkCode altogether or sending an empty string is refused by the Hub.
  const missing = await browser.callRaw("device.approve", {
    userCode: joining.userCode,
  });
  expect(missing.kind === "error" && missing.error.code).toBe(
    ErrorCode.InvalidParams,
  );
  const empty = await browser.callRaw("device.approve", {
    userCode: joining.userCode,
    checkCode: "",
  });
  expect(empty.kind === "error" && empty.error.code).toBe(
    ErrorCode.InvalidParams,
  );
  expect(
    h.assembled.storage.devices
      .list(h.ownerId)
      .some((d) => d.publicKey === joining.publicKey),
  ).toBe(false);
});

test("OB-104 (c): parseVerificationLinkParts refuses other origins, query strings, userinfo, and non-loopback http", () => {
  const opts = { origin: "https://hub.example" };
  // Another origin
  expect(
    parseVerificationLinkParts(
      "https://evil.example/device#code=BDFG-HJKL&check=7K2M-9QXD",
      opts,
    ),
  ).toBeNull();
  // Codes in query string (would reach server logs and Referer)
  expect(
    parseVerificationLinkParts(
      "https://hub.example/device?code=BDFG-HJKL&check=7K2M-9QXD",
      opts,
    ),
  ).toBeNull();
  expect(
    parseVerificationLinkParts(
      "https://hub.example/device?x=1#code=BDFG-HJKL&check=7K2M-9QXD",
      opts,
    ),
  ).toBeNull();
  // Userinfo in URL
  expect(
    parseVerificationLinkParts(
      "https://user:pass@hub.example/device#code=BDFG-HJKL&check=7K2M-9QXD",
      opts,
    ),
  ).toBeNull();
  expect(
    parseVerificationLinkParts(
      "https://user@hub.example/device#code=BDFG-HJKL&check=7K2M-9QXD",
      opts,
    ),
  ).toBeNull();
  // Plain http to a non-loopback host
  expect(
    parseVerificationLinkParts(
      "http://hub.example/device#code=BDFG-HJKL&check=7K2M-9QXD",
      { origin: "http://hub.example" },
    ),
  ).toBeNull();
  expect(
    parseVerificationLinkParts(
      "http://192.168.1.10/device#code=BDFG-HJKL&check=7K2M-9QXD",
      { origin: "http://192.168.1.10" },
    ),
  ).toBeNull();
});

test("OB-104 (d): the check code never appears in Hub server logs or in device.lookup's result", async () => {
  const h = await hub({ captureLogs: true });
  const joining = await register(h.nodeUrl, "Silent check device");
  const check = await deviceCheckCode(joining.publicKey);
  const compact = check.replace("-", "");
  const browser = await h.client();

  // Hit the HTTP page as a browser would (fragments never go over HTTP, only path).
  await fetch(`${h.server.url}/device`);

  const lookup = await browser.call(ClientToHub, "device.lookup", {
    userCode: joining.userCode,
  });
  expect(lookup.kind).toBe("result");
  expect(JSON.stringify(lookup)).not.toContain(check);
  expect(JSON.stringify(lookup)).not.toContain(compact);

  // Approve via the parsed one-click link, then poll.
  const link = buildVerificationLink(h.server.url, joining.userCode, check);
  const parsed = parseVerificationLinkParts(link, {
    origin: h.server.url,
  });
  expect(parsed).toEqual({ userCode: joining.userCode, checkCode: check });
  const approved = await browser.call(ClientToHub, "device.approve", {
    userCode: parsed?.userCode ?? "",
    checkCode: parsed?.checkCode ?? "",
  });
  expect(approved.kind).toBe("result");

  // None of the Hub's debug/info/warn/error logs ever contain the check code.
  const allLogs = h.logLines.join("\n");
  expect(allLogs.length).toBeGreaterThan(0);
  expect(allLogs).not.toContain(check);
  expect(allLogs).not.toContain(compact);
});

test("device.delete disconnects an online device, refuses its key, cleans facts/bots, and notifies owner and sharees", async () => {
  const h = await hub();
  const { device, browser } = await joinedNode(h);
  const node = await runNode(h, device);

  const bobId = newId("user") as UserId;
  h.assembled.storage.users.create({
    id: bobId,
    displayName: "Bob",
    role: "member",
    createdAt: Date.now(),
    disabled: false,
  });
  const shared = await browser.call(ClientToHub, "device.share", {
    deviceId: device.deviceId,
    targetUserId: bobId,
    shared: true,
  });
  expect(shared.kind).toBe("result");

  const addedFact = await browser.call(ClientToHub, "device.addFact", {
    deviceId: device.deviceId,
    text: "temporary kubuntu box",
  });
  expect(addedFact.kind).toBe("result");

  const scopedBot = h.assembled.storage.bots.create(h.ownerId, {
    id: newId("bot"),
    name: "Scoped",
    avatar: "preset:boss",
    instructions: "",
    allowedDevices: [device.deviceId],
    sandbox: {
      mode: "scoped",
      paths: [{ device: device.deviceId, path: "/tmp", ro: false }],
    },
    createdAt: h.clock.t,
    updatedAt: h.clock.t,
  });
  const allBot = h.assembled.storage.bots.create(h.ownerId, {
    id: newId("bot"),
    name: "Wide",
    avatar: "preset:boss",
    instructions: "",
    allowedDevices: "all",
    sandbox: { mode: "host" },
    createdAt: h.clock.t,
    updatedAt: h.clock.t,
  });

  const deleted = await browser.call(ClientToHub, "device.delete", {
    deviceId: device.deviceId,
  });
  expect(deleted.kind === "result" && deleted.result).toEqual({
    deleted: true,
  });

  const exit = await Promise.race([
    node.finished,
    Bun.sleep(5000).then(() => "timeout" as const),
  ]);
  expect(exit).not.toBe("timeout");

  const again = new Node({
    hubUrl: h.nodeUrl,
    device,
    logger: silentLogger,
    deviceInfo: () => fixtures.pcInfo,
  });
  cleanups.push(() => again.stop());
  again.start();
  expect(await again.finished).toMatchObject({
    reason: "fatal",
    error: { reason: "auth_rejected" },
  });

  expect(
    h.assembled.storage.devices.get(h.ownerId, device.deviceId),
  ).toBeNull();
  expect(
    h.assembled.storage.memories.list(h.ownerId, {
      scope: "device",
      deviceId: device.deviceId,
    }),
  ).toEqual([]);
  expect(h.assembled.storage.bots.get(h.ownerId, scopedBot.id)).toMatchObject({
    allowedDevices: [],
    sandbox: { mode: "scoped", paths: [] },
  });
  expect(h.assembled.storage.bots.get(h.ownerId, allBot.id)).toMatchObject({
    allowedDevices: "all",
    sandbox: { mode: "host" },
  });

  const ownerEvents = h.assembled.storage.events.list(h.ownerId);
  const bobEvents = h.assembled.storage.events.list(bobId);
  expect(ownerEvents).toContainEqual(
    expect.objectContaining({
      type: "device.deleted",
      data: { deviceId: device.deviceId },
    }),
  );
  expect(ownerEvents).toContainEqual(
    expect.objectContaining({
      type: "bot.changed",
      data: expect.objectContaining({
        bot: expect.objectContaining({ id: scopedBot.id, allowedDevices: [] }),
      }),
    }),
  );
  expect(bobEvents).toContainEqual(
    expect.objectContaining({
      type: "device.deleted",
      data: { deviceId: device.deviceId },
    }),
  );

  const second = await browser.call(ClientToHub, "device.delete", {
    deviceId: device.deviceId,
  });
  expect(second.kind === "result" && second.result).toEqual({
    deleted: false,
  });
});

test("device.delete deletes an already-revoked device while preserving audit history", async () => {
  const h = await hub();
  const { device, browser } = await joinedNode(h);
  const auditId = h.assembled.storage.audit.open({
    userId: h.ownerId,
    ts: h.clock.t,
    kind: "tool_call",
    deviceId: device.deviceId,
    tool: "shell",
    argsHash: `sha256:${"01".repeat(32)}`,
  });
  h.assembled.storage.audit.close(h.ownerId, auditId, {
    status: "ok",
    closedAt: h.clock.t + 10,
  });

  const revoked = await browser.call(ClientToHub, "device.revoke", {
    deviceId: device.deviceId,
  });
  expect(revoked.kind === "result" && revoked.result).toEqual({
    revoked: true,
  });
  expect(
    h.assembled.storage.devices.get(h.ownerId, device.deviceId)?.revokedAt,
  ).toBeDefined();

  const deleted = await browser.call(ClientToHub, "device.delete", {
    deviceId: device.deviceId,
  });
  expect(deleted.kind === "result" && deleted.result).toEqual({
    deleted: true,
  });
  expect(
    h.assembled.storage.devices.get(h.ownerId, device.deviceId),
  ).toBeNull();
  expect(
    h.assembled.storage.audit.list(h.ownerId, { deviceId: device.deviceId }),
  ).toHaveLength(1);
  expect(h.assembled.storage.events.list(h.ownerId)).toContainEqual(
    expect.objectContaining({
      type: "device.deleted",
      data: { deviceId: device.deviceId },
    }),
  );
});

test("deleting a device needs only a trusted browser: it takes access away (OB-94)", async () => {
  const h = await hub();
  const browser = await h.client();
  h.clock.t += REAUTH_MS + 1000;
  const stale = await browser.call(ClientToHub, "device.delete", {
    deviceId: "dev_00000000000000000000000000",
  });
  expect(stale.kind).toBe("result");
  expect(stale.kind === "result" && stale.result).toEqual({ deleted: false });
});

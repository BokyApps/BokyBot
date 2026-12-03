/**
 * RA-02 against the real assembled Hub: a device joins by signing in on the device itself
 * (`device.enroll`), as the install wizard does. The honest node is the real one
 * (`@bokybot/node`'s `enrollHub` and `Node`); attackers speak raw frames.
 *
 * What must hold: wrong credentials (name or password) get one answer and no device; TOTP
 * is enforced; the shared sign-in lockout covers this path; a proof made for another
 * connection, another purpose or another login name is refused before the password is
 * looked at; one try per connection; the password is never written to the log or the
 * database; and a wizard that pinned a Hub key sends nothing to a Hub with another.
 *
 * Sol's review of #418 added: the credentials go sealed to a key the Hub signed with the
 * pinned key, so an impostor that copies the fingerprint receives nothing; sealed
 * credentials open only for their own connection and enrolment; the lockout is shared with
 * the web sign-in whatever form an IPv6 address arrives in; and a password with spaces
 * survives the CLI.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  base32Decode,
  createLogger,
  startHub,
  totpAt,
} from "@bokybot/hub";
import { enableAllFeatures, testConfig } from "@bokybot/hub/testing";
import {
  type DeviceIdentity,
  enrollHub,
  hubInfo,
  JoinError,
  Node,
  silentLogger,
} from "@bokybot/node";
import { main } from "@bokybot/node/cli";
import {
  deviceEnrollSigningInput,
  deviceRegisterSigningInput,
  ErrorCode,
  enrollKeySigningInput,
  exportPublicKey,
  generateSigningKeyPair,
  keyFingerprint,
  LIMITS,
  NodeToHub,
  newNonce,
  newSealKeyPair,
  PROTOCOL_VERSION,
  type SealedCredentials,
  sealCredentials,
  sign,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { RawPeer } from "./harness/index.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Leading and trailing spaces on purpose: they are part of the password (Sol's review). */
const PASSWORD = "  correct horse battery staple ";

async function hub() {
  const dir = mkdtempSync(join(tmpdir(), "ra02-"));
  const lines: string[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line: string) => lines.push(line),
  });
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, { logger });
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
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${server.url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.url,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const claim = await post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const cookie = (claim.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const nodeUrl = `${server.url.replace(/^http/, "ws")}/ws/node`;
  const devices = () => assembled.storage.devices.list(BOOTSTRAP_USER_ID);
  return {
    dir,
    lines,
    nodeUrl,
    post,
    cookie,
    devices,
    accounts: assembled.accounts,
  };
}

const enroll = (
  nodeUrl: string,
  over: Partial<Parameters<typeof enrollHub>[0]> = {},
) =>
  enrollHub({
    hub: nodeUrl,
    name: "Family PC",
    deviceInfo: () => fixtures.pcInfo,
    loginName: "sarel",
    password: PASSWORD,
    ...over,
  });

/** The `JoinError` code a rejected enrolment gave. */
async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof JoinError) return e.code;
    throw e;
  }
  throw new Error("expected the enrolment to fail");
}

/** Every byte the Hub keeps on disk, as text, to look for a leaked password. */
function diskText(dir: string): string {
  let all = "";
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else all += readFileSync(p).toString("latin1");
    }
  };
  walk(dir);
  return all;
}

/** A raw joining node, after hello: its key, this connection's nonce and the Hub key. */
async function rawJoiner(nodeUrl: string) {
  const keys = await generateSigningKeyPair();
  const publicKey = await exportPublicKey(keys.publicKey);
  const peer = await RawPeer.open(nodeUrl, { label: "enrolling" });
  cleanups.push(() => peer.close());
  const hello = await peer.nodeHello(fixtures.pcInfo);
  const hubNonce = RawPeer.nonceOf(hello);
  const hubKeyId = (hello as { result: { hubKeyId: string } }).result.hubKeyId;
  /** This connection's sealing key, asked for once (`device.enrollKey`). */
  let sealKey: string | undefined;
  /** Seals the credentials as the honest node would, for this connection's key. */
  const seal = async (
    b: { name: string; loginName: string; publicKey?: string },
    password: string,
  ): Promise<SealedCredentials> => {
    if (!sealKey) {
      const r = await peer.call(NodeToHub, "device.enrollKey", {});
      if (r.kind !== "result") throw new Error("no sealing key");
      sealKey = (r.result as { sealKey: string }).sealKey;
    }
    return sealCredentials(
      sealKey,
      { hubNonce, hubKeyId, publicKey: b.publicKey ?? publicKey, ...b },
      { password },
    );
  };
  return { keys, publicKey, peer, hubNonce, hubKeyId, seal };
}

test("the honest path: the right password adds the device to that account, and it then signs in by key", async () => {
  const h = await hub();
  const joined = await enroll(h.nodeUrl);
  expect(joined.certificate.userId).toBe(BOOTSTRAP_USER_ID);
  expect(h.devices().map((d) => d.name)).toEqual(["Family PC"]);
  const device: DeviceIdentity = {
    ...joined,
    deviceId: joined.certificate.deviceId,
    userId: joined.certificate.userId,
  };
  const node = new Node({
    hubUrl: h.nodeUrl,
    device,
    logger: silentLogger,
    deviceInfo: () => fixtures.pcInfo,
  });
  cleanups.push(() => node.stop());
  node.start();
  await node.whenReady(5000);
  // The password went over the wire once and was never kept.
  expect(h.lines.join("\n")).not.toContain(PASSWORD);
  expect(diskText(h.dir)).not.toContain(PASSWORD);
});

test("a wrong password and an unknown login name get the same answer, and no device", async () => {
  const h = await hub();
  expect(
    await failure(enroll(h.nodeUrl, { password: "wrong password!" })),
  ).toBe("invalid_credentials");
  expect(await failure(enroll(h.nodeUrl, { loginName: "nobody" }))).toBe(
    "invalid_credentials",
  );
  expect(h.devices()).toEqual([]);
  expect(h.lines.join("\n")).not.toContain("wrong password!");
});

test("with TOTP on, the password alone is refused as totp_required, and the right code joins", async () => {
  const h = await hub();
  const begin = await h.post("/api/auth/totp/begin", {}, { cookie: h.cookie });
  const { secret } = (await begin.json()) as { secret: string };
  const seed = base32Decode(secret) ?? new Uint8Array();
  const step = Math.floor(Date.now() / 30_000);
  const enable = await h.post(
    "/api/auth/totp/enable",
    { code: totpAt(seed, step) },
    { cookie: h.cookie },
  );
  expect(enable.status).toBe(200);
  expect(await failure(enroll(h.nodeUrl))).toBe("totp_required");
  expect(await failure(enroll(h.nodeUrl, { totp: "000000" }))).toBe(
    "invalid_credentials",
  );
  expect(h.devices()).toEqual([]);
  await enroll(h.nodeUrl, { totp: totpAt(seed, step + 1) });
  expect(h.devices()).toHaveLength(1);
});

test("the sign-in lockout covers enrolment: after five wrong passwords even the right one is refused", async () => {
  const h = await hub();
  for (let i = 0; i < 5; i++) {
    expect(await failure(enroll(h.nodeUrl, { password: `guess ${i}` }))).toBe(
      "invalid_credentials",
    );
  }
  expect(await failure(enroll(h.nodeUrl))).toBe("rate_limited");
  expect(h.devices()).toEqual([]);
});

test("a proof made for another connection, for device.register, or for another login name is refused", async () => {
  const h = await hub();
  // Signed for connection A's nonce, sent on connection B.
  const a = await rawJoiner(h.nodeUrl);
  const b = await rawJoiner(h.nodeUrl);
  const nodeNonce = newNonce();
  const forA = await sign(
    a.keys.privateKey,
    deviceEnrollSigningInput({
      hubNonce: a.hubNonce,
      nodeNonce,
      hubKeyId: a.hubKeyId,
      publicKey: a.publicKey,
      name: "pc",
      loginName: "sarel",
    }),
  );
  const replayed = await b.peer.call(NodeToHub, "device.enroll", {
    publicKey: a.publicKey,
    nodeNonce,
    name: "pc",
    loginName: "sarel",
    sealed: await b.seal(
      { name: "pc", loginName: "sarel", publicKey: a.publicKey },
      PASSWORD,
    ),
    sig: forA,
  });
  expect(replayed.kind === "error" && replayed.error.code).toBe(
    ErrorCode.Unauthenticated,
  );

  // A register signature (another purpose) on an enroll.
  const c = await rawJoiner(h.nodeUrl);
  const registerSig = await sign(
    c.keys.privateKey,
    deviceRegisterSigningInput({
      hubNonce: c.hubNonce,
      nodeNonce,
      hubKeyId: c.hubKeyId,
      publicKey: c.publicKey,
      name: "pc",
    }),
  );
  const crossPurpose = await c.peer.call(NodeToHub, "device.enroll", {
    publicKey: c.publicKey,
    nodeNonce,
    name: "pc",
    loginName: "sarel",
    sealed: await c.seal({ name: "pc", loginName: "sarel" }, PASSWORD),
    sig: registerSig,
  });
  expect(crossPurpose.kind === "error" && crossPurpose.error.code).toBe(
    ErrorCode.Unauthenticated,
  );

  // Signed for "mallory", sent for "sarel".
  const d = await rawJoiner(h.nodeUrl);
  const otherName = await d.peer.call(NodeToHub, "device.enroll", {
    publicKey: d.publicKey,
    nodeNonce,
    name: "pc",
    loginName: "sarel",
    sealed: await d.seal({ name: "pc", loginName: "sarel" }, PASSWORD),
    sig: await sign(
      d.keys.privateKey,
      deviceEnrollSigningInput({
        hubNonce: d.hubNonce,
        nodeNonce,
        hubKeyId: d.hubKeyId,
        publicKey: d.publicKey,
        name: "pc",
        loginName: "mallory",
      }),
    ),
  });
  expect(otherName.kind === "error" && otherName.error.code).toBe(
    ErrorCode.Unauthenticated,
  );
  // All three had the right password: the proof is checked first, so none of them joined.
  expect(h.devices()).toEqual([]);
});

test("one enrolment try per connection: a second device.enroll on it is refused unread", async () => {
  const h = await hub();
  const j = await rawJoiner(h.nodeUrl);
  const attempt = async (password: string) => {
    const nodeNonce = newNonce();
    return j.peer.call(NodeToHub, "device.enroll", {
      publicKey: j.publicKey,
      nodeNonce,
      name: "pc",
      loginName: "sarel",
      sealed: await j.seal({ name: "pc", loginName: "sarel" }, password),
      sig: await sign(
        j.keys.privateKey,
        deviceEnrollSigningInput({
          hubNonce: j.hubNonce,
          nodeNonce,
          hubKeyId: j.hubKeyId,
          publicKey: j.publicKey,
          name: "pc",
          loginName: "sarel",
        }),
      ),
    });
  };
  const first = await attempt("not the password");
  expect(first.kind === "error" && first.error.code).toBe(
    ErrorCode.Unauthenticated,
  );
  const second = await attempt(PASSWORD);
  expect(second.kind === "error" && second.error.code).toBe(
    ErrorCode.InvalidRequest,
  );
  expect(h.devices()).toEqual([]);
});

test("a wizard that pinned the Hub key it showed sends nothing to a Hub with another key", async () => {
  const h = await hub();
  const { hubKeyId } = await hubInfo({
    hub: h.nodeUrl,
    deviceInfo: () => fixtures.pcInfo,
  });
  expect(hubKeyId.length).toBeGreaterThan(10);
  expect(
    await failure(enroll(h.nodeUrl, { expectHubKeyId: `${hubKeyId}x` })),
  ).toBe("hub_key_changed");
  expect(h.devices()).toEqual([]);
  // The key it showed is accepted.
  await enroll(h.nodeUrl, { expectHubKeyId: hubKeyId });
  expect(h.devices()).toHaveLength(1);
});

/**
 * A stand-in Hub that copies the real Hub's fingerprint (and, in `copyKey` mode, its public
 * key) but holds no private key of it. Records every frame it is sent.
 */
async function impostor(
  real: { hubKeyId: string; hubPublicKey: string },
  copyKey: boolean,
) {
  const frames: string[] = [];
  const own = await generateSigningKeyPair();
  const ownPublic = await exportPublicKey(own.publicKey);
  const nonce = "f".repeat(48);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      async message(ws, raw) {
        const text = String(raw);
        frames.push(text);
        const msg = JSON.parse(text) as { id: number; method: string };
        const reply = (result: unknown) =>
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        if (msg.method === "node.hello") {
          reply({
            protocolVersion: PROTOCOL_VERSION,
            hubVersion: "0.0.0",
            nonce,
            heartbeatMs: 30_000,
            maxFrameBytes: LIMITS.frameBytes,
            hubKeyId: real.hubKeyId,
          });
        } else if (msg.method === "device.enrollKey") {
          const pair = await newSealKeyPair();
          reply({
            hubPublicKey: copyKey ? real.hubPublicKey : ownPublic,
            sealKey: pair.publicKey,
            // Its own key's signature: the only kind it can make.
            sig: await sign(
              own.privateKey,
              enrollKeySigningInput({
                hubNonce: nonce,
                hubKeyId: real.hubKeyId,
                sealKey: pair.publicKey,
              }),
            ),
          });
        }
      },
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `ws://127.0.0.1:${server.port}/ws/node`, frames };
}

test("an impostor that copies the Hub's fingerprint, or its public key too, receives no credentials", async () => {
  const h = await hub();
  // The real Hub's key, as an honest enrolment learns it.
  const joined = await enroll(h.nodeUrl);
  const real = {
    hubKeyId: joined.hubKeyId,
    hubPublicKey: joined.hubPublicKey,
  };
  expect(await keyFingerprint(real.hubPublicKey)).toBe(real.hubKeyId);
  for (const copyKey of [false, true]) {
    const fake = await impostor(real, copyKey);
    expect(
      await failure(enroll(fake.url, { expectHubKeyId: real.hubKeyId })),
    ).toBe("hub_key_changed");
    const seen = fake.frames.join("\n");
    expect(seen).not.toContain('device.enroll"');
    expect(seen).not.toContain(PASSWORD.trim());
    expect(fake.frames.map((f) => JSON.parse(f).method)).toEqual([
      "node.hello",
      "device.enrollKey",
    ]);
  }
});

test("sealed credentials open only for their own enrolment: another device key, name or connection's key gets unauthenticated", async () => {
  const h = await hub();
  const attempt = async (
    j: Awaited<ReturnType<typeof rawJoiner>>,
    sealed: SealedCredentials,
  ) => {
    const nodeNonce = newNonce();
    return j.peer.call(NodeToHub, "device.enroll", {
      publicKey: j.publicKey,
      nodeNonce,
      name: "pc",
      loginName: "sarel",
      sealed,
      sig: await sign(
        j.keys.privateKey,
        deviceEnrollSigningInput({
          hubNonce: j.hubNonce,
          nodeNonce,
          hubKeyId: j.hubKeyId,
          publicKey: j.publicKey,
          name: "pc",
          loginName: "sarel",
        }),
      ),
    });
  };
  // Sealed for another device name than the one signed and sent.
  const a = await rawJoiner(h.nodeUrl);
  const wrongName = await attempt(
    a,
    await a.seal({ name: "other", loginName: "sarel" }, PASSWORD),
  );
  expect(wrongName.kind === "error" && wrongName.error.code).toBe(
    ErrorCode.Unauthenticated,
  );
  // Sealed to connection B's key, sent on connection C (each asked for its own).
  const b = await rawJoiner(h.nodeUrl);
  const c = await rawJoiner(h.nodeUrl);
  const forB = await b.seal(
    { name: "pc", loginName: "sarel", publicKey: c.publicKey },
    PASSWORD,
  );
  await c.seal({ name: "pc", loginName: "sarel" }, "unused");
  const moved = await attempt(c, forB);
  expect(moved.kind === "error" && moved.error.code).toBe(
    ErrorCode.Unauthenticated,
  );
  expect(h.devices()).toEqual([]);
});

test("device.enroll with no sealing key asked for on the connection is refused, and nothing is checked", async () => {
  const h = await hub();
  const j = await rawJoiner(h.nodeUrl);
  const other = await rawJoiner(h.nodeUrl);
  const nodeNonce = newNonce();
  const r = await j.peer.call(NodeToHub, "device.enroll", {
    publicKey: j.publicKey,
    nodeNonce,
    name: "pc",
    loginName: "sarel",
    // Sealed on another connection; this one never asked for a key.
    sealed: await other.seal({ name: "pc", loginName: "sarel" }, PASSWORD),
    sig: await sign(
      j.keys.privateKey,
      deviceEnrollSigningInput({
        hubNonce: j.hubNonce,
        nodeNonce,
        hubKeyId: j.hubKeyId,
        publicKey: j.publicKey,
        name: "pc",
        loginName: "sarel",
      }),
    ),
  });
  expect(r.kind === "error" && r.error.code).toBe(ErrorCode.InvalidRequest);
  expect(h.devices()).toEqual([]);
});

test("the CLI sends the password line exactly, spaces and all, and joins (Sol's review of #418)", async () => {
  const h = await hub();
  const home = mkdtempSync(join(tmpdir(), "ra02-cli-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(
    ["login", "--hub", h.nodeUrl, "--user", "sarel", "--json"],
    { BOKY_NODE_HOME: home },
    { out: (s: string) => out.push(s), err: (s: string) => err.push(s) },
    { readStdin: async () => `${PASSWORD}\n` },
  );
  expect(err.join("")).toBe("");
  expect(code).toBe(0);
  expect(h.devices()).toHaveLength(1);
  expect(out.join("") + err.join("")).not.toContain(PASSWORD.trim());
});

test("the lockout is one budget for the web sign-in and enrolment, whatever form an IPv6 address arrives in", async () => {
  const h = await hub();
  // Five wrong tries from one IPv6 address, as an enrolment passes it...
  for (let i = 0; i < 5; i++) {
    const r = await h.accounts.verifyLogin({
      loginName: "sarel",
      password: `guess ${i}`,
      ip: "2001:db8::42",
    });
    expect(r.ok).toBe(false);
  }
  // ...lock out the right password from another address in the same /64, written out in full,
  // as the web sign-in passes it.
  const web = await h.accounts.login({
    loginName: "sarel",
    password: PASSWORD,
    ip: "2001:0db8:0000:0000:0000:0000:0000:0043",
    userAgent: "test",
  });
  expect(web.ok === false && web.code).toBe("rate_limited");
  // Another /64 is not caught by this lockout.
  const elsewhere = await h.accounts.verifyLogin({
    loginName: "sarel",
    password: PASSWORD,
    ip: "2001:db8:1::42",
  });
  expect(elsewhere.ok).toBe(true);
});

test("an IPv4-mapped address shares one lockout in every spelling, and an unrelated mapped client is not locked out", async () => {
  const h = await hub();
  for (let i = 0; i < 5; i++) {
    await h.accounts.verifyLogin({
      loginName: "sarel",
      password: `guess ${i}`,
      ip: "::ffff:c000:22a",
    });
  }
  // The web sign-in from the dotted spelling of the same address is locked out...
  const web = await h.accounts.login({
    loginName: "sarel",
    password: PASSWORD,
    ip: "::ffff:192.0.2.42",
    userAgent: "test",
  });
  expect(web.ok === false && web.code).toBe("rate_limited");
  // ...and so is enrolment from the plain IPv4 form; another mapped IPv4 client is not.
  expect(
    (
      await h.accounts.verifyLogin({
        loginName: "sarel",
        password: PASSWORD,
        ip: "192.0.2.42",
      })
    ).ok,
  ).toBe(false);
  expect(
    (
      await h.accounts.verifyLogin({
        loginName: "sarel",
        password: PASSWORD,
        ip: "::ffff:cb00:7107",
      })
    ).ok,
  ).toBe(true);
});

/**
 * Passkey & step-up WebAuthn tests, including lazy-loaded `@simplewebauthn/server`
 * in both direct and Bun-bundled execution (`reflect-metadata` before `tsyringe`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserId } from "@bokybot/protocol";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { testConfig } from "../../testing/testing.ts";
import { assembleHub } from "../assemble.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { createLogger } from "../log.ts";
import { startHub } from "../server.ts";
import { createPasskeys, relyingParty } from "./passkeys.ts";
import { REAUTH_MS } from "./service.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";

/** Minimal CBOR map encoder for a COSE_Key ES256 (P-256) public key. */
function encodeCoseEs256PublicKey(x: Buffer, y: Buffer): Uint8Array {
  // Map of 5 entries:
  //   1 (kty): 2 (EC2)
  //   3 (alg): -7 (ES256 -> CBOR negative int 6 => 0x26)
  //  -1 (crv): 1 (P-256 -> key -1 => 0x20, val 1 => 0x01)
  //  -2 (x):   32-byte bstr (key -2 => 0x21, bstr(32) => 0x58 0x20)
  //  -3 (y):   32-byte bstr (key -3 => 0x22, bstr(32) => 0x58 0x20)
  return Uint8Array.from([
    0xa5,
    0x01,
    0x02,
    0x03,
    0x26,
    0x20,
    0x01,
    0x21,
    0x58,
    0x20,
    ...x,
    0x22,
    0x58,
    0x20,
    ...y,
  ]);
}

function makeEs256Passkey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const cosePublicKey = encodeCoseEs256PublicKey(
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  );
  const credentialId = Buffer.from("test-passkey-cred-1").toString("base64url");
  return {
    credentialId,
    cosePublicKey,
    signAssertion(params: {
      challenge: string;
      origin: string;
      rpId: string;
      signCount: number;
      userVerified?: boolean;
    }): AuthenticationResponseJSON {
      const clientDataJSON = Buffer.from(
        JSON.stringify({
          type: "webauthn.get",
          challenge: params.challenge,
          origin: params.origin,
          crossOrigin: false,
        }),
      );
      const rpIdHash = createHash("sha256").update(params.rpId).digest();
      const flags = Buffer.from([params.userVerified === false ? 0x01 : 0x05]);
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(params.signCount, 0);
      const authenticatorData = Buffer.concat([rpIdHash, flags, counter]);
      const clientDataHash = createHash("sha256")
        .update(clientDataJSON)
        .digest();
      const signature = sign(
        "sha256",
        Buffer.concat([authenticatorData, clientDataHash]),
        privateKey,
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: clientDataJSON.toString("base64url"),
          authenticatorData: authenticatorData.toString("base64url"),
          signature: signature.toString("base64url"),
        },
      };
    },
  };
}

describe("passkey step-up and lazy WebAuthn loading", () => {
  test("loginOptions + loginVerify verify ES256 assertion, enforce single-use challenge, and reject origin/counter violations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "passkeys-unit-"));
    const logger = createLogger({ level: "error", sink: () => {} });
    const assembled = await assembleHub(testConfig({ dataDir: dir }), {
      logger,
    });
    cleanups.push(async () => {
      await assembled.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const userId = BOOTSTRAP_USER_ID as UserId;
    const key = makeEs256Passkey();
    assembled.storage.db
      .query(
        "INSERT INTO passkeys (passkey_id, user_id, public_key, sign_count, transports, label, created_at, last_used_at) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)",
      )
      .run(key.credentialId, userId, key.cosePublicKey, 1, "Phone", Date.now());

    const passkeys = createPasskeys({ db: assembled.storage.db });
    const rp = relyingParty("https://bokybot.example");
    expect(rp).toEqual({
      id: "bokybot.example",
      origin: "https://bokybot.example",
    });
    expect(relyingParty("http://127.0.0.1:8080")).toBeNull();
    if (!rp) throw new Error("expected relying party");

    const { ceremony, options } = await passkeys.loginOptions(rp);
    expect(typeof ceremony).toBe("string");
    expect(options.rpId).toBe("bokybot.example");
    expect(options.userVerification).toBe("required");

    const assertion = key.signAssertion({
      challenge: options.challenge,
      origin: rp.origin,
      rpId: rp.id,
      signCount: 2,
    });
    expect(await passkeys.loginVerify(ceremony, assertion, rp)).toBe(userId);
    // Ceremony is single-use: replaying the same ceremony fails.
    expect(await passkeys.loginVerify(ceremony, assertion, rp)).toBeNull();

    // Sign-count rollback (1 < 2) is rejected as a cloned authenticator.
    const next = await passkeys.loginOptions(rp);
    const rollback = key.signAssertion({
      challenge: next.options.challenge,
      origin: rp.origin,
      rpId: rp.id,
      signCount: 1,
    });
    expect(await passkeys.loginVerify(next.ceremony, rollback, rp)).toBeNull();

    // Wrong origin is rejected.
    const wrongOrigin = await passkeys.loginOptions(rp);
    const badOriginAssertion = key.signAssertion({
      challenge: wrongOrigin.options.challenge,
      origin: "https://evil.example",
      rpId: rp.id,
      signCount: 3,
    });
    expect(
      await passkeys.loginVerify(wrongOrigin.ceremony, badOriginAssertion, rp),
    ).toBeNull();
  });

  test("POST /api/auth/passkey/login/options + /api/auth/reauth/passkey refreshes session recency", async () => {
    let clock = 1_700_000_000_000;
    const dir = mkdtempSync(join(tmpdir(), "passkeys-reauth-"));
    const logger = createLogger({ level: "error", sink: () => {} });
    const config = testConfig({ dataDir: dir });
    const assembled = await assembleHub(config, {
      logger,
      now: () => clock,
    });
    const server = await startHub(config, {
      logger,
      handler: assembled.handler,
      authenticator: assembled.authenticator,
      routes: assembled.routes,
    });
    cleanups.push(async () => {
      await server.stop();
      await assembled.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Use localhost hostname so WebAuthn RP ID is accepted (IPs are disallowed).
    const port = new URL(server.url).port;
    const origin = `http://localhost:${port}`;
    const post = (
      path: string,
      body: unknown,
      headers: Record<string, string> = {},
    ) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          ...headers,
        },
        body: JSON.stringify(body),
      });

    const claimed = await post("/api/setup/admin", {
      username: "owner",
      password: PASSWORD,
    });
    expect(claimed.status).toBe(201);
    const cookie =
      (claimed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerRow = assembled.storage.db
      .query<{ user_id: string }, []>(
        "SELECT user_id FROM accounts WHERE login_name = 'owner'",
      )
      .get();
    if (!ownerRow) throw new Error("owner missing");

    const key = makeEs256Passkey();
    assembled.storage.db
      .query(
        "INSERT INTO passkeys (passkey_id, user_id, public_key, sign_count, transports, label, created_at, last_used_at) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)",
      )
      .run(
        key.credentialId,
        ownerRow.user_id,
        key.cosePublicKey,
        0,
        "Pixel",
        clock,
      );

    // Advance past the recent-auth window so step-up is needed.
    const token = cookie.replace(/^boky_session=/, "");
    const digest = assembled.accounts.digestOf(token);
    const beforeAuthAt = assembled.accounts.sessionAuthTime(digest);
    expect(assembled.accounts.recentAuth(digest)).toBe(true);
    clock += REAUTH_MS + 60_000;
    expect(assembled.accounts.recentAuth(digest)).toBe(false);

    const optRes = await post(
      "/api/auth/passkey/login/options",
      {},
      { cookie },
    );
    expect(optRes.status).toBe(200);
    const { ceremony, options } = (await optRes.json()) as {
      ceremony: string;
      options: { challenge: string; rpId: string };
    };

    const assertion = key.signAssertion({
      challenge: options.challenge,
      origin,
      rpId: options.rpId,
      signCount: 1,
    });
    const verifyRes = await post(
      "/api/auth/reauth/passkey",
      { ceremony, response: assertion },
      { cookie },
    );
    expect(verifyRes.status).toBe(200);
    expect(await verifyRes.json()).toEqual({ ok: true });

    expect(assembled.accounts.recentAuth(digest)).toBe(true);
    expect(assembled.accounts.sessionAuthTime(digest)).toBeGreaterThan(
      beforeAuthAt ?? 0,
    );
  });

  test("single-file Bun bundle loads reflect-metadata before @simplewebauthn/server without tsyringe error", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "passkeys-bundle-"));
    cleanups.push(() => rmSync(outDir, { recursive: true, force: true }));

    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "passkeys.ts")],
      target: "bun",
      outdir: outDir,
    });
    expect(built.success).toBe(true);
    const bundlePath = join(outDir, "passkeys.js");

    const script = `
      import { Database } from "bun:sqlite";
      import { createPasskeys, relyingParty } from ${JSON.stringify(bundlePath)};
      const db = new Database(":memory:");
      db.run("CREATE TABLE passkeys (passkey_id TEXT, user_id TEXT, public_key BLOB, sign_count INT, transports TEXT, label TEXT, created_at INT, last_used_at INT)");
      db.run("CREATE TABLE accounts (user_id TEXT, login_name TEXT)");
      const p = createPasskeys({ db });
      const res = await p.loginOptions(relyingParty("https://bokybot.example"));
      if (!res?.ceremony || !res?.options?.challenge) process.exit(2);
      console.log(res.options.rpId);
    `;
    const proc = Bun.spawnSync([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("bokybot.example");
  });
});

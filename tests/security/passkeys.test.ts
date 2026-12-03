/**
 * Abuse cases for H-10 passkeys: T1.02 (account takeover) and T1.04 (cross-site use).
 * A software authenticator (P-256, "none" attestation) plays the browser's part against a
 * real assembled Hub, so every check below goes through the actual WebAuthn verification.
 */
import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleHub, createLogger, startHub } from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import { b64u, SoftAuthenticator } from "./harness/webauthn.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";
async function hub() {
  const dir = mkdtempSync(join(tmpdir(), "h10pk-"));
  const logger = createLogger({ level: "error", sink: () => {} });
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, { logger });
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
  // Passkeys need a host name: the browser would be on http://localhost:<port>.
  const port = new URL(server.url).port;
  const origin = `http://localhost:${port}`;
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${server.url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: `localhost:${port}`,
        origin,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const claim = await post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const cookie = (claim.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return { server, origin, post, cookie };
}

type Options = { ceremony: string; options: { challenge: string } };

async function register(
  h: Awaited<ReturnType<typeof hub>>,
  a: SoftAuthenticator,
) {
  const o = (await (
    await h.post("/api/auth/passkey/register/options", {}, { cookie: h.cookie })
  ).json()) as Options;
  return h.post(
    "/api/auth/passkey/register/verify",
    {
      ceremony: o.ceremony,
      response: a.create(o.options.challenge, "localhost", h.origin),
    },
    { cookie: h.cookie },
  );
}

async function loginOptions(h: Awaited<ReturnType<typeof hub>>) {
  return (await (
    await h.post("/api/auth/passkey/login/options", {})
  ).json()) as Options;
}

test("a signed-in user registers a passkey, and it alone signs them in", async () => {
  const h = await hub();
  const a = new SoftAuthenticator();
  // Not signed in: no registration.
  expect((await h.post("/api/auth/passkey/register/options", {})).status).toBe(
    401,
  );
  expect((await register(h, a)).status).toBe(201);
  const o = await loginOptions(h);
  const ok = await h.post("/api/auth/passkey/login/verify", {
    ceremony: o.ceremony,
    response: a.get(o.options.challenge, "localhost", h.origin),
  });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("set-cookie")).toContain("HttpOnly");
});

test("T1.04: an assertion signed for another origin or RP ID is refused", async () => {
  const h = await hub();
  const a = new SoftAuthenticator();
  await register(h, a);
  for (const [rpId, origin] of [
    ["localhost", "https://evil.example"],
    ["evil.example", h.origin],
  ] as const) {
    const o = await loginOptions(h);
    const r = await h.post("/api/auth/passkey/login/verify", {
      ceremony: o.ceremony,
      response: a.get(o.options.challenge, rpId, origin),
    });
    expect(r.status).toBe(401);
    expect(r.headers.get("set-cookie")).toBeNull();
  }
});

test("T1.02: a challenge works once, and a replayed or self-made challenge is refused", async () => {
  const h = await hub();
  const a = new SoftAuthenticator();
  await register(h, a);
  const o = await loginOptions(h);
  const response = a.get(o.options.challenge, "localhost", h.origin);
  const first = await h.post("/api/auth/passkey/login/verify", {
    ceremony: o.ceremony,
    response,
  });
  expect(first.status).toBe(200);
  const replay = await h.post("/api/auth/passkey/login/verify", {
    ceremony: o.ceremony,
    response,
  });
  expect(replay.status).toBe(401);
  const o2 = await loginOptions(h);
  const forged = await h.post("/api/auth/passkey/login/verify", {
    ceremony: o2.ceremony,
    response: a.get(b64u(randomBytes(32)), "localhost", h.origin),
  });
  expect(forged.status).toBe(401);
});

test("T1.02: a cloned authenticator (counter goes back) and a skipped user check are refused", async () => {
  const h = await hub();
  const a = new SoftAuthenticator();
  await register(h, a);
  const o = await loginOptions(h);
  a.counter = 10;
  expect(
    (
      await h.post("/api/auth/passkey/login/verify", {
        ceremony: o.ceremony,
        response: a.get(o.options.challenge, "localhost", h.origin),
      })
    ).status,
  ).toBe(200);
  a.counter = 3;
  const o2 = await loginOptions(h);
  const clone = await h.post("/api/auth/passkey/login/verify", {
    ceremony: o2.ceremony,
    response: a.get(o2.options.challenge, "localhost", h.origin),
  });
  expect(clone.status).toBe(401);
  a.counter = 50;
  const o3 = await loginOptions(h);
  const noUv = await h.post("/api/auth/passkey/login/verify", {
    ceremony: o3.ceremony,
    response: a.get(o3.options.challenge, "localhost", h.origin, 0x01),
  });
  expect(noUv.status).toBe(401);
});

test("an unregistered or removed passkey signs no one in", async () => {
  const h = await hub();
  const stranger = new SoftAuthenticator();
  const o = await loginOptions(h);
  const r = await h.post("/api/auth/passkey/login/verify", {
    ceremony: o.ceremony,
    response: stranger.get(o.options.challenge, "localhost", h.origin),
  });
  expect(r.status).toBe(401);
  const a = new SoftAuthenticator();
  await register(h, a);
  const list = (await (
    await fetch(`${h.server.url}/api/auth/passkeys`, {
      headers: { cookie: h.cookie },
    })
  ).json()) as { passkeys: { id: string }[] };
  expect(list.passkeys).toHaveLength(1);
  const id = list.passkeys[0]?.id ?? "";
  expect(
    (await h.post("/api/auth/passkey/remove", { id }, { cookie: h.cookie }))
      .status,
  ).toBe(200);
  const o2 = await loginOptions(h);
  const after = await h.post("/api/auth/passkey/login/verify", {
    ceremony: o2.ceremony,
    response: a.get(o2.options.challenge, "localhost", h.origin),
  });
  expect(after.status).toBe(401);
});

test("on an IP-address origin passkeys are refused up front, not half-run", async () => {
  const h = await hub();
  const ipOrigin = h.server.url;
  const r = await fetch(`${h.server.url}/api/auth/passkey/login/options`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ipOrigin },
    body: "{}",
  });
  expect(r.status).toBe(400);
  expect(((await r.json()) as { error: string }).error).toBe("no_passkeys");
});

test("W-05: setup counts the signed-in user's registered passkeys without treating registration as a skip", async () => {
  const h = await hub();
  expect((await register(h, new SoftAuthenticator())).status).toBe(201);
  const r = await fetch(`${h.server.url}/api/auth/passkey/setup`, {
    headers: { cookie: h.cookie },
  });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ passkeys: 1, skipped: false });
});

/**
 * Regression tests for the H-10 red-team review (2026-10-09, findings F1–F7). Each test is the
 * reviewer's attack, and asserts it now fails. Addresses are simulated with
 * `X-Forwarded-For` behind one trusted proxy hop, since every request here comes from loopback.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  base32Decode,
  createLogger,
  startHub,
  totpAt,
} from "@bokybot/hub";
import { TEST_TOKEN, testConfig } from "@bokybot/hub/testing";
import { ErrorCode, PROTOCOL_VERSION } from "@bokybot/protocol";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";
const OWNER_IP = "198.51.100.7";

async function hub(options: { claim?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "h10rv-"));
  const logger = createLogger({ level: "error", sink: () => {} });
  const clock = { t: Date.now() };
  const config = { ...testConfig({ dataDir: dir }), trustedProxyHops: 1 };
  const assembled = await assembleHub(config, { logger, now: () => clock.t });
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
  const origin = server.url;
  const post = (path: string, body: unknown, from: string, cookie?: string) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "x-forwarded-for": from,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  let cookie = "";
  if (options.claim !== false) {
    const r = await post(
      "/api/setup/admin",
      { username: "sarel", password: PASSWORD },
      OWNER_IP,
    );
    cookie = (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  }
  return { server, post, cookie, clock, assembled };
}

/** A raw client socket: hello, then `auth`. Tracks how it closes. */
async function client(url: string, auth: unknown, cookie?: string) {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/ws/client`, {
    headers: cookie ? { cookie } : {},
  } as unknown as string[]);
  const inbox: { id?: number; result?: unknown; error?: { code: number } }[] =
    [];
  let closed: number | undefined;
  ws.onmessage = (e) => inbox.push(JSON.parse(String(e.data)));
  ws.onclose = (e) => {
    closed = e.code;
  };
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const call = async (method: string, params: unknown) => {
    const n = ++id;
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }));
    for (let i = 0; i < 300; i++) {
      const m = inbox.find((x) => x.id === n);
      if (m) return m;
      await Bun.sleep(10);
    }
    throw new Error("no reply");
  };
  await call("client.hello", {
    protocolVersion: PROTOCOL_VERSION,
    client: { name: "t", version: "0" },
  });
  const authed = await call("client.auth", auth);
  const waitClosed = async () => {
    for (let i = 0; i < 300 && closed === undefined; i++) await Bun.sleep(10);
    return closed;
  };
  return { ws, authed, call, waitClosed };
}

test("F1: a token connection opened before the claim is closed by the claim", async () => {
  const h = await hub({ claim: false });
  const early = await client(h.server.url, {
    method: "token",
    token: TEST_TOKEN,
  });
  expect(early.authed.result).toBeDefined();
  const claim = await h.post(
    "/api/setup/admin",
    { username: "sarel", password: PASSWORD },
    OWNER_IP,
  );
  expect(claim.status).toBe(201);
  expect(await early.waitClosed()).toBe(4001);
});

test("F2: a stranger's wrong guesses lock the stranger out, not the owner", async () => {
  const h = await hub();
  for (let i = 0; i < 6; i++) {
    await h.post(
      "/api/auth/login",
      { loginName: "sarel", password: `guess ${i} guess` },
      "203.0.113.9",
    );
  }
  const stranger = await h.post(
    "/api/auth/login",
    { loginName: "sarel", password: PASSWORD },
    "203.0.113.9",
  );
  expect(stranger.status).toBe(429);
  const owner = await h.post(
    "/api/auth/login",
    { loginName: "sarel", password: PASSWORD },
    OWNER_IP,
  );
  expect(owner.status).toBe(200);
});

test("F2: a flood of logins from many addresses is refused past a few hashes, not queued without end", async () => {
  const h = await hub();
  const answers = await Promise.all(
    Array.from({ length: 120 }, (_, i) =>
      h.post(
        "/api/auth/login",
        { loginName: `n${i}`, password: "wrong wrong wrong" },
        `203.0.113.${i}`,
      ),
    ),
  );
  const statuses = answers.map((r) => r.status);
  expect(statuses).toContain(429);
  expect(statuses).toContain(401);
  // Up to 4 + 64 argon2id hashes run before the last answer: about 6 s on one CPU, so
  // bun's 5 s default, not the Hub, was what failed on a loaded CI runner.
}, 30_000);

test("F3: guessing the current password through a stolen session locks after five tries", async () => {
  const h = await hub();
  for (let i = 0; i < 5; i++) {
    const r = await h.post(
      "/api/auth/password",
      { current: `guess ${i} guess`, next: "an even longer new passphrase" },
      "203.0.113.50",
      h.cookie,
    );
    expect(r.status).toBe(400);
  }
  const right = await h.post(
    "/api/auth/password",
    { current: PASSWORD, next: "an even longer new passphrase" },
    "203.0.113.50",
    h.cookie,
  );
  expect(right.status).toBe(429);
});

test("F4: a live socket is closed once its session passes its absolute expiry", async () => {
  const h = await hub();
  const live = await client(h.server.url, { method: "session" }, h.cookie);
  expect(live.authed.result).toBeDefined();
  h.clock.t += 31 * 24 * 3600_000;
  h.assembled.accounts.sweepSessions();
  expect(await live.waitClosed()).toBe(4001);
});

test("F5 (W-01): one address hammering setup is throttled, and doesn't stop the owner setting up from another", async () => {
  const h = await hub({ claim: false });
  let last = 0;
  for (let i = 0; i < 25; i++) {
    // A name the Hub refuses, so the setup stays open while the address spends its budget.
    last = (
      await h.post(
        "/api/setup/admin",
        { username: "!x", password: PASSWORD },
        "203.0.113.66",
      )
    ).status;
  }
  expect(last).toBe(429);
  const owner = await h.post(
    "/api/setup/admin",
    { username: "sarel", password: PASSWORD },
    OWNER_IP,
  );
  expect(owner.status).toBe(201);
});

test("F6: one address can't open passkey sign-in ceremonies without limit", async () => {
  const h = await hub();
  const port = new URL(h.server.url).port;
  const statuses: number[] = [];
  for (let i = 0; i < 25; i++) {
    const r = await fetch(`${h.server.url}/api/auth/passkey/login/options`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: `localhost:${port}`,
        origin: `http://localhost:${port}`,
        "x-forwarded-for": "203.0.113.77",
      },
      body: "{}",
    });
    statuses.push(r.status);
  }
  expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
  expect(statuses.slice(20).every((s) => s === 429)).toBe(true);
});

test("F7: TOTP can't be re-confirmed once on, so its replay guard can't be wound back", async () => {
  const h = await hub();
  const begin = await h.post("/api/auth/totp/begin", {}, OWNER_IP, h.cookie);
  const { secret } = (await begin.json()) as { secret: string };
  const seed = base32Decode(secret) ?? new Uint8Array();
  const step = Math.floor(h.clock.t / 30_000);
  const on = await h.post(
    "/api/auth/totp/enable",
    { code: totpAt(seed, step) },
    OWNER_IP,
    h.cookie,
  );
  expect(on.status).toBe(200);
  const again = await h.post(
    "/api/auth/totp/enable",
    { code: totpAt(seed, step - 1) },
    OWNER_IP,
    h.cookie,
  );
  expect(again.status).toBe(400);
});

test("the step-up gate refuses a token connection's sensitive call once the Hub is claimed", async () => {
  const { requireRecentAuth } = await import("@bokybot/hub");
  let claimed = false;
  const calls: string[] = [];
  const handler = requireRecentAuth(
    {
      client: {
        methods: {
          "provider.add": () => {
            calls.push("add");
            return { provider: {} } as never;
          },
        },
      },
    },
    { recent: () => true, claimed: () => claimed },
  );
  // provider.add: device.approve is session-only even before the claim (H-12 review M1).
  const approve = handler.client?.methods?.["provider.add"] as (
    c: unknown,
    p: unknown,
  ) => unknown;
  const tokenConn = { identity: { role: "client" } };
  approve(tokenConn, {});
  expect(calls).toEqual(["add"]);
  claimed = true;
  let code: number | undefined;
  try {
    approve(tokenConn, {});
  } catch (e) {
    code = (e as { code?: number }).code;
  }
  expect(code).toBe(ErrorCode.ReauthRequired);
  expect(calls).toEqual(["add"]);
});

/**
 * Abuse cases for W-01, first-run setup: no claim code, and the first visitor to an
 * unclaimed Hub becomes its admin. What is guarded is the claim itself (T1.01): two visitors
 * racing make exactly one owner, a claimed Hub creates nobody, only this Hub's own page can
 * ask, and an address hammering it is throttled like a login. Nothing claim-code-shaped is
 * made, printed or logged any more.
 * A real assembled Hub on loopback, plus one real `main.ts` process for what it prints.
 */
import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleHub, createLogger, startHub } from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";
const ROOT = join(import.meta.dir, "..", "..");

async function hub() {
  const dir = mkdtempSync(join(tmpdir(), "w01-"));
  const lines: string[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line: string) => lines.push(line),
  });
  const config = testConfig({ dataDir: dir });
  let assembled = await assembleHub(config, { logger });
  let server = await startHub(config, {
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
  let origin = server.url;
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, ...headers },
      body: JSON.stringify(body),
    });
  const state = async () =>
    (
      (await (await fetch(`${origin}/api/setup/state`)).json()) as {
        state: string;
      }
    ).state;
  const accountRows = () =>
    assembled.storage.db
      .query<{ n: number }, []>("SELECT count(*) AS n FROM accounts")
      .get()?.n ?? -1;
  return {
    get origin() {
      return origin;
    },
    post,
    state,
    accountRows,
    lines,
    get assembled() {
      return assembled;
    },
    async restart() {
      await server.stop();
      await assembled.close();
      assembled = await assembleHub(config, { logger });
      server = await startHub(config, {
        logger,
        handler: assembled.handler,
        authenticator: assembled.authenticator,
        routes: assembled.routes,
      });
      origin = server.url;
    },
  };
}

test("an unclaimed Hub says open; the first visitor becomes its admin, signed in, and setup then says claimed", async () => {
  const h = await hub();
  expect(await h.state()).toBe("open");
  const res = await h.post("/api/setup/admin", {
    username: "Sarel",
    password: PASSWORD,
  });
  expect(res.status).toBe(201);
  const setCookie = res.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("SameSite=Strict");
  const cookie = setCookie.split(";")[0] ?? "";
  // The session token rides in the cookie only, never in a body a script can read.
  expect(await res.text()).not.toContain(cookie.split("=")[1] ?? "x");
  expect(await h.state()).toBe("claimed");
  const me = await (
    await fetch(`${h.origin}/api/auth/state`, { headers: { cookie } })
  ).json();
  expect(me).toMatchObject({
    claimed: true,
    signedIn: true,
    loginName: "sarel",
    role: "owner",
  });
});

test("two visitors racing for an unclaimed Hub: one admin, one clear refusal, one owner row", async () => {
  const h = await hub();
  const [a, b] = await Promise.all([
    h.post("/api/setup/admin", { username: "alice", password: PASSWORD }),
    h.post("/api/setup/admin", { username: "mallory", password: PASSWORD }),
  ]);
  const statuses = [a.status, b.status].sort();
  expect(statuses).toEqual([201, 409]);
  const loser = a.status === 409 ? a : b;
  expect(loser.headers.get("set-cookie")).toBeNull();
  expect(((await loser.json()) as { error: string }).error).toBe("claimed");
  expect(h.accountRows()).toBe(1);
  // The loser got no account at all: their name signs nobody in.
  const loserName = a.status === 409 ? "alice" : "mallory";
  const login = await h.post("/api/auth/login", {
    loginName: loserName,
    password: PASSWORD,
  });
  expect(login.status).toBe(401);
});

test("once claimed, setup is closed: it creates nobody and signs nobody in, whatever it is sent", async () => {
  const h = await hub();
  expect(
    (
      await h.post("/api/setup/admin", {
        username: "sarel",
        password: PASSWORD,
      })
    ).status,
  ).toBe(201);
  for (const body of [
    { username: "mallory", password: PASSWORD },
    { username: "sarel", password: "a different long password" },
    {},
  ]) {
    const r = await h.post("/api/setup/admin", body);
    expect(r.status).toBe(409);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(((await r.json()) as { error: string }).error).toBe("claimed");
  }
  expect(h.accountRows()).toBe(1);
  expect(await h.state()).toBe("claimed");
  // The owner's password is still the one they chose.
  const login = await h.post("/api/auth/login", {
    loginName: "sarel",
    password: PASSWORD,
  });
  expect(login.status).toBe(200);
});

test("only this Hub's own page can create the admin: a foreign or missing Origin is refused before anything happens", async () => {
  const h = await hub();
  for (const headers of [{ origin: "https://evil.example" }, { origin: "" }]) {
    const r = await h.post(
      "/api/setup/admin",
      { username: "mallory", password: PASSWORD },
      headers,
    );
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe("origin");
  }
  expect(await h.state()).toBe("open");
  expect(h.accountRows()).toBe(0);
});

test("a weak password or a bad username is refused by rule, never echoed, and leaves setup open", async () => {
  const h = await hub();
  const weak = await h.post("/api/setup/admin", {
    username: "sarel",
    password: "short",
  });
  expect(weak.status).toBe(400);
  const name = "<script>alert(1)</script>";
  const bad = await h.post("/api/setup/admin", {
    username: name,
    password: PASSWORD,
  });
  expect(bad.status).toBe(400);
  expect(await bad.text()).not.toContain(name);
  expect(await h.state()).toBe("open");
});

test("an address hammering setup is throttled like a login, and its tries never claim the Hub", async () => {
  const h = await hub();
  let last = 0;
  for (let i = 0; i < 25; i++) {
    last = (
      await h.post("/api/setup/admin", {
        username: `!bad-${i}`,
        password: PASSWORD,
      })
    ).status;
  }
  expect(last).toBe(429);
  expect(await h.state()).toBe("open");
});

test("the claim-code route and service are gone", async () => {
  const h = await hub();
  const old = await h.post("/api/auth/claim", {
    code: "anything",
    loginName: "sarel",
    password: PASSWORD,
  });
  expect(old.status).toBe(404);
  expect("newClaimCode" in h.assembled.accounts).toBe(false);
  expect("claim" in h.assembled.accounts).toBe(false);
  expect(await h.state()).toBe("open");
});

test("the Hub process prints where to set it up and no claim code, on stdout or in its log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "w01-main-"));
  const out: string[] = [];
  const child = spawn("bun", ["run", "packages/hub/src/main.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      BOKY_DATA_DIR: dir,
      BOKY_HOST: "127.0.0.1",
      BOKY_PORT: "0",
      BOKY_VAULT_KEY: randomBytes(32).toString("base64"),
      BOKY_LOG_LEVEL: "debug",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(() => {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  child.stdout.on("data", (d) => out.push(String(d)));
  child.stderr.on("data", (d) => out.push(String(d)));
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  for (
    let i = 0;
    i < 150 && !exited && !out.join("").includes("no admin yet");
    i++
  ) {
    await Bun.sleep(100);
  }
  const all = out.join("");
  expect(all).toContain("This Hub has no admin yet. Open http://localhost:");
  expect(all).toContain("The first visitor becomes its admin");
  expect(all).not.toMatch(/claim code|#claim=|entering this code/i);
}, 30_000);

test("W-05: passkey skip persists across Hub restart and a new session without changing credentials", async () => {
  const h = await hub();
  const claim = await h.post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const cookie = (claim.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const read = async (session = cookie) => {
    const r = await fetch(`${h.origin}/api/auth/passkey/setup`, {
      headers: { cookie: session },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("no-store");
    return r.json();
  };
  expect(await read()).toEqual({ passkeys: 0, skipped: false });
  expect((await h.post("/api/auth/passkey/skip", {}, { cookie })).status).toBe(
    200,
  );
  expect((await h.post("/api/auth/passkey/skip", {}, { cookie })).status).toBe(
    200,
  );
  await h.restart();
  expect(await read()).toEqual({ passkeys: 0, skipped: true });
  const login = await h.post("/api/auth/login", {
    loginName: "sarel",
    password: PASSWORD,
  });
  expect(login.status).toBe(200);
  const newCookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  expect(newCookie).not.toBe(cookie);
  expect(await read(newCookie)).toEqual({ passkeys: 0, skipped: true });
});

test("W-05: unsigned and cross-origin requests cannot skip a passkey, and a forged user id cannot change the owner", async () => {
  const h = await hub();
  const claim = await h.post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const cookie = (claim.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  expect((await fetch(`${h.origin}/api/auth/passkey/setup`)).status).toBe(401);
  expect((await h.post("/api/auth/passkey/skip", {})).status).toBe(401);
  expect(
    (
      await h.post(
        "/api/auth/passkey/skip",
        {},
        { cookie, origin: "https://evil.example" },
      )
    ).status,
  ).toBe(403);
  const ownerId = h.assembled.accounts.sessionUser(
    cookie.slice(cookie.indexOf("=") + 1),
  );
  if (!ownerId) throw new Error("owner session missing");
  const invite = h.assembled.accounts.createInvite(ownerId);
  if (!invite.ok) throw new Error("invite failed");
  const member = await h.assembled.accounts.acceptInvite({
    token: invite.token,
    loginName: "member",
    password: PASSWORD,
    ip: "member",
    userAgent: null,
  });
  if (!member.ok) throw new Error("member failed");
  const memberCookie = cookie.replace(/=.*/, `=${member.token}`);
  expect(
    (
      await h.post(
        "/api/auth/passkey/skip",
        { userId: ownerId },
        { cookie: memberCookie },
      )
    ).status,
  ).toBe(200);
  for (const [session, skipped] of [
    [cookie, false],
    [memberCookie, true],
  ] as const) {
    const r = await fetch(
      `${h.origin}/api/auth/passkey/setup?userId=${ownerId}`,
      { headers: { cookie: session } },
    );
    expect(await r.json()).toEqual({ passkeys: 0, skipped });
  }
});

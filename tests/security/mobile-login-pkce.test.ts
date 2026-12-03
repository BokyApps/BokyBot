import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleHub, silentLogger, startHub } from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import { loginThroughBrowser } from "@bokybot/mobile";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

test("an intercepted mobile callback code cannot mint a session without the app's verifier", async () => {
  const dir = mkdtempSync(join(tmpdir(), "u21-pkce-"));
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, { logger: silentLogger });
  const server = await startHub(config, {
    logger: silentLogger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
  });
  cleanup.push(async () => {
    await server.stop();
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = server.url;
  const post = (path: string, body: unknown, cookie = "") =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, cookie },
      body: JSON.stringify(body),
    });
  const claim = await post("/api/setup/admin", {
    username: "owner",
    password: "correct horse battery staple",
  });
  const cookie = claim.headers.get("set-cookie")?.split(";")[0] ?? "";
  const attempts: number[] = [];
  async function login(attack: boolean) {
    return loginThroughBrowser(
      {
        async openAuthSession(url) {
          const params = new URL(url).searchParams;
          const result = await post(
            "/api/auth/app/code",
            { state: params.get("state"), challenge: params.get("challenge") },
            cookie,
          );
          expect(result.status).toBe(200);
          const { code } = (await result.json()) as { code: string };
          if (attack) {
            const stolen = await post("/api/auth/app/exchange", { code });
            attempts.push(stolen.status);
            expect(await stolen.text()).not.toContain("token");
          }
          return `bokybot://auth?state=${params.get("state")}&code=${code}`;
        },
      },
      origin,
      { state: "abcdefghijklmnop" },
    );
  }
  await expect(login(true)).rejects.toThrow("400");
  expect(attempts).toEqual([400]);
  const token = await login(false);
  expect(assembled.accounts.sessionUser(token)).not.toBeNull();
});

test("an app that intercepted the callback cannot substitute an unchallenged code from its own account (AA-01)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aa01-pkce-"));
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, { logger: silentLogger });
  const server = await startHub(config, {
    logger: silentLogger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
  });
  cleanup.push(async () => {
    await server.stop();
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = server.url;
  const post = (path: string, body: unknown, cookie = "") =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, cookie },
      body: JSON.stringify(body),
    });
  // The attacker signs in to an account of their own (here, the only account) and mints a
  // code with no challenge, bound to the victim app's intercepted state.
  const claim = await post("/api/setup/admin", {
    username: "attacker",
    password: "correct horse battery staple",
  });
  const cookie = claim.headers.get("set-cookie")?.split(";")[0] ?? "";
  const state = "intercepted-state-0123456789";
  const minted = await post("/api/auth/app/code", { state }, cookie);
  expect(minted.status).toBe(200);
  const { code } = (await minted.json()) as { code: string };
  // The victim app exchanges it with its own PKCE verifier, as AA-01's app always does.
  const exchanged = await post("/api/auth/app/exchange", {
    code,
    verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
  });
  expect(exchanged.status).toBe(400);
  expect(await exchanged.text()).not.toContain("token");
});

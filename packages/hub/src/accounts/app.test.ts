/**
 * The app sign-in flow (U-21): the Hub's half of the mobile app's browser sign-in.
 *
 * The page, the one-time code and the exchange are exercised over real HTTP on a real
 * assembled Hub, and the token the app gets is used to sign a WebSocket in — the same
 * session the web UI uses.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { ClientToHub } from "@bokybot/protocol";
import { TestSocket, testConfig } from "../../testing/testing.ts";
import { assembleHub } from "../assemble.ts";
import { createLogger } from "../log.ts";
import { startHub } from "../server.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";
const STATE = "abcdefghijklmnop";

async function hub() {
  const dir = mkdtempSync(join(tmpdir(), "u21-app-"));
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
  const origin = server.url;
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
  // The owner claims the Hub, so there is somebody to sign in as.
  const claimed = await post("/api/setup/admin", {
    username: "owner",
    password: PASSWORD,
  });
  const cookie = (claimed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return { server, origin, post, cookie };
}

describe("the app's sign-in page", () => {
  test("is served, and names the app's callback scheme", async () => {
    const { origin } = await hub();
    const res = await fetch(
      `${origin}/app/login?redirect=bokybot%3A%2F%2Fauth&state=${STATE}`,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("bokybot://auth");
    // The Hub's CSP allows no inline script: the page loads its own.
    expect(html).toContain('<script src="/app/login.js"');
    expect(html).not.toContain("<script>");
  });

  test("reauth prompts for a passkey even with a signed-in browser and leaves a return link", async () => {
    const { origin, cookie } = await hub();
    const challenge = "v".repeat(43);
    const url = `${origin}/app/login?redirect=bokybot%3A%2F%2Fauth&state=${STATE}&reauth=1`;
    expect((await fetch(url, { headers: { cookie } })).status).toBe(400);
    const page = await fetch(`${url}&challenge=${challenge}`, {
      headers: { cookie },
    });
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain('<form id="password">');

    const script = await (await fetch(`${origin}/app/login.js`)).text();
    const calls: string[] = [];
    const returnLink = { hidden: true, href: "" };
    const passkey = { disabled: false, addEventListener() {} };
    const credentialBytes = Uint8Array.of(1).buffer;
    const oneTimeCode = "issued-app-passkey-code";
    let callback = "";
    await runInNewContext(script, {
      document: {
        querySelector: () => ({ content: "bokybot://auth" }),
        getElementById: (id: string) => {
          if (id === "passkey") return passkey;
          if (id === "return-to-app") return returnLink;
          return null;
        },
      },
      location: {
        search: new URL(`${url}&challenge=${challenge}`).search,
        replace: (target: string) => {
          callback = target;
        },
      },
      URL,
      URLSearchParams,
      atob,
      btoa,
      fetch: async (path: string, init: RequestInit) => {
        calls.push(path);
        if (path === "/api/auth/state")
          return Response.json({ signedIn: true });
        if (path === "/api/auth/passkey/login/options") {
          return Response.json({
            ceremony: "webauthn",
            options: { challenge: "AQ" },
          });
        }
        expect(path).toBe("/api/auth/passkey/login/verify");
        expect(JSON.parse(init.body as string).app).toEqual({
          state: STATE,
          challenge,
        });
        return Response.json({ code: oneTimeCode });
      },
      navigator: {
        credentials: {
          get: async () => {
            calls.push("WebAuthn");
            return {
              id: "credential",
              rawId: credentialBytes,
              type: "public-key",
              getClientExtensionResults: () => ({}),
              response: {
                clientDataJSON: credentialBytes,
                authenticatorData: credentialBytes,
                signature: credentialBytes,
              },
            };
          },
        },
      },
    });
    expect(calls).toEqual([
      "/api/auth/passkey/login/options",
      "WebAuthn",
      "/api/auth/passkey/login/verify",
    ]);
    expect(callback).toBe(`bokybot://auth?code=${oneTimeCode}&state=${STATE}`);
    expect(returnLink).toEqual({ hidden: false, href: callback });
  });

  test("is refused for any other app's callback", async () => {
    const { origin } = await hub();
    const res = await fetch(
      `${origin}/app/login?redirect=https%3A%2F%2Fevil.example&state=${STATE}`,
    );
    expect(res.status).toBe(400);
  });

  test("is refused without a usable state", async () => {
    const { origin } = await hub();
    const res = await fetch(
      `${origin}/app/login?redirect=bokybot%3A%2F%2Fauth&state=short`,
    );
    expect(res.status).toBe(400);
  });
});

describe("the app's one-time code", () => {
  test("is only minted for a signed-in session", async () => {
    const { post } = await hub();
    const res = await post("/api/auth/app/code", { state: STATE });
    expect(res.status).toBe(401);
  });

  test("is minted for a signed-in session, bound to the state", async () => {
    const { post, cookie } = await hub();
    const res = await post("/api/auth/app/code", { state: STATE }, { cookie });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { code?: string; state?: string };
    expect(body.state).toBe(STATE);
    expect(body.code).toMatch(/^[A-Za-z0-9_-]{16,512}$/);
  });
});

describe("the exchange", () => {
  test("turns the code into a session token that signs the app in", async () => {
    const { server, post, cookie } = await hub();
    const code = await post("/api/auth/app/code", { state: STATE }, { cookie });
    const { code: oneTime } = (await code.json()) as { code: string };
    const res = await post("/api/auth/app/exchange", { code: oneTime });
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token?: string };
    expect(typeof token).toBe("string");

    const socket = await TestSocket.connect(
      `${server.url.replace(/^http/, "ws")}/ws/client`,
    );
    await socket.call(ClientToHub, "client.hello", {
      protocolVersion: 0,
      client: { name: "mobile", version: "0" },
    });
    const auth = await socket.call(ClientToHub, "client.auth", {
      method: "session",
      token,
    });
    expect("result" in auth).toBe(true);
    socket.close();
  });

  test("spends the code: a second exchange is refused", async () => {
    const { post, cookie } = await hub();
    const minted = await post(
      "/api/auth/app/code",
      { state: STATE },
      { cookie },
    );
    const { code } = (await minted.json()) as { code: string };
    expect((await post("/api/auth/app/exchange", { code })).status).toBe(200);
    expect((await post("/api/auth/app/exchange", { code })).status).toBe(400);
  });

  test("refuses a code nobody minted", async () => {
    const { post } = await hub();
    const res = await post("/api/auth/app/exchange", {
      code: "AAAAAAAAAAAAAAAAAAAAAAAA",
    });
    expect(res.status).toBe(400);
  });
});

describe("the mobile app's browser build", () => {
  test("is served by the Hub, on the Hub's own origin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "u21-build-"));
    const mobile = mkdtempSync(join(tmpdir(), "u21-mobile-"));
    await Bun.write(
      join(mobile, "index.html"),
      "<!doctype html><title>app</title>",
    );
    await Bun.write(join(mobile, "main.js"), "console.log('app');");
    const logger = createLogger({ level: "error", sink: () => {} });
    const config = testConfig({ dataDir: dir, mobileDir: mobile });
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
      rmSync(mobile, { recursive: true, force: true });
    });
    const page = await fetch(`${server.url}/app/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title>app</title>");
    const script = await fetch(`${server.url}/app/main.js`);
    expect(script.status).toBe(200);
    expect(await script.text()).toContain("console.log");
  });

  test("the sign-in page wins over the app's static files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "u21-build-"));
    const mobile = mkdtempSync(join(tmpdir(), "u21-mobile-"));
    // A build whose index.html would answer for any path: the sign-in page must still win.
    await Bun.write(
      join(mobile, "index.html"),
      "<!doctype html><title>app</title>",
    );
    await Bun.write(join(mobile, "main.js"), "console.log('app');");
    const logger = createLogger({ level: "error", sink: () => {} });
    const config = testConfig({ dataDir: dir, mobileDir: mobile });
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
      rmSync(mobile, { recursive: true, force: true });
    });
    const page = await fetch(
      `${server.url}/app/login?redirect=bokybot%3A%2F%2Fauth&state=${STATE}`,
    );
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("bokybot://auth");
    // The page's own script and stylesheet must reach the browser too.
    const script = await fetch(`${server.url}/app/login.js`);
    expect(script.status).toBe(200);
    expect(await script.text()).toContain("/api/auth/app/code");
  });
});

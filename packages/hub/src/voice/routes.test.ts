/**
 * `POST /api/voice/transcribe` (U-21): a voice note from the app becomes text.
 *
 * A real Hub, a real provider row (pointed at a fake OpenAI-compatible server) and the
 * app's own credential: a session token from the app's sign-in exchange.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

/** A provider that answers `/audio/transcriptions`. */
function fakeProvider() {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/audio/transcriptions") {
        await request.arrayBuffer();
        return Response.json({ text: "hello there" });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}/v1`;
}

async function hub() {
  const dir = mkdtempSync(join(tmpdir(), "u21-voice-"));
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
  return { server, origin, post, assembled };
}

/** The owner sets up the Hub as its first admin (W-01). */
async function claim(
  post: (
    path: string,
    body: unknown,
    headers?: Record<string, string>,
  ) => Promise<Response>,
) {
  const claimed = await post("/api/setup/admin", {
    username: "owner",
    password: PASSWORD,
  });
  return (claimed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

/** The app's session token: the code the sign-in page mints, exchanged. */
async function appToken(
  post: (
    p: string,
    b: unknown,
    h?: Record<string, string>,
  ) => Promise<Response>,
  cookie: string,
) {
  const minted = await post("/api/auth/app/code", { state: STATE }, { cookie });
  const { code } = (await minted.json()) as { code: string };
  const res = await post("/api/auth/app/exchange", { code });
  const { token } = (await res.json()) as { token: string };
  return token;
}

test("a voice note is transcribed with the user's own provider", async () => {
  const h = await hub();
  const baseUrl = fakeProvider();
  // The provider is added while the Hub is unclaimed: the bootstrap token is the owner
  // then, and `provider.add` needs a recent sign-in afterwards.
  const { socket } = await TestSocket.client(
    `${h.server.url.replace(/^http/, "ws")}/ws/client`,
  );
  const added = await socket.call(ClientToHub, "provider.add", {
    kind: "openai-compatible",
    name: "fake",
    baseUrl,
    apiKey: "test-key-0123456789abcdef",
    allowPrivateHost: true,
  });
  expect("result" in added).toBe(true);
  socket.close();

  const cookie = await claim(h.post);
  const token = await appToken(h.post, cookie);
  const res = await fetch(`${h.server.url}/api/voice/transcribe`, {
    method: "POST",
    headers: {
      "content-type": "audio/webm",
      authorization: `Bearer ${token}`,
    },
    body: new Uint8Array([1, 2, 3]),
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ text: "hello there" });
});

test("a voice note without a credential is refused", async () => {
  const { server } = await hub();
  const res = await fetch(`${server.url}/api/voice/transcribe`, {
    method: "POST",
    headers: { "content-type": "audio/webm" },
    body: new Uint8Array([1, 2, 3]),
  });
  expect(res.status).toBe(401);
});

test("an invalid or empty Bearer header never falls back to a valid session cookie", async () => {
  const h = await hub();
  const cookie = await claim(h.post);
  for (const authorization of ["Bearer invalid-token", "Bearer", "Bearer   "]) {
    const res = await fetch(`${h.server.url}/api/voice/transcribe`, {
      method: "POST",
      headers: {
        "content-type": "audio/webm",
        authorization,
        cookie,
      },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(res.status).toBe(401);
  }
});

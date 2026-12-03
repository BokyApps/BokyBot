/**
 * H-19 abuse cases: a provider key may live outside the Hub (`env:`, `bao:` refs). Only the
 * owner may point a provider at that store; a member can't use it to read the operator's
 * secrets, and no ref reaches the rest of the Hub's environment (the bootstrap token, the
 * vault key). The key itself never comes back in any reply.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleHub, createLogger, startHub } from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import { ClientToHub } from "@bokybot/protocol";
import { RawPeer } from "./harness/index.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";
const FILE_KEY = "sk-from-the-operators-file-0123456789";
const BWS_KEY = "sk-from-bitwarden-0123456789abcdef";

async function hub() {
  const dir = mkdtempSync(join(tmpdir(), "h19-"));
  const envFile = join(dir, "secrets.env");
  writeFileSync(envFile, `OPENAI_KEY=${FILE_KEY}\n`, { mode: 0o600 });
  const lines: string[] = [];
  const logger = createLogger({ level: "debug", sink: (l) => lines.push(l) });
  const config = {
    ...testConfig({ dataDir: join(dir, "data") }),
    externalSecrets: {
      envFile,
      envVars: { BOKY_SECRET_OPENAI: BWS_KEY },
    },
  };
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
  const post = (path: string, body: unknown, cookie?: string) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  const cookieOf = (r: Response) =>
    (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const owner = cookieOf(
    await post("/api/setup/admin", {
      username: "sarel",
      password: PASSWORD,
    }),
  );
  const invite = (await (
    await post("/api/auth/invites", {}, owner)
  ).json()) as {
    link: string;
  };
  const member = cookieOf(
    await post("/api/auth/invite/accept", {
      token: new URLSearchParams(invite.link.split("#")[1]).get("token"),
      loginName: "anna",
      password: PASSWORD,
    }),
  );
  const socket = async (cookie: string) => {
    const peer = await RawPeer.open(
      `${origin.replace(/^http/, "ws")}/ws/client`,
      {
        headers: { cookie },
      },
    );
    cleanups.push(() => peer.close());
    await peer.clientHello();
    await peer.callRaw("client.auth", { method: "session" });
    return peer;
  };
  return { owner, member, socket, lines };
}

const add = (apiKeyRef: string) => ({
  name: "OpenAI",
  kind: "openai-compatible" as const,
  // Loopback (the owner may): the sandbox has no DNS for a real provider.
  baseUrl: "http://127.0.0.1:9/v1",
  allowPrivateHost: true,
  apiKeyRef,
});

test("a member can't point a provider at the Hub's secret store", async () => {
  const h = await hub();
  const m = await h.socket(h.member);
  const r = await m.call(ClientToHub, "provider.add", add("env:OPENAI_KEY"));
  expect(r.kind).toBe("error");
  expect(JSON.stringify(r)).toContain("only the Hub owner");
});

test("the owner can, from the env file or a BOKY_SECRET_ variable; the key never comes back", async () => {
  const h = await hub();
  const o = await h.socket(h.owner);
  for (const ref of ["env:OPENAI_KEY", "env:BOKY_SECRET_OPENAI"]) {
    const r = await o.call(ClientToHub, "provider.add", add(ref));
    expect(r.kind).toBe("result");
  }
  const everything = o.received.map((f) => f.text).join("\n");
  expect(everything).not.toContain(FILE_KEY);
  expect(everything).not.toContain(BWS_KEY);
});

test("no ref reaches the rest of the environment: the bootstrap token and vault key can't be named", async () => {
  const h = await hub();
  const o = await h.socket(h.owner);
  for (const ref of ["env:BOKY_TOKEN", "env:BOKY_VAULT_KEY", "env:PATH"]) {
    const r = await o.call(ClientToHub, "provider.add", add(ref));
    expect(r.kind).toBe("error");
    expect(JSON.stringify(r)).toContain("no such secret");
  }
  // And a ref that tries to leave its mount doesn't even parse.
  const climb = await o.call(
    ClientToHub,
    "provider.add",
    add("bao:../sys/raw#x"),
  );
  expect(climb.kind).toBe("error");
});

test("BOKY_VAULT_KEY and a BOKY_VAULT_KEY_REF holding a different key are refused, not silently resolved to one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "h19-vk-"));
  try {
    const config = {
      ...testConfig({ dataDir: dir }),
      externalSecrets: {
        envVars: { BOKY_SECRET_VK: Buffer.alloc(32, 7).toString("base64") },
        vaultKeyRef: "env:BOKY_SECRET_VK",
      },
    };
    config.vault = {
      ...config.vault,
      envSecret: Buffer.alloc(32, 9).toString("base64"),
    };
    await expect(
      assembleHub(config, {
        logger: createLogger({ level: "silent" }),
      }),
    ).rejects.toThrow("different keys");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

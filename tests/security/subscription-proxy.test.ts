/**
 * OB-25 abuse cases for the bundled CLIProxyAPI (`docs/design/subscription-proxy.md`).
 *
 * The proxy fronts every subscription the owner signs in, so the cases are about who can
 * reach it and what can leak: it never listens beyond loopback, every request needs a key
 * (and the two keys are not interchangeable), neither key reaches a log line, and its
 * credentials sit where no harness sandbox can read or write them.
 *
 * The last block runs against the real pinned binary when one is available: set
 * `BOKY_CLIPROXY_TEST_BIN`, or have the managed install under `BOKY_CLIPROXY_TEST_DATA`.
 * Without either it is skipped, and the fake-backed cases above still run.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createLogger } from "@bokybot/hub";
import { accountDirs } from "../../packages/hub/src/runtimes/account-home.ts";
import { runtimeSandbox } from "../../packages/hub/src/runtimes/approval.ts";
import {
  cliProxyCommand,
  cliProxyHome,
} from "../../packages/hub/src/runtimes/cliproxy/install.ts";
import { cliProxyManagement } from "../../packages/hub/src/runtimes/cliproxy/management.ts";
import {
  poolAccount,
  pooledAccount,
  unpoolAccount,
} from "../../packages/hub/src/runtimes/cliproxy/pool.ts";
import {
  type CliProxy,
  createCliProxy,
} from "../../packages/hub/src/runtimes/cliproxy/supervisor.ts";
import { subscriptionUsage } from "../../packages/hub/src/runtimes/cliproxy/usage.ts";

const FAKE = new URL(
  "../../packages/hub/src/runtimes/cliproxy/fake-cliproxy.ts",
  import.meta.url,
).pathname;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function until(check: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

async function started(options: {
  bin: string | null;
  fake?: boolean;
  env?: Record<string, string>;
}) {
  const dataDir = await mkdtemp(join(tmpdir(), "boky-sec-cliproxy-"));
  const lines: string[] = [];
  const proxy: CliProxy = createCliProxy({
    dataDir,
    logger: createLogger({ level: "debug", sink: (l) => lines.push(l) }),
    command: async () => options.bin,
    ...(options.fake
      ? {
          argv: (_bin: string, config: string) => [
            process.execPath,
            FAKE,
            "-config",
            config,
          ],
        }
      : {}),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...options.env },
  });
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  cleanups.push(() => proxy.stop());
  await proxy.start();
  await until(() => proxy.state() === "running");
  return { dataDir, lines, proxy };
}

/** This machine's addresses other than loopback, to prove nothing listens there. */
const outward = () =>
  Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === "IPv4" && !a.internal)
    .map((a) => a?.address as string);

describe("OB-25 subscription proxy: confinement", () => {
  test("a harness sandbox denies the proxy's credentials and config, and can't write them", async () => {
    const { dataDir } = await started({ bin: "fake", fake: true });
    const home = cliProxyHome(dataDir);
    const other = await mkdtemp(join(tmpdir(), "boky-sec-cliproxy-root-"));
    cleanups.push(() => rm(other, { recursive: true, force: true }));
    const sandbox = await runtimeSandbox({
      roots: [dataDir, home.authDir, home.runDir, other],
      dataDir,
    });
    const covered = (path: string) =>
      sandbox.deny.some((d) => {
        const rel = relative(d, path);
        return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
      });
    expect(covered(home.authDir)).toBe(true);
    expect(covered(join(home.runDir, "config.yaml"))).toBe(true);
    // A root asking for the proxy's folders is dropped, not trusted.
    expect(sandbox.writableRoots).toEqual([await realpath(other)]);
  });

  test("keys a binary prints are redacted from every log line", async () => {
    const { lines, proxy } = await started({
      bin: "fake",
      fake: true,
      env: { FAKE_CLIPROXY_PRINT_KEYS: "1" },
    });
    await until(() => lines.some((l) => l.includes("access=")));
    const key = proxy.endpoint()?.accessKey ?? "";
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(lines.join("\n")).not.toContain(key);
  });
});

const realBin =
  process.env.BOKY_CLIPROXY_TEST_BIN ??
  (process.env.BOKY_CLIPROXY_TEST_DATA
    ? await cliProxyCommand({ dataDir: process.env.BOKY_CLIPROXY_TEST_DATA })
    : null);

describe.skipIf(!realBin)("OB-25 subscription proxy: the real binary", () => {
  test("accepts the Hub's config and listens on loopback only", async () => {
    const { proxy } = await started({ bin: realBin });
    const ep = proxy.endpoint();
    const port = new URL(ep?.url ?? "").port;
    for (const address of outward()) {
      await expect(
        fetch(`http://${address}:${port}/`, {
          signal: AbortSignal.timeout(1000),
        }),
      ).rejects.toThrow();
    }
  });

  test("no key and a wrong key are refused; the access key is not a management key", async () => {
    const { proxy } = await started({ bin: realBin });
    const ep = proxy.endpoint();
    const url = ep?.url ?? "";
    const status = async (path: string, headers: Record<string, string>) =>
      (await fetch(`${url}${path}`, { headers })).status;
    expect(await status("/v1/models", {})).toBe(401);
    expect(await status("/v1/models", { authorization: "Bearer wrong" })).toBe(
      401,
    );
    expect(
      await status("/v1/models", {
        authorization: `Bearer ${ep?.accessKey}`,
      }),
    ).toBe(200);
    expect(await status("/v8/management/credentials", {})).toBe(401);
    expect(
      await status("/v8/management/credentials", {
        authorization: `Bearer ${ep?.accessKey}`,
      }),
    ).toBe(401);
    expect(await proxy.management()?.credentials()).toEqual([]);
  });

  test("the management key is not left in plaintext on disk once it starts", async () => {
    const { dataDir, proxy } = await started({ bin: realBin });
    expect(proxy.state()).toBe("running");
    const text = await readFile(
      join(cliProxyHome(dataDir).runDir, "config.yaml"),
      "utf8",
    );
    const stored = text.match(/secret-key: "([^"]*)"/)?.[1] ?? "";
    expect(stored).toStartWith("$2");
  });
});

describe("OB-26 subscription pool: moving logins", () => {
  const login = {
    claudeAiOauth: {
      accessToken: "sk-ant-oat01-canary-access",
      refreshToken: "sk-ant-ort01-canary-refresh",
      expiresAt: 4_000_000_000_000,
    },
  };
  async function signedIn() {
    const dataDir = await mkdtemp(join(tmpdir(), "boky-sec-pool-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const { home } = accountDirs(dataDir, "claude-code", "default");
    await mkdir(home, { recursive: true });
    const cli = join(home, ".credentials.json");
    await writeFile(cli, JSON.stringify(login));
    return { dataDir, home, cli };
  }

  test("the work account is never handed to the pool, and keeps no marker", async () => {
    const { dataDir, cli } = await signedIn();
    const uploaded: string[] = [];
    const out = await poolAccount({
      dataDir,
      authDir: cliProxyHome(dataDir).authDir,
      runtimeId: "claude-code",
      accountId: "default",
      email: "WORK@example.com",
      denyAccounts: ["work@example.com"],
      management: {
        upload: async (name) => {
          uploaded.push(name);
        },
        credentials: async () => [],
      },
    });
    expect(out.ok).toBe(false);
    expect(uploaded).toEqual([]);
    expect(await Bun.file(cli).exists()).toBe(true);
    expect(await pooledAccount(dataDir, "claude-code", "default")).toBeNull();
  });

  test("a proxy that silently drops the login never costs the owner their sign-in", async () => {
    const { dataDir, cli } = await signedIn();
    const out = await poolAccount({
      dataDir,
      authDir: cliProxyHome(dataDir).authDir,
      runtimeId: "claude-code",
      accountId: "default",
      email: "sarel@example.com",
      management: { upload: async () => {}, credentials: async () => [] },
    });
    expect(out).toEqual({
      ok: false,
      reason: "the proxy did not keep the login",
    });
    expect(await Bun.file(cli).text()).toContain("canary-refresh");
  });

  test("no token reaches the outcome or the pool marker", async () => {
    const { dataDir, home } = await signedIn();
    const names = new Set<string>();
    const out = await poolAccount({
      dataDir,
      authDir: cliProxyHome(dataDir).authDir,
      runtimeId: "claude-code",
      accountId: "default",
      email: "sarel@example.com",
      management: {
        upload: async (name) => {
          names.add(name);
        },
        credentials: async () =>
          [...names].map((name) => ({
            name,
            provider: "claude",
            email: null,
            disabled: false,
            status: "active",
            statusMessage: null,
            unavailable: false,
            authIndex: null,
            accountId: null,
          })),
      },
    });
    expect(out.ok).toBe(true);
    const marker = await readFile(join(home, ".boky-pool.json"), "utf8");
    for (const text of [JSON.stringify(out), marker])
      expect(text).not.toContain("canary");
  });

  test("a marker rewritten to name a path outside the proxy's folder deletes nothing on unpool", async () => {
    const { dataDir, home } = await signedIn();
    const victim = join(dataDir, "vault.key");
    await writeFile(victim, "k");
    await writeFile(
      join(home, ".boky-pool.json"),
      JSON.stringify({ credential: "../../../vault.key", email: null, at: 0 }),
    );
    await unpoolAccount({
      dataDir,
      runtimeId: "claude-code",
      accountId: "default",
      authDir: cliProxyHome(dataDir).authDir,
    });
    expect(await Bun.file(victim).exists()).toBe(true);
  });
});

describe("OB-28 usage through the pool", () => {
  test("whatever else a provider's usage reply carries never reaches the browser, and the proxy is only ever asked for the two fixed pages", async () => {
    const SECRET = "sk-ant-oat01-leaked-in-a-reply";
    const urls: string[] = [];
    const m = cliProxyManagement({
      baseUrl: "http://127.0.0.1:4000",
      managementKey: "m".repeat(64),
      fetch: async (url, init) => {
        if (url.endsWith("/credentials"))
          return Response.json({
            files: [
              {
                name: "claude-default.json",
                provider: "claude",
                email: "owner@example.com",
                auth_index: "1",
                access_token: SECRET,
              },
            ],
          });
        urls.push(JSON.parse(String(init.body)).url);
        return Response.json({
          status_code: 200,
          body: JSON.stringify({
            five_hour: {
              utilization: 10,
              resets_at: "2026-11-06T13:00:00Z",
              token: SECRET,
            },
            account: { access_token: SECRET },
            [SECRET]: { utilization: 1 },
          }),
        });
      },
    });
    const out = await subscriptionUsage({
      management: () => m,
      enabled: () => true,
    }).list();
    expect(out[0]?.accounts[0]?.windows).toHaveLength(1);
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(urls).toEqual(["https://api.anthropic.com/api/oauth/usage"]);
  });
});

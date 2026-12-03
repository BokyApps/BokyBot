/**
 * D-10 abuse cases: a Hub the installer puts behind Caddy, a Cloudflare Tunnel or Tailscale
 * Serve sees every request come from the proxy. Unless it is told to read the client's address
 * from `X-Forwarded-For`, the claim lockout, the login limit and the pairing limit share one
 * bucket, and one stranger's wrong guesses lock the owner out (review of #42, M1).
 *
 * All three proxies leave the client's address as the last `X-Forwarded-For` entry: Caddy and
 * Tailscale Serve overwrite the header with the peer's address, and Cloudflare appends the
 * visitor's address to whatever the visitor sent. So one trusted hop is right for each.
 *
 * The installer runs for real here, with `docker`, `curl` and `id` stubbed, so these fail if the
 * script stops writing the setting, not merely if its text changes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleHub, createLogger, loadConfig, startHub } from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";

const ROOT = join(import.meta.dir, "..", "..");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Runs deploy/install.sh from a copy of deploy/, as root, with nothing real behind it. */
async function runInstaller(args: string[], existingEnv?: string) {
  const deploy = mkdtempSync(join(tmpdir(), "boky-d10-deploy-"));
  const bin = mkdtempSync(join(tmpdir(), "boky-d10-bin-"));
  cleanups.push(() => {
    rmSync(deploy, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });
  for (const f of ["install.sh", "docker-compose.yml"]) {
    copyFileSync(join(ROOT, "deploy", f), join(deploy, f));
  }
  if (existingEnv !== undefined) {
    writeFileSync(join(deploy, ".env"), existingEnv, { mode: 0o644 });
  }
  const stubs: Record<string, string> = {
    // Root, so the script gets past its sudo check.
    id: `#!/bin/sh\n[ "$1" = -u ] && { echo 0; exit 0; }\nexec /usr/bin/id "$@"\n`,
    docker: "#!/bin/sh\nexit 0\n",
    curl: "#!/bin/sh\nexit 0\n",
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  const p = Bun.spawn(["sh", join(deploy, "install.sh"), ...args], {
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: deploy },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await p.exited;
  return {
    exitCode,
    stderr: await new Response(p.stderr).text(),
    env: readFileSync(join(deploy, ".env"), "utf8"),
    mode: statSync(join(deploy, ".env")).mode & 0o777,
  };
}

const linux = process.platform === "linux";

describe("D-10: the installer tells the Hub about the proxy in front of it", () => {
  test.skipIf(!linux)(
    "behind Caddy the settings trust one proxy hop, and stay private",
    async () => {
      const r = await runInstaller([
        "--network",
        "caddy",
        "--domain",
        "hub.example.com",
        "--yes",
        "--no-node",
      ]);
      expect(r.stderr).toBe("");
      expect(r.exitCode).toBe(0);
      expect(r.env).toContain("BOKY_TRUSTED_PROXY_HOPS=1\n");
      expect(r.mode).toBe(0o600);
    },
  );

  test.skipIf(!linux)(
    "on this machine only, nothing is in front, so no forwarded address is trusted",
    async () => {
      const r = await runInstaller([
        "--network",
        "local",
        "--yes",
        "--no-node",
      ]);
      expect(r.exitCode).toBe(0);
      expect(r.env).not.toContain("BOKY_TRUSTED_PROXY_HOPS");
    },
  );

  test.skipIf(!linux)(
    "an update of an older install behind a tunnel adds the setting, once, and makes the file private",
    async () => {
      const old =
        "BOKY_NETWORK=cloudflare\nCOMPOSE_FILE=docker-compose.yml:compose.cloudflare.yml\nBOKY_ALLOWED_ORIGINS=https://hub.example.com\n";
      const r = await runInstaller(["--yes", "--no-node"], old);
      expect(r.exitCode).toBe(0);
      expect(r.env.match(/BOKY_TRUSTED_PROXY_HOPS=1/g)).toHaveLength(1);
      expect(r.mode).toBe(0o600);
    },
  );

  test("compose passes the setting to the Hub, and defaults to trusting nothing", () => {
    const compose = readFileSync(
      join(ROOT, "deploy", "docker-compose.yml"),
      "utf8",
    );
    expect(compose).toContain(
      `BOKY_TRUSTED_PROXY_HOPS: \${BOKY_TRUSTED_PROXY_HOPS:-0}`,
    );
  });
});

describe("D-10: behind the proxy, one stranger can't lock the owner out", () => {
  /** A Hub configured as compose configures it, every request arriving from the proxy. */
  async function hubBehindProxy(hops: string) {
    const dir = mkdtempSync(join(tmpdir(), "boky-d10-hub-"));
    const logger = createLogger({ level: "error", sink: () => {} });
    const fromEnv = loadConfig({
      BOKY_HOST: "127.0.0.1",
      BOKY_TRUSTED_PROXY_HOPS: hops,
    });
    const config = {
      ...testConfig({ dataDir: dir }),
      trustedProxyHops: fromEnv.trustedProxyHops ?? 0,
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
    /** As the proxy forwards it: the client's address is the last entry. */
    const claim = (username: string, client: string, sent?: string) =>
      fetch(`${server.url}/api/setup/admin`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: server.url,
          "x-forwarded-for": sent ? `${sent}, ${client}` : client,
        },
        body: JSON.stringify({
          username,
          password: "correct horse battery staple",
        }),
      });
    return { claim };
  }

  async function strangerGuesses(
    h: Awaited<ReturnType<typeof hubBehindProxy>>,
  ) {
    let refused = false;
    for (let i = 0; i < 30 && !refused; i++) {
      // The stranger also sends a forged header naming the owner's address. A name the
      // Hub refuses keeps the setup open while each try still spends the address's budget.
      const r = await h.claim(`!bad-${i}`, "203.0.113.9", "198.51.100.7");
      refused = r.status === 429;
    }
    return refused;
  }

  test("a stranger hammering first-run setup is throttled; the owner still sets up the Hub", async () => {
    const h = await hubBehindProxy("1");
    expect(await strangerGuesses(h)).toBe(true);
    const owner = await h.claim("sarel", "198.51.100.7");
    expect(owner.status).toBe(201);
  });

  test("without the setting (the bug this guards), the stranger locks the owner out too", async () => {
    const h = await hubBehindProxy("0");
    expect(await strangerGuesses(h)).toBe(true);
    const owner = await h.claim("sarel", "198.51.100.7");
    expect(owner.status).toBe(429);
  });
});

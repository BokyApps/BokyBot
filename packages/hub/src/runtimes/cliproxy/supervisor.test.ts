import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../../log.ts";
import { cliProxyHome } from "./install.ts";
import { type CliProxy, createCliProxy } from "./supervisor.ts";

const FAKE = new URL("./fake-cliproxy.ts", import.meta.url).pathname;

let dirs: string[] = [];
let proxies: CliProxy[] = [];
afterEach(async () => {
  await Promise.all(proxies.map((p) => p.stop()));
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  dirs = [];
  proxies = [];
});

async function setup(env: Record<string, string> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "boky-cliproxy-"));
  dirs.push(dataDir);
  env = { FAKE_CLIPROXY_RUNS: join(dataDir, "runs"), ...env };
  const lines: string[] = [];
  const logger = createLogger({ level: "debug", sink: (l) => lines.push(l) });
  const proxy = createCliProxy({
    dataDir,
    logger,
    command: async () => "fake",
    argv: (_bin, config) => [process.execPath, FAKE, "-config", config],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    readyTimeoutMs: 10_000,
    backoffBaseMs: 10,
  });
  proxies.push(proxy);
  return { dataDir, lines, proxy };
}

async function until(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

/** Live processes whose command line names this data dir's proxy config. */
async function proxiesOn(dataDir: string) {
  const config = join(cliProxyHome(dataDir).runDir, "config.yaml");
  const found: number[] = [];
  for (const pid of await readdir("/proc").catch(() => [] as string[])) {
    if (!/^\d+$/.test(pid)) continue;
    const cmd = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    if (cmd.split("\0").includes(config)) found.push(Number(pid));
  }
  return found;
}

describe("OB-25 CLIProxyAPI supervisor", () => {
  test("starts on loopback, answers with its access key, and refuses any other key", async () => {
    const { proxy } = await setup();
    await proxy.start();
    await until(() => proxy.state() === "running");
    const ep = proxy.endpoint();
    expect(ep?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const ok = await fetch(`${ep?.url}/v1/models`, {
      headers: { authorization: `Bearer ${ep?.accessKey}` },
    });
    expect(ok.status).toBe(200);
    const wrong = await fetch(`${ep?.url}/v1/models`, {
      headers: { authorization: "Bearer not-the-key" },
    });
    expect(wrong.status).toBe(401);
    expect(await proxy.management()?.credentials()).toEqual([]);
  });

  test("writes a 0600 config in 0700 folders inside the data dir", async () => {
    const { dataDir, proxy } = await setup();
    await proxy.start();
    await until(() => proxy.state() === "running");
    const home = cliProxyHome(dataDir);
    expect(home.authDir.startsWith(`${dataDir}/`)).toBe(true);
    for (const dir of [home.dir, home.authDir, home.runDir])
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
    const config = join(home.runDir, "config.yaml");
    expect((await stat(config)).mode & 0o777).toBe(0o600);
    const text = await readFile(config, "utf8");
    expect(text).toContain('host: "127.0.0.1"');
    expect(text).toContain("allow-remote: false");
  });

  test("a proxy that crashes comes back on the same port with the same key, so running harness children keep working (OB-26)", async () => {
    const { lines, proxy } = await setup({ FAKE_CLIPROXY_EXIT_MS: "800" });
    await proxy.start();
    await until(() => proxy.state() === "running");
    const first = proxy.endpoint();
    await until(() =>
      lines.some((l) => l.includes("cliproxy exited; restarting")),
    );
    await until(
      () =>
        lines.filter((l) => l.includes("cliproxy running")).length >= 2 &&
        proxy.endpoint() !== null,
    );
    expect(proxy.endpoint()).toEqual(first);
    const res = await fetch(`${first?.url}/v1/models`, {
      headers: { authorization: `Bearer ${first?.accessKey}` },
    });
    expect(res.status).toBe(200);
  });

  test("restarts that miss readiness keep the port that already served, so children's address stays good (Sol, #406)", async () => {
    const { dataDir, lines, proxy } = await setup({
      FAKE_CLIPROXY_EXIT_MS: "500",
      FAKE_CLIPROXY_EXIT_RUNS: "1",
      FAKE_CLIPROXY_DOWN_RUNS: "2,3",
    });
    // The counter file lives in the test's own data dir.
    void dataDir;
    await proxy.start();
    await until(() => proxy.state() === "running");
    const first = proxy.endpoint();
    await until(
      () =>
        lines.filter((l) => l.includes("cliproxy running")).length >= 2 &&
        proxy.endpoint() !== null,
      20_000,
    );
    expect(
      lines.filter((l) => l.includes("restarting")).length,
    ).toBeGreaterThanOrEqual(3);
    expect(proxy.endpoint()).toEqual(first);
  });

  test("a new Hub run gets new keys: a key from before a stop is dead", async () => {
    const { proxy } = await setup();
    await proxy.start();
    await until(() => proxy.state() === "running");
    const first = proxy.endpoint();
    await proxy.stop();
    await proxy.start();
    await until(() => proxy.state() === "running");
    const second = proxy.endpoint();
    expect(second?.accessKey).not.toBe(first?.accessKey);
    const res = await fetch(`${second?.url}/v1/models`, {
      headers: { authorization: `Bearer ${first?.accessKey}` },
    });
    expect(res.status).toBe(401);
  });

  test("keys the binary prints never reach a log line", async () => {
    const { lines, proxy } = await setup({ FAKE_CLIPROXY_PRINT_KEYS: "1" });
    await proxy.start();
    await until(() => proxy.state() === "running");
    const ep = proxy.endpoint();
    await until(() => lines.some((l) => l.includes("access=")));
    const all = lines.join("\n");
    expect(ep?.accessKey).toBeTruthy();
    expect(all).not.toContain(ep?.accessKey ?? "missing");
    expect(all).toContain("[redacted]");
  });

  test("stop ends the process, clears the endpoint, and removes the pid file", async () => {
    const { dataDir, proxy } = await setup();
    await proxy.start();
    await until(() => proxy.state() === "running");
    const url = proxy.endpoint()?.url;
    await proxy.stop();
    expect(proxy.state()).toBe("stopped");
    expect(proxy.endpoint()).toBeNull();
    expect(proxy.management()).toBeNull();
    expect(
      await Bun.file(
        join(cliProxyHome(dataDir).runDir, "cliproxy.pid"),
      ).exists(),
    ).toBe(false);
    await expect(fetch(`${url}/`)).rejects.toThrow();
  });

  test("an orphan left by a Hub that died hard is stopped before a new proxy starts", async () => {
    const { dataDir, proxy } = await setup();
    const pidFile = join(dataDir, "orphan.pid");
    const home = cliProxyHome(dataDir);
    await proxy.start();
    await until(() => proxy.state() === "running");
    await proxy.stop();
    // Simulate the orphan: the same fake on our config, recorded in the pid file.
    const orphan = Bun.spawn(
      [process.execPath, FAKE, "-config", join(home.runDir, "config.yaml")],
      {
        env: { PATH: process.env.PATH ?? "", FAKE_CLIPROXY_PID_FILE: pidFile },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    await until(() => Bun.file(pidFile).size > 0);
    await Bun.write(join(home.runDir, "cliproxy.pid"), `${orphan.pid}\n`);
    await proxy.start();
    await until(() => proxy.state() === "running");
    expect(await orphan.exited).not.toBeNull();
  });

  test("a stop right after start leaves no proxy running (Sol, #404)", async () => {
    const { dataDir, proxy } = await setup();
    await proxy.start();
    await proxy.stop();
    expect(proxy.state()).toBe("stopped");
    await Bun.sleep(300);
    expect(await proxiesOn(dataDir)).toEqual([]);
  });

  test("a stop while start is still preparing leaves no proxy running", async () => {
    const { dataDir, proxy } = await setup();
    const starting = proxy.start();
    await proxy.stop();
    await starting;
    await Bun.sleep(300);
    expect(await proxiesOn(dataDir)).toEqual([]);
    expect(proxy.endpoint()).toBeNull();
  });

  test("a key printed after filler is redacted whole, never cut to a prefix (Sol, #404)", async () => {
    for (const pad of ["450", "470", "70000"]) {
      const { lines, proxy } = await setup({
        FAKE_CLIPROXY_PRINT_KEYS: "1",
        FAKE_CLIPROXY_PAD: pad,
      });
      await proxy.start();
      await until(() => proxy.state() === "running");
      const key = proxy.endpoint()?.accessKey ?? "";
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      await until(() => lines.some((l) => l.includes("access=")));
      await Bun.sleep(200);
      const all = lines.join("\n");
      // No 12-character run of the key, from any offset, survives.
      for (let i = 0; i + 12 <= key.length; i += 4)
        expect(all).not.toContain(key.slice(i, i + 12));
      await proxy.stop();
    }
  });

  test("crashes after it came up still back off, doubling each time (Sol, #404)", async () => {
    const { lines, proxy } = await setup({ FAKE_CLIPROXY_EXIT_MS: "400" });
    await proxy.start();
    const waits = () =>
      lines
        .map((l) => JSON.parse(l) as { msg?: string; inMs?: number })
        .filter((l) => l.msg === "cliproxy exited; restarting")
        .map((l) => l.inMs);
    await until(() => waits().length >= 3, 20_000);
    expect(
      lines.filter((l) => l.includes("cliproxy running")).length,
    ).toBeGreaterThanOrEqual(3);
    expect(waits().slice(0, 3)).toEqual([10, 20, 40]);
  });

  test("with no binary installed it reports unavailable and never spawns", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "boky-cliproxy-"));
    dirs.push(dataDir);
    const proxy = createCliProxy({
      dataDir,
      logger: createLogger({ level: "silent" }),
      command: async () => null,
      env: {},
    });
    proxies.push(proxy);
    await proxy.start();
    expect(proxy.state()).toBe("unavailable");
    expect(proxy.endpoint()).toBeNull();
  });
});

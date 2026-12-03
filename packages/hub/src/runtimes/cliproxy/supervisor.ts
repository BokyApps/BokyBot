/**
 * OB-25: the Hub runs one CLIProxyAPI and keeps it running (`docs/design/subscription-proxy.md`).
 *
 * - **Loopback, fresh keys for each Hub run.** The first spawn picks a free `127.0.0.1`
 *   port and two random keys: the access key harness children send, and the management
 *   key only the Hub holds. They live in this process's memory and in the 0600 config the
 *   proxy reads (which keeps only the management key's hash). Nothing persists them, and
 *   both are registered with the logger, so no log line carries them.
 * - **Restarted with backoff** when it exits on its own (1 s doubling to 60 s, reset after a
 *   minute up), on the same port with the same keys (OB-26): a harness child started
 *   before the crash keeps working once the proxy is back. Only a port that never served
 *   is given up for a new one (another process may hold it).
 * - **An orphan from a Hub that died hard is stopped** before a new one starts: the pid
 *   file names it, and it is killed only if its command line still names our config.
 * - **Its credentials** live in `authDir`, inside the Hub data dir, which every harness
 *   sandbox denies (INV-07); the folders are 0700.
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "../../log.ts";
import { cliProxyHome } from "./install.ts";
import { type CliProxyManagement, cliProxyManagement } from "./management.ts";
import { cliProxyConfigYaml } from "./proxy-config.ts";

export type CliProxyState =
  | "stopped"
  | "unavailable"
  | "starting"
  | "running"
  | "restarting";

export interface CliProxyEndpoint {
  /** `http://127.0.0.1:<port>`, no trailing slash. */
  url: string;
  /** For harness children only (OB-26): never returned over RPC. */
  accessKey: string;
}

export interface CliProxy {
  start(): Promise<void>;
  stop(): Promise<void>;
  state(): CliProxyState;
  /** Null unless the proxy is up and answering. */
  endpoint(): CliProxyEndpoint | null;
  management(): CliProxyManagement | null;
}

export interface CliProxyOptions {
  dataDir: string;
  /** The binary to run, or null while none is installed. */
  command(): Promise<string | null>;
  logger: Logger;
  /** The child's environment, already filtered (`hubChildEnv`). HOME is set here. */
  env: Record<string, string>;
  /** How to start the binary; tests run a fake through `bun`. */
  argv?: (bin: string, configPath: string) => string[];
  freePort?: () => number;
  randomKey?: () => string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  readyTimeoutMs?: number;
  backoffBaseMs?: number;
}

const MAX_BACKOFF_MS = 60_000;
const STABLE_MS = 60_000;
const MAX_LOG_LINE = 500;

/** A port the OS just handed out on loopback; the proxy binds it a moment later. */
function loopbackPort(): number {
  const probe = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const port = probe.port;
  probe.stop(true);
  return port;
}

export function createCliProxy(options: CliProxyOptions): CliProxy {
  const home = cliProxyHome(options.dataDir);
  const configPath = join(home.runDir, "config.yaml");
  const pidPath = join(home.runDir, "cliproxy.pid");
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const argv =
    options.argv ?? ((bin: string, config: string) => [bin, "-config", config]);
  const http = options.fetch ?? fetch;
  let state: CliProxyState = "stopped";
  let child: ReturnType<typeof Bun.spawn> | null = null;
  let live: {
    endpoint: CliProxyEndpoint;
    management: CliProxyManagement;
  } | null = null;
  let releases: (() => void)[] = [];
  let stopping = false;
  let failures = 0;
  let loop: Promise<void> | null = null;
  /** Cuts a restart backoff short when the Hub stops. */
  let wake: (() => void) | null = null;

  /** This Hub run's port and keys, made at the first spawn (see the header). */
  let identity: {
    port: number;
    accessKey: string;
    managementKey: string;
  } | null = null;
  /** Once a port has served, children hold it: it is never given up (Sol, #406). */
  let served = false;
  let lastReady = true;

  const forget = () => {
    live = null;
  };
  const release = () => {
    for (const r of releases) r();
    releases = [];
    identity = null;
    served = false;
  };

  async function stopOrphan() {
    const pid = Number.parseInt(
      await readFile(pidPath, "utf8").catch(() => ""),
      10,
    );
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
    const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(
      () => "",
    );
    // Only ours: a recycled pid running something else is left alone.
    if (!cmdline.split("\0").includes(configPath)) return;
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
    for (let i = 0; i < 50; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      await sleep(100);
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* Gone. */
    }
  }

  async function prepare() {
    for (const dir of [
      home.dir,
      home.authDir,
      home.runDir,
      join(home.dir, "home"),
    ]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
    }
  }

  async function ready(url: string, until: number, proc: typeof child) {
    while (now() < until) {
      if (stopping || child !== proc || proc?.exitCode !== null) return false;
      try {
        const res = await http(`${url}/`, {
          signal: AbortSignal.timeout(1000),
        });
        if (res.ok) return true;
      } catch {
        /* Not listening yet. */
      }
      await sleep(100);
    }
    return false;
  }

  async function pipe(stream: ReadableStream<Uint8Array> | null) {
    if (!stream) return;
    const decoder = new TextDecoder();
    let buffered = "";
    /** True while discarding the rest of an overlong line, up to its newline. */
    let skipping = false;
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({
        done: true as const,
        value: undefined,
      }));
      if (done) return;
      buffered += decoder.decode(value, { stream: true });
      let nl = buffered.indexOf("\n");
      while (nl >= 0) {
        const line = buffered.slice(0, nl).trim();
        buffered = buffered.slice(nl + 1);
        // Scrubbed whole, then cut: cutting first would leave a key's prefix that no
        // longer matches the registered secret (Sol, #404).
        if (line && !skipping)
          options.logger.debug("cliproxy", {
            line: options.logger.scrub(line).slice(0, MAX_LOG_LINE),
          });
        skipping = false;
        nl = buffered.indexOf("\n");
      }
      // An overlong line is dropped whole, never logged from the middle: its tail could
      // be the end of a key.
      if (buffered.length > 64 * 1024) {
        buffered = "";
        skipping = true;
      }
    }
  }

  async function terminate(proc: ReturnType<typeof Bun.spawn>) {
    if (proc.exitCode !== null) return;
    proc.kill("SIGTERM");
    const exited = await Promise.race([
      proc.exited.then(() => true),
      sleep(5000).then(() => false),
    ]);
    if (!exited) proc.kill("SIGKILL");
  }

  /** One spawn: resolves when that process exits. */
  async function runOnce(
    bin: string,
  ): Promise<{ upMs: number; code: number | null }> {
    if (!identity) {
      const key = options.randomKey ?? (() => randomBytes(32).toString("hex"));
      identity = {
        port: (options.freePort ?? loopbackPort)(),
        accessKey: key(),
        managementKey: key(),
      };
      releases.push(
        options.logger.addSecret(identity.accessKey),
        options.logger.addSecret(identity.managementKey),
      );
    } else if (!lastReady && !served)
      identity = { ...identity, port: (options.freePort ?? loopbackPort)() };
    const { port, accessKey, managementKey } = identity;
    await writeFile(
      configPath,
      cliProxyConfigYaml({
        host: "127.0.0.1",
        port,
        authDir: home.authDir,
        accessKey,
        managementKey,
      }),
      { mode: 0o600 },
    );
    await chmod(configPath, 0o600);
    // Re-checked with no await before the spawn: a stop that came in while the config was
    // being written must not leave a fresh proxy behind (Sol, #404).
    if (stopping) return { upMs: 0, code: null };
    const started = now();
    const proc = Bun.spawn(argv(bin, configPath), {
      cwd: home.runDir,
      env: { ...options.env, HOME: join(home.dir, "home") },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    child = proc;
    await writeFile(pidPath, `${proc.pid}\n`, { mode: 0o600 });
    void pipe(proc.stdout as ReadableStream<Uint8Array>);
    void pipe(proc.stderr as ReadableStream<Uint8Array>);
    const url = `http://127.0.0.1:${port}`;
    lastReady = await ready(
      url,
      now() + (options.readyTimeoutMs ?? 15_000),
      proc,
    );
    if (lastReady) {
      served = true;
      live = {
        endpoint: { url, accessKey },
        management: cliProxyManagement({
          baseUrl: url,
          managementKey,
          ...(options.fetch ? { fetch: options.fetch } : {}),
        }),
      };
      state = "running";
      options.logger.info("cliproxy running", { port });
    } else if (proc.exitCode === null) {
      // Stopping: end it now. Up but never answering: treat it as a crash.
      if (stopping) await terminate(proc);
      else proc.kill("SIGKILL");
    }
    const code = await proc.exited;
    forget();
    child = null;
    await rm(pidPath, { force: true });
    return { upMs: now() - started, code };
  }

  async function supervise(bin: string) {
    while (!stopping) {
      const { upMs, code } = await runOnce(bin);
      if (stopping) break;
      failures = upMs >= STABLE_MS ? 1 : failures + 1;
      const wait = Math.min(
        MAX_BACKOFF_MS,
        (options.backoffBaseMs ?? 1000) * 2 ** (failures - 1),
      );
      state = "restarting";
      options.logger.warn("cliproxy exited; restarting", {
        code: code ?? -1,
        inMs: wait,
      });
      await Promise.race([
        sleep(wait),
        new Promise<void>((resolve) => {
          wake = resolve;
        }),
      ]);
      wake = null;
    }
  }

  return {
    async start() {
      if (loop) return;
      stopping = false;
      let prepared: () => void = () => {};
      const ready = new Promise<void>((resolve) => {
        prepared = resolve;
      });
      // The loop exists from the first line, so a stop at any point after this waits for
      // it, and it checks `stopping` before every spawn.
      loop = (async () => {
        try {
          const bin = await options.command();
          if (!bin) {
            state = "unavailable";
            return;
          }
          if (stopping) return;
          state = "starting";
          await prepare();
          await stopOrphan();
          prepared();
          await supervise(bin);
        } catch (e) {
          state = "unavailable";
          options.logger.warn("cliproxy could not start", {
            error: e instanceof Error ? e.name : "unknown",
          });
        } finally {
          prepared();
        }
      })().finally(() => {
        loop = null;
      });
      await ready;
    },
    async stop() {
      stopping = true;
      wake?.();
      const proc = child;
      if (proc) await terminate(proc);
      await loop;
      forget();
      release();
      state = "stopped";
    },
    state: () => state,
    endpoint: () => live?.endpoint ?? null,
    management: () => live?.management ?? null,
  };
}

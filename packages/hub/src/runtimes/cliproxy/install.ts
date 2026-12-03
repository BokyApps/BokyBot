/**
 * OB-25: the bundled CLIProxyAPI, installed into the Hub's own data directory.
 *
 * - **Pinned and hash-checked**: `cliproxy.lock.json` names one release and the sha256 of
 *   each platform's archive. The `no-plugin` build is the one pinned: it is statically
 *   linked (glibc and musl alike) and loads no plugins.
 * - **Only two files are kept**: the binary (0700) and its MIT `LICENSE` (0600), which
 *   must ship with every copy. Nothing else in the archive is written.
 * - **Atomic**: unpacked into a scratch folder and renamed into place, then a marker
 *   records the archive's hash. A half-finished install is never started.
 * - An operator who ships the proxy another way (a container image) sets
 *   `BOKY_CLIPROXY_BIN`; nothing is installed then.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import lock from "./cliproxy.lock.json";

export const CLIPROXY_VERSION: string = lock.version;
const RELEASES =
  "https://github.com/router-for-me/CLIProxyAPI/releases/download";
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const BINARY = "cli-proxy-api";

export type CliProxyPlatform = keyof typeof lock.assets;
export type CliProxyPins = Record<
  CliProxyPlatform,
  { file: string; sha256: string }
>;

/** The pinned asset for this host, or null where no release is pinned. */
export function cliProxyPlatform(
  platform: string = process.platform,
  arch: string = process.arch,
): CliProxyPlatform | null {
  if (platform !== "linux") return null;
  if (arch === "x64") return "linux-x64";
  if (arch === "arm64") return "linux-arm64";
  return null;
}

export const cliProxyHome = (dataDir: string) => {
  const dir = join(dataDir, "runtimes", "cliproxy");
  const versionDir = join(dir, CLIPROXY_VERSION);
  return {
    dir,
    versionDir,
    bin: join(versionDir, BINARY),
    license: join(versionDir, "LICENSE"),
    marker: join(versionDir, "installed.json"),
    /** The proxy's credentials: inside the data dir, so every harness sandbox denies it. */
    authDir: join(dir, "auths"),
    /** The Hub-written config and the pid file of the running proxy. */
    runDir: join(dir, "run"),
  };
};

/** The binary to start, or null: an operator's binary, or a finished pinned install. */
export async function cliProxyCommand(options: {
  dataDir: string;
  bin?: string;
  platform?: CliProxyPlatform | null;
  /** Tests only: other pins than `cliproxy.lock.json`'s. */
  pins?: CliProxyPins;
}): Promise<string | null> {
  if (options.bin) return options.bin;
  const platform =
    options.platform === undefined ? cliProxyPlatform() : options.platform;
  if (!platform) return null;
  const home = cliProxyHome(options.dataDir);
  try {
    const marker = JSON.parse(await readFile(home.marker, "utf8")) as {
      sha256?: string;
    };
    if (marker.sha256 !== (options.pins ?? lock.assets)[platform].sha256)
      return null;
  } catch {
    return null;
  }
  return home.bin;
}

export type CliProxyInstallOutcome =
  | { ok: true; installed: boolean; bin: string }
  | { ok: false; reason: string };

export interface CliProxyInstallOptions {
  dataDir: string;
  bin?: string;
  platform?: CliProxyPlatform | null;
  pins?: CliProxyPins;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

const running = new Map<string, Promise<CliProxyInstallOutcome>>();

/** Installs the pinned proxy unless it is already there. Safe to call on every start. */
export function installCliProxy(
  options: CliProxyInstallOptions,
): Promise<CliProxyInstallOutcome> {
  const key = cliProxyHome(options.dataDir).dir;
  const current = running.get(key);
  if (current) return current;
  const started = install(options).finally(() => running.delete(key));
  running.set(key, started);
  return started;
}

async function install(
  options: CliProxyInstallOptions,
): Promise<CliProxyInstallOutcome> {
  const ready = await cliProxyCommand(options);
  if (ready) return { ok: true, installed: false, bin: ready };
  const platform =
    options.platform === undefined ? cliProxyPlatform() : options.platform;
  if (!platform)
    return {
      ok: false,
      reason: "no CLIProxyAPI build is pinned for this host",
    };
  const asset = (options.pins ?? lock.assets)[platform];
  const home = cliProxyHome(options.dataDir);
  let bytes: Uint8Array;
  try {
    const res = await (options.fetch ?? fetch)(
      `${RELEASES}/v${CLIPROXY_VERSION}/${asset.file}`,
      {
        redirect: "follow",
        signal: AbortSignal.timeout(options.timeoutMs ?? 5 * 60_000),
      },
    );
    if (!res.ok)
      return { ok: false, reason: "the CLIProxyAPI download failed" };
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > MAX_ARCHIVE_BYTES)
      return { ok: false, reason: "the CLIProxyAPI archive is too large" };
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch {
    return { ok: false, reason: "the CLIProxyAPI download failed" };
  }
  if (bytes.length > MAX_ARCHIVE_BYTES)
    return { ok: false, reason: "the CLIProxyAPI archive is too large" };
  const expected = Buffer.from(asset.sha256, "hex");
  const actual = createHash("sha256").update(bytes).digest();
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
    return {
      ok: false,
      reason: "the CLIProxyAPI archive failed its hash check",
    };
  let entries: Map<string, Blob>;
  try {
    entries = await new Bun.Archive(bytes).files();
  } catch {
    return { ok: false, reason: "the CLIProxyAPI archive is invalid" };
  }
  // Exact top-level names only: no path in the archive ever reaches the filesystem.
  const pick = (name: string) =>
    entries.get(name) ?? entries.get(`./${name}`) ?? null;
  const binary = pick(BINARY);
  const license = pick("LICENSE");
  if (!binary || binary.size === 0 || !license)
    return { ok: false, reason: "the CLIProxyAPI archive is invalid" };
  await mkdir(home.dir, { recursive: true, mode: 0o700 });
  const scratch = join(home.dir, `.install-${randomUUID()}`);
  try {
    await mkdir(scratch, { mode: 0o700 });
    await writeFile(join(scratch, BINARY), await binary.bytes(), {
      mode: 0o700,
    });
    await chmod(join(scratch, BINARY), 0o700);
    await writeFile(join(scratch, "LICENSE"), await license.bytes(), {
      mode: 0o600,
    });
    await writeFile(
      join(scratch, "installed.json"),
      JSON.stringify({ version: CLIPROXY_VERSION, sha256: asset.sha256 }),
      { mode: 0o600 },
    );
    // A stale or half-written copy of this version is replaced whole.
    await rm(home.versionDir, { recursive: true, force: true });
    await rename(scratch, home.versionDir);
  } catch {
    return { ok: false, reason: "could not write the CLIProxyAPI install" };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return { ok: true, installed: true, bin: home.bin };
}

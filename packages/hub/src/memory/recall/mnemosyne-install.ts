/** OB-20: bundled Mnemosyne installation, binary resolution, and SQLite recall import. */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { harnessWhich } from "../../runtimes/scan.ts";
import type { RecallProvider } from "./types.ts";

export function resolveRequirementsUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): URL {
  if (env.BOKY_RESOURCES_DIR) {
    return pathToFileURL(
      join(resolve(env.BOKY_RESOURCES_DIR), "mnemosyne.requirements.txt"),
    );
  }
  return new URL("./mnemosyne.requirements.txt", import.meta.url);
}
const PYTHON = "3.12";

export interface MnemosyneHome {
  dir: string;
  bin: string;
  marker: string;
}

export const mnemosyneHome = (dataDir: string): MnemosyneHome => {
  const dir = join(dataDir, "memory", "mnemosyne");
  return {
    dir,
    bin: join(dir, "venv", "bin", "mnemosyne"),
    marker: join(dir, "installed.json"),
  };
};

export function mnemosyneEnv(
  dataDir: string,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const { dir } = mnemosyneHome(dataDir);
  return {
    PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: join(dir, "home"),
    MNEMOSYNE_DATA_DIR: join(dir, "data"),
    MNEMOSYNE_DEFAULT_SCOPE: "global",
    HF_HOME: join(dir, "hf"),
    FASTEMBED_CACHE_PATH: join(dir, "fastembed"),
    HF_HUB_DISABLE_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
  };
}

const cachedReqHash = new Map<string, Promise<string>>();
const requirementsHash = () => {
  const url = resolveRequirementsUrl();
  const key = url.href;
  let pending = cachedReqHash.get(key);
  if (!pending) {
    pending = readFile(url).then((buf) =>
      createHash("sha256").update(buf).digest("hex"),
    );
    cachedReqHash.set(key, pending);
  }
  return pending;
};

const readyBins = new Map<string, string>();

export async function mnemosyneCommand(options: {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  bin?: string;
}): Promise<{ path: string; env: Record<string, string> } | null> {
  const env = mnemosyneEnv(options.dataDir, options.env);
  if (options.bin) return { path: options.bin, env };
  const home = mnemosyneHome(options.dataDir);
  const cached = readyBins.get(home.marker);
  if (cached) return { path: cached, env };
  try {
    const marker = JSON.parse(await readFile(home.marker, "utf8")) as {
      requirements?: string;
    };
    if (marker.requirements !== (await requirementsHash())) return null;
  } catch {
    return null;
  }
  readyBins.set(home.marker, home.bin);
  return { path: home.bin, env };
}

async function run(
  argv: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<boolean> {
  const child = Bun.spawn(argv, { env, stdout: "ignore", stderr: "ignore" });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    return (await child.exited) === 0;
  } finally {
    clearTimeout(timer);
  }
}

export type InstallOutcome =
  | { ok: true; installed: boolean }
  | { ok: false; reason: string };

export interface InstallOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  uv?: string;
  run?: typeof run;
}

const running = new Map<string, Promise<InstallOutcome>>();

export function installMnemosyne(
  options: InstallOptions,
): Promise<InstallOutcome> {
  const key = mnemosyneHome(options.dataDir).dir;
  const current = running.get(key);
  if (current) return current;
  const started = installLocked(options).finally(() => running.delete(key));
  running.set(key, started);
  return started;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
};

async function takeLock(path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(path, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      return true;
    } catch {
      const pid = Number.parseInt(
        await readFile(path, "utf8").catch(() => ""),
        10,
      );
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) return false;
      await rm(path, { force: true });
    }
  }
  return false;
}

async function installLocked(options: InstallOptions): Promise<InstallOutcome> {
  if (await mnemosyneCommand(options)) return { ok: true, installed: false };
  const home = mnemosyneHome(options.dataDir);
  await mkdir(join(home.dir, "home"), { recursive: true, mode: 0o700 });
  const lock = join(home.dir, "install.lock");
  if (!(await takeLock(lock)))
    return { ok: false, reason: "another Mnemosyne install is running" };
  try {
    if (await mnemosyneCommand(options)) return { ok: true, installed: false };
    return await install(options, home);
  } finally {
    await rm(lock, { force: true });
  }
}

async function install(
  options: InstallOptions,
  home: MnemosyneHome,
): Promise<InstallOutcome> {
  const exec = options.run ?? run;
  const uv = options.uv ?? harnessWhich("uv", options.env);
  if (!uv) return { ok: false, reason: "uv is not installed on this Hub" };
  const venv = join(home.dir, "venv");
  const uvEnv = {
    PATH: options.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: join(home.dir, "home"),
    UV_CACHE_DIR: join(home.dir, "uv-cache"),
    UV_PYTHON_INSTALL_DIR: join(home.dir, "python"),
    UV_NO_CONFIG: "1",
  };
  readyBins.delete(home.marker);
  await rm(venv, { recursive: true, force: true });
  await rm(home.marker, { force: true });
  if (
    !(await exec(
      [uv, "venv", "--quiet", "--python", PYTHON, venv],
      uvEnv,
      10 * 60_000,
    ))
  ) {
    return { ok: false, reason: "could not create Mnemosyne's Python" };
  }
  const requirements = join(home.dir, "requirements.txt");
  await writeFile(requirements, await readFile(resolveRequirementsUrl()));
  if (
    !(await exec(
      [
        uv,
        "pip",
        "install",
        "--quiet",
        "--python",
        join(venv, "bin", "python"),
        "--require-hashes",
        "--no-deps",
        "-r",
        requirements,
      ],
      uvEnv,
      20 * 60_000,
    ))
  ) {
    return { ok: false, reason: "could not install Mnemosyne" };
  }
  const env = mnemosyneEnv(options.dataDir, options.env);
  await mkdir(env.MNEMOSYNE_DATA_DIR as string, {
    recursive: true,
    mode: 0o700,
  });
  if (
    !(await exec(
      [home.bin, "recall", "warm up the embedding model", "1"],
      env,
      10 * 60_000,
    ))
  ) {
    return { ok: false, reason: "could not fetch Mnemosyne's embedding model" };
  }
  await writeFile(
    home.marker,
    JSON.stringify({ requirements: await requirementsHash() }),
    { mode: 0o600 },
  );
  readyBins.set(home.marker, home.bin);
  return { ok: true, installed: true };
}

export async function importSqliteRecall(options: {
  dataDir: string;
  db: Database;
  provider: RecallProvider;
}): Promise<{ moved: number; failed: number } | null> {
  const marker = join(mnemosyneHome(options.dataDir).dir, "imported-sqlite");
  if (await Bun.file(marker).exists()) return null;
  const table = options.db
    .query<{ n: number }, []>(
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'recall_memories'",
    )
    .get();
  let moved = 0;
  let failed = 0;
  if (table?.n) {
    const rows = options.db
      .query<
        {
          bank: string;
          document_id: string;
          content: string;
          context: string;
          tags: string;
          at: number;
        },
        []
      >(
        "SELECT bank, document_id, content, context, tags, at FROM recall_memories ORDER BY at",
      )
      .all();
    for (const row of rows) {
      let tags: string[] = [];
      try {
        const parsed = JSON.parse(row.tags);
        if (Array.isArray(parsed))
          tags = parsed.filter((t): t is string => typeof t === "string");
      } catch {
        // No tags.
      }
      try {
        await options.provider.retain(row.bank, {
          content: row.content,
          at: row.at,
          documentId: row.document_id,
          context: row.context,
          tags,
        });
        moved++;
      } catch {
        failed++;
      }
    }
  }
  if (failed === 0) {
    await mkdir(mnemosyneHome(options.dataDir).dir, {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(marker, `${moved}\n`, { mode: 0o600 });
  }
  return { moved, failed };
}

/**
 * OB-20: the bundled Mnemosyne, installed into the Hub's own data directory.
 *
 * - **Pinned and hash-checked**: `mnemosyne.requirements.txt` (generated with
 *   `uv pip compile --universal --generate-hashes --python-version 3.12`) names every
 *   package and its sha256; `uv pip install --require-hashes --no-deps` installs nothing
 *   else. Python 3.12 is uv's own build, so the host's Python never matters.
 * - **Once**: a marker records the requirements file's hash; a changed file reinstalls.
 * - **Its embedding model is fetched at install**, into the same directory, so recall later
 *   needs no network.
 * - An operator who ships Mnemosyne another way (a container image) sets
 *   `BOKY_MNEMOSYNE_BIN`; nothing is installed then.
 *
 * Until an install has finished, `mnemosyneCommand` answers null and recall says memory is
 * unavailable: nothing is ever installed on a recall path, only by `installMnemosyne`,
 * which the Hub's `main.ts` starts in the background.
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { harnessWhich } from "../../runtimes/scan.ts";
import type { RecallProvider } from "./types.ts";

const REQUIREMENTS = new URL("./mnemosyne.requirements.txt", import.meta.url);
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

/** The environment Mnemosyne runs in: its own data, home and model cache, nothing else. */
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
    // No telemetry from the libraries it loads.
    HF_HUB_DISABLE_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
  };
}

const requirementsHash = async () =>
  createHash("sha256")
    .update(await readFile(REQUIREMENTS))
    .digest("hex");

/** The ready server, or null: an operator's binary, or a finished bundled install. */
export async function mnemosyneCommand(options: {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  bin?: string;
}): Promise<{ path: string; env: Record<string, string> } | null> {
  const env = mnemosyneEnv(options.dataDir, options.env);
  if (options.bin) return { path: options.bin, env };
  const home = mnemosyneHome(options.dataDir);
  try {
    const marker = JSON.parse(await readFile(home.marker, "utf8")) as {
      requirements?: string;
    };
    if (marker.requirements !== (await requirementsHash())) return null;
  } catch {
    return null;
  }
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

/**
 * Installs the bundled Mnemosyne if it isn't already, then fetches its embedding model.
 * Idempotent and safe to call on every start.
 */
export interface InstallOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Where uv is; found on PATH, `~/.local/bin` or the system dirs when absent. */
  uv?: string;
  run?: typeof run;
}

/** Installs running in this process, by data dir: a second caller waits on the first. */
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
    // EPERM: it exists, it just isn't ours.
    return (e as { code?: string }).code === "EPERM";
  }
};

/**
 * Another process's install (a second Hub on the same data dir) is kept out by a lock file
 * holding the installer's pid; a lock whose process is gone is stale and taken over.
 */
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
    // Re-checked under the lock: the holder before us may have just finished.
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
  await rm(venv, { recursive: true, force: true });
  await rm(home.marker, { force: true });
  if (
    !(await exec(
      [uv, "venv", "--quiet", "--python", PYTHON, venv],
      uvEnv,
      10 * 60_000,
    ))
  )
    return { ok: false, reason: "could not create Mnemosyne's Python" };
  const requirements = join(home.dir, "requirements.txt");
  await writeFile(requirements, await readFile(REQUIREMENTS));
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
  )
    return { ok: false, reason: "could not install Mnemosyne" };
  // Fetch the embedding model now, so recall later works offline.
  const env = mnemosyneEnv(options.dataDir, options.env);
  await mkdir(env.MNEMOSYNE_DATA_DIR as string, {
    recursive: true,
    mode: 0o700,
  });
  // Not ready without its model: a failed fetch leaves no marker, so the next start retries.
  if (
    !(await exec(
      [home.bin, "recall", "warm up the embedding model", "1"],
      env,
      10 * 60_000,
    ))
  )
    return { ok: false, reason: "could not fetch Mnemosyne's embedding model" };
  await writeFile(
    home.marker,
    JSON.stringify({ requirements: await requirementsHash() }),
    { mode: 0o600 },
  );
  return { ok: true, installed: true };
}

/**
 * Carries what the earlier SQLite provider (M-05) remembered into Mnemosyne, once: the same
 * bank, content and time, so switching the default loses nothing. A marker keeps it from
 * running twice; a row that fails is logged by the caller and the rest still move.
 */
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
        /* No tags then. */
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

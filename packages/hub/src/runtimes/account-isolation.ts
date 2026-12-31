/**
 * Holds a member's harness account to its own files.
 *
 * Harnesses run as the Hub's OS user with their own permission prompts off, so without this a
 * member's bot could read every other user's sign-in, the vault key and the database. Every CLI
 * started with a member account's home is wrapped in bubblewrap with the Hub's data folder
 * hidden, and refused outright where bubblewrap doesn't work. The Hub owner's accounts are
 * started as before.
 */
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type ManagedRuntimeId,
  sandboxProtectedFolders,
} from "@bokybot/protocol";
import { RuntimeRefused } from "./types.ts";

export const ISOLATION_UNAVAILABLE =
  "This account needs a working process sandbox (bubblewrap) on the Hub, and it isn't available; ask the Hub owner to set it up";

export type IsolationProc = "proc" | "tmpfs";

export interface AccountIsolation {
  /** True when a command with this environment belongs to an account that must be isolated. */
  restricts(env: Readonly<Record<string, string | undefined>>): boolean;
  /** Whether isolated accounts can start on this Hub at all. */
  available(): boolean;
  /** The argv to start instead. Throws `RuntimeRefused` rather than ever running unisolated. */
  wrap(
    argv: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
    cwd?: string,
  ): string[];
}

export interface AccountIsolationOptions {
  dataDir: string;
  /** False only for an account known to be the Hub owner's. */
  restricted(runtimeId: ManagedRuntimeId, accountId: string): boolean;
  PATH?: string | undefined;
  /** Extra files or folders to hide, such as a vault key kept outside the data folder. */
  hide?: readonly string[];
  probe?: () => { path: string; proc: IsolationProc } | undefined;
}

const inside = (path: string, root: string): boolean => {
  const diff = relative(root, path);
  return (
    diff === "" ||
    (diff !== ".." && !diff.startsWith(`..${sep}`) && !isAbsolute(diff))
  );
};

const real = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

/**
 * Finds a bubblewrap that can start here. A read-only bind of the host's /proc is deliberately
 * not tried: it would leave the Hub's own environment readable.
 */
export function probeIsolation(
  PATH?: string,
): { path: string; proc: IsolationProc } | undefined {
  if (process.platform !== "linux") return undefined;
  const path = Bun.which("bwrap", PATH ? { PATH } : undefined);
  if (!path) return undefined;
  for (const proc of ["proc", "tmpfs"] as const) {
    try {
      const probe = Bun.spawnSync(
        [
          path,
          "--ro-bind",
          "/",
          "/",
          "--dev",
          "/dev",
          ...procArgs(proc),
          "--unshare-pid",
          "--",
          "true",
        ],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      );
      if (probe.exitCode === 0) return { path, proc };
    } catch {
      // Try the next /proc mode.
    }
  }
  return undefined;
}

const procArgs = (proc: IsolationProc): string[] =>
  proc === "proc" ? ["--proc", "/proc"] : ["--tmpfs", "/proc"];

export function createAccountIsolation(
  options: AccountIsolationOptions,
): AccountIsolation {
  const dataDir = resolve(options.dataDir);
  const probe = options.probe ?? (() => probeIsolation(options.PATH));
  let found: ReturnType<typeof probe>;

  /** The account root a home belongs to: `<dataDir>/runtimes/<id>/accounts/<account>`. */
  const accountOf = (home: string | undefined) => {
    if (!home) return undefined;
    const base = [dataDir, real(dataDir) ?? dataDir].find((d) =>
      inside(resolve(home), d),
    );
    if (!base) return undefined;
    const [runtimes, runtimeId, accounts, accountId] = relative(
      base,
      resolve(home),
    ).split(sep);
    if (runtimes !== "runtimes" || accounts !== "accounts") return undefined;
    if (!runtimeId || !accountId) return undefined;
    return {
      runtimeId: runtimeId as ManagedRuntimeId,
      accountId,
      root: join(base, runtimes, runtimeId, accounts, accountId),
    };
  };

  const restrictedAccount = (
    env: Readonly<Record<string, string | undefined>>,
  ) => {
    const account = accountOf(env.HOME);
    return account && options.restricted(account.runtimeId, account.accountId)
      ? account
      : undefined;
  };

  const hideArgs = (path: string): string[] => {
    const target = real(path);
    if (!target || target === "/") return [];
    return statSync(target).isDirectory()
      ? ["--tmpfs", target]
      : ["--ro-bind", "/dev/null", target];
  };

  /** The smallest folder a CLI needs to start: its package, or the folder it sits in. */
  const installArgs = (command: string, data: string): string[] => {
    const file = real(command);
    if (!file) throw new RuntimeRefused("This harness is not installed");
    if (!inside(file, data)) return [];
    const parts = relative(data, file).split(sep);
    // Managed copies live in `runtimes/<id>/<version>/…`; anything else stays hidden.
    const [runtimes, runtimeId, version] = parts;
    if (
      runtimes !== "runtimes" ||
      !runtimeId ||
      !version ||
      parts.length < 4 ||
      ["accounts", "home", "shell"].includes(version)
    )
      throw new RuntimeRefused("This harness is not installed");
    const install = join(data, runtimes, runtimeId, version);
    return ["--ro-bind", install, install];
  };

  const workArgs = (cwd: string | undefined, data: string): string[] => {
    if (!cwd) return [];
    const dir = real(cwd);
    if (!dir) throw new RuntimeRefused("This bot's folder is not available");
    if (!inside(dir, data)) {
      // A probe's empty scratch folder; anything else on the Hub stays read-only.
      const temp = real(tmpdir()) ?? tmpdir();
      return inside(dir, temp) && dir !== temp ? ["--bind", dir, dir] : [];
    }
    const [bots, botId] = relative(data, dir).split(sep);
    if (bots !== "bots" || !botId)
      throw new RuntimeRefused("This bot's folder is not available");
    // Rules and screenshots are the Hub's to write; only the workspace is the bot's.
    const bot = join(data, bots, botId);
    const workspace = join(bot, "workspace");
    const writable =
      existsSync(workspace) && lstatSync(workspace).isDirectory();
    return [
      "--ro-bind",
      bot,
      bot,
      ...(writable ? ["--bind", workspace, workspace] : []),
    ];
  };

  return {
    restricts: (env) => restrictedAccount(env) !== undefined,
    available() {
      found ??= probe();
      return found !== undefined;
    },
    wrap(argv, env, cwd) {
      const account = restrictedAccount(env);
      if (!account) return [...argv];
      const command = argv[0];
      if (!command) throw new RuntimeRefused("This harness is not installed");
      found ??= probe();
      if (!found) throw new RuntimeRefused(ISOLATION_UNAVAILABLE);

      const data = real(dataDir);
      const root = real(account.root);
      const expected =
        data &&
        join(
          data,
          "runtimes",
          account.runtimeId,
          "accounts",
          account.accountId,
        );
      if (!data || !root || root !== expected)
        throw new RuntimeRefused(
          "This account is not ready: account home unavailable",
        );
      const inAccount = cwd !== undefined && inside(real(cwd) ?? cwd, root);
      const temp = real(tmpdir());
      const resolv = real("/etc/resolv.conf");
      return [
        found.path,
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        ...procArgs(found.proc),
        "--unshare-pid",
        "--die-with-parent",
        "--tmpfs",
        "/tmp",
        ...(temp && temp !== "/tmp" && temp !== "/" ? ["--tmpfs", temp] : []),
        // Service sockets (Docker's among them) and mounted secrets live here.
        ...hideArgs("/run"),
        ...(resolv && inside(resolv, "/run")
          ? ["--ro-bind", resolv, resolv]
          : []),
        ...sandboxProtectedFolders({ home: homedir() })
          .filter((p) => !["/etc", "/sys", "/proc", "/dev"].includes(p))
          .flatMap(hideArgs),
        ...(options.hide ?? [])
          .filter((p) => !inside(resolve(p), "/run"))
          .flatMap(hideArgs),
        "--tmpfs",
        data,
        ...installArgs(command, data),
        "--bind",
        root,
        root,
        ...(inAccount ? [] : workArgs(cwd, data)),
        "--chdir",
        cwd ?? root,
        "--",
        ...argv,
      ];
    },
  };
}

/** The folder a member bot's Hub tool socket goes in: the only bot folder its sandbox can see. */
export const isolatedSocketParent = (dataDir: string, botId: string): string =>
  join(resolve(dataDir), "bots", botId);

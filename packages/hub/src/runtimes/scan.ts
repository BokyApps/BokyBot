/**
 * DF-47: which agent CLIs this Hub could think with (`docs/design/connect-a-brain.md`
 * § Scan). Read-only: a system copy is reported and never updated, and nothing here
 * reaches the network beyond what the CLI's own status check does.
 */
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { delimiter, dirname, join, sep } from "node:path";
import {
  type HarnessId,
  type HarnessView,
  type ManagedRuntimeId,
  type RuntimeAccountView,
  RuntimeVersion,
} from "@bokybot/protocol";
import { z } from "zod";
import { hubChildEnv } from "../child-env.ts";
import type { RuntimeAccount } from "../storage/runtime-accounts.ts";
import { accountDirs, checkedAccountHome } from "./account-home.ts";
import { antigravityEnv, antigravitySupported } from "./antigravity.ts";
import { antigravitySignedIn } from "./antigravity-paths.ts";
import { type ClaudeAuthMode, claudeSupported } from "./claude-code.ts";
import {
  type CodexAuthMode,
  type CodexSpawn,
  codexSignIn,
  codexSupported,
} from "./codex.ts";

const HARNESSES: readonly {
  id: HarnessId;
  bin: string;
  adapter: HarnessView["adapter"];
}[] = [
  { id: "claude-code", bin: "claude", adapter: "ready" },
  { id: "codex", bin: "codex", adapter: "ready" },
  { id: "grok", bin: "grok", adapter: "ready" },
  { id: "antigravity", bin: "agy", adapter: "ready" },
  // Parked adapters: OpenCode and Gemini (ACP) are DF-39.
  { id: "opencode", bin: "opencode", adapter: "ready" },
  { id: "gemini", bin: "gemini", adapter: "coming-soon" },
  // Pi speaks its own RPC, not ACP: no adapter path.
  { id: "pi", bin: "pi", adapter: "unsupported" },
  // OB-29: one headless run per turn; found on the machine, never installed.
  { id: "commandcode", bin: "commandcode", adapter: "ready" },
];
const MANAGED: ReadonlySet<string> = new Set([
  "claude-code",
  "codex",
  "grok",
  "antigravity",
  "opencode",
  "commandcode",
]);
const OUTPUT_LIMIT = 64 * 1024;
const AuthStatus = z.object({
  loggedIn: z.boolean(),
  email: z.string().nullish(),
});

export interface HarnessScanOptions {
  accounts?(id: ManagedRuntimeId): RuntimeAccount[];
  accountStatus?(
    id: ManagedRuntimeId,
    accountId: string,
    email: string | null,
  ): void;
  /** Whether background tasks on this account brain may spawn a swarm. */
  allowSwarm?(id: ManagedRuntimeId, accountId: string): boolean;
  dataDir: string;
  /** The Hub's environment: `PATH` and `HOME` for the lookup, the allow-list for the child. */
  env: Readonly<Record<string, string | undefined>>;
  /** DF-33: the verified managed copy, looked at before anything on the machine. */
  managed(
    id: ManagedRuntimeId,
    signal?: AbortSignal,
  ): Promise<{ path: string; version: string } | null>;
  /** The billing mode the Claude Code adapter would use (DF-35). */
  claudeAuth(): ClaudeAuthMode;
  /** The billing mode the Codex adapter would use (DF-36). Absent: Subscription. */
  codexAuth?(): CodexAuthMode;
  /** How Codex's app-server is started for its sign-in check; tests pass a fake. */
  codexSpawn?: CodexSpawn;
  /** Account emails never used (the work account): reported as `refused`. */
  denyAccounts?: readonly string[];
  /**
   * OB-26: an account whose login was moved into the pool has none left in its CLI home;
   * it is signed in as the pool says (its marker's email), not as the CLI would report.
   */
  pooled?(
    id: ManagedRuntimeId,
    accountId: string,
  ): Promise<{ email: string | null } | null>;
  /** Searched after `PATH` and `~/.local/bin`. Tests pass their own. */
  systemDirs?: readonly string[];
  timeoutMs?: number;
  /**
   * OB-58: how long a finished scan is reused. A picker opened twice in a row must not spawn
   * every harness CLI again; 30 s hides a change from anything but an explicit invalidate.
   */
  ttlMs?: number;
  /** M5: stale-while-revalidate window after ttlMs (default 5 minutes, clamped to >= ttlMs). */
  staleMs?: number;
  /** OB-58: the clock under the TTL, injectable so tests need no wall clock. */
  now?: () => number;
}

/** OB-58: the cached scan; `fresh` bypasses the cache, `invalidate` drops it. */
export interface HarnessScan {
  (options?: { fresh?: boolean }): Promise<HarnessView[]>;
  /** A sign-in, an account change or an install changed what a scan would report. */
  invalidate(): void;
}

/**
 * How a harness CLI is run: Claude Code and Codex see the Hub's own sign-in, never the
 * user's `~/.claude` or `~/.codex`.
 */
export function harnessEnv(
  dataDir: string,
  env: Readonly<Record<string, string | undefined>>,
  id: HarnessId,
  accountId = "default",
): Record<string, string> {
  const dirs = accountDirs(
    dataDir,
    id === "codex" ||
      id === "grok" ||
      id === "antigravity" ||
      id === "opencode" ||
      id === "commandcode"
      ? id
      : "claude-code",
    accountId,
  );
  if (id === "antigravity") return antigravityEnv(dirs.home, env);
  const codex = id === "codex" ? accountDirs(dataDir, id, accountId).home : "";
  return {
    ...hubChildEnv(env),
    ...(id === "claude-code"
      ? {
          HOME: dirs.shellHome,
          CLAUDE_CONFIG_DIR: dirs.home,
          DISABLE_AUTOUPDATER: "1",
        }
      : id === "codex"
        ? { HOME: codex, CODEX_HOME: codex }
        : // OB-11: Grok keeps its sign-in and sessions in `$HOME/.grok`, the account's own.
          id === "grok"
          ? { HOME: dirs.home, GROK_HOME: `${dirs.home}/.grok` }
          : // OB-12: OpenCode keeps config and sessions under `$HOME`, the account's own.
            // Its config folder is pinned to that home, whatever the Hub's env says (Sol).
            id === "opencode"
            ? { HOME: dirs.home, XDG_CONFIG_HOME: `${dirs.home}/.config` }
            : // OB-29: Command Code keeps its login and sessions in `$HOME/.commandcode`.
              id === "commandcode"
              ? { HOME: dirs.home, COMMANDCODE_SKIP_UPDATES: "1" }
              : {}),
  };
}

/**
 * OB-46: where a CLI's own installer puts it, under the user's home. OpenCode's install
 * script uses `~/.opencode/bin` and adds it to the shell's rc file, which a Hub run as a
 * service never reads, so an OpenCode installed the documented way was never found.
 */
const INSTALLER_DIRS: Readonly<Record<string, readonly string[]>> = {
  opencode: [join(".opencode", "bin")],
};

/**
 * PR-355: where a harness CLI is looked for: `PATH`, then `~/.local/bin`, then its own
 * installer's folder under the home (OB-46), then the system dirs. The one resolver the scan
 * and the runtime manager share, so a CLI chosen in setup is the CLI that runs.
 */
export function harnessWhich(
  bin: string,
  env: Readonly<Record<string, string | undefined>>,
  systemDirs: readonly string[] = ["/usr/local/bin"],
): string | null {
  const home = env.HOME;
  const searchPath = [
    ...(env.PATH?.split(delimiter) ?? []),
    ...(home ? [join(home, ".local", "bin")] : []),
    ...(home ? (INSTALLER_DIRS[bin] ?? []).map((d) => join(home, d)) : []),
    ...systemDirs,
  ]
    .filter(Boolean)
    .join(delimiter);
  const found = searchPath ? Bun.which(bin, { PATH: searchPath }) : null;
  return found && bin === "codex" ? codexNative(found) : found;
}

/** DF-62: the sandbox must read the native helper, not the npm JavaScript launcher. */
function codexNative(found: string): string {
  try {
    const launcher = realpathSync(found);
    if (
      !launcher.endsWith(
        `${sep}${join("node_modules", "@openai", "codex", "bin", "codex.js")}`,
      )
    )
      return found;
    const platform =
      process.platform === "android" ? "linux" : process.platform;
    const cpu =
      process.arch === "x64"
        ? "x86_64"
        : process.arch === "arm64"
          ? "aarch64"
          : null;
    if (!cpu) return found;
    // Match @openai/codex/bin/codex.js: Linux always uses musl, even on glibc hosts.
    const suffix = new Map([
      ["linux", "unknown-linux-musl"],
      ["darwin", "apple-darwin"],
      ["win32", "pc-windows-msvc"],
    ]).get(platform);
    if (!suffix) return found;
    const pkg = dirname(dirname(launcher));
    const name = `codex-${platform}-${process.arch}`;
    // Node's require.resolve checks the package's nested dependency before its sibling.
    for (const base of [
      join(pkg, "node_modules", "@openai", name),
      join(dirname(pkg), name),
    ]) {
      const binary = join(
        base,
        "vendor",
        `${cpu}-${suffix}`,
        "bin",
        process.platform === "win32" ? "codex.exe" : "codex",
      );
      try {
        if (!statSync(binary).isFile()) continue;
        accessSync(binary, constants.X_OK);
        return binary;
      } catch {
        // An incomplete install keeps the launcher and the existing fail-closed probe.
      }
    }
  } catch {
    // Broken or unreadable links keep the resolver's original result.
  }
  return found;
}

/**
 * Runs one bounded command. `null` when it could not start, timed out or wrote too much:
 * a hung CLI must not hold the scan, and its output never leaves this function unparsed.
 */
export async function run(
  argv: string[],
  env: Record<string, string>,
  timeoutMs: number,
  options?: { cwd?: string; signal?: AbortSignal },
): Promise<{ code: number; stdout: string } | null> {
  let child: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    child = Bun.spawn(argv, {
      env,
      detached: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      ...(options?.cwd ? { cwd: options.cwd } : {}),
    });
  } catch {
    return null;
  }
  let failed = false;
  const kill = () => {
    failed = true;
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch {
      /* Already gone. */
    }
  };
  const timer = setTimeout(kill, timeoutMs);
  const onAbort = () => kill();
  if (options?.signal?.aborted) onAbort();
  else options?.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    let stdout = "";
    const decoder = new TextDecoder();
    const reader = child.stdout.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      stdout += decoder.decode(value, { stream: true });
      if (stdout.length > OUTPUT_LIMIT) {
        kill();
        await reader.cancel();
        break;
      }
    }
    const code = await child.exited;
    return failed ? null : { code, stdout };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onAbort);
  }
}

export function harnessScanner(options: HarnessScanOptions) {
  const timeoutMs = options.timeoutMs ?? 5000;
  const denied = new Set(options.denyAccounts?.map((a) => a.toLowerCase()));
  const childEnv = (id: HarnessId, accountId = "default") =>
    harnessEnv(options.dataDir, options.env, id, accountId);

  async function version(id: HarnessId, path: string) {
    const out = await run([path, "--version"], childEnv(id), timeoutMs);
    const found = out?.code === 0 && /\d+\.\d+\.\d+/.exec(out.stdout)?.[0];
    return found ? RuntimeVersion.safeParse(found).data : undefined;
  }

  async function claudeSignIn(
    path: string,
    accountId: string,
  ): Promise<Pick<HarnessView, "signIn" | "account">> {
    const out = await run(
      [path, "auth", "status", "--json"],
      childEnv("claude-code", accountId),
      timeoutMs,
    );
    let status: z.infer<typeof AuthStatus> | undefined;
    try {
      status = out ? AuthStatus.parse(JSON.parse(out.stdout)) : undefined;
    } catch {
      status = undefined;
    }
    if (!status) return { signIn: "unknown" };
    if (!status.loggedIn) return { signIn: "signed-out" };
    const account = z.email().max(320).safeParse(status.email).data;
    return {
      signIn:
        account && denied.has(account.toLowerCase()) ? "refused" : "signed-in",
      ...(account ? { account } : {}),
    };
  }

  async function one(
    harness: (typeof HARNESSES)[number],
    accountId = "default",
  ): Promise<HarnessView> {
    const { id, adapter } = harness;
    const dirs = accountDirs(
      options.dataDir,
      id === "codex" ||
        id === "grok" ||
        id === "antigravity" ||
        id === "opencode" ||
        id === "commandcode"
        ? id
        : "claude-code",
      accountId,
    );
    if (accountId !== "default")
      await checkedAccountHome(options.dataDir, id, accountId);
    const auth =
      accountId !== "default"
        ? { mode: "subscription" as const }
        : id === "claude-code"
          ? options.claudeAuth()
          : id === "codex"
            ? (options.codexAuth?.() ?? { mode: "subscription" as const })
            : undefined;
    const mode = auth ? { mode: auth.mode } : {};
    const copy = MANAGED.has(id)
      ? // The scan's own bound, not the manager's 15 s: a hung copy must not outlast the RPC.
        await options.managed(
          id as ManagedRuntimeId,
          AbortSignal.timeout(timeoutMs),
        )
      : null;
    const systemDirsArg = options.systemDirs ? [options.systemDirs] : [];
    // OB-99 (Sol, #566): Antigravity is the verified managed copy or nothing; a PATH `agy`
    // can't be checked against the pin, so it is never offered for sign-in or chats.
    const path =
      copy?.path ??
      (id === "antigravity"
        ? null
        : harnessWhich(harness.bin, options.env, ...systemDirsArg));
    if (!path)
      return {
        id,
        found: "none",
        tooOld: false,
        signIn: "unknown",
        adapter,
        ...mode,
      };
    const v = copy ? copy.version : await version(id, path);
    const tooOld =
      !!v &&
      ((id === "claude-code" && !claudeSupported(v)) ||
        (id === "codex" && !codexSupported(v)) ||
        (id === "antigravity" && !antigravitySupported(v)));
    const view: HarnessView = {
      id,
      found: copy ? "managed" : "system",
      path,
      ...(v ? { version: v } : {}),
      tooOld,
      signIn: "unknown",
      adapter,
      ...mode,
    };
    // OB-69d: a pooled account's login is in the proxy, not in its CLI home, and Grok's
    // "signed in" line would otherwise be read from a CLI that has nothing to sign in with.
    // The marker's email is the account; the proxy's own status is on the credential.
    const pooled =
      MANAGED.has(id) && (id === "grok" || auth?.mode === "subscription")
        ? ((await options.pooled?.(id as ManagedRuntimeId, accountId)) ?? null)
        : null;
    if (pooled) {
      const email = pooled.email?.toLowerCase();
      const refused =
        !!email &&
        !!options.denyAccounts?.some((d) => d.toLowerCase() === email);
      return {
        ...view,
        signIn: refused ? "refused" : "signed-in",
        pooled: true,
        ...(pooled.email ? { account: pooled.email } : {}),
      };
    }
    // OB-12: OpenCode's free models need no account, so a found OpenCode is ready.
    if (id === "opencode") return { ...view, signIn: "signed-in" };
    // OB-99: agy has no status command, so "signed in" is its sign-in file being there —
    // checked with lstat, never opened (antigravity-paths.ts).
    if (id === "antigravity") {
      if (tooOld) return view;
      return {
        ...view,
        signIn: (await antigravitySignedIn(dirs.home))
          ? "signed-in"
          : "signed-out",
      };
    }
    // OB-29: `commandcode status` prints `✔ Authenticated as <name>`, or `✔ Authenticated` without a username for API keys.
    if (id === "commandcode") {
      await mkdir(dirs.home, { recursive: true, mode: 0o700 });
      const out = await run(
        [path, "status"],
        childEnv(id, accountId),
        timeoutMs,
      );
      return {
        ...view,
        signIn:
          out?.code === 0 &&
          !/Not authenticated|not logged in/i.test(out.stdout) &&
          /\bAuthenticated\b/.test(out.stdout)
            ? "signed-in"
            : out &&
                /Not authenticated|not logged in|Run .*login to authenticate/i.test(
                  out.stdout,
                )
              ? "signed-out"
              : "unknown",
      };
    }
    // OB-11: Grok says whether it is signed in on `grok models`'s first line; no account email.
    if (id === "grok") {
      await mkdir(dirs.home, { recursive: true, mode: 0o700 });
      const out = await run(
        [path, "models"],
        childEnv(id, accountId),
        timeoutMs,
      );
      const first = out?.code === 0 ? out.stdout.split("\n", 1)[0] : undefined;
      return {
        ...view,
        signIn: first?.startsWith("You are logged in")
          ? "signed-in"
          : first?.startsWith("You are not authenticated")
            ? "signed-out"
            : "unknown",
      };
    }
    // Only a usable adapter is asked about its sign-in, and only on a version it accepts.
    if (!auth || !v || tooOld) return view;
    if (auth.mode === "api-key")
      return { ...view, signIn: auth.apiKey ? "signed-in" : "signed-out" };
    if (id === "codex")
      return {
        ...view,
        ...(await codexSignIn(path, {
          dataDir: options.dataDir,
          accountId,
          env: options.env,
          auth,
          timeoutMs,
          ...(options.denyAccounts
            ? { denyAccounts: options.denyAccounts }
            : {}),
          ...(options.codexSpawn ? { spawn: options.codexSpawn } : {}),
        })),
      };
    await mkdir(dirs.home, { recursive: true, mode: 0o700 });
    await mkdir(dirs.shellHome, { recursive: true, mode: 0o700 });
    return { ...view, ...(await claudeSignIn(path, accountId)) };
  }

  const ttlMs = options.ttlMs ?? 30_000;
  const staleMs = Math.max(ttlMs, options.staleMs ?? 5 * 60_000);
  const now = options.now ?? Date.now;
  let cache: { at: number; rows: HarnessView[] } | undefined;
  let pending: Promise<HarnessView[]> | undefined;
  // Only the newest run may fill the cache: a run started before an invalidate() is stale.
  let seq = 0;

  const runAll = () =>
    Promise.all(
      HARNESSES.map(async (h) => {
        const first = await one(h);
        if (!options.accounts || !MANAGED.has(h.id)) return first;
        const id = h.id as ManagedRuntimeId;
        const accounts: RuntimeAccountView[] = await Promise.all(
          options.accounts(id).map(async (a) => {
            let status: HarnessView;
            try {
              status = a.id === "default" ? first : await one(h, a.id);
            } catch {
              const { account: _account, ...install } = first;
              status = { ...install, signIn: "unknown" };
            }
            const reason =
              status.found === "none"
                ? "Not installed"
                : status.tooOld
                  ? "Too old: update it in Settings"
                  : status.signIn === "refused"
                    ? "This account can't be used here"
                    : status.signIn !== "signed-in"
                      ? "Not signed in"
                      : undefined;
            const email = status.account ?? null;
            options.accountStatus?.(id, a.id, email);
            return {
              id: a.id,
              label: a.label || email || a.id,
              email,
              createdAt: a.createdAt,
              signIn: status.signIn,
              refused: status.signIn === "refused",
              ready: !reason,
              ...(status.pooled ? { pooled: true } : {}),
              ...(reason ? { reason } : {}),
              ...(options.allowSwarm?.(id, a.id) ? { allowSwarm: true } : {}),
            };
          }),
        );
        return { ...first, accounts };
      }),
    );

  const startRefresh = () => {
    const mine = ++seq;
    const task = runAll().then(
      (rows) => {
        if (mine === seq) {
          cache = { at: now(), rows };
          pending = undefined;
        }
        return rows;
      },
      (error: unknown) => {
        if (mine === seq) pending = undefined;
        throw error;
      },
    );
    pending = task;
    return task;
  };

  const scan = (async (scanOptions?: { fresh?: boolean }) => {
    if (!scanOptions?.fresh) {
      if (cache) {
        const age = now() - cache.at;
        if (age < ttlMs) return cache.rows;
        if (age < staleMs) {
          if (!pending) void startRefresh().catch(() => {});
          return cache.rows;
        }
      }
      // Single flight: two pickers opening at once share one scan, not two.
      if (pending) return pending;
    }
    return startRefresh();
  }) as HarnessScan;

  scan.invalidate = () => {
    seq++;
    cache = undefined;
    pending = undefined;
  };

  return { scan, invalidate: scan.invalidate };
}

/** DF-47: read-only harness discovery, version check, and sign-in status scanner (cached, OB-58). */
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
import type { AccountIsolation } from "./account-isolation.ts";
import { antigravityEnv, antigravitySupported } from "./antigravity.ts";
import { antigravitySignedIn } from "./antigravity-paths.ts";
import {
  CLAUDE_BWRAP_MISSING_REASON,
  type ClaudeAuthMode,
  claudeSupported,
  findClaudeBwrap,
} from "./claude-code.ts";
import {
  type CodexAuthMode,
  type CodexSpawn,
  codexSignIn,
  codexSpawn,
  codexSupported,
} from "./codex.ts";
import { commandcodeSupported } from "./commandcode.ts";
import { runBounded } from "./stdio-rpc.ts";
import { RuntimeRefused } from "./types.ts";

const HARNESSES: readonly {
  id: HarnessId;
  bin: string;
  adapter: HarnessView["adapter"];
}[] = [
  { id: "claude-code", bin: "claude", adapter: "ready" },
  { id: "codex", bin: "codex", adapter: "ready" },
  { id: "grok", bin: "grok", adapter: "ready" },
  { id: "antigravity", bin: "agy", adapter: "ready" },
  { id: "opencode", bin: "opencode", adapter: "ready" },
  { id: "gemini", bin: "gemini", adapter: "coming-soon" },
  { id: "pi", bin: "pi", adapter: "unsupported" },
  { id: "commandcode", bin: "commandcode", adapter: "ready" },
];
const MANAGED = new Set([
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
const INSTALLER_DIRS: Readonly<Record<string, readonly string[]>> = {
  opencode: [join(".opencode", "bin")],
};

export interface HarnessScanOptions {
  accounts?(id: ManagedRuntimeId): RuntimeAccount[];
  accountStatus?(
    id: ManagedRuntimeId,
    accountId: string,
    email: string | null,
  ): void;
  allowSwarm?(id: ManagedRuntimeId, accountId: string): boolean;
  subtaskGuardrails?(
    id: ManagedRuntimeId,
    accountId: string,
  ): { allowSubtaskModels: boolean; allowOtherBrains: boolean };
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  managed(
    id: ManagedRuntimeId,
    signal?: AbortSignal,
  ): Promise<{ path: string; version: string } | null>;
  claudeAuth(): ClaudeAuthMode;
  codexAuth?(): CodexAuthMode;
  codexSpawn?: CodexSpawn;
  bwrap?: () => Promise<string | undefined>;
  /** Holds a member's CLI to its own account while its sign-in is read. */
  isolation?: AccountIsolation;
  platform?: NodeJS.Platform;
  denyAccounts?: readonly string[];
  systemDirs?: readonly string[];
  timeoutMs?: number;
  ttlMs?: number;
  staleMs?: number;
  now?: () => number;
}

export interface HarnessScan {
  (options?: { fresh?: boolean }): Promise<HarnessView[]>;
  invalidate(): void;
}

export function harnessEnv(
  dataDir: string,
  env: Readonly<Record<string, string | undefined>>,
  id: HarnessId,
  accountId = "default",
): Record<string, string> {
  const dirs = accountDirs(
    dataDir,
    MANAGED.has(id) && id !== "claude-code" ? id : "claude-code",
    accountId,
  );
  if (id === "antigravity") return antigravityEnv(dirs.home, env);
  const extra: Record<string, string> =
    id === "claude-code"
      ? {
          HOME: dirs.shellHome,
          CLAUDE_CONFIG_DIR: dirs.home,
          DISABLE_AUTOUPDATER: "1",
        }
      : id === "codex"
        ? { HOME: dirs.home, CODEX_HOME: dirs.home }
        : id === "grok"
          ? { HOME: dirs.home, GROK_HOME: `${dirs.home}/.grok` }
          : id === "opencode"
            ? { HOME: dirs.home, XDG_CONFIG_HOME: `${dirs.home}/.config` }
            : id === "commandcode"
              ? { HOME: dirs.home, COMMANDCODE_SKIP_UPDATES: "1" }
              : {};
  return { ...hubChildEnv(env), ...extra };
}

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

/** DF-62: resolve the native Codex binary instead of its npm JS launcher. */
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
    const suffix = (
      {
        linux: "unknown-linux-musl",
        darwin: "apple-darwin",
        win32: "pc-windows-msvc",
      } as Record<string, string>
    )[platform];
    if (!cpu || !suffix) return found;
    const pkg = dirname(dirname(launcher));
    const name = `codex-${platform}-${process.arch}`;
    for (const base of [
      join(pkg, "node_modules", "@openai", name),
      join(dirname(pkg), name),
    ]) {
      const bin = join(
        base,
        "vendor",
        `${cpu}-${suffix}`,
        "bin",
        process.platform === "win32" ? "codex.exe" : "codex",
      );
      try {
        if (!statSync(bin).isFile()) continue;
        accessSync(bin, constants.X_OK);
        return bin;
      } catch {
        /* Try next candidate. */
      }
    }
  } catch {
    /* Fall back to original path. */
  }
  return found;
}

export const run = (
  argv: string[],
  env: Record<string, string>,
  timeoutMs: number,
  options?: { cwd?: string; signal?: AbortSignal },
): Promise<{ code: number; stdout: string } | null> =>
  runBounded(argv, env, timeoutMs, { ...options, maxBytes: OUTPUT_LIMIT });

export function harnessScanner(options: HarnessScanOptions) {
  const timeoutMs = options.timeoutMs ?? 5000;
  const denied = new Set(options.denyAccounts?.map((a) => a.toLowerCase()));
  const isLinux = (options.platform ?? process.platform) === "linux";
  const checkBwrap =
    options.bwrap ??
    (async () =>
      options.systemDirs
        ? (harnessWhich("bwrap", options.env, options.systemDirs) ?? undefined)
        : findClaudeBwrap(options.env));
  const childEnv = (id: HarnessId, accountId = "default") =>
    harnessEnv(options.dataDir, options.env, id, accountId);

  const runAs = (argv: string[], env: Record<string, string>) =>
    run(options.isolation?.wrap(argv, env) ?? argv, env, timeoutMs);

  async function version(id: HarnessId, path: string) {
    const out = await run([path, "--version"], childEnv(id), timeoutMs);
    const found = out?.code === 0 && /\d+\.\d+\.\d+/.exec(out.stdout)?.[0];
    return found ? RuntimeVersion.safeParse(found).data : undefined;
  }

  async function claudeSignIn(
    path: string,
    accountId: string,
  ): Promise<Pick<HarnessView, "signIn" | "account">> {
    const out = await runAs(
      [path, "auth", "status", "--json"],
      childEnv("claude-code", accountId),
    );
    let status: z.infer<typeof AuthStatus> | undefined;
    try {
      status = out ? AuthStatus.parse(JSON.parse(out.stdout)) : undefined;
    } catch {
      return { signIn: "unknown" };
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
      MANAGED.has(id) && id !== "claude-code" ? id : "claude-code",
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
      ? await options.managed(
          id as ManagedRuntimeId,
          AbortSignal.timeout(timeoutMs),
        )
      : null;
    // OB-99 (#566): Antigravity is the verified managed copy or nothing.
    const path =
      copy?.path ??
      (id === "antigravity"
        ? null
        : harnessWhich(
            harness.bin,
            options.env,
            ...(options.systemDirs ? [options.systemDirs] : []),
          ));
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
        (id === "antigravity" && !antigravitySupported(v)) ||
        (id === "commandcode" && !commandcodeSupported(v)));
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
    if (id === "opencode") return { ...view, signIn: "signed-in" };
    if (id === "antigravity")
      return tooOld
        ? view
        : {
            ...view,
            signIn: (await antigravitySignedIn(dirs.home))
              ? "signed-in"
              : "signed-out",
          };
    if (id === "commandcode") {
      if (tooOld) return view;
      await mkdir(dirs.home, { recursive: true, mode: 0o700 });
      const out = await runAs([path, "status"], childEnv(id, accountId));
      const signIn =
        out?.code === 0 &&
        !/Not authenticated|not logged in/i.test(out.stdout) &&
        /\bAuthenticated\b/.test(out.stdout)
          ? "signed-in"
          : out &&
              /Not authenticated|not logged in|Run .*login to authenticate/i.test(
                out.stdout,
              )
            ? "signed-out"
            : "unknown";
      return { ...view, signIn };
    }
    if (id === "grok") {
      await mkdir(dirs.home, { recursive: true, mode: 0o700 });
      const out = await runAs([path, "models"], childEnv(id, accountId));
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
          spawn: (argv, o) =>
            (options.codexSpawn ?? codexSpawn)(
              options.isolation?.wrap(argv, o.env, o.cwd) ?? argv,
              o,
            ),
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
  let seq = 0;

  const runAll = () =>
    Promise.all(
      HARNESSES.map(async (h) => {
        const first = await one(h);
        if (!options.accounts || !MANAGED.has(h.id)) return first;
        const id = h.id as ManagedRuntimeId;
        const bwrapMissing =
          id === "claude-code" &&
          isLinux &&
          first.found !== "none" &&
          !first.tooOld
            ? !(await checkBwrap())
            : false;
        const accounts: RuntimeAccountView[] = await Promise.all(
          options.accounts(id).map(async (a) => {
            let status: HarnessView;
            let refusal: string | undefined;
            try {
              status = a.id === "default" ? first : await one(h, a.id);
            } catch (e) {
              if (e instanceof RuntimeRefused) refusal = e.message;
              const { account: _account, ...install } = first;
              status = { ...install, signIn: "unknown" };
            }
            const reason =
              status.found === "none"
                ? "Not installed"
                : status.tooOld
                  ? id === "commandcode"
                    ? "Too old: update the Hub image or Command Code CLI"
                    : "Too old: update it in Settings"
                  : refusal !== undefined
                    ? refusal
                    : status.signIn === "refused"
                      ? "This account can't be used here"
                      : status.signIn !== "signed-in"
                        ? "Not signed in"
                        : bwrapMissing
                          ? CLAUDE_BWRAP_MISSING_REASON
                          : undefined;
            const email = status.account ?? null;
            options.accountStatus?.(id, a.id, email);
            const guardrails = options.subtaskGuardrails?.(id, a.id);
            return {
              id: a.id,
              label: a.label || email || a.id,
              email,
              createdAt: a.createdAt,
              signIn: status.signIn,
              refused: status.signIn === "refused",
              ready: !reason,
              ...(reason ? { reason } : {}),
              ...(options.allowSwarm?.(id, a.id) ? { allowSwarm: true } : {}),
              ...(guardrails?.allowSubtaskModels
                ? { allowSubtaskModels: true }
                : {}),
              ...(guardrails?.allowOtherBrains
                ? { allowOtherBrains: true }
                : {}),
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

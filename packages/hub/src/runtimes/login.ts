/** DF-48: PTY-relayed guided CLI sign-in. Raw CLI output is never logged (INV-07). */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import {
  ErrorCode,
  type HarnessView,
  type ManagedRuntimeId,
  RpcError,
  RuntimeLogin,
  type UserId,
} from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { accountDirs, checkedAccountHome } from "./account-home.ts";
import type { AccountIsolation } from "./account-isolation.ts";
import {
  type AntigravityAuthorizationUrl,
  antigravityEnv,
  antigravityLoginResponse,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
} from "./antigravity.ts";
import { clearAntigravityAuth } from "./antigravity-paths.ts";
import { harnessEnv, run } from "./scan.ts";
import { killProcessGroup } from "./stdio-rpc.ts";
import { RuntimeRefused } from "./types.ts";

interface LoginFlow {
  args: readonly string[];
  logout: readonly string[];
  hosts: readonly string[];
  deviceCode?: RegExp;
  paste?: RegExp;
}

const FLOWS: Partial<Record<ManagedRuntimeId, LoginFlow>> = {
  "claude-code": {
    args: ["auth", "login", "--claudeai"],
    logout: ["auth", "logout"],
    hosts: ["claude.ai", "claude.com", "anthropic.com"],
    paste: /paste\s*(the\s*)?code/i,
  },
  codex: {
    args: ["login", "--device-auth"],
    logout: ["logout"],
    hosts: ["openai.com", "chatgpt.com"],
    deviceCode: /one-time code[^\n]*\n\s*([A-Z0-9]{4,12}-[A-Z0-9]{4,12})\b/,
  },
  grok: {
    args: ["login", "--device-auth"],
    logout: ["logout"],
    hosts: ["x.ai", "grok.com"],
    deviceCode: /Confirm this code[^\n]*\n\s*([A-Z0-9]{4,12}-[A-Z0-9]{4,12})\b/,
  },
  antigravity: { args: ["acp"], logout: [], hosts: ["accounts.google.com"] },
  commandcode: {
    args: ["login"],
    logout: ["logout"],
    hosts: ["commandcode.ai"],
    paste: /paste.*api\s*key/i,
  },
};
const OUTPUT_LIMIT = 64 * 1024;
const URL_PATTERN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject controls before URL parsing can normalize them
  /https:\/\/[^\s\x00-\x1f\x7f-\x9f"'<>]+(?=(?:\x1b\[[0-9;]*m)*[ \r\n])/g;
const OSC8_URL =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: OSC 8 hyperlink target
  /\x1b\]8;[^;\x00-\x1f\x7f-\x9f]*;(https:\/\/[^\s\x00-\x1f\x7f-\x9f"'<>]+)(?:\x07|\x1b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escapes
const OSC = /\x1b\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)?/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escapes
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escapes
const ESC = /\x1b[@-_]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escapes
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f]/g;

function* urlCandidates(raw: string): Generator<string> {
  for (const m of raw.matchAll(OSC8_URL)) if (m[1]) yield m[1];
  for (const [m] of raw.replace(OSC, "\x00").matchAll(URL_PATTERN)) yield m;
}

/** Strips `mode=redirect` so remote browsers see the copyable CLI key fallback page. */
export function commandcodeAuthUrl(rawUrl: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  const host = parsed.hostname;
  if (host !== "commandcode.ai" && !host.endsWith(".commandcode.ai"))
    return undefined;
  if (parsed.pathname === "/studio/auth/cli")
    parsed.searchParams.delete("mode");
  return RuntimeLogin.shape.url.safeParse(parsed.toString()).data;
}

const CC_ERRORS: readonly (readonly [RegExp, string])[] = [
  [
    /invalid api key|that key was invalid/i,
    "That Command Code key was invalid. Authorize again and copy the key shown on the fallback page.",
  ],
  [
    /could not reach server/i,
    "Command Code could not reach its server. Try again shortly.",
  ],
  [
    /server error\. please try again/i,
    "Command Code reported a server error. Try again shortly.",
  ],
  [
    /failed to save api key/i,
    "Command Code could not save the key. Try again.",
  ],
];
const commandcodeError = (text: string) =>
  CC_ERRORS.find(([re]) => re.test(text))?.[1];
const plain = (raw: string) =>
  raw
    .replace(OSC, "")
    .replace(CSI, " ")
    .replace(ESC, "")
    .replace(/\r/g, "\n")
    .replace(CONTROL, "");

export interface RuntimeLoginOptions {
  accountExists?(id: ManagedRuntimeId, accountId: string): boolean;
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  scan(options?: { fresh?: boolean }): Promise<HarnessView[]>;
  invalidate?(): void;
  onSignedIn?(
    id: ManagedRuntimeId,
    accountId: string,
    email: string | null,
    userId: UserId,
  ): Promise<void>;
  publish(userId: UserId, login: RuntimeLogin): void;
  logger: Logger;
  timeoutMs?: number;
  parked?: readonly ManagedRuntimeId[];
  isolation?: AccountIsolation;
}

interface Running {
  userId: UserId;
  attemptId: string;
  id: ManagedRuntimeId;
  accountId: string;
  view: RuntimeLogin;
  antigravityAuth?: AntigravityAuthorizationUrl;
  child?: Bun.Subprocess;
  done?: boolean;
  observed?: boolean;
  submitted?: boolean;
  timers: Set<ReturnType<typeof setTimeout>>;
  preparePostSubmit?: (listen: boolean) => void;
  release?: () => void;
}

export function runtimeLogin(options: RuntimeLoginOptions) {
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const parked = new Set(options.parked ?? []);
  let current: Running | null = null;
  let preparing: Running | null = null;

  const validate = async (id: ManagedRuntimeId, accountId: string) => {
    accountDirs(options.dataDir, id, accountId);
    if (options.accountExists && !options.accountExists(id, accountId))
      throw new RpcError(ErrorCode.NotFound, "account not found");
    if (accountId === "default") return;
    await checkedAccountHome(options.dataDir, id, accountId).catch(() => {
      throw new RpcError(ErrorCode.NotFound, "account not found");
    });
  };
  /** A member's CLI starts isolated or not at all. */
  const isolated = (
    argv: string[],
    env: Record<string, string>,
    cwd?: string,
  ): string[] => {
    try {
      return options.isolation?.wrap(argv, env, cwd) ?? argv;
    } catch (e) {
      if (e instanceof RuntimeRefused)
        throw new RpcError(ErrorCode.Conflict, e.message);
      throw e;
    }
  };
  const publish = (r: Running, view: RuntimeLogin) => {
    r.view = { ...view, attemptId: r.attemptId };
    options.publish(r.userId, r.view);
  };
  const clearTimers = (r: Running) => {
    for (const t of r.timers) clearTimeout(t);
    r.timers.clear();
  };

  const logout = async (
    id: ManagedRuntimeId,
    path: string,
    accountId: string,
  ) => {
    const flow = FLOWS[id];
    if (!flow) return false;
    if (id === "antigravity") {
      await clearAntigravityAuth(
        accountDirs(options.dataDir, id, accountId).home,
      );
      return true;
    }
    const env = harnessEnv(options.dataDir, options.env, id, accountId);
    const out = await run(isolated([path, ...flow.logout], env), env, 10_000);
    if (out?.code === 0) return true;
    options.logger.warn("runtime sign-out failed", { runtimeId: id });
    return false;
  };

  const stop = (r: Running, state: "cancelled" | "timed-out" | "failed") => {
    if (r.done) return;
    r.done = true;
    const sawUrl = Boolean(r.view.url);
    clearTimers(r);
    if (r.child) killProcessGroup(r.child, true);
    r.release?.();
    publish(r, {
      runtimeId: r.id,
      ...(r.accountId !== "default" ? { accountId: r.accountId } : {}),
      state,
    });
    options.logger.info("runtime login ended", {
      runtimeId: r.id,
      state,
      sawUrl,
    });
    if (current === r) current = null;
    if (preparing === r) preparing = null;
  };

  const exited = async (r: Running, path: string, code: number) => {
    if (r.done) return;
    r.done = true;
    const sawUrl = Boolean(r.view.url);
    clearTimers(r);
    r.release?.();
    let view: RuntimeLogin = { runtimeId: r.id, state: "failed" };
    try {
      options.invalidate?.();
      const harness = (await options.scan()).find((h) => h.id === r.id);
      const a = harness?.accounts?.find((acc) => acc.id === r.accountId);
      const row = a
        ? { signIn: a.signIn, account: a.email }
        : r.accountId === "default"
          ? harness
          : undefined;
      const account = row?.account ? { account: row.account } : {};
      if (row?.signIn === "refused") {
        await logout(r.id, path, r.accountId);
        options.invalidate?.();
        view = { runtimeId: r.id, state: "refused", ...account };
      } else if (code === 0 && row && row.signIn !== "signed-out") {
        view = { runtimeId: r.id, state: "signed-in", ...account };
        await options
          .onSignedIn?.(r.id, r.accountId, row.account ?? null, r.userId)
          .catch((e: unknown) =>
            options.logger.warn("after-sign-in step failed", {
              runtimeId: r.id,
              error: e instanceof Error ? e.name : "unknown",
            }),
          );
      }
    } catch (e) {
      options.logger.warn("runtime login re-scan failed", {
        runtimeId: r.id,
        error: e,
      });
    }
    publish(r, {
      ...view,
      ...(r.accountId !== "default" ? { accountId: r.accountId } : {}),
    });
    options.logger.info("runtime login ended", {
      runtimeId: r.id,
      state: view.state,
      code,
      sawUrl,
    });
    if (current === r) current = null;
  };

  async function start(
    userId: UserId,
    id: ManagedRuntimeId,
    accountId = "default",
    startOptions: {
      replace?: boolean;
      createAccount?: () => Promise<void>;
    } = {},
  ): Promise<string> {
    if (!startOptions.createAccount) await validate(id, accountId);
    if (parked.has(id))
      throw new RpcError(ErrorCode.Conflict, "sign-in is not available yet");
    const flow = FLOWS[id];
    if (!flow)
      throw new RpcError(
        ErrorCode.Conflict,
        "this brain has no sign-in: its free models need no account",
      );
    if (
      preparing ||
      (current &&
        (current.done || !startOptions.replace || current.userId !== userId))
    )
      throw new RpcError(ErrorCode.Conflict, "a sign-in is already running");
    const prior = current;
    const attemptId = randomUUID();
    const r: Running = {
      userId,
      id,
      accountId,
      attemptId,
      timers: new Set(),
      view: {
        runtimeId: id,
        ...(accountId !== "default" ? { accountId } : {}),
        state: "starting",
        attemptId,
      },
    };
    preparing = r;
    let path: string;
    try {
      const row = (await options.scan({ fresh: true })).find(
        (h) => h.id === id,
      );
      if (r.done) return attemptId;
      if (!row?.path || row.found === "none" || row.tooOld)
        throw new RpcError(ErrorCode.Conflict, "runtime is not installed");
      path = row.path;
      if (startOptions.createAccount) {
        await startOptions.createAccount();
        await validate(id, accountId);
      }
      const dirs = accountDirs(options.dataDir, id, accountId);
      if (id === "claude-code" || id === "codex" || id === "commandcode")
        await mkdir(dirs.home, { recursive: true, mode: 0o700 });
      if (id === "claude-code")
        await mkdir(dirs.shellHome, { recursive: true, mode: 0o700 });
      if (id === "antigravity") await prepareAntigravityProfile(dirs.home);
    } catch (error) {
      if (r.done) return attemptId;
      if (r.observed) stop(r, "failed");
      throw error;
    } finally {
      if (preparing === r) preparing = null;
    }
    if (r.done) return attemptId;
    if (current && (current !== prior || current.done)) {
      if (r.observed) stop(r, "failed");
      throw new RpcError(ErrorCode.Conflict, "a sign-in is already running");
    }
    if (current) stop(current, "cancelled");
    current = r;
    publish(r, r.view);

    let raw = "";
    let postSubmitRaw = "";
    let listeningPostSubmit = false;
    r.preparePostSubmit = (listen) => {
      postSubmitRaw = "";
      listeningPostSubmit = listen;
    };
    const decoder = new TextDecoder();
    const data = (_t: Bun.Terminal, bytes: Uint8Array) => {
      const chunk = decoder.decode(bytes, { stream: true });
      raw = (raw + chunk).slice(-OUTPUT_LIMIT);
      if (listeningPostSubmit)
        postSubmitRaw = (postSubmitRaw + chunk).slice(-OUTPUT_LIMIT);
      const text = plain(raw);
      const next: RuntimeLogin = { ...r.view, state: "waiting" };
      if (!next.url)
        for (const match of urlCandidates(raw)) {
          if (id === "antigravity") {
            const parsed = parseAntigravityAuthorizationUrl(match);
            const url = parsed
              ? RuntimeLogin.shape.url.safeParse(parsed.authorizationUrl).data
              : undefined;
            if (parsed && url) {
              r.antigravityAuth = parsed;
              next.url = url;
              next.paste = true;
              break;
            }
            continue;
          }
          if (id === "commandcode") {
            const url = commandcodeAuthUrl(match);
            if (url) {
              next.url = url;
              next.paste = true;
              break;
            }
            continue;
          }
          const url = RuntimeLogin.shape.url.safeParse(match).data;
          const host = url ? new URL(url).hostname : "";
          if (flow.hosts.some((h) => host === h || host.endsWith(`.${h}`))) {
            next.url = url;
            break;
          }
        }
      const code = flow.deviceCode?.exec(text)?.[1];
      if (!next.deviceCode && code) next.deviceCode = code;
      if (flow.paste?.test(text)) next.paste = true;
      if (id === "commandcode" && listeningPostSubmit) {
        const err = commandcodeError(plain(postSubmitRaw));
        if (err) next.error = err;
      }
      if (
        !r.done &&
        (next.url || next.deviceCode || next.paste || next.error) &&
        JSON.stringify(next) !== JSON.stringify(r.view)
      )
        publish(r, next);
    };
    const dirs = accountDirs(options.dataDir, id, accountId);
    const spawnArgs =
      id === "antigravity"
        ? [
            "acp",
            "--gemini-dir",
            dirs.home,
            "--app-data-dir",
            "antigravity-acp",
            "--login",
          ]
        : [...flow.args];
    const spawnEnv =
      id === "antigravity"
        ? antigravityEnv(dirs.home, options.env, { login: true })
        : {
            ...harnessEnv(options.dataDir, options.env, id, accountId),
            ...(id === "commandcode" ? { BROWSER: "false" } : {}),
          };
    try {
      r.child = Bun.spawn(isolated([path, ...spawnArgs], spawnEnv), {
        env: spawnEnv,
        terminal: { cols: 2000, rows: 24, data },
      });
    } catch (e) {
      options.logger.warn("runtime login could not start", {
        runtimeId: id,
        error: e,
      });
      stop(r, "failed");
      if (e instanceof RpcError) throw e;
      return attemptId;
    }
    const child = r.child;
    const timer = setTimeout(() => stop(r, "timed-out"), timeoutMs);
    void child.exited.then(async (code) => {
      clearTimeout(timer);
      child.terminal?.close();
      await exited(r, path, code);
    });
    return attemptId;
  }

  /** `userId` is whose sign-in this is: nobody can answer or stop another user's. */
  function submit(
    id: ManagedRuntimeId,
    code: string,
    accountId: string,
    userId: UserId,
  ) {
    const r = current;
    if (
      !r?.child?.terminal ||
      r.id !== id ||
      r.accountId !== accountId ||
      r.userId !== userId ||
      r.done
    )
      throw new RpcError(ErrorCode.Conflict, "no sign-in is running");
    if (r.id === "commandcode") {
      const trimmed = code.trim();
      if (!/^[\x21-\x7e]{1,1024}$/.test(trimmed))
        throw new RpcError(
          ErrorCode.InvalidParams,
          "paste a valid Command Code key",
        );
      clearTimers(r);
      r.preparePostSubmit?.(false);
      if (r.view.error !== undefined) {
        const { error: _ignored, ...rest } = r.view;
        publish(r, rest);
      }
      r.release?.();
      r.release = options.logger.addSecret(trimmed);
      const retry = r.submitted === true;
      r.submitted = true;
      const schedule = (ms: number, fn: () => void) => {
        const timer = setTimeout(() => {
          r.timers.delete(timer);
          if (!r.done && r.child?.terminal) fn();
        }, ms);
        r.timers.add(timer);
      };
      const sendEnter = () => {
        r.preparePostSubmit?.(true);
        r.child?.terminal?.write("\r");
      };
      if (retry) {
        r.child.terminal.write("\x15");
        schedule(60, () => r.child?.terminal?.write(trimmed));
        schedule(180, sendEnter);
      } else {
        r.child.terminal.write(trimmed);
        schedule(120, sendEnter);
      }
      return;
    }
    let toWrite = code;
    if (r.id === "antigravity") {
      if (!r.antigravityAuth)
        throw new RpcError(ErrorCode.Conflict, "sign-in link is not ready yet");
      const validated = antigravityLoginResponse(r.antigravityAuth, code);
      if (!validated)
        throw new RpcError(
          ErrorCode.InvalidParams,
          "paste the authorization code or Antigravity callback URL from Google sign-in",
        );
      toWrite = validated;
    }
    r.release?.();
    r.release = options.logger.addSecret(toWrite);
    r.child.terminal.write(`${toWrite}\r`);
  }

  return {
    start,
    active(userId: UserId): RuntimeLogin | undefined {
      for (const r of [current, preparing])
        if (r && !r.done && r.userId === userId) {
          r.observed = true;
          return r.view;
        }
      return undefined;
    },
    hasActive: () => current !== null || preparing !== null,
    submit,
    cancel(id: ManagedRuntimeId, accountId: string, userId: UserId) {
      for (const r of [preparing, current])
        if (r?.id === id && r.accountId === accountId && r.userId === userId)
          stop(r, "cancelled");
    },
    async signOut(id: ManagedRuntimeId, accountId = "default") {
      await validate(id, accountId);
      if (parked.has(id))
        throw new RpcError(ErrorCode.Conflict, "sign-in is not available yet");
      const signingIn = [current, preparing].some(
        (r) => r?.id === id && r.accountId === accountId,
      );
      if (signingIn)
        throw new RpcError(ErrorCode.Conflict, "a sign-in is already running");
      const row = (await options.scan({ fresh: true })).find(
        (h) => h.id === id,
      );
      if (!row?.path || row.found === "none")
        throw new RpcError(ErrorCode.Conflict, "runtime is not installed");
      if (!(await logout(id, row.path, accountId)))
        throw new RpcError(ErrorCode.Internal, "sign-out failed");
      options.invalidate?.();
    },
    close() {
      if (preparing) stop(preparing, "cancelled");
      if (current) stop(current, "cancelled");
    },
  };
}
export type RuntimeLoginService = ReturnType<typeof runtimeLogin>;

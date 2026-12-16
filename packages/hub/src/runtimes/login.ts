/**
 * DF-48: the guided sign-in (`docs/design/connect-a-brain.md` § Guided sign-in). The Hub
 * runs the CLI's own login in a pseudo-terminal and relays only the sign-in URL, a device
 * code and the "paste the code" prompt. Raw CLI output is never logged (INV-07).
 * The Hub never asks for or stores a password: the CLI keeps its own credentials.
 */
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
import {
  type AntigravityAuthorizationUrl,
  antigravityEnv,
  antigravityLoginResponse,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
} from "./antigravity.ts";
import { clearAntigravityAuth } from "./antigravity-paths.ts";
import { harnessEnv, run } from "./scan.ts";

interface LoginFlow {
  args: readonly string[];
  logout: readonly string[];
  /** Where a relayed URL may point: any other link the CLI prints stays in the log. */
  hosts: readonly string[];
  deviceCode?: RegExp;
  paste?: RegExp;
}

/** OB-12: OpenCode has none: its free models need no account. */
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
    // 0.163/0.164 print "Enter this one-time code (expires in 15 minutes)", then the code
    // on its own line: only that code is relayed, never another token-like word.
    deviceCode: /one-time code[^\n]*\n\s*([A-Z0-9]{4,12}-[A-Z0-9]{4,12})\b/,
  },
  // OB-11: Grok CLI 1.0.70 prints the link, then "Confirm this code in your browser:" and
  // the code on its own line.
  grok: {
    args: ["login", "--device-auth"],
    logout: ["logout"],
    hosts: ["x.ai", "grok.com"],
    deviceCode: /Confirm this code[^\n]*\n\s*([A-Z0-9]{4,12}-[A-Z0-9]{4,12})\b/,
  },
  // Antigravity v1.5+: `agy acp --gemini-dir <home> --app-data-dir antigravity-acp --login`
  // prints a Google OAuth link and reads the pasted code or callback URL on stdin.
  antigravity: {
    args: ["acp"],
    logout: [],
    hosts: ["accounts.google.com"],
  },
  // Command Code CLI: `BROWSER=false commandcode login` prints `/studio/auth/cli?...&mode=redirect`
  // plus "Authorize in browser, or paste API key here". Stripping `mode=redirect` makes
  // commandcode.ai use fetch() -> loopback callback for local browsers and cleanly show
  // `/studio/auth/cli/fallback` with a 1-click copyable CLI key for remote browsers.
  commandcode: {
    args: ["login"],
    logout: ["logout"],
    hosts: ["commandcode.ai"],
    paste: /paste.*api\s*key/i,
  },
};
const OUTPUT_LIMIT = 64 * 1024;
// Only a URL followed by whitespace is complete: a chunk may end in the middle of one.
const URL_PATTERN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject controls before URL parsing can normalize them
  /https:\/\/[^\s\x00-\x1f\x7f-\x9f"'<>]+(?=(?:\x1b\[[0-9;]*m)*[ \r\n])/g;
/**
 * An OSC 8 hyperlink's target (Claude Code 2.1.348 wraps its sign-in link in one). Only a
 * terminated sequence matches, so its URL is complete even if the visible text is shortened
 * or wrapped; a target holding any control character or space never matches. Every
 * candidate still passes the URL schema and the flow's host allow-list.
 */
const OSC8_URL =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the escape sequence is the point
  /\x1b\]8;[^;\x00-\x1f\x7f-\x9f]*;(https:\/\/[^\s\x00-\x1f\x7f-\x9f"'<>]+)(?:\x07|\x1b\\)/g;

/** The URLs a CLI printed: OSC 8 hyperlink targets first, then the visible ones. */
function* urlCandidates(raw: string): Generator<string> {
  for (const m of raw.matchAll(OSC8_URL)) if (m[1]) yield m[1];
  // Keep a boundary where hidden text was removed. Stripping controls first could
  // join URL fragments or turn a partial target into a complete visible link.
  for (const [m] of raw.replace(OSC, "\x00").matchAll(URL_PATTERN)) yield m;
}

/**
 * Rewrites Command Code's `/studio/auth/cli` URL by dropping `mode=redirect` so remote
 * browsers fall back to the copyable key screen instead of navigating to dead 127.0.0.1.
 */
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
  if (parsed.pathname === "/studio/auth/cli") {
    parsed.searchParams.delete("mode");
  }
  return RuntimeLogin.shape.url.safeParse(parsed.toString()).data;
}

/** Fixed Hub-authored errors for rejected Command Code keys (never raw CLI output, INV-07). */
function commandcodeError(text: string): string | undefined {
  if (/invalid api key|that key was invalid/i.test(text))
    return "That Command Code key was invalid. Authorize again and copy the key shown on the fallback page.";
  if (/could not reach server/i.test(text))
    return "Command Code could not reach its server. Try again shortly.";
  if (/server error\. please try again/i.test(text))
    return "Command Code reported a server error. Try again shortly.";
  if (/failed to save api key/i.test(text))
    return "Command Code could not save the key. Try again.";
  return undefined;
}

// A partial or malformed OSC must not fall through to the visible URL matcher.
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
const OSC = /\x1b\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)?/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
const ESC = /\x1b[@-_]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f]/g;

/** Terminal output as plain text: escapes dropped, so the patterns see what a user would. */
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
  /** DF-47's scan: where the CLI is, and the sign-in it reports once the login exits. */
  scan(options?: { fresh?: boolean }): Promise<HarnessView[]>;
  /** OB-58: a finished sign-in or sign-out changes what the cached scan would report. */
  invalidate?(): void;
  /**
   * A login just succeeded (not refused), so capabilities can auto-wire. Errors are
   * logged, never thrown.
   */
  onSignedIn?(
    id: ManagedRuntimeId,
    accountId: string,
    email: string | null,
  ): Promise<void>;
  /** The `runtime.login` event to the owner who started it. */
  publish(userId: UserId, login: RuntimeLogin): void;
  logger: Logger;
  timeoutMs?: number;
  /** Flows whose adapter is not merged yet; none since DF-36. */
  parked?: readonly ManagedRuntimeId[];
}

interface Running {
  userId: UserId;
  /** This attempt's own id, on every view it publishes, so a client can tell attempts apart. */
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
  /** The sign-in holding the one slot: its CLI runs (or is about to be spawned). */
  let current: Running | null = null;
  /**
   * A start between its checks and its spawn (the scan, the account's folders). Only one at a
   * time, and it takes the slot from `current` only once the target is known to be ready, so
   * a replacement that can't start never cancels the sign-in it was meant to replace.
   */
  let preparing: Running | null = null;

  const validate = async (id: ManagedRuntimeId, accountId: string) => {
    accountDirs(options.dataDir, id, accountId);
    if (options.accountExists && !options.accountExists(id, accountId))
      throw new RpcError(ErrorCode.NotFound, "account not found");
    if (accountId !== "default")
      await checkedAccountHome(options.dataDir, id, accountId);
  };

  const publish = (r: Running, view: RuntimeLogin) => {
    r.view = { ...view, attemptId: r.attemptId };
    options.publish(r.userId, r.view);
  };

  const kill = (child: Bun.Subprocess | undefined) => {
    if (!child) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };

  /** Runs the CLI's own sign-out under the Hub's config dir; false if it failed. */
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
    const out = await run(
      [path, ...flow.logout],
      harnessEnv(options.dataDir, options.env, id, accountId),
      10_000,
    );
    if (out?.code === 0) return true;
    options.logger.warn("runtime sign-out failed", { runtimeId: id });
    return false;
  };

  const clearTimers = (r: Running) => {
    for (const t of r.timers) clearTimeout(t);
    r.timers.clear();
  };

  /** Ends a login the Hub stopped: no re-scan, the CLI never finished. */
  const stop = (r: Running, state: "cancelled" | "timed-out" | "failed") => {
    if (r.done) return;
    r.done = true;
    const sawUrl = Boolean(r.view.url);
    clearTimers(r);
    kill(r.child);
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

  /** The CLI exited by itself: what it signed in to is what DF-47's scan now reports. */
  const exited = async (r: Running, path: string, code: number) => {
    if (r.done) return;
    r.done = true;
    const sawUrl = Boolean(r.view.url);
    clearTimers(r);
    r.release?.();
    let view: RuntimeLogin = { runtimeId: r.id, state: "failed" };
    try {
      // OB-58: the CLI just wrote its login: the cached pre-login scan is stale.
      options.invalidate?.();
      const harness = (await options.scan()).find((h) => h.id === r.id);
      const a = harness?.accounts?.find((a) => a.id === r.accountId);
      const row = a
        ? { signIn: a.signIn, account: a.email }
        : r.accountId === "default"
          ? harness
          : undefined;
      const account = row?.account ? { account: row.account } : {};
      if (row?.signIn === "refused") {
        // acct2 deny: never leave a refused account signed in on the Hub.
        await logout(r.id, path, r.accountId);
        // OB-58: the logout changed the CLI's state again.
        options.invalidate?.();
        view = { runtimeId: r.id, state: "refused", ...account };
      } else if (code === 0 && row && row.signIn !== "signed-out") {
        view = { runtimeId: r.id, state: "signed-in", ...account };
        await options
          .onSignedIn?.(r.id, r.accountId, row.account ?? null)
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
      /** Account adds create their row and home only while holding the sign-in slot. */
      createAccount?: () => Promise<void>;
    } = {},
  ): Promise<string> {
    // OB-99: one Antigravity account per Hub, and no rotation: only the default slot.
    // Before `validate`, so the refusal says why rather than "no such account".
    if (id === "antigravity" && accountId !== "default")
      throw new RpcError(
        ErrorCode.Conflict,
        "Antigravity allows one account per Hub",
      );
    if (!startOptions.createAccount) await validate(id, accountId);
    if (parked.has(id))
      throw new RpcError(ErrorCode.Conflict, "sign-in is not available yet");
    const flow = FLOWS[id];
    if (!flow)
      throw new RpcError(
        ErrorCode.Conflict,
        "this brain has no sign-in: its free models need no account",
      );
    // Keep the slot through the final re-scan too, until the terminal event is published.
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
    // No await between checking and claiming the slot.
    preparing = r;
    let path: string;
    try {
      // OB-58: a CLI removed or installed since the last scan is what sign-in must see.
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
      // A scan may already have shown this preparation on another device.
      if (r.observed) stop(r, "failed");
      throw error;
    } finally {
      if (preparing === r) preparing = null;
    }
    // Cancellation releases the claim immediately. A later start may now own the slot.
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
    r.preparePostSubmit = (listen: boolean) => {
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
      r.child = Bun.spawn([path, ...spawnArgs], {
        env: spawnEnv,
        // Wide enough that the CLI never wraps the URL.
        terminal: { cols: 2000, rows: 24, data },
      });
    } catch (e) {
      options.logger.warn("runtime login could not start", {
        runtimeId: id,
        error: e,
      });
      stop(r, "failed");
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

  function submit(id: ManagedRuntimeId, code: string, accountId = "default") {
    const r = current;
    if (
      !r?.child?.terminal ||
      r.id !== id ||
      r.accountId !== accountId ||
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
      // The terminal echoes it back: keep it out of the log.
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
        // Ink's TextInput keeps prior text after an invalid key; Ctrl+U clears it first,
        // and sending key then CR in separate chunks stops Ink from dropping Enter.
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
    // The terminal echoes it back: keep it out of the log.
    r.release?.();
    r.release = options.logger.addSecret(toWrite);
    r.child.terminal.write(`${toWrite}\r`);
  }

  /**
   * The owner's sign-in still running (or, with none, one still preparing), so a reloaded
   * page or another device can show it.
   */
  function active(userId: UserId): RuntimeLogin | undefined {
    for (const r of [current, preparing])
      if (r && !r.done && r.userId === userId) {
        r.observed = true;
        return r.view;
      }
    return undefined;
  }

  /** Whether any sign-in holds or is about to take the one slot. */
  function hasActive(): boolean {
    return current !== null || preparing !== null;
  }

  function cancel(id: ManagedRuntimeId, accountId = "default") {
    for (const r of [preparing, current])
      if (r?.id === id && r.accountId === accountId) stop(r, "cancelled");
  }

  /** DF-50: the refused card's Sign out. Never while a sign-in of the same CLI runs. */
  async function signOut(id: ManagedRuntimeId, accountId = "default") {
    // OB-99: one Antigravity account per Hub, and no rotation: only the default slot.
    // Before `validate`, so the refusal says why rather than "no such account".
    if (id === "antigravity" && accountId !== "default")
      throw new RpcError(
        ErrorCode.Conflict,
        "Antigravity allows one account per Hub",
      );
    await validate(id, accountId);
    if (parked.has(id))
      throw new RpcError(ErrorCode.Conflict, "sign-in is not available yet");
    if (current?.id === id || preparing?.id === id)
      throw new RpcError(ErrorCode.Conflict, "a sign-in is already running");
    const row = (await options.scan({ fresh: true })).find((h) => h.id === id);
    if (!row?.path || row.found === "none")
      throw new RpcError(ErrorCode.Conflict, "runtime is not installed");
    if (!(await logout(id, row.path, accountId)))
      throw new RpcError(ErrorCode.Internal, "sign-out failed");
    // OB-58: signed out: the next scan must ask the CLI again.
    options.invalidate?.();
  }

  return {
    start,
    active,
    hasActive,
    submit,
    cancel,
    signOut,
    close: () => {
      if (preparing) stop(preparing, "cancelled");
      if (current) stop(current, "cancelled");
    },
  };
}

export type RuntimeLoginService = ReturnType<typeof runtimeLogin>;

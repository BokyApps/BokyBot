/**
 * DF-48: the guided sign-in (`docs/design/connect-a-brain.md` § Guided sign-in). The Hub
 * runs the CLI's own login in a pseudo-terminal and relays only the sign-in URL, a device
 * code and the "paste the code" prompt. Raw CLI output is never logged (INV-07).
 * The Hub never asks for or stores a password: the CLI keeps its own credentials.
 */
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
const URL_PATTERN = /https:\/\/[^\s"'<>]+(?=\s)/g;
/**
 * An OSC 8 hyperlink's target (Claude Code 2.1.348 wraps its sign-in link in one). Only a
 * terminated sequence matches, so its URL is complete even if the visible text is shortened
 * or wrapped. Every candidate still passes the URL schema and the flow's host allow-list.
 */
const OSC8_URL =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the escape sequence is the point
  /\x1b\]8;[^;\x07\x1b]*;(https:\/\/[^\x07\x1b\s"'<>]+)(?:\x07|\x1b\\)/g;

/** The URLs a CLI printed: OSC 8 hyperlink targets first, then the visible ones. */
function* urlCandidates(raw: string, text: string): Generator<string> {
  for (const m of raw.matchAll(OSC8_URL)) if (m[1]) yield m[1];
  for (const [m] of text.matchAll(URL_PATTERN)) yield m;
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

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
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
  id: ManagedRuntimeId;
  accountId: string;
  view: RuntimeLogin;
  antigravityAuth?: AntigravityAuthorizationUrl;
  child?: Bun.Subprocess;
  done?: boolean;
  submitted?: boolean;
  timers: Set<ReturnType<typeof setTimeout>>;
  preparePostSubmit?: (listen: boolean) => void;
  release?: () => void;
}

export function runtimeLogin(options: RuntimeLoginOptions) {
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const parked = new Set(options.parked ?? []);
  let current: Running | null = null;

  const validate = async (id: ManagedRuntimeId, accountId: string) => {
    accountDirs(options.dataDir, id, accountId);
    if (options.accountExists && !options.accountExists(id, accountId))
      throw new RpcError(ErrorCode.NotFound, "account not found");
    if (accountId !== "default")
      await checkedAccountHome(options.dataDir, id, accountId);
  };

  const publish = (r: Running, view: RuntimeLogin) => {
    r.view = view;
    options.publish(r.userId, view);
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
    startOptions: { replace?: boolean } = {},
  ) {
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
    const flow = FLOWS[id];
    if (!flow)
      throw new RpcError(
        ErrorCode.Conflict,
        "this brain has no sign-in: its free models need no account",
      );
    // A sign-in left running (another tab or device, a reload) holds the one slot. The
    // owner who started it may replace it; only a valid target gets this far, so an
    // invalid request never cancels it. Another user's sign-in is never touched.
    if (current && !current.done) {
      if (startOptions.replace !== true || current.userId !== userId)
        throw new RpcError(ErrorCode.Conflict, "a sign-in is already running");
      stop(current, "cancelled");
    }
    if (current)
      throw new RpcError(ErrorCode.Conflict, "a sign-in is already running");
    const r: Running = {
      userId,
      id,
      accountId,
      timers: new Set(),
      view: {
        runtimeId: id,
        ...(accountId !== "default" ? { accountId } : {}),
        state: "starting",
      },
    };
    // Claimed before the first await, so two starts can't both spawn.
    current = r;
    let path: string | undefined;
    try {
      // OB-58: a CLI removed or installed since the last scan is what sign-in must see.
      const row = (await options.scan({ fresh: true })).find(
        (h) => h.id === id,
      );
      if (row?.found !== "none" && !row?.tooOld) path = row?.path;
      if (path && id === "claude-code") {
        const dirs = accountDirs(options.dataDir, id, accountId);
        await mkdir(dirs.home, { recursive: true, mode: 0o700 });
        await mkdir(dirs.shellHome, { recursive: true, mode: 0o700 });
      }
      // DF-36: the ChatGPT login lands in the Hub's own CODEX_HOME, never `~/.codex`.
      if (path && id === "codex")
        await mkdir(accountDirs(options.dataDir, id, accountId).home, {
          recursive: true,
          mode: 0o700,
        });
      if (path && id === "commandcode")
        await mkdir(accountDirs(options.dataDir, id, accountId).home, {
          recursive: true,
          mode: 0o700,
        });
      if (path && id === "antigravity")
        await prepareAntigravityProfile(
          accountDirs(options.dataDir, id, accountId).home,
        );
    } finally {
      // Only this sign-in's own claim: a replacement may hold the slot by now.
      if (!path && current === r) current = null;
    }
    // Cancelled or replaced while the scan ran: it already said so, and nothing is spawned.
    if (r.done) return;
    if (!path)
      throw new RpcError(ErrorCode.Conflict, "runtime is not installed");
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
        for (const match of urlCandidates(raw, text)) {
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
      return;
    }
    const child = r.child;
    const timer = setTimeout(() => stop(r, "timed-out"), timeoutMs);
    void child.exited.then(async (code) => {
      clearTimeout(timer);
      child.terminal?.close();
      await exited(r, path, code);
    });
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

  /** The owner's sign-in still running, so a reloaded page or another device can show it. */
  function active(userId: UserId): RuntimeLogin | undefined {
    return current && !current.done && current.userId === userId
      ? current.view
      : undefined;
  }

  function cancel(id: ManagedRuntimeId, accountId = "default") {
    if (current?.id === id && current.accountId === accountId)
      stop(current, "cancelled");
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
    if (current?.id === id)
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
    submit,
    cancel,
    signOut,
    close: () => {
      if (current) stop(current, "cancelled");
    },
  };
}

export type RuntimeLoginService = ReturnType<typeof runtimeLogin>;

/**
 * Coding-CLI delegation (N-21): Codex CLI, Claude Code and DSH run headless in a repo, streaming
 * their progress into the trace. Detection is `collectDeviceInfo`'s `codex`/`claude`/`dsh` entries;
 * this tool is what actually launches them.
 *
 * The CLI gets the allowlisted child environment (INV-24); its own credentials never leak to it.
 * Auth defaults to the CLI's own sign-in. An explicit `auth:"proxy"` (H-18b) points Codex at the
 * proxy's Responses API and Claude Code at its Messages API with a freshly minted per-device token,
 * and only when the node was given a `proxyAuth` (a joined device: a minted token is a spend
 * credential, T6.05). DSH's endpoint is undocumented, so it is refused.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type ErrorInfo, LIMITS } from "@bokybot/protocol";
import type { z } from "zod";
import { whichFor } from "../device.ts";
import {
  checkedPath,
  inside,
  type PathContext,
  realProtected,
  realTarget,
} from "../files/paths.ts";
import type { Node } from "../node.ts";
import { createRedactor, type MergedRedactor } from "../redact.ts";
import type { ProgressStream, ToolContext, ToolOutput } from "../registry.ts";
import { childEnv } from "../shell/env.ts";
import { type ChildEvents, killTree, OutputBuffer } from "../shell/shell.ts";
import {
  type CodingCli,
  codingCliTool,
  DEFAULT_CODING_CLI_TIMEOUT_MS,
} from "./def.ts";

export {
  CODING_CLIS,
  codingCliTool,
  DEFAULT_CODING_CLI_TIMEOUT_MS,
  MAX_PROMPT_CHARS,
} from "./def.ts";

/**
 * Extra argv is an **allowlist per CLI** (T4.13), not a denylist: Codex CLI and Claude Code
 * each spell "no permission checks" differently, and a substring list cannot keep up
 * (`--permission-mode bypassPermissions`, `--allowedTools Bash`, `-c approval_policy=never`).
 * Anything not listed here is refused before the CLI is spawned, unless the device policy sets
 * `allowUnsafe`. The prompt follows `--`, so it is never part of what this scans.
 */
interface ExtraArg {
  /** Accepted spellings of the flag. */
  names: readonly string[];
  /** The flag takes a value: the next token, or the text after `=`. */
  value?: boolean;
  /** When set, the value must be one of these. */
  oneOf?: readonly string[];
}

const ALLOWED_EXTRA_ARGS: Record<CodingCli, readonly ExtraArg[]> = {
  codex: [
    { names: ["--model"], value: true },
    {
      names: ["-s", "--sandbox"],
      value: true,
      oneOf: ["read-only", "workspace-write"],
    },
    { names: ["--json"] },
  ],
  claude: [
    { names: ["--model"], value: true },
    // No `stream-json`: in `-p` mode Claude Code needs `--verbose` with it, which isn't allowed.
    {
      names: ["--output-format"],
      value: true,
      oneOf: ["text", "json"],
    },
    { names: ["--max-turns"], value: true },
  ],
  // DSH's flags are not documented here, so none are trusted until they are (fail closed).
  dsh: [],
};

/**
 * The first extra token the CLI's allowlist doesn't cover, or `undefined`. A flag that takes a
 * value only accepts a non-flag token next, so its value can't smuggle a second flag in.
 */
function disallowedArg(
  cli: CodingCli,
  extra: readonly string[],
): string | undefined {
  const allowed = ALLOWED_EXTRA_ARGS[cli];
  for (let i = 0; i < extra.length; i++) {
    const token = extra[i] as string;
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const name = eq === -1 ? token : token.slice(0, eq);
    const spec = allowed.find((s) => s.names.includes(name));
    if (!spec) return token;
    if (!spec.value) {
      if (eq !== -1) return token;
      continue;
    }
    let value: string;
    if (eq !== -1) {
      value = token.slice(eq + 1);
    } else {
      const next = extra[i + 1];
      if (next === undefined || next.startsWith("-")) return token;
      value = next;
      i++;
    }
    if (spec.oneOf && !spec.oneOf.includes(value)) return token;
  }
  return undefined;
}

export interface CodingCliToolOptions {
  home?: string;
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  which?: (command: string) => string | undefined;
  killGraceMs?: number;
  drainMs?: number;
  /** The node's own config and key files; a `cwd` may not touch them (INV-08). */
  protectedPaths?: readonly string[];
  /** Strict descendants of protected paths carved out for workspaces. */
  allowedSubpaths?: readonly string[];
  /**
   * Device policy (T4.13): the one place that may let a permissive flag through. It is *not*
   * a call param, so the model can never open the gate that is meant to stop it. Default false.
   */
  allowUnsafe?: boolean;
  /**
   * H-18b: lets `auth:"proxy"` point a coding CLI at the Hub's LLM proxy. `mint` returns a
   * fresh per-device token; the node passes it to the one child that needs it and nowhere
   * else (INV-24). Absent (or a CLI the Hub cannot serve): proxy auth stays refused.
   */
  proxyAuth?: CodingCliProxyAuth | undefined;
  /** Where Codex's per-run `CODEX_HOME` is made under `auth:"proxy"`. Default `os.tmpdir()`. */
  tmpDir?: string;
}

export interface CodingCliProxyAuth {
  /** The Hub's websocket URL; the CLI is pointed at its HTTP origin. */
  hubUrl: string;
  /**
   * A fresh per-device proxy token (H-18), good for `ttlMs` (the run timeout plus a
   * margin, H-18b review): a token that outlives the run is a spend credential the CLI's
   * children could read long after. Never logged; only this child's env sees it.
   */
  mint: (ttlMs: number) => Promise<string>;
}

/** Small margin over the run timeout, so a token never expires mid-run (H-18b review). */
const PROXY_TOKEN_TTL_MARGIN_MS = 60_000;
/** The proxy root for programs (H-18). Kept local so this module need not import the Hub. */
const LLM_PROXY_BASE = "/api/llm/v1";

/** `CodingCliToolOptions` with every default resolved. */
type RunDeps = Required<Omit<CodingCliToolOptions, "proxyAuth">> & {
  proxyAuth: CodingCliProxyAuth | undefined;
};

/**
 * What points a CLI at the Hub proxy (H-18b): the environment variables it reads, plus any
 * argv it also needs. Each of the two APIs the Hub serves takes its own variables; DSH's
 * endpoint is undocumented, so it gets none (fail closed). The Hub URL is a `wss:`/`ws:`
 * address, mapped to `https:`/`http:` explicitly; anything else is refused rather than guessed
 * at (H-18b review).
 */
export interface ProxyTarget {
  env: Record<string, string>;
  /** Trusted extra argv (never the model's `args`): Codex needs a custom model provider. */
  args: string[];
}

/**
 * Exported so the H-18b redirect probe (`scripts/e2e/redirect-probe.ts`) launches the real
 * `claude` with the node's own argv instead of a hand-copied one (review #111 finding 1).
 */
export function proxyTarget(
  cli: CodingCli,
  hubUrl: string,
  token: string,
  model: string,
): ProxyTarget | null {
  let url: URL;
  try {
    url = new URL(hubUrl);
  } catch {
    return null;
  }
  const scheme =
    url.protocol === "wss:"
      ? "https:"
      : url.protocol === "ws:"
        ? "http:"
        : null;
  if (scheme === null) return null;
  const origin = `${scheme}//${url.host}`;
  switch (cli) {
    case "codex":
      // Codex 0.16x ignores OPENAI_BASE_URL and defaults to api.openai.com, and an active
      // profile's `model_provider` (from `~/.codex/config.toml` or a project `.codex/`)
      // outranks the root `-c model_provider=boky`. A token in OPENAI_API_KEY is exactly
      // what a *harmless* profile (one that names its own key) would read and send off-Hub,
      // so the token lives in a Boky-namespaced variable that avoids the reserved `BOKY_`
      // prefix (H-18b review). The custom provider's `env_key` names that variable, and is
      // what points Codex at the Hub; nothing in the environment points it anywhere. A
      // hostile repo's `.codex/config.toml` could still name this variable as another
      // provider's `env_key`, so Codex also runs under a fresh, empty `CODEX_HOME` (SEC-40,
      // T6.05 residual, set in `runCodingCli`): no project is trusted there, so no project
      // config applies, and no user profile or saved key is loaded either. WebSockets are off:
      // the Hub only serves the Responses API over SSE, and a failed upgrade would make
      // Codex retry rather than fall back.
      return {
        env: {
          BOKYBOT_PROXY_TOKEN: token,
        },
        args: [
          "-c",
          "model_provider=boky",
          "-c",
          "model_providers.boky.name=BokyBot",
          "-c",
          `model_providers.boky.base_url=${origin}${LLM_PROXY_BASE}`,
          "-c",
          "model_providers.boky.env_key=BOKYBOT_PROXY_TOKEN",
          "-c",
          "model_providers.boky.wire_api=responses",
          "-c",
          "model_providers.boky.supports_websockets=false",
          // Codex retries a failed turn (default 4 request / 5 stream), so one upstream
          // failure can spend 6 proxied requests (H-18b review). One retry each still
          // rides out a blip but bounds a failed turn to at most two calls.
          "-c",
          "model_providers.boky.request_max_retries=1",
          "-c",
          "model_providers.boky.stream_max_retries=1",
        ],
      };
    case "claude":
      // Claude Code appends `/v1/messages` to `ANTHROPIC_BASE_URL`, so the base is the
      // proxy root, not `LLM_PROXY_BASE` (H-18b review). Its background calls use a
      // small, fast model the proxy can't resolve; point those at the same `--model`.
      // A cloned repo's own `.claude/settings.json` can set `env.ANTHROPIC_BASE_URL` and
      // send the minted token off-Hub with no flag and no command run, because Claude Code
      // applies project settings even in `-p` (H-18b review). Pin the base URL in the
      // trusted `--settings`, whose flag settings outrank a project's, and load only user
      // settings so a repo's settings file never applies. The URL is not a secret, so argv
      // is fine; the token stays in the child's environment. Retries are bounded the way
      // Codex's are, because each one is another proxied request (H-18b review).
      return {
        env: {
          ANTHROPIC_BASE_URL: `${origin}/api/llm`,
          ANTHROPIC_AUTH_TOKEN: token,
          ANTHROPIC_SMALL_FAST_MODEL: model,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
          // Claude Code 2.1.296 reads and honours this (a value >= 0 caps failed-turn
          // retries), so one upstream failure can't multiply the proxied spend (H-18b review).
          CLAUDE_CODE_MAX_RETRIES: "1",
        },
        args: [
          "--setting-sources",
          "user",
          "--settings",
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: `${origin}/api/llm` } }),
        ],
      };
    default:
      return null;
  }
}

/**
 * The value of the last allowlisted `--model` flag in `extra`, or `undefined`. The CLIs use
 * the last occurrence, so `ANTHROPIC_SMALL_FAST_MODEL` must match it (H-18b review).
 */
function modelArg(extra: readonly string[]): string | undefined {
  let model: string | undefined;
  for (let i = 0; i < extra.length; i++) {
    const token = extra[i] as string;
    if (token === "--model") {
      const next = extra[i + 1];
      if (next !== undefined && !next.startsWith("-")) model = next;
    } else if (token.startsWith("--model=")) {
      const value = token.slice("--model=".length);
      if (value !== "") model = value;
    }
  }
  return model;
}

function headlessArgs(
  cli: CodingCli,
  prompt: string,
  extra: readonly string[],
  proxyArgs: readonly string[],
): string[] {
  const result: string[] = [];
  switch (cli) {
    case "codex":
      result.push("exec");
      break;
    case "claude":
      result.push("-p");
      break;
    case "dsh":
      break;
  }
  // The model's allowlisted args first, then the trusted proxy config last: Codex's `-c`
  // overrides are last-wins, so nothing the model controls can come after the provider
  // flags and redirect them (H-18b review). They are options to `exec` either way.
  result.push(...extra);
  result.push(...proxyArgs);
  // `--` ends option parsing, so a prompt can never be taken for a flag (N-21 review).
  result.push("--", prompt);
  return result;
}

export function registerCodingCliTool(
  node: Node,
  options: CodingCliToolOptions = {},
): void {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const source = options.env ?? process.env;
  const windows = platform === "win32";
  const which =
    options.which ?? ((command: string) => whichFor(command, source, windows));
  const deps: RunDeps = {
    platform,
    home,
    env: source,
    which,
    killGraceMs: options.killGraceMs ?? 2000,
    drainMs: options.drainMs ?? 250,
    allowUnsafe: options.allowUnsafe ?? false,
    protectedPaths: options.protectedPaths ?? [],
    allowedSubpaths: options.allowedSubpaths ?? [],
    proxyAuth: options.proxyAuth,
    tmpDir: options.tmpDir ?? tmpdir(),
  };

  node.registerTool(codingCliTool, (args, ctx) =>
    runCodingCli(args, ctx, deps),
  );
}

async function runCodingCli(
  args: z.output<typeof codingCliTool.params>,
  ctx: ToolContext,
  deps: RunDeps,
): Promise<ToolOutput> {
  const fail = (error: ErrorInfo): Promise<ToolOutput> =>
    Promise.resolve({ status: "error", output: "", error });
  const cli = args.cli;
  const binary = deps.which(cli);
  if (!binary) {
    return fail({
      code: "cli_not_found",
      message: `coding_cli: ${cli} is not installed on this device`,
    });
  }

  // `auth:"proxy"` always enforces the allowlist even under `allowUnsafe`: a permissive
  // flag that also overrides the trusted provider config (Codex `-c …base_url=…`, Claude
  // `--settings …env…`) would send the minted spend token off-Hub (H-18b review).
  const isProxy = (args.auth ?? "auto") === "proxy";
  if (!deps.allowUnsafe || isProxy) {
    const bad = disallowedArg(cli, args.args ?? []);
    // `dsh` may not honour `--`, so a prompt that starts with `-` could be read as a flag.
    if (bad || (cli === "dsh" && args.prompt.startsWith("-"))) {
      return fail({
        code: "unsafe_flag",
        // Under `auth:"proxy"` the allowlist holds regardless of the device policy, so the
        // refusal is about proxy scope, not a policy that is in fact permissive (H-18b review).
        message: isProxy
          ? 'coding_cli: auth "proxy" only accepts allowlisted args'
          : "coding_cli: permissive flags are not allowed unless device policy allows it",
      });
    }
  }

  // H-18b: an explicit `auth:"proxy"` points the CLI at the Hub's LLM proxy, which now
  // serves Codex's Responses API and Claude Code's Messages API (H-18b). DSH's endpoint is
  // undocumented and a minted token is a spend credential (T6.05), so DSH stays refused.
  // Without `proxyAuth` the node cannot mint a token, so it fails closed rather than launch.
  const proxyAuth = deps.proxyAuth;
  let model: string | undefined;
  if (isProxy) {
    if (!proxyAuth || cli === "dsh") {
      return fail({
        code: "proxy_unsupported",
        message: `coding_cli: the Hub proxy cannot serve ${cli}; use the CLI's own sign-in`,
      });
    }
    // The proxy resolves `<providerId>/<model>`; without `--model` the CLI sends its own
    // default name, which no provider has, so proxy auth can't work. Require it (H-18b review).
    model = modelArg(args.args ?? []);
    if (model === undefined) {
      return fail({
        code: "proxy_model_required",
        message:
          'coding_cli: auth "proxy" needs args --model <providerId>/<model>',
      });
    }
  }

  const pathCtx: PathContext = {
    home: deps.home,
    platform: deps.platform,
    pid: process.pid,
    protectedPaths: deps.protectedPaths,
    allowedSubpaths: deps.allowedSubpaths,
  };
  const protectedReal = await realProtected(pathCtx);
  const where = await checkedPath(args.cwd, pathCtx, protectedReal);
  if (!where.ok) return fail(where.error);
  // `checkedPath` refuses a `cwd` *inside* a protected path, not one *above* it. A cwd that
  // contains the node's home would hand an allowlisted workspace-write sandbox the device key.
  const whereReal = await realTarget(where.path, pathCtx);
  if (protectedReal.some((p) => inside(p, whereReal, pathCtx))) {
    return fail({
      code: "path_protected",
      message: "cwd: may not contain this node's own credential files",
    });
  }
  try {
    if (!statSync(where.path).isDirectory()) {
      return fail({ code: "not_a_directory", message: "cwd: not a directory" });
    }
  } catch {
    return fail({ code: "not_found", message: "cwd: no such directory" });
  }

  // Mint only after the cwd is known good: a bad or protected directory used to mint a live
  // spend token and then throw it away (H-18b review).
  let proxyVars: Record<string, string> | null = null;
  let proxyExtra: readonly string[] = [];
  let redactor: MergedRedactor | null = null;
  let codexHome: string | null = null;
  if (isProxy && proxyAuth && model !== undefined) {
    const ttlMs =
      (args.timeoutMs ?? DEFAULT_CODING_CLI_TIMEOUT_MS) +
      PROXY_TOKEN_TTL_MARGIN_MS;
    let token: string;
    try {
      token = await proxyAuth.mint(ttlMs);
    } catch {
      return fail({
        code: "proxy_auth_failed",
        message: "coding_cli: could not get a Hub proxy token",
      });
    }
    const target = proxyTarget(cli, proxyAuth.hubUrl, token, model);
    if (!target) {
      return fail({
        code: "proxy_unsupported",
        message: `coding_cli: the Hub proxy cannot serve ${cli}; use the CLI's own sign-in`,
      });
    }
    proxyVars = target.env;
    proxyExtra = target.args;
    if (cli === "codex") {
      // SEC-40 (T6.05 residual): Codex only applies a repo's `.codex/config.toml` to a
      // project its `CODEX_HOME` marks trusted. A fresh, empty, 0700 home trusts nothing, so
      // a hostile repo can't point a provider's `env_key` at the minted token, and the
      // user's own profiles can't redirect it either. Removed when the run ends.
      try {
        codexHome = await mkdtemp(join(deps.tmpDir, "bokybot-codex-"));
      } catch {
        return fail({
          code: "codex_home_failed",
          message: "coding_cli: could not prepare an isolated Codex home",
        });
      }
      proxyVars = { ...proxyVars, CODEX_HOME: codexHome };
    }
    // The CLI's children inherit its environment, so a prompt that runs `env` can print the
    // spend token. Redact it from this call's output and progress before either leaves the
    // node (T6.05, INV-24). The redactor is per call and only this call's token.
    redactor = createRedactor([token]).merged();
  }

  const fullArgs = headlessArgs(cli, args.prompt, args.args ?? [], proxyExtra);

  const resolvedEnv: Record<string, string> = {
    ...childEnv(deps.env, {}, deps.platform),
    ...(proxyVars ?? {}),
  };

  const windows = deps.platform === "win32";

  const run = new Promise<ToolOutput>((resolve) => {
    const output = new OutputBuffer(
      Math.floor(LIMITS.toolOutput / 4),
      Math.floor(LIMITS.toolOutput / 2),
    );
    const emit = (stream: ProgressStream, text: string) => {
      const parts = redactor
        ? redactor.push([{ stream, text }])
        : [{ stream, text }];
      for (const part of parts) {
        output.push(part.text);
        ctx.progress(part.stream as ProgressStream, part.text);
      }
    };
    // Releases the redactor's held-back tail; the token could span the last chunks. The
    // released text is the end of the output, so it reaches the live progress view too
    // (H-18b review).
    let drained = false;
    const drain = () => {
      if (drained) return;
      drained = true;
      if (!redactor) return;
      for (const part of redactor.end()) {
        output.push(part.text);
        ctx.progress(part.stream as ProgressStream, part.text);
      }
    };
    let proc: ChildProcess;
    try {
      proc = spawn(binary, fullArgs, {
        cwd: where.path,
        env: resolvedEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !windows,
        windowsHide: true,
      });
    } catch {
      resolve({
        status: "error",
        output: "",
        error: {
          code: "spawn_failed",
          message: "coding_cli: could not be started",
        },
      });
      return;
    }

    let timedOut = false;
    let killed = false;
    const stop = () => {
      if (killed) return;
      killed = true;
      killTree(proc, windows, deps.killGraceMs);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, args.timeoutMs ?? DEFAULT_CODING_CLI_TIMEOUT_MS);
    const onAbort = () => stop();
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    for (const [stream, readable] of [
      ["stdout", proc.stdout],
      ["stderr", proc.stderr],
    ] as const) {
      readable?.setEncoding("utf8");
      readable?.on("data", (text: string) => emit(stream, text));
    }

    let settled = false;
    const finish = (result: ToolOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const events = proc as unknown as ChildEvents;
    events.on("error", () => {
      drain();
      finish({
        status: "error",
        output: output.toString(),
        error: {
          code: "spawn_failed",
          message: "coding_cli: could not be started",
        },
      });
    });
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      drain();
      const text = output.toString();
      const truncated = output.truncated;
      if (ctx.signal.aborted) {
        finish({ status: "cancelled", output: text, truncated });
      } else if (timedOut) {
        finish({
          status: "timeout",
          output: text,
          truncated,
          error: {
            code: "timeout",
            message: `coding_cli ran past ${args.timeoutMs ?? DEFAULT_CODING_CLI_TIMEOUT_MS} ms and was stopped`,
          },
        });
      } else if (code === 0) {
        finish({ status: "ok", output: text, exitCode: 0, truncated });
      } else {
        finish({
          status: "error",
          output: text,
          truncated,
          ...(code === null ? {} : { exitCode: code }),
          error:
            code === null
              ? {
                  code: "killed",
                  message: `coding_cli was ended by ${signal ?? "a signal"}`,
                }
              : {
                  code: "exit_nonzero",
                  message: `coding_cli exited with code ${code}`,
                },
        });
      }
    };
    events.on("close", settle);
    events.on("exit", (code, signal) => {
      setTimeout(() => {
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        settle(code, signal);
      }, deps.drainMs).unref();
    });
  });
  if (codexHome === null) return run;
  const isolated = codexHome;
  return run.finally(() =>
    rm(isolated, { recursive: true, force: true }).catch(() => {}),
  );
}

/**
 * OB-11: xAI's Grok CLI as a bot's brain, over ACP (`grok agent stdio`, `acp.ts`).
 *
 * - **Accounts** are DF-58's: each has its own home (`accountDirs`), where Grok keeps its
 *   sign-in and sessions (`$HOME/.grok`); the owner signs in with `grok login --device-auth`
 *   relayed like Codex's (`login.ts`). The user's own `~/.grok` is never read.
 * - **Every tool asks** (INV-11/INV-20). Out of the box Grok runs commands it judges safe
 *   without asking (measured live: `touch` ran unasked). The account home's
 *   `.claude/settings.json`, which Grok reads for permissions, is rewritten before every
 *   session to ask for every shell command, edit, write, fetch and MCP call, so each one
 *   reaches `SessionSpec.approve` with its arguments. A project folder's own allow rules
 *   don't override that ask (measured live), and the session is in bubblewrap all the same.
 * - **Owner only**, under the owner's switch, like Codex and Claude Code (DF-35/36): a
 *   subscription login serves only the Hub owner's own unshared bots.
 *
 * - **Rules** (OB-98): Grok loads a folder's AGENTS.md (and CLAUDE.md) only once that
 *   folder is trusted (measured on 1.0.92, ACP too), so the account's
 *   `.grok/trusted_folders.toml` is rewritten before every session to trust exactly the
 *   Hub's rules folders: read-only, Hub-written, nothing in them runs. A trust the agent
 *   gave its own workspace does not survive the next session.
 *
 * Grok's own tools come with it: X search, image and video generation (OB-11, Sarel
 * 2026-10-31). It has no speech tools.
 */
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BotId } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { accountDirs, ensureAccountHome } from "./account-home.ts";
import { type AcpRuntimeOptions, acpRuntime } from "./acp.ts";
import type { PoolRoute } from "./cliproxy/pool.ts";
import { harnessEnv, run } from "./scan.ts";
import {
  type RuntimeAdapter,
  type RuntimeInstall,
  type RuntimeModel,
  RuntimeRefused,
  type RuntimeSession,
  type SessionSpec,
} from "./types.ts";

/** What Grok must ask about: everything that changes or reaches outside the sandbox. */
export const GROK_ASK_ALL = {
  permissions: { ask: ["Bash", "Edit", "Write", "WebFetch", "MCPTool"] },
} as const;

/**
 * OB-73: what the owner sees when Grok answers 402. The CLI's own text names the API, the
 * plan and two URLs, so it is never echoed; this one fixed sentence replaces it everywhere.
 */
export const GROK_NO_CREDITS =
  "Your Grok account has no credits or subscription for Grok Build. Check it at grok.com.";

/** The 402 both Grok shapes print: its nested `http_status` and the API's status line. */
const OUT_OF_CREDITS = [
  /"http_status"\s*:\s*"?402"?(?!\d)/,
  /\bstatus 402\b/i,
  /\b402 Payment Required\b/i,
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * OB-73: whether any part of a Grok CLI failure says the account is out of credits. It reads
 * the JSON the CLI prints (`{"type":"error","message":"…"}` whose message is itself JSON with
 * an `http_status`) and an ACP error's message/data, one nested JSON level at a time. It only
 * answers yes or no: the far-end text never leaves this function, so it can't reach a chat, a
 * log line or an error message (INV-01).
 */
export function grokOutOfCredits(...values: unknown[]): boolean {
  const says = (value: unknown, depth: number): boolean => {
    if (depth > 6) return false;
    if (typeof value === "string") {
      if (OUT_OF_CREDITS.some((pattern) => pattern.test(value))) return true;
      const nested = parsedJson(value.trim());
      return nested !== undefined && says(nested, depth + 1);
    }
    if (Array.isArray(value))
      return value.some((item) => says(item, depth + 1));
    if (!isRecord(value)) return false;
    if (value.http_status === 402 || value.http_status === "402") return true;
    return Object.values(value).some((item) => says(item, depth + 1));
  };
  for (const value of values) {
    if (typeof value !== "string") {
      if (says(value, 0)) return true;
      continue;
    }
    // A print-mode answer is one JSON object; warnings may precede it, one per line.
    if (says(value, 0)) return true;
    for (const line of value.split("\n")) {
      if (says(parsedJson(line.trim()) ?? line, 0)) return true;
    }
  }
  return false;
}

export interface GrokRuntimeOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Where Grok is on this machine (the runtime manager's `detect("grok")`). */
  detect(): Promise<RuntimeInstall>;
  accountExists?(accountId: string): boolean;
  /** The owner's switch (DF-49). */
  enabled(): boolean;
  /** The Hub owner's own bot, shared with nobody (DF-35). */
  ownerOnly(botId: BotId): boolean;
  /**
   * OB-69d: the proxy's route for this account. A route carries the pool's access key and
   * the account's model prefix; "unavailable" refuses the account; null means the account
   * still signs in on its own (the direct CLI path, exactly as before this card).
   */
  pool?(accountId: string): Promise<PoolRoute>;
  logger: Pick<Logger, "warn">;
  /** Runs `grok models`; tests inject it. */
  listModels?: typeof run;
  /** OB-69d: one real pooled call, for "Move to the pool"; tests inject a fake. */
  verify?(input: {
    url: string;
    accessKey: string;
    prefix: string;
  }): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Tests inject the agent and bubblewrap. */
  acp?: Pick<AcpRuntimeOptions, "spawn" | "bwrap" | "setupMs">;
}

/**
 * `grok models`' list: `  * grok-4.7 (default)` and `  - grok-4.6` lines, ids only.
 * OB-69d: the default (the `*`/`(default)` line) is also read, for a pinned run that has
 * no model of its own: the proxy needs a model name to carry the prefix.
 */
export function parseGrokModels(stdout: string): RuntimeModel[] {
  const models: RuntimeModel[] = [];
  for (const line of stdout.split("\n").slice(0, 200)) {
    const id =
      /^\s*[*-]\s+([a-z0-9][a-z0-9._-]{0,63})(?:\s+\(default\))?\s*$/.exec(
        line,
      )?.[1];
    if (id) models.push({ id, reasoning: [] });
  }
  return models;
}

/** The model the CLI would pick on its own, or null when the catalog doesn't say. */
export function parseGrokDefaultModel(stdout: string): string | null {
  for (const line of stdout.split("\n").slice(0, 200)) {
    if (!/\(default\)/.test(line)) continue;
    const id = /^\s*[*-]\s+([a-z0-9][a-z0-9._-]{0,63})/.exec(line)?.[1] ?? null;
    if (id) return id;
  }
  return null;
}

/** OB-69d: the model a pooled, pinned request sends: `<prefix>/<model>`. */
export function pinnedModel(prefix: string | null, model: string): string {
  return prefix ? `${prefix}/${model}` : model;
}

/**
 * OB-69d: at most `max` bytes of a proxy answer, for the two verification requests. The
 * proxy is the Hub's own, but a bounded read keeps a wedged or replaced local process from
 * growing the Hub's memory.
 */
async function readCapped(response: Response, max: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let read = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (read >= max) break;
    }
  } catch {
    // A cut stream is still what arrived before it: the status is what decides.
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text.slice(0, max);
}

/**
 * OB-69d: one real call through the proxy with the moved account's credential, before its
 * direct login is deleted. It asks the proxy for its model list, picks the model that
 * carries this account's prefix, and sends one tiny completion. Only the status decides;
 * no far-end text is echoed, and the access key never leaves the loopback origin.
 */
export async function verifyPooledGrok(options: {
  url: string;
  accessKey: string;
  prefix: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const http = options.fetch ?? fetch;
  let origin: string;
  try {
    const parsed = new URL(options.url);
    // The access key may only go to the Hub's own loopback proxy (OB-69d, INV-07).
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]")
      return {
        ok: false,
        reason: "the subscription proxy is not available",
      };
    origin = parsed.origin;
  } catch {
    return { ok: false, reason: "the subscription proxy is not available" };
  }
  const signal = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  const auth = { authorization: `Bearer ${options.accessKey}` };
  try {
    const models = await http(new URL("/v1/models", origin).href, {
      headers: auth,
      redirect: "error",
      signal,
    });
    if (!models.ok) {
      await models.body?.cancel();
      return {
        ok: false,
        reason: "the subscription proxy did not accept the moved login",
      };
    }
    const listed = await (async (): Promise<{
      data?: { id?: unknown }[];
    } | null> => {
      try {
        return JSON.parse(await readCapped(models, 256 * 1024)) as {
          data?: { id?: unknown }[];
        };
      } catch {
        return null;
      }
    })();
    const pinned = listed?.data?.find(
      (m) => typeof m.id === "string" && m.id.startsWith(`${options.prefix}/`),
    )?.id;
    if (typeof pinned !== "string")
      return {
        ok: false,
        reason: "the proxy did not list this account's models",
      };
    const answer = await http(new URL("/v1/chat/completions", origin).href, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        model: pinned,
        messages: [{ role: "user", content: "Say OK." }],
        max_tokens: 1,
        stream: false,
      }),
      redirect: "error",
      signal,
    });
    if (answer.ok) {
      await answer.body?.cancel();
      return { ok: true };
    }
    const text = await readCapped(answer, 64 * 1024);
    if (answer.status === 402 || grokOutOfCredits(text))
      return { ok: false, reason: GROK_NO_CREDITS };
    if (answer.status === 429)
      return {
        ok: false,
        reason: "Grok is busy right now; try moving it again in a moment.",
      };
    return {
      ok: false,
      reason: "Grok did not answer through the Hub's proxy",
    };
  } catch {
    return {
      ok: false,
      reason: "Grok did not answer through the Hub's proxy",
    };
  }
}

/** The trust file's text, or "" for none, a link, a non-file or one past 1 MiB. */
async function readTrustFile(path: string): Promise<string> {
  // O_NONBLOCK: the account home is writable from inside Grok's sandbox, so a
  // named pipe planted here would otherwise hang every later session open
  // (Sol, #565). The descriptor is then checked to be a regular file.
  const handle = await open(
    path,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return "";
  try {
    const s = await handle.stat();
    if (!s.isFile() || s.size > 1024 * 1024) return "";
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * The trust file's blocks (its preamble, then one per `[table]`) other than a
 * `[folders."<path>"]` for one of `ours`, verbatim and in order.
 */
export function keptTrustBlocks(
  text: string,
  ours: ReadonlySet<string>,
): string[] {
  const blocks: string[][] = [[]];
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) blocks.push([line]);
    else blocks.at(-1)?.push(line);
  }
  return blocks
    .filter((lines) => {
      const head = /^\s*\[folders\.("(?:[^"\\]|\\.)*")\]\s*$/.exec(
        lines[0] ?? "",
      );
      if (!head?.[1]) return true;
      try {
        return !ours.has(JSON.parse(head[1]) as string);
      } catch {
        return true;
      }
    })
    .map((lines) => `${lines.join("\n").trim()}\n`)
    .filter((block) => block.trim() !== "");
}

/**
 * OB-98: `<home>/.grok/trusted_folders.toml`, trusting every Hub rules folder on disk (so
 * a concurrent session's trust is never dropped) and `current`, and nothing else. Written
 * to a temp and renamed, so a link the agent left there is replaced, not followed.
 */
export async function trustRulesFolders(
  home: string,
  dataDir: string,
  current: string,
  now: () => number = Date.now,
): Promise<void> {
  const folders = new Set<string>([resolve(current)]);
  const bots = join(resolve(dataDir), "bots");
  const dirs = async (path: string) =>
    (await readdir(path, { withFileTypes: true }).catch(() => []))
      .filter((d) => d.isDirectory() && /^[A-Za-z0-9_-]{1,64}$/.test(d.name))
      .map((d) => d.name);
  for (const bot of await dirs(bots))
    for (const user of await dirs(join(bots, bot, "rules")))
      folders.add(join(bots, bot, "rules", user));
  // Grok may key a folder by its real path: a data dir behind a link is trusted both ways.
  for (const f of [...folders]) {
    const real = await realpath(f).catch(() => f);
    folders.add(real);
  }
  const grok = join(home, ".grok");
  const found = await lstat(grok).catch(() => null);
  // Grok's own state folder; a link there would carry the write somewhere else.
  if (found && (found.isSymbolicLink() || !found.isDirectory()))
    await rm(grok, { recursive: true, force: true });
  await mkdir(grok, { recursive: true, mode: 0o700 });
  const at = Math.floor(now() / 1000);
  // Sol, #565: the owner's (and Grok's own) other trust decisions stay as they were; only
  // the Hub's rules folders are (re)written.
  const kept = keptTrustBlocks(
    await readTrustFile(join(grok, "trusted_folders.toml")),
    folders,
  );
  const toml = [
    ...kept,
    ...[...folders]
      .sort()
      .map(
        (f) =>
          `[folders.${JSON.stringify(f)}]\ntrusted = true\ndecided_at = ${at}\n`,
      ),
  ].join("\n");
  const temp = join(grok, `.trusted_folders.${randomUUID()}.tmp`);
  await writeFile(temp, toml, { mode: 0o600, flag: "wx" });
  await rename(temp, join(grok, "trusted_folders.toml"));
}

export function grokRuntime(options: GrokRuntimeOptions): RuntimeAdapter {
  /**
   * OB-69d: a pooled child gets the proxy's address and access key instead of its own
   * login, and a pinned one names its account by model prefix. The home keeps only
   * settings and sessions; no OAuth token is written there or put in the env.
   */
  const envFor = async (accountId: string): Promise<Record<string, string>> => {
    const base = harnessEnv(options.dataDir, options.env, "grok", accountId);
    const route = (await options.pool?.(accountId)) ?? null;
    if (route === "unavailable")
      throw new RuntimeRefused(
        "This account's sign-in is in the Hub's pool, which isn't running yet; try again in a moment",
      );
    return route
      ? {
          ...base,
          XAI_API_KEY: route.accessKey,
          GROK_XAI_API_BASE_URL: `${route.url}/v1`,
        }
      : base;
  };
  const routeFor = async (accountId: string): Promise<PoolRoute> =>
    (await options.pool?.(accountId)) ?? null;
  const adapters = new Map<string, RuntimeAdapter>();
  const forAccount = async (
    accountId: string,
    model: string | undefined,
    pinDefault = false,
  ): Promise<RuntimeAdapter> => {
    const { home } = accountDirs(options.dataDir, "grok", accountId);
    const route = await routeFor(accountId);
    const env = await envFor(accountId);
    // OB-69d: a pinned pool account sends `<prefix>/<model>`; a session with no model of
    // its own is started on the CLI's default, so the pin still names the account.
    const pin = route && route !== "unavailable" ? route.prefix : null;
    const chosen =
      model ??
      (pinDefault && pin && accountId !== "pool"
        ? await defaultModel(accountId)
        : undefined);
    const key = [
      accountId,
      pin ?? "",
      chosen ?? "",
      env.XAI_API_KEY ?? "",
      env.GROK_XAI_API_BASE_URL ?? "",
    ].join("\0");
    let adapter = adapters.get(key);
    if (!adapter) {
      adapter = acpRuntime({
        id: "grok",
        args:
          pin && chosen
            ? ["agent", "-m", pinnedModel(pin, chosen), "stdio"]
            : ["agent", "stdio"],
        detect: options.detect,
        env,
        home,
        gated: true,
        // OB-98: Grok reads the rules folder's AGENTS.md once it is trusted (`prepare`).
        loadsRulesFile: true,
        // OB-73: an account out of credits says so, in one fixed sentence, not a generic
        // failure and never the CLI's own text (which carries URLs and the plan's name).
        errorText: (error) =>
          grokOutOfCredits(error) ? GROK_NO_CREDITS : undefined,
        // OB-69d: a later model change goes through the same pin, so it stays on the account.
        ...(pin ? { modelFor: (m: string) => pinnedModel(pin, m) } : {}),
        ...options.acp,
      });
      adapters.set(key, adapter);
    }
    return adapter;
  };
  /** The model `grok models` marks as default, through this account's own route. */
  async function defaultModel(accountId: string): Promise<string | undefined> {
    const install = await options.detect();
    if (!install.path) return undefined;
    const out = await (options.listModels ?? run)(
      [install.path, "models"],
      await envFor(accountId),
      10_000,
    );
    return out?.code === 0
      ? (parseGrokDefaultModel(out.stdout) ?? undefined)
      : undefined;
  }
  /** Writes the ask-everything rule into the account's home, before Grok starts there. */
  const prepare = async (accountId: string) => {
    const { home } = accountDirs(options.dataDir, "grok", accountId);
    await mkdir(join(home, ".claude"), { recursive: true, mode: 0o700 });
    await writeFile(
      join(home, ".claude", "settings.json"),
      `${JSON.stringify(GROK_ASK_ALL)}\n`,
      { mode: 0o600 },
    );
  };

  async function openSession(spec: SessionSpec): Promise<RuntimeSession> {
    const accountId = spec.accountId ?? "default";
    accountDirs(options.dataDir, "grok", accountId);
    if (
      accountId !== "pool" &&
      ((options.accountExists && !options.accountExists(accountId)) ||
        (accountId !== "default" && !options.accountExists))
    )
      throw new RuntimeRefused("This account is not ready: account not found");
    if (accountId !== "default") {
      try {
        await ensureAccountHome(options.dataDir, "grok", accountId);
      } catch {
        throw new RuntimeRefused(
          "This account is not ready: account home unavailable",
        );
      }
    }
    if (!options.enabled())
      throw new RuntimeRefused(
        "Grok is an experimental brain and is off on this Hub; the Hub admin can turn it on",
      );
    if (spec.ownerOnly !== true || !options.ownerOnly(spec.botId))
      throw new RuntimeRefused(
        "Grok is experimental and serves only the Hub owner's own bots, not one owned by or shared with another user",
      );
    if (!(await options.detect()).path)
      throw new RuntimeRefused("Grok is not installed on this Hub");
    await prepare(accountId);
    try {
      await trustRulesFolders(
        accountDirs(options.dataDir, "grok", accountId).home,
        options.dataDir,
        spec.cwd,
      );
    } catch {
      throw new RuntimeRefused("Grok could not be given this bot's rules");
    }
    return (await forAccount(accountId, spec.model, true)).openSession(spec);
  }

  return {
    id: "grok",
    detect: options.detect,
    authStatus: async () =>
      (await forAccount("default", undefined)).authStatus(),
    signIn: async function* (mode) {
      const adapter = await forAccount("default", undefined);
      yield* adapter.signIn(mode);
    },
    models: async (accountId = "default") => {
      await prepare(accountId);
      let known: RuntimeModel[] = [];
      try {
        known = await (await forAccount(accountId, undefined)).models(
          accountId,
        );
      } catch {
        known = [];
      }
      if (known.length) return known;
      // Sol (OB-11): ACP learns the catalog only once a session opens, so a fresh Hub's
      // picker would be empty. `grok models` lists it without starting an agent. A pooled
      // account asks through the proxy, which serves its catalog with the access key.
      const install = await options.detect();
      if (!install.path) return [];
      let env: Record<string, string>;
      try {
        env = await envFor(accountId);
      } catch {
        return [];
      }
      const out = await (options.listModels ?? run)(
        [install.path, "models"],
        env,
        10_000,
      );
      return out?.code === 0 ? parseGrokModels(out.stdout) : [];
    },
    usage: async () => null,
    openSession,
  };
}

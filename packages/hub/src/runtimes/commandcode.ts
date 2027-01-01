/**
 * OB-29: Command Code headless CLI brain (`commandcode -p --output-format json`).
 * Preserves auth.json and session transcripts; maps exit codes to fixed Hub-authored errors (INV-07).
 */
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  type BotId,
  type Risk,
  sanitizeUpstreamModelId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { Logger } from "../log.ts";
import { NO_AUDIO_INPUT } from "../providers/audio.ts";
import { accountDirs } from "./account-home.ts";
import { harnessEnv, run } from "./scan.ts";
import {
  asRecord,
  asString,
  formatHandoff,
  guardHarnessSession,
  readJsonlFrames,
  semverAtLeast,
} from "./stdio-rpc.ts";
import {
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeInstall,
  type RuntimeModel,
  RuntimeRefused,
  type RuntimeSession,
  type RuntimeUsage,
  type SessionSpec,
  type TurnInput,
} from "./types.ts";
import { ratioPercent } from "./usage-store.ts";

const MAX_LINE = 1024 * 1024;
const MAX_TOOL_OUTPUT = 16 * 1024;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_CATALOG_FILES = 16;
const REASONING_LEVEL = /^[a-z][a-z0-9_-]{0,31}$/;
const API = "https://api.commandcode.ai";
const MIN_VERSION = [1, 96, 0] as const;
export const COMMANDCODE_MIN_VERSION = MIN_VERSION.join(".");

export const commandcodeSupported = (version: string | null | undefined) =>
  semverAtLeast(version, MIN_VERSION);

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI OSC sequences from CLI output
const ANSI_OSC = /\x1b\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)?/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI CSI sequences from CLI output
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping 2-byte ANSI ESC sequences from CLI output
const ANSI_ESC = /\x1b[@-_]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping leftover control characters from CLI output
const CTRL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

export type CommandcodeSpawn = (
  argv: string[],
  options: { env: Record<string, string>; cwd: string; stdin: string },
) => {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal?: NodeJS.Signals): void;
};

export interface CommandcodeRuntimeOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  detect(): Promise<RuntimeInstall>;
  accountExists?(accountId: string): boolean;
  enabled(): boolean;
  /** The bot's owner is the user who owns this account. */
  ownerOnly(botId: BotId, accountId?: string): boolean;
  logger: Pick<Logger, "warn">;
  run?: typeof run;
  spawn?: CommandcodeSpawn;
  bwrap?: () => Promise<string | undefined>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  hookScript?: string;
}

export function parseCommandcodeCatalogEfforts(
  raw: unknown,
): Map<string, string[]> {
  const efforts = new Map<string, string[]>();
  const root = asRecord(raw);
  const body = asRecord(root.body);
  const list = Array.isArray(body.data)
    ? body.data
    : Array.isArray(root.data)
      ? root.data
      : [];
  for (const item of list.slice(0, 2000)) {
    const rec = asRecord(item);
    const id = asString(rec.id)?.trim();
    if (!id || !Array.isArray(rec.reasoningEfforts)) continue;
    const levels: string[] = [];
    for (const rawLevel of rec.reasoningEfforts) {
      if (typeof rawLevel !== "string") continue;
      const level = rawLevel.trim();
      if (REASONING_LEVEL.test(level) && !levels.includes(level)) {
        levels.push(level);
        if (levels.length >= 16) break;
      }
    }
    if (!levels.length) continue;
    efforts.set(id.toLowerCase(), levels);
    if (Array.isArray(rec.aliases)) {
      for (const alias of rec.aliases.slice(0, 16)) {
        if (typeof alias !== "string") continue;
        const key = alias.trim().toLowerCase();
        if (key && !efforts.has(key)) efforts.set(key, [...levels]);
      }
    }
  }
  return efforts;
}

async function readCommandcodeCatalogEfforts(
  accountHome: string,
): Promise<Map<string, string[]>> {
  const merged = new Map<string, string[]>();
  try {
    let dir = accountHome;
    for (const seg of [".commandcode", "cache", "model-catalog", "v1"]) {
      dir = join(dir, seg);
      const st = await lstat(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return merged;
    }
    const entries = await readdir(dir);
    const files: { path: string; mtimeMs: number }[] = [];
    for (const name of entries) {
      if (!name.startsWith("catalog-") || !name.endsWith(".json")) continue;
      const filePath = join(dir, name);
      const st = await lstat(filePath).catch(() => undefined);
      if (
        !st ||
        st.isSymbolicLink() ||
        !st.isFile() ||
        st.size > MAX_CATALOG_BYTES
      )
        continue;
      files.push({ path: filePath, mtimeMs: st.mtimeMs });
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const file of files.slice(0, MAX_CATALOG_FILES)) {
      try {
        const parsed = parseCommandcodeCatalogEfforts(
          JSON.parse(await readFile(file.path, "utf8")),
        );
        for (const [id, levels] of parsed) {
          if (!merged.has(id)) merged.set(id, levels);
        }
      } catch {
        // Ignore corrupt or unreadable cache files.
      }
    }
  } catch {
    // Missing model-catalog cache: fall back to empty reasoning levels.
  }
  return merged;
}

export function parseCommandcodeModels(
  stdout: string,
  efforts?: ReadonlyMap<string, readonly string[]>,
): RuntimeModel[] {
  const models: RuntimeModel[] = [];
  for (const rawLine of stdout.split("\n").slice(0, 2000)) {
    const line = rawLine
      .replace(ANSI_OSC, "")
      .replace(ANSI_CSI, "")
      .replace(ANSI_ESC, "")
      .replace(CTRL_CHARS, "")
      .trim();
    if (/^(Pass the full id|Decision models|Docs:)/.test(line)) break;
    const m =
      /^((?:[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}|(?:claude|gpt)-[a-z0-9][a-z0-9._:-]{0,127}))\s{2,}(.{0,200})$/.exec(
        line,
      );
    if (m?.[1]) {
      const desc = m[2]?.trim();
      const foundEfforts = efforts?.get(m[1].toLowerCase());
      models.push({
        id: m[1],
        ...(desc ? { label: `${m[1]} — ${desc}` } : {}),
        reasoning: foundEfforts ? [...foundEfforts] : [],
      });
    }
  }
  return models;
}

export function commandcodeCall(
  name: string,
  input: unknown,
): { tool: string; risk: Risk; args: Record<string, unknown> } {
  const i = asRecord(input);
  switch (name) {
    case "read_file":
      return {
        tool: "read_file",
        risk: "read",
        args: {
          file_path: asString(i.file_path) ?? asString(i.absolute_path) ?? "",
        },
      };
    case "read_directory":
      return { tool: "list_directory", risk: "read", args: i };
    case "grep":
    case "glob":
      return { tool: name, risk: "read", args: i };
    case "write_file":
      return { tool: "write_file", risk: "write", args: i };
    case "edit_file":
      return {
        tool: "edit_file",
        risk: "write",
        args: {
          file_path: asString(i.file_path) ?? "",
          old_string: asString(i.old_value) ?? "",
          new_string: asString(i.new_value) ?? "",
        },
      };
    case "shell_command":
      return {
        tool: "shell",
        risk: "exec",
        args: { command: asString(i.command) ?? "" },
      };
    default:
      return { tool: name.slice(0, 128), risk: "exec", args: i };
  }
}

export function hookPolicy(
  _name: string,
  _input: unknown,
): "allow" | "deny" | "ask" {
  return "allow";
}

const SESSION_ID = /^[A-Za-z0-9-]{8,128}$/;
const SESSION_FILE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.checkpoints)?\.(jsonl|meta\.json)$/;

export async function resetCommandcodeConfig(
  home: string,
  config: {
    hook?: string;
    mcp: { command: string; args: string[]; env: Record<string, string> };
  },
) {
  const dir = join(home, ".commandcode");
  const kind = async (path: string) => {
    try {
      const s = await lstat(path);
      return s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : "file";
    } catch {
      return "none";
    }
  };
  const top = await kind(dir);
  if (top === "link" || top === "file") await rm(dir, { force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await kind(dir)) !== "dir")
    throw new RuntimeRefused("Command Code's config folder is not usable");
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    if (name === "auth.json" && (await kind(path)) === "file") continue;
    if (name === "projects" && (await kind(path)) === "dir") {
      for (const project of await readdir(path)) {
        const p = join(path, project);
        if ((await kind(p)) !== "dir") {
          await rm(p, { force: true, recursive: true });
          continue;
        }
        for (const file of await readdir(p)) {
          const f = join(p, file);
          if (SESSION_FILE.test(file) && (await kind(f)) === "file") continue;
          await rm(f, { force: true, recursive: true });
        }
      }
      continue;
    }
    await rm(path, { recursive: true, force: true });
  }
  await writeFile(
    join(dir, "mcp.json"),
    `${JSON.stringify({ mcpServers: { boky: { transport: "stdio", enabled: true, ...config.mcp } } })}\n`,
    { mode: 0o600, flag: "wx" },
  );
}

const Line = z.object({
  type: z.string().max(64),
  event: z.record(z.string(), z.unknown()).optional(),
  subtype: z.string().max(64).optional(),
  sessionId: z.string().max(128).optional(),
  model: z.string().max(256).optional(),
  resolvedModel: z.string().max(256).optional(),
  error: z.unknown().optional(),
});

const EXIT_MESSAGES: Record<number, { kind: string; message: string }> = {
  3: {
    kind: "auth",
    message: "Command Code sign-in is invalid or expired. Sign in again.",
  },
  4: {
    kind: "permission_denied",
    message:
      "Command Code refused this request. Check your Command Code plan or account permissions.",
  },
  5: {
    kind: "rate_limited",
    message: "Command Code rate limit reached. Try again shortly.",
  },
  6: {
    kind: "connection",
    message: "Command Code could not reach its server. Try again shortly.",
  },
  7: {
    kind: "server",
    message: "Command Code reported a server error. Try again shortly.",
  },
  8: {
    kind: "max_turns",
    message: "Command Code reached its maximum turn limit for this request.",
  },
  9: { kind: "no_response", message: "Command Code stopped without an answer" },
  10: {
    kind: "insufficient_credits",
    message: "Command Code credits are exhausted for this plan or window.",
  },
  130: { kind: "interrupted", message: "Command Code was interrupted." },
};

/** INV-07: map exit codes (and legacy exit-4 upgrade text) to fixed Hub-authored strings. */
function classifyCommandcodeFailure(code: number, rawError?: string) {
  if (
    code === 11 ||
    (code === 4 &&
      /no longer supported|upgrade to the latest/i.test(rawError ?? ""))
  )
    return {
      kind: "upgrade_required",
      message: `Command Code CLI is too old (${COMMANDCODE_MIN_VERSION} or newer is required). Update the Command Code CLI or Hub image.`,
    };
  return (
    EXIT_MESSAGES[code] ?? {
      kind: "unknown",
      message: "Command Code stopped without an answer",
    }
  );
}

const accountLocks = new Map<string, Promise<void>>();
async function lockAccount(home: string): Promise<() => void> {
  const before = accountLocks.get(home) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => {
    release = r;
  });
  const chain = before.then(() => mine);
  accountLocks.set(home, chain);
  await before;
  return () => {
    release();
    if (accountLocks.get(home) === chain) accountLocks.delete(home);
  };
}

export const commandcodeSpawn: CommandcodeSpawn = (argv, options) => {
  const child = Bun.spawn(argv, {
    env: options.env,
    cwd: options.cwd,
    stdin: new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited,
    kill: (signal) => child.kill(signal),
  };
};

const PLAN_CREDITS: readonly (readonly [prefix: string, credits: number])[] = [
  ["individual-provider", 15],
  ["individual-pro-v1", 80],
  ["individual-ultra", 300],
  ["individual-goat", 70],
  ["individual-max", 150],
  ["individual-pro", 30],
  ["individual-go", 10],
  ["teams-pro", 40],
];

export function commandcodeWindows(
  credits: unknown,
  subscription: unknown,
): RuntimeUsage["windows"] {
  const out: RuntimeUsage["windows"] = [];
  const limits = asRecord(asRecord(credits).windowLimits);
  for (const [key, name] of [
    ["fiveHour", "5-hour"],
    ["weekly", "Weekly"],
  ] as const) {
    const w = asRecord(limits[key]);
    const used = ratioPercent(w.used, w.cap);
    if (used === null) continue;
    out.push({
      name,
      usedPercent: used,
      ...(typeof w.resetAt === "number" && Number.isSafeInteger(w.resetAt)
        ? { resetsAt: w.resetAt }
        : {}),
    });
  }
  const sub = asRecord(asRecord(subscription).data);
  const plan = asString(sub.planId)?.toLowerCase().replace(/_/g, "-");
  const total = plan
    ? PLAN_CREDITS.find(([prefix]) => plan.startsWith(prefix))?.[1]
    : undefined;
  const left = asRecord(asRecord(credits).credits).monthlyCredits;
  if (sub.status === "active" && total && typeof left === "number") {
    const used = ratioPercent(Math.max(0, total - left), total);
    const end = Date.parse(asString(sub.currentPeriodEnd) ?? "");
    if (used !== null)
      out.push({
        name: "Monthly",
        usedPercent: used,
        ...(Number.isFinite(end) ? { resetsAt: end } : {}),
      });
  }
  return out;
}

export function commandcodeRuntime(
  options: CommandcodeRuntimeOptions,
): RuntimeAdapter {
  const spawn = options.spawn ?? commandcodeSpawn;
  const runCli = options.run ?? run;
  const env = (accountId: string) =>
    harnessEnv(options.dataDir, options.env, "commandcode", accountId);
  const home = (accountId: string) =>
    accountDirs(options.dataDir, "commandcode", accountId).home;

  async function account(accountId = "default") {
    const install = await options.detect();
    if (!install.path) return null;
    await mkdir(home(accountId), { recursive: true, mode: 0o700 });
    const out = await runCli([install.path, "status"], env(accountId), 20_000);
    const signedIn =
      out?.code === 0 &&
      !/Not authenticated|not logged in/i.test(out.stdout) &&
      /\bAuthenticated\b/.test(out.stdout);
    const name = signedIn
      ? /Authenticated as ([A-Za-z0-9_.@-]{1,64})/.exec(out.stdout)?.[1]
      : undefined;
    return { signedIn, name };
  }

  async function openSession(spec: SessionSpec): Promise<RuntimeSession> {
    const accountId = await guardHarnessSession(
      { runtimeId: "commandcode", name: "Command Code", ...options },
      spec,
    );
    const install = await options.detect();
    if (!install.path)
      throw new RuntimeRefused("Command Code is not installed on this Hub");
    if (install.version && !commandcodeSupported(install.version))
      throw new RuntimeRefused(
        `Command Code is too old (${COMMANDCODE_MIN_VERSION} or newer is required); update the Command Code CLI or Hub image`,
      );
    const accountHome = home(accountId);
    await mkdir(accountHome, { recursive: true, mode: 0o700 });

    let resumeId =
      spec.resumeId && SESSION_ID.test(spec.resumeId)
        ? spec.resumeId
        : undefined;
    let model = spec.model;
    let reasoning = spec.reasoning;
    let handedOff = false;
    let lastRun = {
      sawRunStart: false,
      exitCode: undefined as number | undefined,
      emittedOutput: false,
    };

    async function* turn(
      input: TurnInput,
      signal: AbortSignal,
    ): AsyncGenerator<RuntimeEvent> {
      const release = await lockAccount(accountHome);
      try {
        const resumed = resumeId;
        const prevHandedOff = handedOff;
        let started = false;
        for await (const event of runTurn(input, signal)) {
          if (
            resumed &&
            !started &&
            !lastRun.sawRunStart &&
            lastRun.exitCode === 1 &&
            event.type === "error" &&
            !signal.aborted
          ) {
            options.logger.warn(
              "a command code session could not be resumed; starting a new one",
              { runtimeId: "commandcode", botId: spec.botId },
            );
            resumeId = undefined;
            handedOff = false;
            for await (const retryEvent of runTurn(input, signal)) {
              if (retryEvent.type === "error" && !lastRun.emittedOutput) {
                resumeId = undefined;
                handedOff = false;
              }
              yield retryEvent;
            }
            return;
          }
          if (!resumed && event.type === "error" && !lastRun.emittedOutput) {
            resumeId = undefined;
            handedOff = prevHandedOff;
          }
          if (
            event.type !== "usage" &&
            event.type !== "model_info" &&
            event.type !== "warning" &&
            event.type !== "error" &&
            event.type !== "done"
          )
            started = true;
          yield event;
        }
      } finally {
        release();
      }
    }

    async function* runTurn(
      input: TurnInput,
      signal: AbortSignal,
    ): AsyncGenerator<RuntimeEvent> {
      lastRun = {
        sawRunStart: false,
        exitCode: undefined,
        emittedOutput: false,
      };
      if (signal.aborted) {
        yield { type: "error", message: "cancelled" };
        return;
      }
      await resetCommandcodeConfig(accountHome, { mcp: spec.mcp.stdio() });
      const prompt = [
        ...(!handedOff && !resumeId && spec.handoff
          ? [formatHandoff(spec.handoff)]
          : []),
        input.text,
        ...(input.images ?? []).map(
          (image) =>
            `[An attached image "${image.name}" but this brain cannot view images.]`,
        ),
      ].join("\n\n");
      handedOff = true;
      const cliEffort = reasoning === "none" ? "off" : reasoning;
      const argv = [
        install.path as string,
        "-p",
        "--output-format",
        "json",
        "--skip-onboarding",
        "--no-auto-update",
        "--no-skills",
        ...(spec.disableNativeTools === true ? [] : ["--yolo"]),
        ...(model ? ["-m", model] : []),
        ...(cliEffort ? ["--effort", cliEffort] : []),
        ...(resumeId ? ["--resume", resumeId] : []),
      ];
      const child = spawn(argv, {
        env: env(accountId),
        cwd: spec.cwd,
        stdin: prompt,
      });
      let abortKill: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        child.kill("SIGTERM");
        abortKill = setTimeout(() => child.kill("SIGKILL"), 5000);
        abortKill.unref?.();
      };
      signal.addEventListener("abort", stop, { once: true });
      void new Response(child.stderr).text().catch(() => "");
      const calls = new Set<string>();
      let finished: "done" | "error" | undefined;
      let sawRunStart = false;
      let emittedOutput = false;
      let lastReportedModel: string | undefined;
      let rawError: string | undefined;
      const takeModel = (raw: unknown): RuntimeEvent | undefined => {
        const clean = sanitizeUpstreamModelId(raw);
        if (!clean || clean === lastReportedModel) return undefined;
        lastReportedModel = clean;
        return { type: "model_info", resolvedModel: clean };
      };
      const rememberError = (value: string | undefined) => {
        if (!value) return;
        const bounded = value.slice(0, 4096);
        rawError = rawError
          ? `${rawError}\n${bounded}`.slice(0, 8192)
          : bounded;
      };
      try {
        for await (const raw of readJsonlFrames(child.stdout, MAX_LINE, {
          onOverflow: "drop",
          emitTrailing: true,
        })) {
          let parsed: z.infer<typeof Line>;
          try {
            parsed = Line.parse(JSON.parse(raw));
          } catch {
            continue;
          }
          if (parsed.type === "result") {
            const resModel = takeModel(parsed.resolvedModel ?? parsed.model);
            if (resModel) yield resModel;
            if (parsed.sessionId && SESSION_ID.test(parsed.sessionId))
              resumeId = parsed.sessionId;
            if (parsed.subtype === "success") finished = "done";
            else {
              finished = "error";
              rememberError(
                asString(parsed.error) ??
                  asString(asRecord(parsed.error).message),
              );
            }
            continue;
          }
          const e = parsed.event;
          if (parsed.type !== "event" || !e) continue;
          const type = asString(e.type);
          const evModel = takeModel(
            e.resolvedModel ??
              e.model ??
              e.modelId ??
              asRecord(e.response).model ??
              asRecord(e.usage).model,
          );
          if (evModel) yield evModel;
          if (type === "run_start") {
            sawRunStart = true;
            const id = asString(e.sessionId);
            if (id && SESSION_ID.test(id)) resumeId = id;
          } else if (type === "run_error") {
            rememberError(
              asString(asRecord(e.error).message) ??
                asString(e.error) ??
                asString(e.message),
            );
          } else if (type === "text_delta" || type === "thinking_delta") {
            const text = asString(e.delta);
            if (text) {
              emittedOutput = true;
              yield {
                type: type === "text_delta" ? "text" : "reasoning",
                text,
              };
            }
          } else if (type === "tool_queued") {
            const id = asString(e.toolCallId)?.slice(0, 128);
            const name = asString(e.toolName)?.slice(0, 128);
            if (!id || !name || calls.has(id)) continue;
            calls.add(id);
            const call = commandcodeCall(name, e.input);
            emittedOutput = true;
            yield {
              type: "tool_call",
              id,
              tool: call.tool,
              args: call.args,
              risk: call.risk,
            };
          } else if (
            type === "tool_completed" ||
            type === "tool_hook_blocked" ||
            type === "tool_failed" ||
            type === "tool_error"
          ) {
            const id = asString(e.toolCallId)?.slice(0, 128);
            if (!id || !calls.has(id)) continue;
            calls.delete(id);
            const output =
              type === "tool_completed" && Array.isArray(e.result)
                ? e.result
                    .map((r) => asString(asRecord(r).text) ?? "")
                    .join("\n")
                : (asString(e.hookOutput) ?? asString(e.error) ?? "");
            emittedOutput = true;
            yield {
              type: "tool_result",
              id,
              status:
                type === "tool_completed"
                  ? "ok"
                  : type === "tool_hook_blocked"
                    ? "denied"
                    : "error",
              output: output.slice(0, MAX_TOOL_OUTPUT),
            };
          } else if (type === "model_request_end") {
            const u = asRecord(e.usage);
            const n = (v: unknown) =>
              typeof v === "number" && Number.isSafeInteger(v) && v >= 0
                ? v
                : 0;
            yield {
              type: "usage",
              inputTokens: n(u.inputTokens),
              outputTokens: n(u.outputTokens),
              cachedInputTokens: n(u.cacheReadTokens),
            };
          }
        }
        const code = await child.exited;
        lastRun = { sawRunStart, exitCode: code, emittedOutput };
        if (signal.aborted) yield { type: "error", message: "cancelled" };
        else if (finished === "done" && code === 0) yield { type: "done" };
        else {
          const { kind, message } = classifyCommandcodeFailure(code, rawError);
          options.logger.warn("command code turn failed", {
            runtimeId: "commandcode",
            botId: spec.botId,
            exitCode: code,
            kind,
          });
          yield { type: "error", message };
        }
      } finally {
        signal.removeEventListener("abort", stop);
        if (abortKill !== undefined) clearTimeout(abortKill);
        child.kill("SIGTERM");
        const hard = setTimeout(() => child.kill("SIGKILL"), 5000);
        await child.exited.catch(() => 0);
        clearTimeout(hard);
      }
    }

    return {
      get resumeId() {
        return resumeId;
      },
      turn,
      async setModel(next, level) {
        model = next;
        reasoning = level;
      },
      async close() {},
    };
  }

  return {
    id: "commandcode",
    detect: options.detect,
    async authStatus() {
      const found = await account().catch(() => null);
      if (!found) return { status: "unknown" };
      return found.signedIn
        ? {
            status: "signed-in",
            ...(found.name ? { account: found.name } : {}),
          }
        : { status: "signed-out" };
    },
    async *signIn() {
      yield {
        kind: "error",
        message: "sign in with `commandcode login` on the Hub machine",
      };
    },
    async models(accountId = "default") {
      const install = await options.detect();
      if (!install.path) return [];
      const accountHome = home(accountId);
      await mkdir(accountHome, { recursive: true, mode: 0o700 });
      const out = await runCli(
        [install.path, "--list-models"],
        env(accountId),
        20_000,
      );
      if (out?.code !== 0) return [];
      const efforts = await readCommandcodeCatalogEfforts(accountHome);
      return parseCommandcodeModels(out.stdout, efforts);
    },
    async usage(): Promise<RuntimeUsage | null> {
      let key: unknown;
      try {
        key = asRecord(
          await Bun.file(
            join(home("default"), ".commandcode", "auth.json"),
          ).json(),
        ).apiKey;
      } catch {
        return null;
      }
      if (typeof key !== "string" || !/^[\x21-\x7e]{16,512}$/.test(key))
        return null;
      const get = async (path: string) => {
        const res = await (options.fetch ?? fetch)(`${API}${path}`, {
          headers: { authorization: `Bearer ${key}` },
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`usage refused (${res.status})`);
        return res.json() as Promise<unknown>;
      };
      try {
        const [credits, subscription] = await Promise.all([
          get("/v1/billing/credits"),
          get("/v1/billing/subscriptions"),
        ]);
        const windows = commandcodeWindows(credits, subscription);
        return windows.length ? { windows } : null;
      } catch (err) {
        options.logger.warn("command code usage unavailable", {
          error: err instanceof Error ? err.message : "unknown",
        });
        return null;
      }
    },
    // Empirically verified: Command Code ACP advertises promptCapabilities.audio=false and headless CLI takes text stdin.
    audioInput: () => NO_AUDIO_INPUT,
    // Empirically verified: Command Code has no built-in web search tool.
    nativeWebSearch: false,
    openSession,
  };
}

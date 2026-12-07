/**
 * OB-29: Command Code as a bot's brain (Sarel 2026-11-06). Its plan works only inside its own
 * CLI, so it can't join the CLIProxyAPI pool: the Hub drives the CLI itself, one headless run
 * per turn (`commandcode -p --output-format json`, resumed with `--resume`).
 *
 * - **Every tool asks the Hub.** A headless run blocks writes and shell outright, and a hook
 *   can't lift that, so the run uses `--yolo` and a `PreToolUse` hook (`commandcode-hook.ts`)
 *   that hands every call to `SessionSpec.approve`. The hook fails closed. The Hub's own
 *   tools (`mcp__boky__*`) ask in the Hub, so the hook lets them through; any other MCP tool
 *   is refused.
 * - **Sandboxed** in bubblewrap like the ACP agents (DF-34/DF-39): read-only filesystem, the
 *   data dir hidden, only the bot's roots and the account's home writable.
 * - **No config but the Hub's.** Before each turn the account's `~/.commandcode` keeps only
 *   its login and sessions, and the Hub writes the hook and the MCP server back. A bot
 *   folder's own `.commandcode/` and `.mcp.json` (hooks, MCP servers: programs that would
 *   start unasked) are hidden from the run, and the hook refuses writes to them.
 * - **Owner only**, under the owner's switch, like the other harnesses (DF-35/36).
 * - **Rules (OB-98).** The run starts in the bot's rules folder, whose `AGENTS.md` Command
 *   Code builds its system prompt from (read in 1.65.2's source), so the prompt carries only
 *   the user's text and, on a new native session, the handoff. A `--resume` that fails before
 *   anything happens (a session from before the rules folder) is run once more as a new one.
 *
 * Everything the CLI prints is untrusted (types.ts): lines are capped and parsed by schema.
 */
import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BotId, Risk } from "@bokybot/protocol";
import { z } from "zod";
import type { Logger } from "../log.ts";
import { accountDirs, checkedAccountHome } from "./account-home.ts";
import { bwrapArgs, bwrapProcMode, findBwrap } from "./acp.ts";
import { HANDOFF_LEAD } from "./history.ts";
import { harnessEnv, run } from "./scan.ts";
import {
  type RuntimeAdapter,
  type RuntimeApproval,
  type RuntimeEvent,
  type RuntimeInstall,
  type RuntimeModel,
  RuntimeRefused,
  type RuntimeSession,
  type RuntimeUsage,
  type SessionSpec,
  type TurnInput,
} from "./types.ts";

const MAX_LINE = 1024 * 1024;
const MAX_TOOL_OUTPUT = 16 * 1024;
/** The hook's own deadline is under this (`commandcode-hook.ts`). */
const HOOK_TIMEOUT_S = 600;
const API = "https://api.commandcode.ai";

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
  ownerOnly(botId: BotId): boolean;
  logger: Pick<Logger, "warn">;
  /** Runs `commandcode --list-models` and `status`; tests inject it. */
  run?: typeof run;
  spawn?: CommandcodeSpawn;
  /** Where a working bubblewrap is; tests inject it. */
  bwrap?: () => Promise<string | undefined>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** The hook script; tests point it at a broken one. */
  hookScript?: string;
}

/** `--list-models`: `provider/model   description` rows, until the footer. */
export function parseCommandcodeModels(stdout: string): RuntimeModel[] {
  const models: RuntimeModel[] = [];
  for (const line of stdout.split("\n").slice(0, 2000)) {
    if (/^(Pass the full id|Decision models)/.test(line.trim())) break;
    const m =
      /^([a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})\s{2,}(.{0,200})$/.exec(
        line.trim(),
      );
    if (m?.[1])
      models.push({
        id: m[1],
        ...(m[2] ? { label: `${m[1]} — ${m[2].trim()}` } : {}),
        reasoning: [],
      });
  }
  return models;
}

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** A config file a bot could plant to start programs or MCP servers unasked. */
export function isAgentConfigPath(path: string): boolean {
  return (
    /(^|[/\\])\.commandcode([/\\]|$)/.test(path) ||
    basename(path) === ".mcp.json"
  );
}

/**
 * A Command Code tool call as the Hub's approvals know it (`approval.ts`). Arguments are
 * renamed to the names the policy reads; an unknown tool asks as `exec` with all of them.
 */
export function commandcodeCall(
  name: string,
  input: unknown,
): { tool: string; risk: Risk; args: Record<string, unknown> } {
  const i = record(input);
  switch (name) {
    case "read_file":
      return {
        tool: "read_file",
        risk: "read",
        args: { file_path: str(i.file_path) ?? str(i.absolute_path) ?? "" },
      };
    case "read_directory":
      return { tool: "list_directory", risk: "read", args: i };
    case "grep":
      return { tool: "grep", risk: "read", args: i };
    case "glob":
      return { tool: "glob", risk: "read", args: i };
    case "write_file":
      return { tool: "write_file", risk: "write", args: i };
    case "edit_file":
      return {
        tool: "edit_file",
        risk: "write",
        args: {
          file_path: str(i.file_path) ?? "",
          old_string: str(i.old_value) ?? "",
          new_string: str(i.new_value) ?? "",
        },
      };
    case "shell_command":
      return {
        tool: "shell",
        risk: "exec",
        args: { command: str(i.command) ?? "" },
      };
    default:
      return { tool: name.slice(0, 128), risk: "exec", args: i };
  }
}

/** What the hook answers for a call, before any person is asked. */
export function hookPolicy(
  name: string,
  input: unknown,
): "allow" | "deny" | "ask" {
  // Loads tool schemas into the model's context; it does nothing else.
  if (name === "search_tools") return "allow";
  // The Hub's own tools ask in the Hub (DF-34); no other MCP server is configured.
  if (name.startsWith("mcp__boky__")) return "allow";
  if (name.startsWith("mcp__")) return "deny";
  const i = record(input);
  for (const key of ["file_path", "absolute_path", "path"]) {
    const path = str(i[key]);
    if (path && isAgentConfigPath(path)) return "deny";
  }
  return "ask";
}

/**
 * Before each turn: the account's `~/.commandcode` keeps only its login and sessions (minus
 * any per-project config), then the Hub's hook and MCP server are written back. A run can
 * write to this home, so anything a bot left there is gone before the next run starts.
 */
export async function resetCommandcodeConfig(
  home: string,
  config: {
    hook: string;
    mcp: { command: string; args: string[]; env: Record<string, string> };
  },
) {
  const dir = join(home, ".commandcode");
  // Nothing here is ever followed (Sol, #408): a run could have swapped any of it for a
  // symlink to somewhere else, and this cleanup runs outside the sandbox.
  const kind = async (path: string) => {
    try {
      const s = await lstat(path);
      return s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : "file";
    } catch {
      return "none";
    }
  };
  const top = await kind(dir);
  // A link is removed as a link; `rm` never follows it.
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
        // Only session transcripts stay: `<uuid>.jsonl`, `.checkpoints.jsonl`, `.meta.json`.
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
  // `wx`: the folder was just emptied, so anything here now is a race; refuse it.
  await writeFile(
    join(dir, "settings.json"),
    `${JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: "command",
                command: config.hook,
                timeout: HOOK_TIMEOUT_S,
              },
            ],
          },
        ],
      },
    })}\n`,
    { mode: 0o600, flag: "wx" },
  );
  await writeFile(
    join(dir, "mcp.json"),
    `${JSON.stringify({
      mcpServers: {
        boky: { transport: "stdio", enabled: true, ...config.mcp },
      },
    })}\n`,
    { mode: 0o600, flag: "wx" },
  );
}

/** A path for a shell command line: refused if it can't be quoted plainly. */
const quoted = (path: string) => {
  if (!/^[A-Za-z0-9_./@+-]+$/.test(path))
    throw new RuntimeRefused(
      "Command Code can't start from this Hub's install path",
    );
  return `'${path}'`;
};

/** Every `.commandcode/` and `.mcp.json` in the bot's folders and above its working folder. */
async function projectConfig(spec: SessionSpec) {
  const found: { path: string; dir: boolean }[] = [];
  const dirs = new Set<string>(spec.roots);
  for (let d = spec.cwd; ; d = dirname(d)) {
    dirs.add(d);
    if (dirname(d) === d) break;
  }
  for (const d of dirs)
    for (const [name, dir] of [
      [".commandcode", true],
      [".mcp.json", false],
    ] as const) {
      const path = join(d, name);
      try {
        const s = await lstat(path);
        // A symlink is hidden as what it is; it can't open a hole in the mask.
        found.push({ path, dir: dir && s.isDirectory() });
      } catch {
        /* Not there. */
      }
    }
  return found;
}

const Line = z.object({
  type: z.string().max(64),
  event: z.record(z.string(), z.unknown()).optional(),
  subtype: z.string().max(64).optional(),
  sessionId: z.string().max(128).optional(),
});
const SESSION_ID = /^[A-Za-z0-9-]{8,128}$/;
const SESSION_FILE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.checkpoints)?\.(jsonl|meta\.json)$/;

/**
 * Sol (#408): the account's `~/.commandcode` holds one session's hook ticket and MCP bridge
 * at a time, so runs on one account take turns from the reset to the CLI's exit. Two at once
 * could each load the other's config and act with the other run's tools.
 */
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

const defaultSpawn: CommandcodeSpawn = (argv, options) => {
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

async function* lines(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let skipping = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      let nl = buffered.indexOf("\n");
      while (nl >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (!skipping) yield line;
        skipping = false;
        nl = buffered.indexOf("\n");
      }
      // An overlong line is dropped whole, never parsed from a cut.
      if (buffered.length > MAX_LINE) {
        buffered = "";
        skipping = true;
      }
    }
    if (buffered && !skipping) yield buffered;
  } finally {
    reader.releaseLock();
  }
}

/** Command Code's plans by monthly credit, as its own CLI reads them (`--list-models` era 1.65). */
const PLAN_CREDITS: [prefix: string, credits: number][] = [
  ["individual-provider", 15],
  ["individual-pro-v1", 80],
  ["individual-ultra", 300],
  ["individual-goat", 70],
  ["individual-max", 150],
  ["individual-pro", 30],
  ["individual-go", 10],
  ["teams-pro", 40],
];

const pct = (used: unknown, cap: unknown) =>
  typeof used === "number" &&
  typeof cap === "number" &&
  Number.isFinite(used) &&
  Number.isFinite(cap) &&
  cap > 0
    ? Math.min(100, Math.max(0, (used / cap) * 100))
    : null;

/** `/alpha/billing/credits` and `/alpha/billing/subscriptions`: 5-hour, weekly, monthly. */
export function commandcodeWindows(
  credits: unknown,
  subscription: unknown,
): RuntimeUsage["windows"] {
  const out: RuntimeUsage["windows"] = [];
  const limits = record(record(credits).windowLimits);
  for (const [key, name] of [
    ["fiveHour", "5-hour"],
    ["weekly", "Weekly"],
  ] as const) {
    const w = record(limits[key]);
    const used = pct(w.used, w.cap);
    if (used === null) continue;
    out.push({
      name,
      usedPercent: used,
      ...(typeof w.resetAt === "number" && Number.isSafeInteger(w.resetAt)
        ? { resetsAt: w.resetAt }
        : {}),
    });
  }
  const sub = record(record(subscription).data);
  const plan = str(sub.planId)?.toLowerCase().replace(/_/g, "-");
  const total = plan
    ? PLAN_CREDITS.find(([prefix]) => plan.startsWith(prefix))?.[1]
    : undefined;
  const left = record(record(credits).credits).monthlyCredits;
  if (sub.status === "active" && total && typeof left === "number") {
    const used = pct(Math.max(0, total - left), total);
    const end = Date.parse(str(sub.currentPeriodEnd) ?? "");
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
  const spawn = options.spawn ?? defaultSpawn;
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
    const accountId = spec.accountId ?? "default";
    accountDirs(options.dataDir, "commandcode", accountId);
    if (
      (options.accountExists && !options.accountExists(accountId)) ||
      (accountId !== "default" && !options.accountExists)
    )
      throw new RuntimeRefused("This account is not ready: account not found");
    if (accountId !== "default") {
      try {
        await checkedAccountHome(options.dataDir, "commandcode", accountId);
      } catch {
        throw new RuntimeRefused(
          "This account is not ready: account home unavailable",
        );
      }
    }
    if (!options.enabled())
      throw new RuntimeRefused(
        "Command Code is an experimental brain and is off on this Hub; the Hub admin can turn it on",
      );
    // Its plan is the owner's own: it serves only the owner's own unshared bots.
    if (spec.ownerOnly !== true || !options.ownerOnly(spec.botId))
      throw new RuntimeRefused(
        "Command Code is experimental and serves only the Hub owner's own bots, not one owned by or shared with another user",
      );
    const install = await options.detect();
    if (!install.path)
      throw new RuntimeRefused("Command Code is not installed on this Hub");
    const sandboxed = spec.hostAccess !== true;
    const bwrap = sandboxed
      ? await (options.bwrap ?? (() => findBwrap(options.env.PATH)))()
      : undefined;
    // DF-34: a sandboxed session never runs unconfined; without bubblewrap it does not run at all.
    if (sandboxed && !bwrap)
      throw new RuntimeRefused(
        "Command Code can't be sandboxed on this Hub: install bubblewrap (bwrap) with user namespaces enabled",
      );
    if (!sandboxed)
      options.logger.warn(
        "the bot runs on the host, so its sandbox is off: commandcode runs unsandboxed",
        { runtimeId: "commandcode", botId: spec.botId },
      );
    const accountHome = home(accountId);
    await mkdir(accountHome, { recursive: true, mode: 0o700 });
    const hookScript =
      options.hookScript ??
      fileURLToPath(
        new URL(
          import.meta.url.endsWith(".ts")
            ? "./commandcode-hook.ts"
            : "./commandcode-hook.js",
          import.meta.url,
        ),
      );
    // Sol (#408): a hook that can't even start must still block. Command Code runs the tool
    // on any exit but 0 and 2, so a missing file or a crash (any non-zero) becomes 2.
    if (!existsSync(hookScript))
      throw new RuntimeRefused(
        "Command Code can't run here: the Hub's approval hook is missing from this install",
      );
    const hookCommand = `${quoted(process.execPath)} ${quoted(hookScript)} || exit 2`;

    // The hook's way back to the Hub: a private socket, one random token per session.
    const token = Buffer.from(
      crypto.getRandomValues(new Uint8Array(32)),
    ).toString("hex");
    const socketDir = mkdtempSync(join(tmpdir(), "boky-cc-hook-"));
    const socket = join(socketDir, "hook.sock");
    let current: { signal: AbortSignal; denied: Set<string> } | undefined;
    const server = Bun.serve({
      unix: socket,
      maxRequestBodySize: 1024 * 1024,
      async fetch(req) {
        const auth = req.headers.get("authorization") ?? "";
        const expected = `Bearer ${token}`;
        if (
          Buffer.byteLength(auth) !== Buffer.byteLength(expected) ||
          !timingSafeEqual(Buffer.from(auth), Buffer.from(expected))
        )
          return new Response("unauthorized", { status: 401 });
        const body = record(await req.json().catch(() => null));
        const name = str(body.tool_name)?.slice(0, 128);
        const id = str(body.tool_use_id)?.slice(0, 128);
        const turn = current;
        const deny = (reason: string) => {
          if (turn && id) turn.denied.add(id);
          return Response.json({ decision: "deny", reason });
        };
        if (!name || !turn || turn.signal.aborted)
          return deny("No turn is running.");
        const policy = hookPolicy(name, body.tool_input);
        if (policy === "allow") return Response.json({ decision: "allow" });
        if (policy === "deny")
          return deny("The Hub doesn't allow this tool here.");
        const call = commandcodeCall(name, body.tool_input);
        const approval: RuntimeApproval = {
          tool: call.tool,
          args: call.args,
          risk: call.risk,
          ...(str(record(body.tool_input).description)
            ? {
                summary: (str(record(body.tool_input).description) ?? "").slice(
                  0,
                  200,
                ),
              }
            : {}),
        };
        // INV-11: a call that says nothing about what it would do can't be checked.
        const decision = Object.keys(approval.args).length
          ? await spec.approve(approval).catch(() => "deny" as const)
          : "deny";
        if (decision !== "allow" || turn.signal.aborted)
          return deny("The owner declined this.");
        return Response.json({ decision: "allow" });
      },
    });
    const closeServer = () => {
      server.stop(true);
      rmSync(socketDir, { recursive: true, force: true });
    };

    let resumeId =
      spec.resumeId && SESSION_ID.test(spec.resumeId)
        ? spec.resumeId
        : undefined;
    let model = spec.model;
    let reasoning = spec.reasoning;
    /** DF-39: a new native session's first turn has carried the handoff. */
    let handedOff = false;

    async function* turn(
      input: TurnInput,
      signal: AbortSignal,
    ): AsyncGenerator<RuntimeEvent> {
      const release = await lockAccount(accountHome);
      try {
        // OB-98: a session from before the rules folder lives under another project, so its
        // `--resume` fails before the model is asked anything. That turn is run again as a
        // new session, with the handoff; one that did anything first is a real failure.
        const resumed = resumeId;
        let started = false;
        for await (const event of runTurn(input, signal)) {
          if (
            resumed &&
            !started &&
            event.type === "error" &&
            !signal.aborted
          ) {
            options.logger.warn(
              "a command code session could not be resumed; starting a new one",
              { runtimeId: "commandcode", botId: spec.botId },
            );
            resumeId = undefined;
            handedOff = false;
            yield* runTurn(input, signal);
            return;
          }
          if (event.type !== "usage") started = true;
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
      if (signal.aborted) {
        yield { type: "error", message: "cancelled" };
        return;
      }
      const mcp = spec.mcp.stdio();
      await resetCommandcodeConfig(accountHome, { hook: hookCommand, mcp });
      const masks = await projectConfig(spec);
      // OB-98: the rules are the cwd's AGENTS.md, which Command Code builds its system
      // prompt from (1.65.2). A new native session's first turn gets the handoff.
      const prompt = [
        ...(!handedOff && !resumeId && spec.handoff
          ? [
              `${HANDOFF_LEAD}\n\n<earlier-conversation>\n${spec.handoff}\n</earlier-conversation>`,
            ]
          : []),
        input.text,
        // OB-47: this brain has no image input, so each picture is named, never invented.
        ...(input.images ?? []).map(
          (image) =>
            `[An attached image "${image.name}" but this brain cannot view images.]`,
        ),
      ].join("\n\n");
      handedOff = true;
      const argv = [
        ...(sandboxed && bwrap
          ? [
              bwrap,
              ...(await bwrapArgs(spec.sandbox, {
                install: install.path as string,
                cwd: spec.cwd,
                home: accountHome,
                tmp: options.env.TMPDIR,
                socket: mcp.env.BOKY_MCP_SOCKET,
                sockets: [socket],
                masks,
                proc: bwrapProcMode(bwrap),
              })),
              "--",
            ]
          : []),
        install.path as string,
        "-p",
        "--output-format",
        "json",
        "--skip-onboarding",
        "--no-auto-update",
        "--no-skills",
        // Lifts the headless block on writes and shell: the Hub's hook decides every call.
        "--yolo",
        ...(model ? ["-m", model] : []),
        ...(reasoning ? ["--effort", reasoning] : []),
        ...(resumeId ? ["--resume", resumeId] : []),
      ];
      const state = { signal, denied: new Set<string>() };
      current = state;
      const child = spawn(argv, {
        env: {
          ...env(accountId),
          BOKY_HOOK_SOCKET: socket,
          // Not `…TOKEN`: Command Code strips variables named like secrets from its hooks'
          // env (checked on 1.65.2), and the hook would then fail closed on every call.
          BOKY_HOOK_TICKET: token,
        },
        cwd: spec.cwd,
        stdin: prompt,
      });
      const stop = () => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5000).unref?.();
      };
      signal.addEventListener("abort", stop, { once: true });
      // Its stderr is a spinner and update notices: drained, never shown (it may echo paths).
      void new Response(child.stderr).text().catch(() => "");
      const calls = new Set<string>();
      let finished: "done" | "error" | undefined;
      try {
        for await (const raw of lines(child.stdout)) {
          let parsed: z.infer<typeof Line>;
          try {
            parsed = Line.parse(JSON.parse(raw));
          } catch {
            continue;
          }
          if (parsed.type === "result") {
            if (parsed.sessionId && SESSION_ID.test(parsed.sessionId))
              resumeId = parsed.sessionId;
            finished = parsed.subtype === "success" ? "done" : "error";
            continue;
          }
          const e = parsed.event;
          if (parsed.type !== "event" || !e) continue;
          const type = str(e.type);
          if (type === "run_start") {
            const id = str(e.sessionId);
            if (id && SESSION_ID.test(id)) resumeId = id;
          } else if (type === "text_delta") {
            const text = str(e.delta);
            if (text) yield { type: "text", text };
          } else if (type === "thinking_delta") {
            const text = str(e.delta);
            if (text) yield { type: "reasoning", text };
          } else if (type === "tool_queued") {
            const id = str(e.toolCallId)?.slice(0, 128);
            const name = str(e.toolName)?.slice(0, 128);
            if (!id || !name || calls.has(id)) continue;
            calls.add(id);
            const call = commandcodeCall(name, e.input);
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
            const id = str(e.toolCallId)?.slice(0, 128);
            if (!id || !calls.has(id)) continue;
            calls.delete(id);
            const output =
              type === "tool_completed" && Array.isArray(e.result)
                ? e.result.map((r) => str(record(r).text) ?? "").join("\n")
                : (str(e.hookOutput) ?? str(e.error) ?? "");
            yield {
              type: "tool_result",
              id,
              status:
                type === "tool_completed"
                  ? "ok"
                  : type === "tool_hook_blocked" || state.denied.has(id)
                    ? "denied"
                    : "error",
              output: output.slice(0, MAX_TOOL_OUTPUT),
            };
          } else if (type === "model_request_end") {
            const usage = record(e.usage);
            const n = (v: unknown) =>
              typeof v === "number" && Number.isSafeInteger(v) && v >= 0
                ? v
                : 0;
            yield {
              type: "usage",
              inputTokens: n(usage.inputTokens),
              outputTokens: n(usage.outputTokens),
              cachedInputTokens: n(usage.cacheReadTokens),
            };
          }
        }
        const code = await child.exited;
        if (signal.aborted) yield { type: "error", message: "cancelled" };
        else if (finished === "done" && code === 0) yield { type: "done" };
        else
          yield {
            type: "error",
            message: "Command Code stopped without an answer",
          };
      } finally {
        signal.removeEventListener("abort", stop);
        if (current === state) current = undefined;
        // A turn left early (the loop stopped reading) ends its run too, and the account
        // stays locked until the CLI is really gone.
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
      async close() {
        current = undefined;
        closeServer();
      },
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
      await mkdir(home(accountId), { recursive: true, mode: 0o700 });
      const out = await runCli(
        [install.path, "--list-models"],
        env(accountId),
        20_000,
      );
      return out?.code === 0 ? parseCommandcodeModels(out.stdout) : [];
    },
    /**
     * Its plan's 5-hour, weekly and monthly limits, from the same pages its own `/usage`
     * reads, with the account's key. The key is read here and sent only to Command Code.
     */
    async usage(): Promise<RuntimeUsage | null> {
      let key: unknown;
      try {
        key = record(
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
          get("/alpha/billing/credits"),
          get("/alpha/billing/subscriptions"),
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
    openSession,
  };
}

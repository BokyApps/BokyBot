/** Tool-less, single-turn Approval brain reviews on managed accounts (OB-07/87/88).
 * Antigravity is never eligible for automated reviews (OB-99). */
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Bot,
  type BotBrain,
  type ManagedRuntimeId,
  normalizeBrain,
  ReasoningEffort,
} from "@bokybot/protocol";
import type { ResolvedModel } from "../agent/loop.ts";
import type { LlmRequest } from "../providers/types.ts";
import { GROK_ACTING_TOOLS, grokOutOfCredits } from "../runtimes/grok.ts";
import {
  type JudgeSlot,
  type JudgeSource,
  judgeChain,
  REFUSAL_PATTERN,
} from "./judge-chain.ts";

/** OB-87: a judgement this small is where the weak models fail; Sonnet did every case. */
export const CLAUDE_JUDGE_MODEL = "sonnet";
/** OB-87: gpt-6-sol did every case on Codex, and faster than Sonnet (median 1.4 s). */
export const CODEX_JUDGE_MODEL = "gpt-6-sol";
export const GROK_JUDGE_MODEL = "grok-4.7";
export const GROK_JUDGE_TESTED_VERSION = /^1\.0\.\d+$/;
const JUDGE_ORDER: readonly ManagedRuntimeId[] = [
  "claude-code",
  "codex",
  "grok",
];
const MANAGED = new Set<string>(JUDGE_ORDER);
const defaultModel = (id: ManagedRuntimeId) =>
  id === "claude-code"
    ? CLAUDE_JUDGE_MODEL
    : id === "grok"
      ? GROK_JUDGE_MODEL
      : CODEX_JUDGE_MODEL;
const OUTPUT_LIMIT = 4096;

export interface HarnessRun {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdin: string;
  signal: AbortSignal;
}

export type JudgeFailReason =
  | "disabled"
  | "account-missing"
  | "not-ready"
  | "no-binary"
  | "version"
  | "refused"
  | "cooldown"
  | "spawn"
  | "auth"
  | "usage-limit"
  | "exit-nonzero"
  | "empty"
  | "timeout"
  | "aborted";
export type JudgeSpoilReason =
  | "partial-exit"
  | "overflow"
  | "blank"
  | "aborted-after-start"
  | "content-refused";
export type HarnessAttempt = { ms: number } & (
  | { kind: "answer"; text: string }
  | { kind: "failed"; reason: JudgeFailReason; exitCode?: number }
  | { kind: "spoiled"; reason: JudgeSpoilReason; exitCode?: number }
);
export interface HarnessAttemptLog {
  runtime: ManagedRuntimeId;
  accountId: string;
  model: string;
  source?: JudgeSource;
  result: HarnessAttempt["kind"];
  reason?: JudgeFailReason | JudgeSpoilReason;
  exitCode?: number;
  ms: number;
}

export interface HarnessJudgeOptions {
  /** The verified managed binary, or null when the runtime isn't installed. */
  binary(
    id: ManagedRuntimeId,
  ): Promise<string | { path: string; version?: string } | null>;
  /** The owner turned this harness on (DF-49). */
  enabled(id: ManagedRuntimeId): boolean;
  /** The account's environment, as its runs get it (`harnessEnv`). */
  env(id: ManagedRuntimeId, accountId: string): Record<string, string>;
  /**
   * OB-88: whether an explicitly selected harness account still exists. When false,
   * `forBrain` returns null (unavailable → escalate to human) instead of spawning.
   */
  accountExists?(id: ManagedRuntimeId, accountId: string): boolean;
  /**
   * OB-88: whether the harness account is currently ready (installed, signed in, not
   * refused). When false, the candidate fails closed without running the CLI.
   */
  accountReady?(id: ManagedRuntimeId, accountId: string): Promise<boolean>;
  accounts?(id: ManagedRuntimeId): string[];
  now?: () => number;
  onAccountBroken?: (id: ManagedRuntimeId, accountId: string) => void;
  onAttempt?: (log: HarnessAttemptLog) => void;
  /** Runs one turn; injected so tests never start a CLI. */
  run?(
    input: HarnessRun,
  ): Promise<{ code: number; stdout: string; stderr?: string } | null>;
}

/** One harness turn the judge may try: which CLI, whose account, model, and optional effort. */
export interface JudgeCandidate {
  id: ManagedRuntimeId;
  accountId: string;
  model: string;
  reasoning?: ReasoningEffort;
}

/** A model name as a CLI argument: no path, no whitespace, no shell syntax, no flag. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,127}$/;

/** Candidate for an explicitly configured Hub Approval Brain, or null if unsupported/off. */
function candidateForBrain(
  sent: BotBrain,
  enabled: (id: ManagedRuntimeId) => boolean,
  accountExists?: (id: ManagedRuntimeId, accountId: string) => boolean,
): JudgeCandidate | null {
  const brain = normalizeBrain(sent);
  if (brain.kind !== "harness" || !MANAGED.has(brain.runtimeId)) return null;
  const id = brain.runtimeId as ManagedRuntimeId;
  if (!enabled(id)) return null;
  const accountId = brain.accountId ?? "default";
  if (accountExists && !accountExists(id, accountId)) return null;
  const rawModel = brain.model ?? defaultModel(id);
  if (rawModel.startsWith("-")) return null;
  const model = rawModel.trim();
  if (!MODEL_ID.test(model)) return null;
  const reasoning = brain.reasoning
    ? ReasoningEffort.safeParse(brain.reasoning)
    : null;
  if (reasoning && !reasoning.success) return null;
  return {
    id,
    accountId,
    model,
    ...(reasoning?.success ? { reasoning: reasoning.data } : {}),
  };
}

async function spawnTurn(
  input: HarnessRun,
): Promise<{ code: number; stdout: string; stderr?: string } | null> {
  if (input.signal.aborted) return null;
  let child: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
  try {
    child = Bun.spawn(input.argv, {
      cwd: input.cwd,
      env: input.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: process.platform !== "win32",
    });
  } catch {
    return null;
  }
  const kill = () => {
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch {
      /* Already gone. */
    }
  };
  input.signal.addEventListener("abort", kill, { once: true });
  // A signal that fired before the listener was on (Sol, OB-07): stop now, or never.
  if (input.signal.aborted) kill();
  // Drain both pipes even when a child fills stderr before reading stdin.
  const drain = async (
    stream: ReadableStream<Uint8Array>,
    limit: number,
    onOverflow?: () => void,
  ) => {
    const reader = stream.getReader();
    const bytes = new Uint8Array(limit);
    let used = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, limit - used);
      bytes.set(chunk, used);
      used += chunk.length;
      if (chunk.length < value.length) onOverflow?.();
    }
    return new TextDecoder().decode(bytes.subarray(0, used));
  };
  let overflow = false;
  try {
    const [stdout, stderr, code] = await Promise.all([
      drain(child.stdout, OUTPUT_LIMIT, () => {
        overflow = true;
        kill();
      }),
      drain(child.stderr, 4096),
      child.exited,
      (async () => {
        child.stdin.write(input.stdin);
        await child.stdin.end();
      })().catch(() => {
        /* early exit, still inspect both pipes */
      }),
    ]);
    return { code: overflow ? -1 : code, stdout, stderr };
  } catch {
    kill();
    // A pipe error can hide a partial answer.
    return { code: -1, stdout: "", stderr: "" };
  } finally {
    input.signal.removeEventListener("abort", kill);
  }
}

const GROK_JUDGE_DISALLOWED_TOOLS = `${GROK_ACTING_TOOLS},web_search,x_search,WebSearch,XSearch,Bash,Edit,Write,Read,WebFetch,MCPTool`;

/**
 * Stages an isolated ephemeral HOME/GROK_HOME inside `cwd` for unsandboxed Grok judge turns,
 * copying only a regular non-symlink `auth.json` (0o600) so persistent bot-writable settings,
 * hooks, `.claude/`, or MCP configs can never execute during a review.
 */
async function isolateGrokEnv(
  cwd: string,
  baseEnv: Record<string, string>,
): Promise<Record<string, string>> {
  const ephemeralHome = join(cwd, "grok-home");
  const ephemeralGrokHome = join(ephemeralHome, ".grok");
  await mkdir(ephemeralGrokHome, { recursive: true, mode: 0o700 });
  const sourceGrokDir =
    baseEnv.GROK_HOME || (baseEnv.HOME ? join(baseEnv.HOME, ".grok") : "");
  if (sourceGrokDir) {
    const dirStat = await lstat(sourceGrokDir).catch(() => null);
    if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
      const srcAuth = join(sourceGrokDir, "auth.json");
      const authStat = await lstat(srcAuth).catch(() => null);
      if (authStat && !authStat.isSymbolicLink() && authStat.isFile()) {
        const bytes = await readFile(srcAuth).catch(() => null);
        if (bytes) {
          await writeFile(join(ephemeralGrokHome, "auth.json"), bytes, {
            mode: 0o600,
            flag: "wx",
          });
        }
      }
    }
  }
  return { ...baseEnv, HOME: ephemeralHome, GROK_HOME: ephemeralGrokHome };
}

const AUTH =
  /(Failed to authenticate|OAuth (?:session|token)[^\n]*(?:expired|refresh)|could not be refreshed|Not logged in|Please run \/?login|Invalid API key|authentication_error|You are not authenticated|not signed in|login required)/i;
const USAGE =
  /(usage limit|rate[- ]limit|quota|out of credits|\b429\b|\b402\b)/i;
const TRANSIENT =
  /(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network error|socket hang up|service unavailable|bad gateway|gateway timeout|\b502\b|\b503\b|\b504\b)/i;
function infraFailure(
  stdout: string,
  stderr: string,
): JudgeFailReason | undefined {
  if (
    stdout.trim().length > 1024 ||
    /\b(?:ALLOW|DENY|ESCALATE)\b/i.test(stdout)
  )
    return;
  const all = `${stdout}\n${stderr}`;
  if (AUTH.test(all)) return "auth";
  if (USAGE.test(all) || grokOutOfCredits(all)) return "usage-limit";
  if (TRANSIENT.test(all)) return "exit-nonzero";
  return;
}

export interface HarnessJudgeResolver {
  forBot(bot: Bot): ResolvedModel | null;
  forBrain(
    brain: BotBrain,
    fallback?: () => ResolvedModel | null,
  ): ResolvedModel | null;
  anyManaged(): ResolvedModel | null;
  judgesFor(bot: Bot): JudgeCandidate[];
  ownCandidateForBot(bot: Bot): JudgeCandidate | null;
  ownerHarnessCandidates(): JudgeCandidate[];
  candidateForBrain(brain: BotBrain): JudgeCandidate | null;
  isCooled(id: ManagedRuntimeId, accountId: string): boolean;
  attempt(
    candidate: JudgeCandidate,
    request: LlmRequest,
    source?: JudgeSource,
  ): Promise<HarnessAttempt>;
}
export function harnessJudgeResolver(
  options: HarnessJudgeOptions,
): HarnessJudgeResolver {
  const run = options.run ?? spawnTurn;
  const now = options.now ?? Date.now;
  const cooldown = new Map<string, number>();
  const isCooled = (id: ManagedRuntimeId, accountId: string) =>
    (cooldown.get(`${id}:${accountId}`) ?? 0) > now();
  const candidates = (brain?: Exclude<BotBrain, { kind: "api" }>) =>
    JUDGE_ORDER.filter(options.enabled).flatMap((id) => {
      const accounts = new Set([
        ...(brain?.runtimeId === id ? [brain.accountId] : []),
        "default",
        ...(options.accounts?.(id) ?? []),
      ]);
      return Array.from(accounts, (accountId) => ({
        id,
        accountId,
        model: defaultModel(id),
      }));
    });
  const judgesFor = (bot: Bot) =>
    bot.brain && bot.brain.kind !== "api" ? candidates(bot.brain) : [];
  const ownCandidateForBot = (bot: Bot): JudgeCandidate | null => {
    if (!bot.brain || bot.brain.kind === "api") return null;
    if (!MANAGED.has(bot.brain.runtimeId)) return null;
    const id = bot.brain.runtimeId as ManagedRuntimeId;
    if (!options.enabled(id)) return null;
    const accountId = bot.brain.accountId ?? "default";
    if (options.accountExists && !options.accountExists(id, accountId))
      return null;
    return { id, accountId, model: defaultModel(id) };
  };
  const explicit = (brain: BotBrain) =>
    candidateForBrain(brain, options.enabled, options.accountExists);

  const attempt: HarnessJudgeResolver["attempt"] = async (
    candidate,
    request,
    source,
  ) => {
    const { id, accountId, model } = candidate;
    const start = now();
    const budget = request.signal ?? AbortSignal.timeout(30_000);
    const signal = AbortSignal.any([budget, AbortSignal.timeout(15_000)]);
    const failed = (
      reason: JudgeFailReason,
      exitCode?: number,
    ): HarnessAttempt => ({
      kind: "failed",
      reason,
      ms: now() - start,
      ...(exitCode !== undefined ? { exitCode } : {}),
    });
    const spoiled = (
      reason: JudgeSpoilReason,
      exitCode?: number,
    ): HarnessAttempt => ({
      kind: "spoiled",
      reason,
      ms: now() - start,
      ...(exitCode !== undefined ? { exitCode } : {}),
    });
    const aborted = () =>
      failed(
        budget.aborted && budget.reason?.name !== "TimeoutError"
          ? "aborted"
          : "timeout",
      );
    const turn = async (): Promise<HarnessAttempt> => {
      if (!MANAGED.has(id) || !MODEL_ID.test(model)) return failed("refused");
      if (signal.aborted) return aborted();
      if (!options.enabled(id)) return failed("disabled");
      if (options.accountExists && !options.accountExists(id, accountId))
        return failed("account-missing");
      const ready = await options.accountReady?.(id, accountId);
      if (signal.aborted) return aborted();
      if (ready === false) return failed("not-ready");
      const found = await options.binary(id);
      if (signal.aborted) return aborted();
      if (!found) return failed("no-binary");
      const version = typeof found === "string" ? undefined : found.version;
      if (
        id === "grok" &&
        (!version || !GROK_JUDGE_TESTED_VERSION.test(version))
      )
        return failed("version");
      const binary = typeof found === "string" ? found : found.path;
      const content = (role: "user" | "system") =>
        request.messages
          .filter((m) => m.role === role)
          .map((m) => m.content)
          .join("\n");
      const system = content("system");
      const cwd = await mkdtemp(join(tmpdir(), "boky-judge-"));
      try {
        if (signal.aborted) return aborted();
        const answer = join(cwd, "answer.txt");
        const baseEnv = options.env(id, accountId);
        const childEnv =
          id === "grok" ? await isolateGrokEnv(cwd, baseEnv) : baseEnv;
        const argv =
          id === "grok"
            ? [
                binary,
                "-p",
                "--output-format",
                "plain",
                "--max-turns",
                "1",
                "--tools",
                "",
                "--disallowed-tools",
                GROK_JUDGE_DISALLOWED_TOOLS,
                "--permission-mode",
                "dontAsk",
                "--disable-web-search",
                "--no-memory",
                "--no-subagents",
                "--no-plan",
                "--no-auto-update",
                "--cwd",
                cwd,
                "--leader-socket",
                join(cwd, "leader.sock"),
                "--model",
                candidate.model,
                "--system-prompt-override",
                system,
              ]
            : id === "claude-code"
              ? [
                  binary,
                  "-p",
                  "--model",
                  candidate.model,
                  "--tools",
                  "",
                  "--strict-mcp-config",
                  "--setting-sources",
                  "",
                  "--no-session-persistence",
                  "--output-format",
                  "text",
                  "--system-prompt",
                  system,
                ]
              : [
                  binary,
                  "exec",
                  "--skip-git-repo-check",
                  "--ephemeral",
                  "--ignore-rules",
                  // No MCP servers or other settings from the account's config.toml: the judge
                  // must have no way to act (Sol, OB-07). Its sign-in stays.
                  "--ignore-user-config",
                  "-s",
                  "read-only",
                  "-c",
                  `model_reasoning_effort=${candidate.reasoning ?? "low"}`,
                  // As developer instructions, not in the message: in the message, Codex
                  // escalated plainly asked-for calls (OB-07, measured live).
                  "-c",
                  `developer_instructions=${system}`,
                  "-m",
                  candidate.model,
                  "-o",
                  answer,
                  "-",
                ];
        const out = await run({
          argv,
          cwd,
          env: childEnv,
          stdin: content("user"),
          signal,
        }).catch(() => null);
        const size =
          id === "codex"
            ? await stat(answer).then(
                (st) => st.size,
                () => 0,
              )
            : 0;
        if (out?.code === -1) return spoiled("overflow", -1);
        if (signal.aborted)
          return size || out?.stdout
            ? spoiled("aborted-after-start", out?.code)
            : aborted();
        if (size > 0 && out?.code !== 0)
          return spoiled("partial-exit", out?.code);
        if (!out) return failed("spawn");
        const { code, stdout, stderr = "" } = out;
        if (code !== 0) {
          if (REFUSAL_PATTERN.test(`${stdout}\n${stderr}`))
            return spoiled("content-refused", code);
          const infra = infraFailure(stdout, stderr);
          if (infra) return failed(infra, code);
          if (stdout.trim() === "" && stderr.trim() === "")
            return failed("exit-nonzero", code);
          return spoiled("partial-exit", code);
        }
        if (size > OUTPUT_LIMIT || stdout.length > OUTPUT_LIMIT)
          return spoiled("overflow", code);
        const text =
          id === "codex"
            ? await readFile(answer, "utf8").catch(() => "")
            : stdout;
        if (!text.trim()) return spoiled("blank", code);
        return { kind: "answer", text, ms: now() - start };
      } finally {
        await rm(cwd, { recursive: true, force: true }).catch(() => {});
      }
    };
    const result = await turn().catch(() =>
      signal.aborted ? aborted() : failed("spawn"),
    );
    const key = `${id}:${accountId}`;
    if (
      result.kind === "failed" &&
      (result.reason === "auth" || result.reason === "usage-limit")
    ) {
      cooldown.set(key, now() + (result.reason === "auth" ? 600_000 : 300_000));
      try {
        options.onAccountBroken?.(id, accountId);
      } catch {
        /* Cache invalidation must never abort approval fallback. */
      }
    } else if (result.kind === "answer") cooldown.delete(key);
    try {
      options.onAttempt?.({
        runtime: id,
        accountId,
        model,
        ...(source ? { source } : {}),
        result: result.kind,
        ms: result.ms,
        ...(result.kind === "answer"
          ? {}
          : {
              reason: result.reason,
              ...(result.exitCode !== undefined
                ? { exitCode: result.exitCode }
                : {}),
            }),
      });
    } catch {
      /* Telemetry must never abort approval fallback. */
    }
    return result;
  };
  const fromCandidates = (
    list: JudgeCandidate[],
    fallback?: () => ResolvedModel | null,
  ) => {
    if (!list.length) return null;
    const slots: JudgeSlot[] = list.map((candidate) => ({
      kind: "harness",
      candidate,
      source: "owner-harness",
    }));
    if (fallback)
      slots.push({
        kind: "api",
        provider: "fallback",
        model: "fallback",
        source: "requester",
        resolve: fallback,
      });
    return judgeChain(slots, { harness: { attempt, isCooled } });
  };
  return {
    attempt,
    isCooled,
    judgesFor,
    ownCandidateForBot,
    ownerHarnessCandidates: () => candidates(),
    candidateForBrain: explicit,
    forBot: (bot) => fromCandidates(judgesFor(bot)),
    forBrain(brain, fallback) {
      const candidate = explicit(brain);
      return candidate ? fromCandidates([candidate], fallback) : null;
    },
    anyManaged: () => fromCandidates(candidates()),
  };
}

export function harnessJudgeModel(
  options: HarnessJudgeOptions,
): (bot: Bot) => ResolvedModel | null {
  return harnessJudgeResolver(options).forBot;
}

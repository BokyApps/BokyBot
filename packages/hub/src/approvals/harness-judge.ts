/** Tool-less, single-turn Approval brain reviews on managed accounts (OB-07/87/88). */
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
  isApprovalChatModel,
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

export const CLAUDE_JUDGE_MODEL = "sonnet";
export const CODEX_JUDGE_MODEL = "gpt-5.6-luna";
export const GROK_JUDGE_MODEL = "grok-4.7";
export const GROK_JUDGE_TESTED_VERSION = /^1\.0\.\d+$/;
export const HARNESS_ATTEMPT_TIMEOUT_MS = 20_000;
const POST_KILL_DRAIN_GRACE_MS = 200;

function claudeEffort(reasoning?: ReasoningEffort): string {
  if (
    reasoning === "medium" ||
    reasoning === "high" ||
    reasoning === "xhigh" ||
    reasoning === "max"
  ) {
    return reasoning;
  }
  return "low";
}

const JUDGE_ORDER: readonly ManagedRuntimeId[] = [
  "claude-code",
  "codex",
  "grok",
];
const MANAGED = new Set<string>(JUDGE_ORDER);
const DEFAULT_MODELS: Partial<Record<ManagedRuntimeId, string>> = {
  "claude-code": CLAUDE_JUDGE_MODEL,
  codex: CODEX_JUDGE_MODEL,
  grok: GROK_JUDGE_MODEL,
};
const defaultModel = (id: ManagedRuntimeId): string =>
  DEFAULT_MODELS[id] ?? CODEX_JUDGE_MODEL;
const OUTPUT_LIMIT = 4096;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,127}$/;
const GROK_JUDGE_DISALLOWED_TOOLS = `${GROK_ACTING_TOOLS},web_search,x_search,WebSearch,XSearch,Bash,Edit,Write,Read,WebFetch,MCPTool`;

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
  binary(
    id: ManagedRuntimeId,
  ): Promise<string | { path: string; version?: string } | null>;
  enabled(id: ManagedRuntimeId): boolean;
  env(id: ManagedRuntimeId, accountId: string): Record<string, string>;
  accountExists?(id: ManagedRuntimeId, accountId: string): boolean;
  accountReady?(id: ManagedRuntimeId, accountId: string): Promise<boolean>;
  accounts?(id: ManagedRuntimeId): string[];
  now?: () => number;
  onAccountBroken?: (id: ManagedRuntimeId, accountId: string) => void;
  onAttempt?: (log: HarnessAttemptLog) => void;
  run?(
    input: HarnessRun,
  ): Promise<{ code: number; stdout: string; stderr?: string } | null>;
}

export interface JudgeCandidate {
  id: ManagedRuntimeId;
  accountId: string;
  model: string;
  reasoning?: ReasoningEffort;
}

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
  if (brain.model && !isApprovalChatModel(model)) return null;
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

async function drainStream(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  onOverflow?: () => void,
  stopSignal?: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const onStop = () => {
    void reader.cancel().catch(() => {});
  };
  if (stopSignal) {
    if (stopSignal.aborted) {
      onStop();
      return "";
    }
    stopSignal.addEventListener("abort", onStop, { once: true });
  }
  const bytes = new Uint8Array(limit);
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, limit - used);
      bytes.set(chunk, used);
      used += chunk.length;
      if (chunk.length < value.length) onOverflow?.();
    }
  } catch {
    /* Reader cancelled after abort/overflow grace window. */
  } finally {
    stopSignal?.removeEventListener("abort", onStop);
    reader.releaseLock();
  }
  return new TextDecoder().decode(bytes.subarray(0, used));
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
  const drainStop = new AbortController();
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleDrainStop = () => {
    if (drainTimer !== undefined || drainStop.signal.aborted) return;
    drainTimer = setTimeout(() => drainStop.abort(), POST_KILL_DRAIN_GRACE_MS);
  };
  input.signal.addEventListener("abort", kill, { once: true });
  if (input.signal.aborted) kill();
  let overflow = false;
  try {
    const [stdout, stderr, code] = await Promise.all([
      drainStream(
        child.stdout,
        OUTPUT_LIMIT,
        () => {
          overflow = true;
          kill();
        },
        drainStop.signal,
      ),
      drainStream(child.stderr, 4096, undefined, drainStop.signal),
      child.exited.then((exitCode) => {
        // Bound stream draining after child exit so a detached grandchild
        // holding stdout/stderr FDs cannot stall a valid reply past the timeout
        // (turning exitCode 0 into spoiled "aborted-after-start") or hang after SIGKILL.
        scheduleDrainStop();
        return exitCode;
      }),
      (async () => {
        child.stdin.write(input.stdin);
        await child.stdin.end();
      })().catch(() => {}),
    ]);
    return { code: overflow ? -1 : code, stdout, stderr };
  } catch {
    kill();
    return { code: -1, stdout: "", stderr: "" };
  } finally {
    if (drainTimer !== undefined) clearTimeout(drainTimer);
    if (input.signal.aborted || overflow || drainStop.signal.aborted) {
      kill();
    }
    input.signal.removeEventListener("abort", kill);
  }
}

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

function buildJudgeArgv(
  id: ManagedRuntimeId,
  binary: string,
  candidate: JudgeCandidate,
  system: string,
  cwd: string,
  answer: string,
  imagePaths: readonly string[] = [],
  claudeStreamJson = false,
): string[] {
  if (id === "grok") {
    return [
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
    ];
  }
  if (id === "claude-code") {
    return [
      binary,
      "-p",
      ...(claudeStreamJson ? ["--input-format", "stream-json"] : []),
      "--model",
      candidate.model,
      "--max-turns",
      "1",
      "--effort",
      claudeEffort(candidate.reasoning),
      "--disable-slash-commands",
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
    ];
  }
  return [
    binary,
    "exec",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-rules",
    "--ignore-user-config",
    "-s",
    "read-only",
    "-c",
    `model_reasoning_effort=${candidate.reasoning ?? "low"}`,
    "-c",
    `developer_instructions=${system}`,
    "-m",
    candidate.model,
    ...imagePaths.flatMap((p) => ["-i", p]),
    "-o",
    answer,
    "-",
  ];
}

const AUTH =
  /(Failed to authenticate|OAuth (?:session|token)[^\n]*(?:expired|refresh)|could not be refreshed|Not logged in|Please run \/?login|Invalid API key|authentication_error|You are not authenticated|not signed in|login required)/i;
const USAGE =
  /(usage limit|rate[- ]limit|quota|out of credits|\b429\b|\b402\b)/i;
const TRANSIENT =
  /(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network error|socket hang up|service unavailable|bad gateway|gateway timeout|\b502\b|\b503\b|\b504\b)/i;
const MODEL_UNAVAILABLE =
  /(model_not_found|model_not_in_accessible_catalog|not supported when using Codex|invalid model|unknown model|model ['"`]?[^\n'"`]+['"`]? (?:not found|does not exist|is not available))/i;

function infraFailure(
  stdout: string,
  stderr: string,
): JudgeFailReason | undefined {
  if (
    stdout.trim().length > 1024 ||
    /\b(?:ALLOW|DENY|ESCALATE)\b/i.test(stdout)
  ) {
    return;
  }
  const all = `${stdout}\n${stderr}`;
  if (AUTH.test(all)) return "auth";
  if (USAGE.test(all) || grokOutOfCredits(all)) return "usage-limit";
  if (MODEL_UNAVAILABLE.test(all)) return "exit-nonzero";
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
    if (options.accountExists && !options.accountExists(id, accountId)) {
      return null;
    }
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
    const signal = AbortSignal.any([
      budget,
      AbortSignal.timeout(HARNESS_ATTEMPT_TIMEOUT_MS),
    ]);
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
      if (options.accountExists && !options.accountExists(id, accountId)) {
        return failed("account-missing");
      }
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
      ) {
        return failed("version");
      }
      const binary = typeof found === "string" ? found : found.path;
      const content = (role: "user" | "system") =>
        request.messages
          .filter((m) => m.role === role)
          .map((m) => m.content)
          .join("\n");
      const userImages = request.messages.flatMap((m) =>
        m.role === "user" && m.images ? m.images : [],
      );
      const cwd = await mkdtemp(join(tmpdir(), "boky-judge-"));
      try {
        if (signal.aborted) return aborted();
        const answer = join(cwd, "answer.txt");
        const imagePaths: string[] = [];
        if (id === "codex" && userImages.length > 0) {
          for (let i = 0; i < userImages.length; i++) {
            const img = userImages[i];
            if (!img) continue;
            const ext = img.mediaType === "image/jpeg" ? "jpg" : "png";
            const imgPath = join(cwd, `input-${i}.${ext}`);
            await writeFile(imgPath, img.data, { mode: 0o600 });
            imagePaths.push(imgPath);
          }
        }
        const claudeStreamJson = id === "claude-code" && userImages.length > 0;
        const userText = content("user");
        const stdin = claudeStreamJson
          ? `${JSON.stringify({
              type: "user",
              message: {
                role: "user",
                content: [
                  ...(userText ? [{ type: "text", text: userText }] : []),
                  ...userImages.map((img) => ({
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: img.mediaType,
                      data: Buffer.from(img.data).toString("base64"),
                    },
                  })),
                ],
              },
            })}\n`
          : userText;
        const baseEnv = options.env(id, accountId);
        const childEnv =
          id === "grok" ? await isolateGrokEnv(cwd, baseEnv) : baseEnv;
        const out = await run({
          argv: buildJudgeArgv(
            id,
            binary,
            candidate,
            content("system"),
            cwd,
            answer,
            imagePaths,
            claudeStreamJson,
          ),
          cwd,
          env: childEnv,
          stdin,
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
        if (signal.aborted) {
          return size || out?.stdout.trim()
            ? spoiled("aborted-after-start", out?.code)
            : aborted();
        }
        if (size > 0 && out?.code !== 0)
          return spoiled("partial-exit", out?.code);
        if (!out) return failed("spawn");
        const { code, stdout, stderr = "" } = out;
        if (code !== 0) {
          if (REFUSAL_PATTERN.test(`${stdout}\n${stderr}`)) {
            return spoiled("content-refused", code);
          }
          const infra = infraFailure(stdout, stderr);
          if (infra) return failed(infra, code);
          if (stdout.trim() === "" && stderr.trim() === "") {
            return failed("exit-nonzero", code);
          }
          return spoiled("partial-exit", code);
        }
        if (size > OUTPUT_LIMIT || stdout.length > OUTPUT_LIMIT) {
          return spoiled("overflow", code);
        }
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
        /* Cache invalidation must never abort fallback. */
      }
    } else if (result.kind === "answer") {
      cooldown.delete(key);
    }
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
      /* Telemetry must never abort fallback. */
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
    if (fallback) {
      slots.push({
        kind: "api",
        provider: "fallback",
        model: "fallback",
        source: "requester",
        resolve: fallback,
      });
    }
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

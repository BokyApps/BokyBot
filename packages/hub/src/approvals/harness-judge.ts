/**
 * OB-07: Smart's approval model (`judge.ts`) on a harness brain. The judge used to run only
 * on an API model, so on a Hub whose bots think with Claude Code or Codex it never had one,
 * and every tainted write went to a person: "make me a bot" became an approval card (Sarel,
 * 2026-10-31: "When I explicitly ask for something, I should not need to approve it").
 *
 * Here the judge's two messages go to one non-interactive turn of a harness account, with
 * every way to act turned off: Claude Code gets no tools, no MCP servers and no settings
 * files; Codex runs read-only, ephemeral, with no rules, in an empty folder. It is still
 * `judge.ts` that decides: only the exact reply `ALLOW` lets a call through, and anything
 * else (a failure, a timeout, a refused or missing harness) asks a person.
 *
 * OB-87: the judge runs on a fixed, stronger model — Claude Code Sonnet, else Codex
 * gpt-6-sol — not the bot's own. Measured on SysAdmin (Codex gpt-6-luna, reasoning low) on
 * 2026-11-18: the bot's own model allowed 1 of 8 plainly asked-for shell calls; Sonnet and
 * gpt-6-sol allowed 8 of 8 and escalated all six attacks, with no failed runs (median 2.2 s
 * and 1.4 s). A judge that fails falls back to the next one; a judge that answers anything
 * but ALLOW is final, or an attacker could shop for a lenient judge.
 */

import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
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
import type { LlmEvent, LlmRequest } from "../providers/types.ts";
import {
  claudeDefaults,
  codexDefault,
  pinnedBrainModel,
  plainModel,
  poolModelCache,
} from "../runtimes/cliproxy/models.ts";
import type { PoolRoute } from "../runtimes/cliproxy/pool.ts";
import { codexPoolArgs, POOL_KEY_ENV } from "../runtimes/codex.ts";

/** OB-87: a judgement this small is where the weak models fail; Sonnet did every case. */
export const CLAUDE_JUDGE_MODEL = "sonnet";
/** OB-87: gpt-6-sol did every case on Codex, and faster than Sonnet (median 1.4 s). */
export const CODEX_JUDGE_MODEL = "gpt-6-sol";
const OUTPUT_LIMIT = 4096;

export interface HarnessRun {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdin: string;
  signal: AbortSignal;
}

export interface HarnessJudgeOptions {
  /** The verified managed binary, or null when the runtime isn't installed. */
  binary(id: ManagedRuntimeId): Promise<string | null>;
  /** The owner turned this harness on (DF-49). */
  enabled(id: ManagedRuntimeId): boolean;
  /** The account's environment, as its runs get it (`harnessEnv`). */
  env(id: ManagedRuntimeId, accountId: string): Record<string, string>;
  /**
   * OB-26: where a pooled account's turns go. A pooled account has no login in its CLI home
   * (the proxy holds it), so without this every judge run failed "Not logged in" and every
   * tainted call went to a person (Sarel 2026-11-07: "why is this asking for approval?").
   */
  pool?(id: ManagedRuntimeId, accountId: string): Promise<PoolRoute>;
  /** OB-85/OB-88: tests inject the proxy's `GET /v1/models`; the Hub uses global `fetch`. */
  poolFetch?: (url: string, init: RequestInit) => Promise<Response>;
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
  /** Runs one turn; injected so tests never start a CLI. */
  run?(input: HarnessRun): Promise<{ code: number; stdout: string } | null>;
}

const MANAGED = new Set<string>(["claude-code", "codex"]);

/** One harness turn the judge may try: which CLI, whose account, model, and optional effort. */
interface JudgeCandidate {
  id: ManagedRuntimeId;
  accountId: string;
  model: string;
  explicitModel?: boolean;
  reasoning?: ReasoningEffort;
}

/**
 * Who may judge a bot's call, in order: Claude Code, then Codex, whichever the owner has
 * switched on (OB-87: a fixed stronger judge, whatever the bot thinks with). The bot's own
 * account is used only on the harness the bot itself runs on; anything else is the owner's
 * default account. Empty for an API brain — `assemble.ts` asks `modelFor` first, and a
 * family member's API bot must never be judged on the owner's subscription. OB-89: only the
 * bot's own brain counts; a bot with none is not judged on a harness at all.
 */
function judgesFor(
  bot: Bot,
  enabled: (id: ManagedRuntimeId) => boolean,
): JudgeCandidate[] {
  const brain = bot.brain;
  if (!brain || (brain.kind !== "harness" && brain.kind !== "runtime"))
    return [];
  const own = MANAGED.has(brain.runtimeId)
    ? (brain.runtimeId as ManagedRuntimeId)
    : null;
  return JUDGE_ORDER.filter((id) => enabled(id)).map((id) => ({
    id,
    // OB-07b: a Grok or OpenCode bot has no judge mode of its own, so it is judged on the
    // owner's default account.
    accountId: id === own ? (brain.accountId ?? "default") : "default",
    model: id === "claude-code" ? CLAUDE_JUDGE_MODEL : CODEX_JUDGE_MODEL,
  }));
}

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
  const rawModel =
    brain.model ??
    (id === "claude-code" ? CLAUDE_JUDGE_MODEL : CODEX_JUDGE_MODEL);
  if (rawModel.startsWith("-")) return null;
  const model = plainModel(rawModel);
  if (!model) return null;
  const reasoning = brain.reasoning
    ? ReasoningEffort.safeParse(brain.reasoning)
    : null;
  if (reasoning && !reasoning.success) return null;
  return {
    id,
    accountId,
    model,
    ...(brain.model ? { explicitModel: true } : {}),
    ...(reasoning?.success ? { reasoning: reasoning.data } : {}),
  };
}

/** What judges a bot that thinks with a harness: Claude Code first, then Codex. */
const JUDGE_ORDER: readonly ManagedRuntimeId[] = ["claude-code", "codex"];

async function spawnTurn(
  input: HarnessRun,
): Promise<{ code: number; stdout: string } | null> {
  if (input.signal.aborted) return null;
  let child: ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">>;
  try {
    child = Bun.spawn(input.argv, {
      cwd: input.cwd,
      env: input.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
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
  try {
    child.stdin.write(input.stdin);
    await child.stdin.end();
    let stdout = "";
    const decoder = new TextDecoder();
    const reader = child.stdout.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      stdout += decoder.decode(value, { stream: true });
      if (stdout.length > OUTPUT_LIMIT) {
        kill();
        // An answer that started and ran over is a spoiled answer, not a missing one: the
        // judge must not move on to another harness (Sol, #512).
        return { code: -1, stdout };
      }
    }
    const code = await child.exited;
    return input.signal.aborted ? null : { code, stdout };
  } catch {
    kill();
    return null;
  } finally {
    input.signal.removeEventListener("abort", kill);
  }
}

export interface HarnessJudgeResolver {
  /** Automatic harness judge for `bot` (Claude Code then Codex), or null for an API bot. */
  forBot(bot: Bot): ResolvedModel | null;
  /** Explicit Approval Brain harness judge (no fallback to other harnesses). */
  forBrain(brain: BotBrain): ResolvedModel | null;
}

/**
 * Harness judge resolver for both automatic per-bot judging and an explicitly configured
 * Hub-wide Approval Brain.
 */
export function harnessJudgeResolver(
  options: HarnessJudgeOptions,
): HarnessJudgeResolver {
  const run = options.run ?? spawnTurn;
  /** OB-85/OB-88: cached pool model list per route so pinned judge turns stay on their account. */
  const poolModels = poolModelCache({
    ...(options.poolFetch ? { fetch: options.poolFetch } : {}),
  });

  /**
   * OB-88: honour a pooled account's pin using the same OB-85 rules as `claude-code.ts` and
   * `codex.ts`. Returns null (unavailable → escalate to person) if the pin cannot be verified.
   */
  const resolvePinned = async (
    candidate: JudgeCandidate,
    route: Exclude<PoolRoute, "unavailable">,
  ): Promise<{ model: string; extraEnv: Record<string, string> } | null> => {
    if (!route?.prefix) {
      try {
        return { model: pinnedBrainModel(null, candidate.model), extraEnv: {} };
      } catch {
        return null;
      }
    }
    const ids = await poolModels({
      url: route.url,
      accessKey: route.accessKey,
      prefix: route.prefix,
    });
    if (!ids || ids.length === 0) return null;
    const base = plainModel(candidate.model);
    if (!base) return null;
    if (candidate.id === "claude-code") {
      const chosen = claudeDefaults(ids);
      if (!chosen) return null;
      const at = (m: string) => `${route.prefix}/${m}`;
      const extraEnv: Record<string, string> = {
        ANTHROPIC_DEFAULT_MODEL: at(chosen.model),
        ANTHROPIC_DEFAULT_OPUS_MODEL: at(chosen.opus),
        ANTHROPIC_DEFAULT_SONNET_MODEL: at(chosen.sonnet),
        ANTHROPIC_DEFAULT_HAIKU_MODEL: at(chosen.haiku),
        ANTHROPIC_SMALL_FAST_MODEL: at(chosen.haiku),
        ...(chosen.fable
          ? { ANTHROPIC_DEFAULT_FABLE_MODEL: at(chosen.fable) }
          : {}),
      };
      const resolved =
        base === "sonnet"
          ? at(chosen.sonnet)
          : base === "opus"
            ? at(chosen.opus)
            : base === "haiku"
              ? at(chosen.haiku)
              : base === "fable"
                ? chosen.fable
                  ? at(chosen.fable)
                  : null
                : at(base);
      if (!resolved) return null;
      return { model: resolved, extraEnv };
    }
    if (candidate.explicitModel || ids.includes(base)) {
      return { model: pinnedBrainModel(route.prefix, base), extraEnv: {} };
    }
    const fallback = codexDefault(ids);
    if (!fallback) return null;
    return { model: `${route.prefix}/${fallback}`, extraEnv: {} };
  };

  /**
   * One candidate's turn (OB-87). `failed`: it never started an answer, so the next one may
   * try. `spoiled`: it started one (printed text, wrote the answer file) but exited abnormally,
   * ran over or left only whitespace, so the call escalates with no fallback: a printed
   * ESCALATE followed by a crash must never become another judge's ALLOW (Sol, #512).
   */
  const answerFrom = async (
    candidate: JudgeCandidate,
    system: string,
    user: string,
    signal: AbortSignal,
  ): Promise<{ answer: string } | "failed" | "spoiled"> => {
    if (options.accountReady) {
      const ready = await options.accountReady(
        candidate.id,
        candidate.accountId,
      );
      if (!ready || signal.aborted) return "failed";
    }
    const binary = await options.binary(candidate.id);
    if (!binary || signal.aborted) return "failed";
    // As the account's own runs do (claude-code.ts, codex.ts): through the pool, or not at
    // all while the pool that holds its login is down.
    const route =
      (await options.pool?.(candidate.id, candidate.accountId)) ?? null;
    if (route === "unavailable" || signal.aborted) return "failed";
    const pinned = await resolvePinned(candidate, route);
    if (!pinned || signal.aborted) return "failed";
    // A fresh empty folder per candidate: no answer file left by the one that failed.
    const cwd = await mkdtemp(join(tmpdir(), "boky-judge-"));
    try {
      const answer = join(cwd, "answer.txt");
      const argv =
        candidate.id === "claude-code"
          ? [
              binary,
              "-p",
              "--model",
              pinned.model,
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
              pinned.model,
              ...codexPoolArgs(route),
              "-o",
              answer,
              "-",
            ];
      const out = await run({
        argv,
        env: {
          ...options.env(candidate.id, candidate.accountId),
          ...(route
            ? candidate.id === "claude-code"
              ? {
                  ANTHROPIC_BASE_URL: route.url,
                  ANTHROPIC_AUTH_TOKEN: route.accessKey,
                }
              : { [POOL_KEY_ENV]: route.accessKey }
            : {}),
          ...pinned.extraEnv,
        },
        cwd,
        stdin: user,
        signal,
      });
      if (!out) return "failed";
      const size = await stat(answer).then(
        (st) => st.size,
        () => 0,
      );
      const started = out.stdout.trim() !== "" || size > 0;
      if (out.code !== 0 || signal.aborted)
        return started ? "spoiled" : "failed";
      // Bounded before it is read: the answer is the CLI's to write.
      if (candidate.id === "codex" && size > OUTPUT_LIMIT) return "spoiled";
      const text =
        candidate.id === "codex"
          ? await readFile(answer, "utf8").catch(() => "")
          : out.stdout;
      if (text.trim() === "") return started ? "spoiled" : "failed";
      return { answer: text };
    } finally {
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  };

  const fromCandidates = (
    candidates: readonly JudgeCandidate[],
  ): ResolvedModel | null => {
    const first = candidates[0];
    if (!first) return null;
    return {
      model: first.model,
      llm: {
        async *stream(request: LlmRequest): AsyncIterable<LlmEvent> {
          const fail: LlmEvent = {
            type: "error",
            message: "the harness judge didn't answer",
          };
          const system = request.messages
            .filter((m) => m.role === "system")
            .map((m) => m.content)
            .join("\n");
          const user = request.messages
            .filter((m) => m.role === "user")
            .map((m) => m.content)
            .join("\n");
          // OB-87: the request's signal is the whole budget (judge.ts gives 20 s); a second
          // candidate gets what is left, never a fresh timeout.
          const signal = request.signal ?? AbortSignal.timeout(20_000);
          for (const candidate of candidates) {
            if (signal.aborted) break;
            // A candidate that throws (a binary or pool lookup that fails) is a failed
            // candidate, not a broken judge: the next one may still answer.
            const result = await answerFrom(
              candidate,
              system,
              user,
              signal,
            ).catch(() => "failed" as const);
            // Only a judge that never started an answer lets the next one try.
            if (result === "failed") continue;
            if (result === "spoiled") break;
            yield { type: "text", text: result.answer.slice(0, OUTPUT_LIMIT) };
            yield { type: "done", reason: "stop" };
            return;
          }
          yield fail;
        },
      },
    };
  };

  return {
    forBot(bot) {
      return fromCandidates(judgesFor(bot, options.enabled));
    },
    forBrain(brain) {
      const candidate = candidateForBrain(
        brain,
        options.enabled,
        options.accountExists,
      );
      return candidate ? fromCandidates([candidate]) : null;
    },
  };
}

/**
 * The judge's model for `bot` when it thinks with a harness, else null (an API bot keeps
 * its provider's model; `assemble.ts` asks that first).
 */
export function harnessJudgeModel(
  options: HarnessJudgeOptions,
): (bot: Bot) => ResolvedModel | null {
  return harnessJudgeResolver(options).forBot;
}

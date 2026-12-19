// OB-69b: Claude Code headless WebSearch capability runner and adapter.
import { LIMITS } from "@bokybot/protocol";
import { claudeSupported } from "../runtimes/claude-code.ts";
import type { run } from "../runtimes/scan.ts";
import type { RuntimeInstall } from "../runtimes/types.ts";
import { clipOutput, stripInvisible } from "../tools/types.ts";
import {
  formatSearchHits,
  isPublicHttpUrl,
  parseCliJsonAnswer,
  runHarnessCli,
} from "./http.ts";
import {
  brainSourceAdapter,
  type CapabilitySourceAdapter,
  CapabilitySourceError,
  CLAUDE_DEFAULT_MODEL,
  type ClaudeRunInput,
} from "./sources.ts";

const DENIED = [
  "Bash",
  "BashOutput",
  "KillShell",
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "NotebookRead",
  "Glob",
  "Grep",
  "Task",
  "Agent",
  "TodoWrite",
  "WebFetch",
  "SlashCommand",
  "Skill",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
].join(",");

export const CLAUDE_SEARCH_INSTRUCTIONS = [
  "You are a web search tool. Use the WebSearch tool for the user's query.",
  "Reply with only a JSON array of at most 8 results, each an object with string fields",
  '"title", "url" and "snippet". Use only http or https links.',
  "No prose before or after the array, and no code fence.",
].join(" ");

const MAX_HITS = 8;

export interface ClaudeCapabilityOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  detect(): Promise<RuntimeInstall>;
  run?: typeof run;
  timeoutMs?: number;
}
export interface ClaudeSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export const parseClaudeAnswer = parseCliJsonAnswer;
export const formatClaudeHits = formatSearchHits;
export const safeSearchUrl = (value: unknown): string | null =>
  typeof value === "string" ? isPublicHttpUrl(value.trim()) : null;

function cleanLine(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = stripInvisible(value).replace(/\s+/g, " ").trim();
  return cleaned === "" ? null : cleaned.slice(0, max);
}

function parsedArray(text: string): unknown[] | null {
  const tryParse = (s: string) => {
    try {
      const v: unknown = JSON.parse(s);
      return Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(text);
  if (direct) return direct;
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  return start >= 0 && end > start
    ? tryParse(text.slice(start, end + 1))
    : null;
}

export function parseClaudeSearchHits(answer: string): ClaudeSearchHit[] {
  const rows = parsedArray(answer.trim());
  if (!rows) return [];
  const hits: ClaudeSearchHit[] = [];
  for (const row of rows.slice(0, MAX_HITS * 4)) {
    if (typeof row !== "object" || row === null) continue;
    const { title, url, snippet } = row as {
      title?: unknown;
      url?: unknown;
      snippet?: unknown;
    };
    const href = safeSearchUrl(url);
    if (!href) continue;
    hits.push({
      title: cleanLine(title, 300) ?? href,
      url: href,
      snippet: cleanLine(snippet, 2_000) ?? "",
    });
    if (hits.length >= MAX_HITS) break;
  }
  return hits;
}

export function claudeCapabilityRun(options: ClaudeCapabilityOptions) {
  return (input: ClaudeRunInput): Promise<string> =>
    runHarnessCli({
      dataDir: options.dataDir,
      env: options.env,
      runtimeId: "claude-code",
      runtimeLabel: "Claude Code",
      accountId: input.accountId,
      prefix: "claude-",
      detect: options.detect,
      checkInstall(install) {
        if (!claudeSupported(install.version))
          throw new CapabilitySourceError(
            "capability_unavailable",
            "this Claude Code version is too old; update it in Settings",
          );
      },
      ...(options.run && { runCli: options.run }),
      timeoutMs: options.timeoutMs ?? 60_000,
      signal: input.signal,
      extraEnv: {
        CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      },
      buildArgs: (path) => [
        path,
        "-p",
        "--output-format",
        "json",
        "--tools",
        "WebSearch",
        "--allowedTools",
        "WebSearch",
        "--disallowedTools",
        DENIED,
        "--permission-mode",
        "dontAsk",
        "--strict-mcp-config",
        "--setting-sources",
        "",
        "--no-session-persistence",
        "--max-turns",
        "3",
        "--append-system-prompt",
        CLAUDE_SEARCH_INSTRUCTIONS,
        "--",
        input.query,
      ],
      onCancel: () =>
        new CapabilitySourceError(
          "cancelled",
          "The Claude search was cancelled.",
        ),
      onTimeout: () =>
        new CapabilitySourceError("timeout", "Claude did not answer in time"),
      onOutput(out) {
        if (out.code !== 0)
          throw new CapabilitySourceError(
            "capability_failed",
            "Claude Code could not answer; sign in to Claude Code again",
          );
        const answer = parseCliJsonAnswer(out.stdout);
        if (!answer)
          throw new CapabilitySourceError(
            "capability_failed",
            "Claude returned an answer this Hub could not read",
          );
        return answer;
      },
    });
}

export function claudeSearchAdapter(options: {
  run: (input: ClaudeRunInput) => Promise<string>;
  timeoutMs?: number;
}): CapabilitySourceAdapter {
  return brainSourceAdapter({
    slot: "web_search",
    model: CLAUDE_DEFAULT_MODEL,
    timeoutMs: options.timeoutMs ?? 60_000,
    runtimeId: "claude-code",
    skipOnAbort: true,
    cancelMsg: "The Claude search was cancelled.",
    timeoutMsg: "The Claude search timed out.",
    failMsg: "The Claude search failed",
    async execute(query, accountId, signal) {
      const answer = await options.run({ accountId, query, signal });
      if (answer.trim() === "")
        throw new CapabilitySourceError(
          "capability_failed",
          "Claude returned no answer",
        );
      const hits = parseClaudeSearchHits(answer);
      const text =
        hits.length > 0 ? formatClaudeHits(hits) : stripInvisible(answer);
      return { status: "ok", ...clipOutput(text, LIMITS.toolOutput) };
    },
  });
}

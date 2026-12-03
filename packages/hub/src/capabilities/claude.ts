/**
 * OB-69b: a Claude Code web search through the `claude` CLI the brain already uses.
 *
 * The CLI is the client (`docs/design/capability-sources.md`): it runs in the account's
 * own home, with the Hub's child-env allow-list, a private empty cwd, and only Claude's
 * own `WebSearch` tool. The query is the one positional argument after `--`, so a query
 * that starts with a dash can never become a flag. Its answer is untrusted model text,
 * not the provider's structured hit list: the adapter asks for a JSON array of results and
 * parses it defensively, and anything else becomes one plain text result.
 *
 * A subscription login belongs to the Hub owner (DF-35/36); the capability service refuses
 * another user's or a shared bot's run before this module is reached. A pooled account has
 * no login in its home (OB-26), so the CLI is pointed at the proxy exactly as a judge run
 * is (`approvals/harness-judge.ts`); the proxy key reaches only that loopback origin.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { LIMITS } from "@bokybot/protocol";
import { claudeSupported } from "../runtimes/claude-code.ts";
import type { PoolRoute } from "../runtimes/cliproxy/pool.ts";
import { harnessEnv, run } from "../runtimes/scan.ts";
import type { RuntimeInstall } from "../runtimes/types.ts";
import { clipOutput, stripInvisible, toolError } from "../tools/types.ts";
import {
  type CapabilitySourceAdapter,
  CapabilitySourceError,
  CLAUDE_DEFAULT_MODEL,
  type ClaudeRunInput,
  parseBrainId,
  pinnedAccount,
} from "./sources.ts";

/**
 * Tools a search run must never get: everything that reads, writes, fetches a page or
 * runs a command. `--tools WebSearch` already limits the built-in set; this denylist is
 * the second lock, and `--strict-mcp-config` plus `--setting-sources ""` remove MCP
 * servers and settings files that could add tools back.
 */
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

/**
 * What the model is told in the system prompt, never in the query: a query that tries to
 * change the output shape still cannot change the tool policy (that is argv).
 */
export const CLAUDE_SEARCH_INSTRUCTIONS = [
  "You are a web search tool. Use the WebSearch tool for the user's query.",
  "Reply with only a JSON array of at most 8 results, each an object with string fields",
  '"title", "url" and "snippet". Use only http or https links.',
  "No prose before or after the array, and no code fence.",
].join(" ");

/** At most this many hits are shown; the rest of a long answer is dropped. */
const MAX_HITS = 8;
const MAX_TITLE = 300;
const MAX_SNIPPET = 2_000;
const MAX_URL = 4_000;

export interface ClaudeCapabilityOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  /** The Claude Code runtime's detect, so this uses the same installed binary. */
  detect(): Promise<RuntimeInstall>;
  /** OB-26: the proxy route for a pooled account; null or absent when it signs in itself. */
  pool?(accountId: string): Promise<PoolRoute>;
  /** Tests inject a fake CLI. */
  run?: typeof run;
  timeoutMs?: number;
}

/** A result Claude's prose was asked to carry; validated before anything shows it. */
export interface ClaudeSearchHit {
  title: string;
  url: string;
  snippet: string;
}

/** `claude -p --output-format json` prints one object; take the answer, never raw output. */
export function parseClaudeAnswer(stdout: string): string | null {
  const parsed = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const whole = parsed(stdout.trim());
  const candidates = [whole];
  if (!whole) {
    for (const line of stdout.split("\n")) {
      const value = parsed(line.trim());
      if (value) candidates.push(value);
    }
  }
  for (const value of candidates) {
    if (typeof value !== "object" || value === null) continue;
    const row = value as {
      is_error?: unknown;
      result?: unknown;
      text?: unknown;
    };
    if (row.is_error === true) continue;
    const answer =
      typeof row.result === "string"
        ? row.result
        : typeof row.text === "string"
          ? row.text
          : "";
    if (answer.trim() !== "") return answer;
  }
  return null;
}

/** One clean line: no hidden characters, no control characters, at most `max` chars. */
function cleanLine(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = stripInvisible(value).replace(/\s+/g, " ").trim();
  return cleaned === "" ? null : cleaned.slice(0, max);
}

/**
 * A hit's URL must be a plain http(s) address: no other scheme (which a chat could turn
 * into an action), no credentials in the authority, and short enough to show.
 */
export function safeSearchUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_URL) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function parsedArray(text: string): unknown[] | null {
  try {
    const value: unknown = JSON.parse(text);
    if (Array.isArray(value)) return value;
  } catch {
    /* Prose or a fence around the array; try the outermost brackets below. */
  }
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Claude's answer as a hit list, defensively (`docs/design/capability-sources.md`): the
 * model was asked for one, but it returns prose. A row without a usable http(s) URL is
 * dropped; a title falls back to the URL; the count and every field are capped.
 */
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
    const name = cleanLine(title, MAX_TITLE) ?? href;
    hits.push({
      title: name,
      url: href,
      snippet: cleanLine(snippet, MAX_SNIPPET) ?? "",
    });
    if (hits.length >= MAX_HITS) break;
  }
  return hits;
}

/** The hit list as the one-line-per-result shape the vault backends use. */
export function formatClaudeHits(hits: readonly ClaudeSearchHit[]): string {
  return hits
    .map(
      (hit, index) =>
        `${index + 1}. [${hit.title.replace(/[[\]]/g, "")}](${hit.url})${
          hit.snippet ? `\n   ${hit.snippet}` : ""
        }`,
    )
    .join("\n");
}

export function claudeCapabilityRun(options: ClaudeCapabilityOptions) {
  const runCli = options.run ?? run;
  const timeoutMs = options.timeoutMs ?? 60_000;
  return async (input: ClaudeRunInput): Promise<string> => {
    const install = await options.detect();
    if (!install.path)
      throw new CapabilitySourceError(
        "capability_unavailable",
        "Claude Code is not installed on this Hub",
      );
    if (!claudeSupported(install.version))
      throw new CapabilitySourceError(
        "capability_unavailable",
        "this Claude Code version is too old; update it in Settings",
      );
    // A pooled account's login is in the proxy, not in its CLI home (OB-26). The judge
    // takes the same route, and the access key goes only to the proxy's loopback origin.
    const route = (await options.pool?.(input.accountId)) ?? null;
    if (route === "unavailable")
      throw new CapabilitySourceError(
        "capability_unavailable",
        "the subscription proxy that holds this Claude sign-in is off; turn it on in Settings",
      );
    const root = join(options.dataDir, "capability-runs");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(join(root, "claude-"));
    const args = [
      install.path,
      "-p",
      "--output-format",
      "json",
      // Search-only in three layers: the available set, the pre-approved set, and a
      // denylist for everything else. MCP servers and settings files cannot add a tool.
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
      // A search is a tool call or two and an answer; a loop that keeps thinking is a failure.
      "--max-turns",
      "3",
      "--append-system-prompt",
      CLAUDE_SEARCH_INSTRUCTIONS,
      // End of options: the query stays a positional argument, even if it starts with "-".
      "--",
      input.query,
    ];
    try {
      const out = await runCli(
        args,
        {
          ...harnessEnv(
            options.dataDir,
            options.env,
            "claude-code",
            input.accountId,
          ),
          // The account's own runs set these (runtimes/claude-code.ts): an `@file` in the
          // query must not be inlined before any tool check, and a child must never inherit
          // the proxy token.
          CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
          CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
          ...(route
            ? {
                ANTHROPIC_BASE_URL: route.url,
                ANTHROPIC_AUTH_TOKEN: route.accessKey,
              }
            : {}),
        },
        timeoutMs,
        { cwd, signal: input.signal },
      );
      if (!out) {
        if (input.signal.aborted)
          throw new CapabilitySourceError(
            "cancelled",
            "The Claude search was cancelled.",
          );
        throw new CapabilitySourceError(
          "timeout",
          "Claude did not answer in time",
        );
      }
      if (out.code !== 0)
        throw new CapabilitySourceError(
          "capability_failed",
          "Claude Code could not answer; sign in to Claude Code again",
        );
      const answer = parseClaudeAnswer(out.stdout);
      if (!answer)
        throw new CapabilitySourceError(
          "capability_failed",
          "Claude returned an answer this Hub could not read",
        );
      return answer;
    } finally {
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  };
}

/**
 * Claude's `WebSearch` as a `web_search` source. The model answers in text, so a valid
 * JSON hit list is shown as one line per result; anything else is the answer as a single
 * plain result. Both paths are untrusted, cleaned and clipped, never raw CLI output.
 */
export function claudeSearchAdapter(options: {
  run: (input: ClaudeRunInput) => Promise<string>;
  timeoutMs?: number;
}): CapabilitySourceAdapter {
  return {
    slot: "web_search",
    models: () => [CLAUDE_DEFAULT_MODEL],
    async run(input, ctx) {
      const query = typeof input.text === "string" ? input.text.trim() : "";
      if (!query) return toolError("invalid_input", "text is required");
      if (ctx.source.kind !== "brain")
        return toolError(
          "capability_unavailable",
          "the selected source is not a brain",
        );
      const brain = parseBrainId(ctx.source.brainId);
      if (brain?.runtimeId !== "claude-code")
        return toolError(
          "capability_unavailable",
          "the selected brain could not be read",
        );
      const signal = AbortSignal.any([
        ctx.signal,
        AbortSignal.timeout(options.timeoutMs ?? 60_000),
      ]);
      // A cancelled run must not start a child. The runner would see an aborted signal,
      // but the CLI's own flags never need to be built for a dead call.
      if (ctx.signal.aborted)
        return toolError("cancelled", "The Claude search was cancelled.");
      try {
        const answer = await options.run({
          accountId: brain.accountId,
          query,
          signal,
          ...(pinnedAccount(ctx.selection)
            ? { pinAccountId: pinnedAccount(ctx.selection) }
            : {}),
        });
        if (answer.trim() === "")
          throw new CapabilitySourceError(
            "capability_failed",
            "Claude returned no answer",
          );
        const hits = parseClaudeSearchHits(answer);
        const text =
          hits.length > 0 ? formatClaudeHits(hits) : stripInvisible(answer);
        return { status: "ok", ...clipOutput(text, LIMITS.toolOutput) };
      } catch (e) {
        if (e instanceof CapabilitySourceError)
          return toolError(e.code, e.message);
        if (ctx.signal.aborted)
          return toolError("cancelled", "The Claude search was cancelled.");
        if (signal.aborted)
          return toolError("timeout", "The Claude search timed out.");
        return toolError("capability_failed", "The Claude search failed");
      }
    },
  };
}

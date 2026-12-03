import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bokybot/protocol";
import type { run } from "../runtimes/scan.ts";
import type { RuntimeInstall } from "../runtimes/types.ts";
import {
  claudeCapabilityRun,
  claudeSearchAdapter,
  formatClaudeHits,
  parseClaudeAnswer,
  parseClaudeSearchHits,
} from "./claude.ts";
import type { CapabilitySourceContext } from "./sources.ts";
import { CapabilitySourceError } from "./sources.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});
const install: RuntimeInstall = {
  status: "managed",
  path: "/usr/bin/claude",
  version: "2.1.323",
};
const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "boky-claude-cap-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const arg = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];
const answer = (text: string) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
  });

test("a Claude web search runs the CLI in the account's home with only the web tool and the query after --", async () => {
  const dir = dataDir();
  const calls: {
    argv: string[];
    env: Record<string, string>;
    timeoutMs: number;
    options?: { cwd?: string; signal?: AbortSignal };
  }[] = [];
  const fake: typeof run = async (argv, env, timeoutMs, options) => {
    calls.push({
      argv,
      env,
      timeoutMs,
      ...(options ? { options } : {}),
    });
    return {
      code: 0,
      stdout: answer(
        '[{"title":"A result","url":"https://example.com/a","snippet":"A snippet"}]',
      ),
    };
  };
  const runner = claudeCapabilityRun({
    dataDir: dir,
    env: {
      PATH: "/usr/bin",
      BOKY_TOKEN: "hub-token",
      BOKY_NODE_TOKEN: "node-token",
      ANTHROPIC_API_KEY: "sk-ant-hub",
      GH_TOKEN: "gh-token",
    },
    detect: async () => install,
    run: fake,
  });
  const signal = AbortSignal.timeout(1000);
  await expect(
    runner({ accountId: "work", query: "the news", signal }),
  ).resolves.toBe(
    '[{"title":"A result","url":"https://example.com/a","snippet":"A snippet"}]',
  );
  const call = calls[0];
  if (!call) throw new Error("the CLI was not run");
  expect(call.argv[0]).toBe("/usr/bin/claude");
  expect(call.argv).toContain("-p");
  expect(arg(call.argv, "--output-format")).toBe("json");
  expect(arg(call.argv, "--tools")).toBe("WebSearch");
  expect(arg(call.argv, "--allowedTools")).toBe("WebSearch");
  for (const denied of ["Bash", "Read", "Write", "Edit", "WebFetch", "Task"]) {
    expect(arg(call.argv, "--disallowedTools")).toContain(denied);
  }
  expect(arg(call.argv, "--disallowedTools")).not.toContain("WebSearch");
  expect(arg(call.argv, "--permission-mode")).toBe("dontAsk");
  expect(call.argv).toContain("--strict-mcp-config");
  expect(call.argv).toContain("--no-session-persistence");
  expect(arg(call.argv, "--setting-sources")).toBe("");
  expect(arg(call.argv, "--max-turns")).toBe("3");
  expect(arg(call.argv, "--append-system-prompt")).toContain("WebSearch");
  expect(arg(call.argv, "--append-system-prompt")).toContain("JSON array");
  expect(call.argv.at(-2)).toBe("--");
  expect(call.argv.at(-1)).toBe("the news");
  expect(call.options?.signal).toBe(signal);
  expect(call.env.PATH).toBe("/usr/bin");
  expect(call.env.HOME).toEndWith("runtimes/claude-code/accounts/work/shell");
  expect(call.env.CLAUDE_CONFIG_DIR).toEndWith(
    "runtimes/claude-code/accounts/work/home",
  );
  expect(call.env.DISABLE_AUTOUPDATER).toBe("1");
  expect(call.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
  expect(call.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
  for (const secret of [
    "BOKY_TOKEN",
    "BOKY_NODE_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "GH_TOKEN",
  ]) {
    expect(call.env[secret]).toBeUndefined();
  }
  expect(existsSync(call.options?.cwd ?? "")).toBe(false);
});

test("a query that looks like a flag stays one positional argument after --", async () => {
  const dir = dataDir();
  let seen: string[] = [];
  const fake: typeof run = async (argv) => {
    seen = argv;
    return { code: 0, stdout: answer("plain answer") };
  };
  const query = "--dangerously-skip-permissions; rm -rf /";
  await claudeCapabilityRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    run: fake,
  })({
    accountId: "default",
    query,
    signal: AbortSignal.timeout(1000),
  });
  expect(seen.at(-2)).toBe("--");
  expect(seen.at(-1)).toBe(query);
  expect(seen.filter((value) => value === query)).toHaveLength(1);
});

test("a pooled Claude account reaches the subscription proxy, not a missing CLI login", async () => {
  const dir = dataDir();
  let seen: Record<string, string> = {};
  const fake: typeof run = async (_argv, env) => {
    seen = env;
    return { code: 0, stdout: answer("plain answer") };
  };
  const runner = claudeCapabilityRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    pool: async () => ({
      url: "http://127.0.0.1:8317",
      accessKey: "proxy-access-key",
      prefix: null,
    }),
    run: fake,
  });
  await runner({
    accountId: "default",
    query: "q",
    signal: AbortSignal.timeout(1000),
  });
  expect(seen.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8317");
  expect(seen.ANTHROPIC_AUTH_TOKEN).toBe("proxy-access-key");
  expect(seen.ANTHROPIC_API_KEY).toBeUndefined();
});

test("a pooled account whose proxy is down is refused before a child starts", async () => {
  let started = false;
  const runner = claudeCapabilityRun({
    dataDir: dataDir(),
    env: {},
    detect: async () => install,
    pool: async () => "unavailable",
    run: async () => {
      started = true;
      return null;
    },
  });
  await expect(
    runner({
      accountId: "default",
      query: "q",
      signal: AbortSignal.timeout(1000),
    }),
  ).rejects.toThrow("subscription proxy");
  expect(started).toBe(false);
});

test("a missing or too-old Claude reports it plainly and never starts a child", async () => {
  let started = false;
  const fake: typeof run = async () => {
    started = true;
    return null;
  };
  const missing = claudeCapabilityRun({
    dataDir: dataDir(),
    env: {},
    detect: async () => ({ status: "missing" }),
    run: fake,
  });
  await expect(
    missing({
      accountId: "default",
      query: "q",
      signal: AbortSignal.timeout(1000),
    }),
  ).rejects.toThrow("not installed");
  const old = claudeCapabilityRun({
    dataDir: dataDir(),
    env: {},
    detect: async () => ({
      status: "managed",
      path: "/usr/bin/claude",
      version: "2.1.100",
    }),
    run: fake,
  });
  await expect(
    old({
      accountId: "default",
      query: "q",
      signal: AbortSignal.timeout(1000),
    }),
  ).rejects.toThrow("too old");
  expect(started).toBe(false);
});

test("a cancellation, a failed CLI and unreadable output each become a fixed error", async () => {
  const dir = dataDir();
  const runner = (out: Awaited<ReturnType<typeof run>>) =>
    claudeCapabilityRun({
      dataDir: dir,
      env: {},
      detect: async () => install,
      run: async () => out,
    });
  const controller = new AbortController();
  controller.abort();
  await expect(
    runner(null)({
      accountId: "default",
      query: "q",
      signal: controller.signal,
    }),
  ).rejects.toThrow("cancelled");
  await expect(
    runner({ code: 1, stdout: "" })({
      accountId: "default",
      query: "q",
      signal: AbortSignal.timeout(1000),
    }),
  ).rejects.toThrow("sign in");
  await expect(
    runner({ code: 0, stdout: "not json" })({
      accountId: "default",
      query: "q",
      signal: AbortSignal.timeout(1000),
    }),
  ).rejects.toBeInstanceOf(CapabilitySourceError);
});

test("the answer parser takes the result text and never an error object", () => {
  expect(parseClaudeAnswer(answer("hello"))).toBe("hello");
  expect(parseClaudeAnswer('{"type":"result","text":"hi there"}')).toBe(
    "hi there",
  );
  expect(
    parseClaudeAnswer(
      'warning\n{"type":"result","is_error":true,"result":"bad"}',
    ),
  ).toBeNull();
  expect(parseClaudeAnswer("not json")).toBeNull();
});

test("the hit parser takes an array from prose or a fence and drops every unsafe row", () => {
  const hits = parseClaudeSearchHits(
    [
      "Here are the results:",
      "```json",
      JSON.stringify([
        {
          title: " Safe ",
          url: "HTTPS://Example.com/a",
          snippet: "A snippet",
        },
        { title: "Script", url: "javascript:alert(1)" },
        { title: "File", url: "file:///etc/passwd" },
        { title: "Credentials", url: "https://user:pass@example.com/x" },
        { title: "No URL", snippet: "nothing to open" },
        "not a row",
      ]),
      "```",
    ].join("\n"),
  );
  expect(hits).toEqual([
    {
      title: "Safe",
      url: "https://example.com/a",
      snippet: "A snippet",
    },
  ]);
  expect(
    parseClaudeSearchHits(
      '[{"title":"Plain","url":"http://example.com/b","snippet":""}]',
    ),
  ).toEqual([{ title: "Plain", url: "http://example.com/b", snippet: "" }]);
  expect(parseClaudeSearchHits("not json at all")).toEqual([]);
  expect(parseClaudeSearchHits('{"title":"an object, not an array"}')).toEqual(
    [],
  );
});

test("the hit list is capped in count and in every field", () => {
  const many = Array.from({ length: 12 }, (_, i) => ({
    title: `Result ${i}`,
    url: `https://example.com/${i}`,
    snippet: `${"s".repeat(5_000)}`,
  }));
  const hits = parseClaudeSearchHits(JSON.stringify(many));
  expect(hits).toHaveLength(8);
  expect(hits[0]?.snippet.length).toBe(2_000);
  const long = parseClaudeSearchHits(
    JSON.stringify([
      { title: "t".repeat(400), url: "https://example.com/long", snippet: "" },
    ]),
  );
  expect(long[0]?.title.length).toBe(300);
});

test("a hit list formats one line per result and a title cannot break the link", () => {
  expect(
    formatClaudeHits([
      {
        title: "A [bracketed] title",
        url: "https://example.com/a",
        snippet: "A snippet",
      },
    ]),
  ).toBe("1. [A bracketed title](https://example.com/a)\n   A snippet");
});

const ctx = (
  options: {
    signal?: AbortSignal;
    source?: CapabilitySourceContext["source"];
  } = {},
): CapabilitySourceContext => ({
  userId: newId("user"),
  source: options.source ?? {
    kind: "brain",
    brainId: "harness:claude-code:default",
  },
  label: "Claude Code",
  selection: { model: "default" },
  tainted: false,
  signal: options.signal ?? AbortSignal.timeout(1000),
});

test("a Claude hit list becomes numbered results, and prose stays one plain result", async () => {
  const hits = claudeSearchAdapter({
    run: async () =>
      'Sure!\n[{"title":"A","url":"https://example.com/a","snippet":"S"}]',
  });
  expect(await hits.run({ text: "news" }, ctx())).toEqual({
    status: "ok",
    output: "1. [A](https://example.com/a)\n   S",
    truncated: false,
  });
  const prose = claudeSearchAdapter({
    run: async () => "The web says it will rain.",
  });
  expect(await prose.run({ text: "weather" }, ctx())).toEqual({
    status: "ok",
    output: "The web says it will rain.",
    truncated: false,
  });
  const empty = claudeSearchAdapter({ run: async () => "   " });
  expect(await empty.run({ text: "weather" }, ctx())).toEqual({
    status: "error",
    output: "Claude returned no answer",
    truncated: false,
    error: { code: "capability_failed", message: "Claude returned no answer" },
  });
});

test("a Claude search that times out or is cancelled says so, in fixed words", async () => {
  const slow = claudeSearchAdapter({
    timeoutMs: 5,
    run: (input) =>
      new Promise((_resolve, reject) => {
        input.signal.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        );
      }),
  });
  const timedOut = await slow.run({ text: "q" }, ctx());
  expect(timedOut.status).toBe("error");
  expect(timedOut.error?.code).toBe("timeout");
  expect(timedOut.error?.message).not.toContain("aborted");

  const controller = new AbortController();
  controller.abort();
  const cancelled = await slow.run(
    { text: "q" },
    ctx({ signal: controller.signal }),
  );
  expect(cancelled.status).toBe("error");
  expect(cancelled.error?.code).toBe("cancelled");

  const refused = await claudeSearchAdapter({
    run: async () => "answer",
  }).run(
    { text: "q" },
    ctx({ source: { kind: "brain", brainId: "harness:grok:default" } }),
  );
  expect(refused.status).toBe("error");
  expect(refused.error?.code).toBe("capability_unavailable");
});

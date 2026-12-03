/**
 * OB-85's abuse cases: pinning a brain to one pooled account is not a way to reach another.
 * These tests fail if any of these regress:
 *
 * - a model naming another account's prefix never reaches a CLI as such: the brain's own
 *   prefix is the only one added, and a plain-name brain strips what a caller supplied;
 * - a shared bot cannot use the Hub owner's pinned subscription brain at all;
 * - the proxy's per-run access key never appears in an event, a log line or an error
 *   sentence, including when the model list cannot be read.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bokybot/protocol";
import { createLogger } from "../../packages/hub/src/log.ts";
import {
  type ClaudeQueryFn,
  claudeCodeRuntime,
} from "../../packages/hub/src/runtimes/claude-code.ts";
import { codexRuntime } from "../../packages/hub/src/runtimes/codex.ts";
import { fakeCodex } from "../../packages/hub/src/runtimes/fake-codex.ts";
import { RuntimeRefused } from "../../packages/hub/src/runtimes/types.ts";

/** The SDK's `Options`, without reaching into packages/hub's own node_modules. */
type Started = Parameters<ClaudeQueryFn>[0]["options"];

const data = realpathSync(mkdtempSync(join(tmpdir(), "sec-pinned-")));
const bot = realpathSync(mkdtempSync(join(tmpdir(), "sec-pinned-bot-")));
afterAll(() => {
  rmSync(data, { recursive: true, force: true });
  rmSync(bot, { recursive: true, force: true });
});
const ACCESS = "a".repeat(64);
const CLAUDE_IDS = (prefix: string) =>
  ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"].map(
    (id) => `${prefix}/${id}`,
  );
const answer = (ids: string[]) =>
  new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
    status: 200,
  });
const mcp = {
  listTools: () => [],
  callTool: async () => ({ content: [] }),
  stdio: () => ({ command: "/bun", args: [], env: {} }),
  close: () => {},
};
const baseSpec = (over: Record<string, unknown> = {}) => ({
  botId: newId("bot"),
  conversationId: newId("conversation"),
  cwd: bot,
  roots: [bot],
  sandbox: { writableRoots: [bot], deny: [data] },
  instructions: "rules",
  mcp,
  ownerOnly: true,
  approve: async () => "allow" as const,
  ...over,
});

function claude(
  poolFetch: (url: string, init: RequestInit) => Promise<Response>,
  ownerOnly = () => true,
) {
  const started: Started[] = [];
  const control: string[] = [];
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line) });
  const query: ClaudeQueryFn = ({ options }) => {
    started.push(options);
    return Object.assign(
      (async function* () {
        yield {
          type: "system",
          subtype: "init",
          session_id: "6f1c2a9e-0000-4000-8000-000000000001",
          uuid: "u",
        };
      })(),
      {
        interrupt: async () => {},
        setModel: async (model?: string) => {
          control.push(model ?? "");
        },
        applyFlagSettings: async () => {},
        supportedModels: async () => [],
        accountInfo: async () => ({ email: "sarel@example.com" }),
        close: () => {},
      },
    ) as ReturnType<ClaudeQueryFn>;
  };
  const adapter = claudeCodeRuntime({
    dataDir: data,
    env: { PATH: "/usr/bin" },
    detect: async () => ({
      status: "managed",
      path: join(data, "runtimes/claude-code/2.1.299/claude"),
      version: "2.1.299",
    }),
    enabled: () => true,
    auth: () => ({ mode: "subscription" }),
    ownerOnly,
    pool: async () => ({
      url: "http://127.0.0.1:40123",
      accessKey: ACCESS,
      prefix: "c-one",
    }),
    poolFetch,
    logger,
    query,
  });
  return { adapter, started, control, lines, logger };
}

test("a model naming another account's prefix never reaches Claude Code as such", async () => {
  const h = claude(async () => answer(CLAUDE_IDS("c-one")));
  const session = await h.adapter.openSession(
    baseSpec({ model: "c-other/claude-opus-5-5" }),
  );
  expect(h.started[0]?.model).toBe("c-one/claude-opus-5-5");
  await session.setModel("c-another/claude-sonnet-5-5", "high");
  expect(h.control).toEqual(["c-one/claude-sonnet-5-5"]);
  expect(JSON.stringify(h.started[0]?.model)).not.toContain("c-other");
  expect(JSON.stringify(h.control)).not.toContain("c-another");
});

test("a shared bot cannot use the owner's pinned Claude brain, and no child is started", async () => {
  const h = claude(
    async () => answer(CLAUDE_IDS("c-one")),
    () => false,
  );
  await expect(
    h.adapter.openSession(baseSpec({ ownerOnly: false })),
  ).rejects.toThrow(RuntimeRefused);
  expect(h.started).toHaveLength(0);
});

test("the pool's access key never appears in an event, a log line or the refusal sentence", async () => {
  const ok = claude(async () => answer(CLAUDE_IDS("c-one")));
  const session = await ok.adapter.openSession(baseSpec({ model: "opus" }));
  const events: unknown[] = [];
  for await (const event of session.turn(
    { text: "go" },
    new AbortController().signal,
  ))
    events.push(event);
  await session.close();
  expect(events.length).toBeGreaterThan(0);
  expect(JSON.stringify(events)).not.toContain(ACCESS);
  expect(JSON.stringify(ok.lines)).not.toContain(ACCESS);
  // The line the key exists for is the child's env, which the CLI authenticates with.
  expect(ok.started[0]?.env?.ANTHROPIC_AUTH_TOKEN).toBe(ACCESS);

  const down = claude(async () => {
    throw new Error(`the proxy said ${ACCESS}`);
  });
  const error = await Promise.resolve(
    down.adapter.openSession(baseSpec({ model: "opus" })),
  ).catch((e: unknown) => e);
  expect(String(error)).toContain("rather than risk another account answering");
  expect(String(error)).not.toContain(ACCESS);
  expect(JSON.stringify(down.lines)).not.toContain(ACCESS);
  expect(JSON.stringify(down.control)).not.toContain(ACCESS);
});

test("a model naming another Codex account's prefix reaches the pinned account, and a shared bot reaches none", async () => {
  const fake = fakeCodex({
    account: null,
    models: [
      {
        data: [{ model: "gpt-6.1-sol", displayName: "Sol", isDefault: true }],
        nextCursor: null,
      },
    ],
    turns: [[]],
  });
  const adapter = codexRuntime({
    dataDir: data,
    detect: async () => ({
      status: "managed",
      path: join(data, "runtimes/codex/0.164.0/codex"),
      version: "0.164.0",
    }),
    env: { PATH: "/usr/bin" },
    auth: () => ({ mode: "subscription" }),
    enabled: () => true,
    ownerOnly: () => true,
    pool: async () => ({
      url: "http://127.0.0.1:40123",
      accessKey: ACCESS,
      prefix: "x-one",
    }),
    poolFetch: async () => answer(["x-one/gpt-6.1-sol"]),
    logger: { warn: () => {}, scrub: (t) => t, addSecret: () => () => {} },
    spawn: fake.spawn,
  });
  await adapter.openSession(
    baseSpec({ model: "x-other/gpt-6.1-sol", ownerOnly: true }),
  );
  expect(fake.sent("thread/start")[0]).toMatchObject({
    model: "x-one/gpt-6.1-sol",
  });
  expect(JSON.stringify(fake.sent("thread/start"))).not.toContain("x-other");
  // A shared bot never reaches the account: the owner-only check refuses before a spawn.
  const before = fake.spawned.length;
  await expect(
    adapter.openSession(
      baseSpec({ model: "x-other/gpt-6.1-sol", ownerOnly: false }),
    ),
  ).rejects.toThrow(RuntimeRefused);
  expect(fake.spawned).toHaveLength(before);
});

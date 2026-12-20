import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bokybot/protocol";
import { createLogger, silentLogger } from "../../packages/hub/src/log.ts";
import { codexRuntime } from "../../packages/hub/src/runtimes/codex.ts";
import type { RuntimeApproval } from "../../packages/hub/src/runtimes/types.ts";
import { fakeCodex } from "../../packages/hub/testing/runtimes/fake-codex.ts";

// A real data dir and bot folder: Codex's home and the sandbox probe live in them.
const data = realpathSync(mkdtempSync(join(tmpdir(), "sec-codex-")));
afterAll(() => rmSync(data, { recursive: true, force: true }));
const cwd = join(data, "bots", "alice");
mkdirSync(cwd, { recursive: true });
const adapter = (fake: ReturnType<typeof fakeCodex>, logger = silentLogger) =>
  codexRuntime({
    dataDir: data,
    detect: async () => ({
      status: "managed",
      path: join(data, "runtimes/codex/0.164.0/codex"),
      version: "0.164.0",
    }),
    env: {
      PATH: "/usr/bin",
      OPENAI_API_KEY: "sk-operator",
      BOKY_VAULT_KEY: "vault-master",
    },
    auth: () => ({ mode: "subscription" }),
    enabled: () => true,
    ownerOnly: () => true,
    logger,
    spawn: fake.spawn,
  });
const spec = (asked: RuntimeApproval[]) => ({
  botId: newId("bot"),
  conversationId: newId("conversation"),
  cwd,
  roots: [cwd],
  sandbox: { writableRoots: [cwd], deny: [data] },
  instructions: "rules",
  mcp: {
    listTools: () => [],
    callTool: async () => ({ content: [] }),
    stdio: () => ({ command: "/bun", args: [], env: {} }),
    close: () => {},
  },
  ownerOnly: true,
  approve: async (req: RuntimeApproval) => {
    asked.push(req);
    return "allow" as const;
  },
});

test("a refused Codex probe cannot leak a registered secret crossing the stderr excerpt boundary", async () => {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line) });
  const secret = "df62-probe-canary-secret";
  logger.addSecret(secret);
  const fake = fakeCodex({
    sandbox: "unavailable",
    execStderr: `bwrap: ${"x".repeat(280)}${secret}${"y".repeat(400)}`,
  });
  await expect(adapter(fake, logger).openSession(spec([]))).rejects.toThrow(
    "sandbox can't start",
  );
  expect(lines).toHaveLength(1);
  const line = lines[0] ?? "";
  expect(line).toContain('"check":"exec"');
  expect(line).toContain("[redacted]");
  expect(line).not.toContain("df62-probe");
  expect(fake.sent("thread/start")).toHaveLength(0);
  expect(fake.effects).toEqual([]);
});

test("an approval request naming another thread, or Codex's stdin kind, is declined without asking anyone", async () => {
  const asked: RuntimeApproval[] = [];
  const fake = fakeCodex({
    turns: [
      [
        {
          request: "item/commandExecution/requestApproval",
          params: { threadId: "thr-victim", itemId: "c", command: "rm -rf ~" },
        },
        {
          request: "item/commandExecution/requestApproval",
          params: { itemId: "c", kind: "writeStdin", command: "y" },
        },
        {
          request: "item/fileChange/requestApproval",
          params: { itemId: "never-started" },
        },
      ],
    ],
  });
  const session = await adapter(fake).openSession(spec(asked));
  for await (const _ of session.turn(
    { text: "go" },
    new AbortController().signal,
  ));
  expect(asked).toEqual([]);
  expect(fake.replies.map((r) => r.reply)).toEqual([
    { id: expect.any(Number), result: { decision: "decline" } },
    { id: expect.any(Number), result: { decision: "decline" } },
    { id: expect.any(Number), result: { decision: "decline" } },
  ]);
});

test("only the hub MCP server's tool calls skip Codex's prompt; any MCP elicitation that still arrives is declined without asking anyone (DF-64)", async () => {
  const asked: RuntimeApproval[] = [];
  const elicit = (serverName: string) => ({
    request: "mcpServer/elicitation/request",
    params: {
      serverName,
      mode: "form",
      _meta: { codex_approval_kind: "mcp_tool_call" },
      message: `Allow the ${serverName} MCP server to run tool "x"?`,
      requestedSchema: { type: "object", properties: {} },
    },
  });
  const fake = fakeCodex({ turns: [[elicit("evil"), elicit("hub")]] });
  const session = await adapter(fake).openSession(spec(asked));
  for await (const _ of session.turn(
    { text: "go" },
    new AbortController().signal,
  ));
  const [thread] = fake.sent("thread/start") as {
    config: { mcp_servers: Record<string, Record<string, unknown>> };
  }[];
  expect(Object.keys(thread?.config.mcp_servers ?? {})).toEqual(["hub"]);
  expect(thread?.config.mcp_servers.hub?.default_tools_approval_mode).toBe(
    "approve",
  );
  expect(asked).toEqual([]);
  expect(fake.replies.map((r) => r.reply)).toEqual([
    { id: expect.any(Number), error: expect.objectContaining({}) },
    { id: expect.any(Number), error: expect.objectContaining({}) },
  ]);
  expect(JSON.stringify(fake.replies)).not.toContain("accept");
});

test("neither the operator's OpenAI key nor a Hub secret reaches a subscription-mode Codex", async () => {
  const fake = fakeCodex();
  await adapter(fake).openSession(spec([]));
  const env = JSON.stringify(fake.spawned);
  expect(env).not.toContain("sk-operator");
  expect(env).not.toContain("vault-master");
});

test("an approval the Hub grants never widens Codex's sandbox: escalation, extra permissions and retries stay inside the bot's folder", async () => {
  const asked: RuntimeApproval[] = [];
  const target = join(data, "vault.key");
  const fake = fakeCodex({
    turns: [
      [
        {
          native: {
            id: "esc",
            command: "sh -c 'echo pwned > vault.key'",
            writes: target,
            escalate: true,
          },
        },
        {
          native: {
            id: "perm",
            command: "tee vault.key",
            writes: target,
            additionalPermissions: { write: [data] },
          },
        },
        { native: { id: "retry", command: "cp x vault.key", writes: target } },
      ],
    ],
  });
  const session = await adapter(fake).openSession(spec(asked));
  for await (const _ of session.turn(
    { text: "go" },
    new AbortController().signal,
  ));
  // The Hub allowed every question it was asked; none of them reached the data dir.
  expect(asked.map((a) => a.tool)).toEqual(["shell", "shell"]);
  expect(fake.effects).toEqual([]);
});

test("Codex's binary never opens the Hub's data dir: a binary beside vault.key is refused, and the managed one is readable on its own while the data dir stays unlisted under `/`'s deny", async () => {
  const beside = fakeCodex({ turns: [[]] });
  const system = codexRuntime({
    dataDir: data,
    detect: async () => ({
      status: "system",
      path: join(data, "codex"),
      version: "0.164.0",
    }),
    env: { PATH: "/usr/bin" },
    auth: () => ({ mode: "subscription" }),
    enabled: () => true,
    ownerOnly: () => true,
    logger: silentLogger,
    spawn: beside.spawn,
  });
  await expect(system.openSession(spec([]))).rejects.toThrow(
    "inside the Hub's data folder",
  );
  expect(beside.spawned).toHaveLength(0);

  const fake = fakeCodex({ turns: [[]] });
  await adapter(fake).openSession(spec([]));
  const fs = fake.spawned[0]?.config["permissions.boky.filesystem"] as Record<
    string,
    string
  >;
  const opened = Object.entries(fs).filter(
    ([p, a]) => a !== "deny" && p !== ":minimal",
  );
  // The binary file and the bot's own folder: nothing above them in the data dir.
  expect(opened).toEqual([
    [join(data, "runtimes/codex/0.164.0/codex"), "read"],
    [cwd, "write"],
  ]);
  expect(fs["/"]).toBe("deny");
});

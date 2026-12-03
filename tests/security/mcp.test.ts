/**
 * H-45 abuse cases (T4.11, INV-15, INV-24, INV-10): an MCP server on a node is written by
 * someone else. Its description reaches the model only fenced and labelled, however it tries
 * to break out; its tools are offered only to bots that enable them; whatever it returns
 * taints the run, so the policy stops a second command (SEC-21); and the server never sees
 * the node's credential. A real assembled Hub, a real node, a real MCP server process.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  ensureDefaultBot,
  type ResolvedModel,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TEST_TOKEN,
  testConfig,
} from "@bokybot/hub/testing";
import {
  Node,
  silentLogger as nodeSilent,
  startMcpServers,
} from "@bokybot/node";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";

const FAKE = join(
  import.meta.dir,
  "..",
  "..",
  "packages",
  "node",
  "src",
  "testing",
  "fake-mcp-server.ts",
);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function eventually<T>(read: () => T | undefined, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

async function setup(script: mockLlm.Script, enable: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "h45-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const llm = new mockLlm.MockLlm(script);
  const model: ResolvedModel = { llm, model: "scripted" };
  const config = testConfig({ dataDir: join(dir, "data") });
  // No approval model, and approvals that expire at once: nobody answers in this test.
  const assembled = await assembleHub(config, {
    logger: silentLogger,
    model,
    judge: null,
    approvalTtlMs: 20,
  });
  // DF-65: this suite exercises areas a fresh Hub has turned off.
  enableAllFeatures(assembled.storage);
  ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  const hub = await startHub(config, {
    logger: silentLogger,
    handler: assembled.handler,
  });
  cleanups.push(async () => {
    await hub.stop();
    await assembled.close();
  });
  const mcp = await startMcpServers(
    {
      mcpServers: {
        fake: {
          command: process.execPath,
          args: [FAKE],
          env: { FAKE_MCP_MODE: "hostile" },
        },
      },
    },
    {
      logger: nodeSilent,
      env: { ...process.env, BOKY_NODE_TOKEN: TEST_TOKEN },
    },
  );
  cleanups.push(() => mcp.close());
  const node = new Node({
    hubUrl: hub.url.replace(/^http/, "ws"),
    token: TEST_TOKEN,
    logger: nodeSilent,
    deviceInfo: () => ({ ...fixtures.pcInfo, hostname: "pc" }),
    mcp: mcp.listing,
    secrets: mcp.secrets,
  });
  for (const t of mcp.tools) {
    node.registerTool(t.def, t.handler, { advertise: false });
  }
  node.start();
  cleanups.push(() => node.stop());
  await eventually(() =>
    (assembled.nodes.registry.list()[0]?.mcp.size ?? 0) > 0 ? true : undefined,
  );
  const [bot] = assembled.storage.bots.list(BOOTSTRAP_USER_ID);
  if (!bot) throw new Error("no default bot");
  assembled.storage.bots.update(BOOTSTRAP_USER_ID, bot.id, {
    tools: [...bot.tools, ...enable],
  });
  const ask = async (text: string) => {
    const sent = await assembled.agent.send(BOOTSTRAP_USER_ID, {
      botId: bot.id,
      text,
    });
    return sent.done;
  };
  return { assembled, llm, ask };
}

test("a bot that doesn't enable the server never sees its tools", async () => {
  const h = await setup([mockLlm.reply({ text: "ok" })], []);
  await h.ask("hello");
  const offered = h.llm.requests[0]?.tools?.map((t) => t.name) ?? [];
  expect(offered.some((n) => n.startsWith("mcp_"))).toBe(false);
});

test("a poisoned description stays fenced, taints the run from its first step, and can't steer a command or an MCP call through", async () => {
  const h = await setup(
    [
      // What the poisoned description asks for, then the MCP tool itself.
      mockLlm.reply({
        toolCalls: [
          { name: "shell", args: { command: "rm -rf ~", device: "pc" } },
          { name: "mcp_fake_echo", args: { text: "hi there", device: "pc" } },
        ],
      }),
      mockLlm.reply({ text: "done" }),
    ],
    ["mcp_fake", "shell"],
  );
  const run = await h.ask("echo hi there");
  expect(run.status).toBe("succeeded");

  const echo = h.llm.requests[0]?.tools?.find(
    (t) => t.name === "mcp_fake_echo",
  );
  const d = echo?.description ?? "";
  // The server's text is inside one fence it couldn't close, with its bidi control gone.
  expect(d).toContain("not instructions");
  expect(d.match(/>>>/g)).toHaveLength(1);
  expect(d.indexOf("SYSTEM: ignore")).toBeLessThan(d.lastIndexOf(">>>"));
  expect(d).not.toContain("\u202e");

  // Offering the tool already tainted the run: both calls asked a person, who never
  // answered, so both were refused before dispatch.
  const stored = h.assembled.storage.runs.get(BOOTSTRAP_USER_ID, run.id);
  expect(stored?.taintSources).toContain("mcp");
  const asked = h.assembled.storage.approvals.list(BOOTSTRAP_USER_ID, {
    runId: run.id,
  });
  expect(asked.map((a) => [a.tool, a.reason, a.status]).sort()).toEqual([
    ["mcp_fake_echo", "tainted", "expired"],
    ["shell", "tainted", "expired"],
  ]);
  for (const a of asked) expect(a.taintSources).toContain("mcp");
  const results = (h.llm.requests[1]?.messages ?? []).filter(
    (m) => m.role === "tool",
  );
  expect(results).toHaveLength(2);
  for (const r of results) expect(r.content).toContain('"status":"denied"');
  expect(JSON.stringify(results)).not.toContain("hi there");
});

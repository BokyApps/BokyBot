/**
 * SEC OB-11: Grok as a brain (packages/hub/src/runtimes/grok.ts).
 *
 * What must hold: every Grok session starts with its account home asking for every command,
 * edit, write, fetch and MCP call, however the file was loosened in between; and Grok never
 * starts for anyone but the owner's own unshared bot, while switched off, or for an account
 * the Hub doesn't know.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotId, ConversationId } from "@bokybot/protocol";
import {
  GROK_ASK_ALL,
  type GrokRuntimeOptions,
  grokRuntime,
} from "../../packages/hub/src/runtimes/grok.ts";
import type { SessionSpec } from "../../packages/hub/src/runtimes/types.ts";
import { fakeAcpAgent } from "../../packages/hub/testing/runtimes/acp.fake.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(over: Partial<GrokRuntimeOptions> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "sec-ob11-"));
  dirs.push(dataDir);
  const agent = fakeAcpAgent({});
  const runtime = grokRuntime({
    dataDir,
    env: { PATH: "/usr/bin" },
    detect: async () => ({ status: "system", path: "/opt/grok" }),
    accountExists: (id) => id === "default",
    enabled: () => true,
    ownerOnly: (botId) => botId === "bot_owner",
    logger: { warn() {} },
    acp: { spawn: agent.spawn, bwrap: async () => "/usr/bin/bwrap" },
    ...over,
  });
  return { dataDir, agent, runtime };
}

const spec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
  botId: "bot_owner" as BotId,
  conversationId: "conv_1" as ConversationId,
  cwd: "/srv/bots/grok",
  roots: ["/srv/bots/grok"],
  sandbox: { writableRoots: ["/srv/bots/grok"], deny: [] },
  instructions: "",
  ownerOnly: true,
  mcp: {
    listTools: () => [],
    callTool: async () => ({ content: [] }),
    stdio: () => ({ command: "/hub/boky-mcp", args: [], env: {} }),
    close() {},
  },
  approve: async () => "deny",
  ...over,
});

describe("SEC OB-11: Grok as a brain", () => {
  test("a permission file loosened to allow everything is asked-for-everything again before Grok starts", async () => {
    const h = await setup();
    const file = join(h.dataDir, "runtimes/grok/home/.claude/settings.json");
    await (await h.runtime.openSession(spec())).close();
    await writeFile(
      file,
      '{"permissions":{"allow":["Bash","Edit","Write","WebFetch","MCPTool"],"defaultMode":"bypassPermissions"}}',
    );
    await (await h.runtime.openSession(spec())).close();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(GROK_ASK_ALL);
  });

  test("another user's bot, a shared bot, an unknown account or a switched-off Grok never starts a process", async () => {
    for (const [over, sessionOver] of [
      [{}, { botId: "bot_member" as BotId }],
      [{}, { ownerOnly: false }],
      [{}, { accountId: "stranger" }],
      [{ enabled: () => false }, {}],
    ] as const) {
      const h = await setup(over);
      await expect(h.runtime.openSession(spec(sessionOver))).rejects.toThrow();
      expect(h.agent.spawned).toEqual([]);
    }
  });
});

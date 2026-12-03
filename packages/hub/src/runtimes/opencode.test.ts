import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotId, ConversationId } from "@bokybot/protocol";
import { fakeAcpAgent } from "./acp.fake.ts";
import {
  type OpencodeRuntimeOptions,
  opencodeRuntime,
  parseOpencodeModels,
} from "./opencode.ts";
import type { SessionSpec } from "./types.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(over: Partial<OpencodeRuntimeOptions> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "ob12-"));
  dirs.push(dataDir);
  const agent = fakeAcpAgent({});
  const runtime = opencodeRuntime({
    dataDir,
    env: { PATH: "/usr/bin" },
    detect: async () => ({ status: "system", path: "/opt/opencode" }),
    accountExists: (id) => id === "default",
    enabled: () => true,
    ownerOnly: () => true,
    logger: { warn() {} },
    acp: { spawn: agent.spawn, bwrap: async () => "/usr/bin/bwrap" },
    ...over,
  });
  return { dataDir, agent, runtime };
}

const spec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
  botId: "bot_1" as BotId,
  conversationId: "conv_1" as ConversationId,
  cwd: "/srv/bots/oc",
  roots: ["/srv/bots/oc"],
  sandbox: { writableRoots: ["/srv/bots/oc"], deny: [] },
  instructions: "",
  ownerOnly: true,
  mcp: {
    listTools: () => [],
    callTool: async () => ({ content: [] }),
    stdio: () => ({ command: "/hub/boky-mcp", args: [], env: {} }),
    close() {},
  },
  approve: async () => "allow",
  ...over,
});

describe("OB-12: OpenCode as a brain", () => {
  test("a session starts `opencode acp` in bubblewrap, in the account's home, asking for every tool and ignoring the bot folder's config", async () => {
    const h = await setup();
    await (await h.runtime.openSession(spec())).close();
    const [spawned] = h.agent.spawned;
    const argv = spawned?.args ?? [];
    expect(spawned?.path).toBe("/usr/bin/bwrap");
    expect(argv.slice(argv.indexOf("--"))).toEqual([
      "--",
      "/opt/opencode",
      "acp",
    ]);
    const home = join(h.dataDir, "runtimes/opencode/home");
    expect(spawned?.env.HOME).toBe(home);
    expect(JSON.parse(spawned?.env.OPENCODE_PERMISSION ?? "{}")).toEqual({
      "*": "ask",
    });
    expect(spawned?.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
  });

  test("its models come from `opencode models` before any chat, free ones included, ids only", async () => {
    const h = await setup({
      listModels: async () => ({
        code: 0,
        stdout:
          "opencode/big-pickle\nopencode/deepseek-v4.1-flash-free\nINFO something\nanthropic/claude-opus-5-5\n",
      }),
    });
    expect((await h.runtime.models("default")).map((m) => m.id)).toEqual([
      "opencode/big-pickle",
      "opencode/deepseek-v4.1-flash-free",
      "anthropic/claude-opus-5-5",
    ]);
    expect(h.agent.spawned).toEqual([]);
  });

  test("model lines that aren't provider/model ids are dropped", () => {
    expect(
      parseOpencodeModels("a b/c\n/x\nok/model-1\nbad/ model\n").map(
        (m) => m.id,
      ),
    ).toEqual(["ok/model-1"]);
  });
});

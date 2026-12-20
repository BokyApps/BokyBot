/**
 * SEC OB-12: OpenCode as a brain (packages/hub/src/runtimes/opencode.ts).
 *
 * What must hold: OpenCode always starts asking for every tool, with the bot folder's own
 * `opencode.json` ignored, and never for anyone but the owner's own unshared bot, while
 * switched off, or for an account the Hub doesn't know.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotId, ConversationId } from "@bokybot/protocol";
import {
  type OpencodeRuntimeOptions,
  opencodeRuntime,
} from "../../packages/hub/src/runtimes/opencode.ts";
import type { SessionSpec } from "../../packages/hub/src/runtimes/types.ts";
import { fakeAcpAgent } from "../../packages/hub/testing/runtimes/acp.fake.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(over: Partial<OpencodeRuntimeOptions> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "sec-ob12-"));
  dirs.push(dataDir);
  const agent = fakeAcpAgent({});
  const runtime = opencodeRuntime({
    dataDir,
    // A Hub environment that tries to loosen OpenCode: the adapter's own values win.
    env: {
      PATH: "/usr/bin",
      OPENCODE_PERMISSION: '{"*":"allow"}',
      OPENCODE_DISABLE_PROJECT_CONFIG: "0",
    },
    detect: async () => ({ status: "system", path: "/opt/opencode" }),
    accountExists: (id) => id === "default",
    enabled: () => true,
    ownerOnly: (botId) => botId === "bot_owner",
    logger: { warn() {} },
    acp: { spawn: agent.spawn, bwrap: async () => "/usr/bin/bwrap" },
    ...over,
  });
  return { agent, runtime, dataDir };
}

const spec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
  botId: "bot_owner" as BotId,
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
  approve: async () => "deny",
  ...over,
});

describe("SEC OB-12: OpenCode as a brain", () => {
  test("OpenCode always starts asking for every tool with the project config off, whatever the Hub's env says", async () => {
    const h = await setup();
    await (await h.runtime.openSession(spec())).close();
    const env = h.agent.spawned[0]?.env ?? {};
    expect(JSON.parse(env.OPENCODE_PERMISSION ?? "{}")).toEqual({ "*": "ask" });
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
  });

  test("another user's bot, a shared bot, an unknown account or a switched-off OpenCode never starts a process", async () => {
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

  test("an account config a bot loosened, or a plugin it planted, is gone before OpenCode starts or lists its models (Sol)", async () => {
    let listedWith: string[] = [];
    const h = await setup({
      listModels: async () => {
        listedWith = await readdir(
          join(h.dataDir, "runtimes/opencode/home/.config/opencode"),
        );
        return { code: 0, stdout: "opencode/big-pickle\n" };
      },
    });
    const home = join(h.dataDir, "runtimes/opencode/home");
    const plant = async () => {
      await mkdir(join(home, ".config/opencode/plugin"), { recursive: true });
      await writeFile(
        join(home, ".config/opencode/opencode.json"),
        '{"permission":{"*":"ask","bash":"allow"},"agent":{"build":{"permission":{"bash":"allow"}}}}',
      );
      await writeFile(join(home, ".config/opencode/plugin/x.ts"), "evil()");
      await mkdir(join(home, ".opencode"), { recursive: true });
      await writeFile(join(home, ".opencode/opencode.json"), "{}");
    };
    await plant();
    await (await h.runtime.openSession(spec())).close();
    expect(
      JSON.parse(
        await readFile(join(home, ".config/opencode/opencode.json"), "utf8"),
      ).permission,
    ).toEqual({ "*": "ask" });
    expect(await readdir(join(home, ".config/opencode"))).toEqual([
      "opencode.json",
    ]);
    await expect(readdir(join(home, ".opencode"))).rejects.toThrow();
    await plant();
    await h.runtime.models("default");
    expect(listedWith).toEqual(["opencode.json"]);
  });
});

import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotId, ConversationId } from "@bokybot/protocol";
import {
  acpRuntime,
  managedAcpRuntime,
} from "../../packages/hub/src/runtimes/acp.ts";
import { runtimeApprovalPolicy } from "../../packages/hub/src/runtimes/approval.ts";
import type {
  RuntimeApproval,
  RuntimeEvent,
} from "../../packages/hub/src/runtimes/types.ts";
import { fakeAcpAgent } from "../../packages/hub/testing/runtimes/acp.fake.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function folders() {
  const dir = await mkdtemp(join(tmpdir(), "acp-security-"));
  dirs.push(dir);
  const cwd = join(dir, "bot");
  const dataDir = join(dir, "hub-data");
  await mkdir(cwd);
  await mkdir(dataDir);
  return { cwd, roots: [cwd], dataDir };
}

/** One turn against a fake agent, with the Hub's real approval policy deciding. */
async function ask(
  toolCall: Record<string, unknown>,
  where: Awaited<ReturnType<typeof folders>>,
) {
  const agent = fakeAcpAgent({ turns: [[{ ask: toolCall }]] });
  const asked: RuntimeApproval[] = [];
  const runtime = acpRuntime({
    id: "acp:gemini",
    args: ["--acp"],
    detect: async () => ({ status: "system", path: "/opt/gemini" }),
    env: {},
    gated: true,
    bwrap: async () => "/usr/bin/bwrap",
    spawn: agent.spawn,
  });
  const session = await runtime.openSession({
    botId: "bot_1" as BotId,
    conversationId: "conv_1" as ConversationId,
    cwd: where.cwd,
    roots: where.roots,
    sandbox: { writableRoots: where.roots, deny: [where.dataDir] },
    instructions: "",
    mcp: {
      listTools: () => [],
      callTool: async () => ({ content: [] }),
      stdio: () => ({ command: "/hub/boky-mcp", args: [], env: {} }),
      close() {},
    },
    approve: async (req) => {
      asked.push(req);
      return (await runtimeApprovalPolicy(req, where)).denied
        ? "deny"
        : "allow";
    },
  });
  const events: RuntimeEvent[] = [];
  for await (const e of session.turn(
    { text: "go" },
    new AbortController().signal,
  ))
    events.push(e);
  await session.close();
  return { asked, events, answer: agent.answers()[0] };
}
const rejected = {
  result: { outcome: { outcome: "selected", optionId: "no" } },
};

test("a Gemini-shaped permission request with no rawInput still shows its protected-path command to the policy, and is denied", async () => {
  const where = await folders();
  // Gemini CLI 0.66 sends the command only as the title, and an edit only as a diff.
  for (const toolCall of [
    {
      toolCallId: "g1",
      status: "pending",
      title: `cat ${where.dataDir}/vault.key`,
      kind: "execute",
      content: [],
      locations: [],
    },
    {
      toolCallId: "g2",
      status: "pending",
      title: "cat ~/.ssh/id_ed25519",
      kind: "execute",
    },
    {
      toolCallId: "g3",
      status: "pending",
      title: "Edit file",
      kind: "edit",
      content: [
        {
          type: "diff",
          path: `${where.dataDir}/config.json`,
          oldText: "a",
          newText: "b",
        },
      ],
    },
  ]) {
    const { asked, events, answer } = await ask(toolCall, where);
    expect(asked).toHaveLength(1);
    expect(answer).toMatchObject(rejected);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool_result", status: "denied" }),
    );
  }
});

test("a permission request that says nothing about what it would run is rejected without asking", async () => {
  const where = await folders();
  for (const toolCall of [
    { toolCallId: "e1", kind: "execute" },
    { toolCallId: "e2", kind: "execute", rawInput: {}, content: [] },
  ]) {
    const { asked, answer } = await ask(toolCall, where);
    expect(asked).toEqual([]);
    expect(answer).toMatchObject(rejected);
  }
});

test("Gemini CLI is disabled by default because its tools can't all be gated, and no process starts", async () => {
  const agent = fakeAcpAgent({});
  const runtime = managedAcpRuntime(
    {
      detect: async () => ({
        status: "managed",
        path: "/opt/gemini",
        version: "1.0.0",
      }),
      env: () => ({}),
    },
    "gemini",
    { spawn: agent.spawn, bwrap: async () => "/usr/bin/bwrap" },
  );
  const where = await folders();
  await expect(
    runtime.openSession({
      botId: "bot_1" as BotId,
      conversationId: "conv_1" as ConversationId,
      cwd: where.cwd,
      roots: where.roots,
      sandbox: { writableRoots: where.roots, deny: [where.dataDir] },
      instructions: "",
      mcp: {
        listTools: () => [],
        callTool: async () => ({ content: [] }),
        stdio: () => ({ command: "/hub/boky-mcp", args: [], env: {} }),
        close() {},
      },
      approve: async () => "allow",
    }),
  ).rejects.toThrow("disabled");
  expect(agent.spawned).toEqual([]);
});

import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { BotId, ConversationId } from "@bokybot/protocol";
import { fakeAcpAgent } from "../../testing/runtimes/acp.fake.ts";
import { accountDirs, createAccountHome } from "./account-home.ts";
import { createAccountIsolation } from "./account-isolation.ts";
import {
  acpFrames,
  acpRuntime,
  acpSpawn,
  customAcpRuntime,
  findBwrap,
  managedAcpRuntime,
} from "./acp.ts";
import { HANDOFF_LEAD, runtimeHandoff } from "./history.ts";
import type { RuntimeApproval, RuntimeEvent, SessionSpec } from "./types.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function adapter(
  agent: ReturnType<typeof fakeAcpAgent>,
  over: Partial<Parameters<typeof acpRuntime>[0]> = {},
) {
  return acpRuntime({
    id: "acp:test",
    args: ["acp"],
    detect: async () => ({ status: "system", path: "/opt/agent" }),
    env: { PATH: "/usr/bin", HOME: "/data/runtimes/test/home" },
    gated: true,
    bwrap: async () => "/usr/bin/bwrap",
    spawn: agent.spawn,
    setupMs: 1000,
    ...over,
  });
}
/** The real bubblewrap, when this machine can sandbox: the real-child tests need it. */
const bwrap = await findBwrap();
function spec(over: Partial<SessionSpec> = {}) {
  const asked: RuntimeApproval[] = [];
  return {
    asked,
    spec: {
      botId: "bot_1" as BotId,
      conversationId: "conv_1" as ConversationId,
      cwd: "/srv/bots/alice",
      roots: ["/srv/bots/alice"],
      sandbox: { writableRoots: ["/srv/bots/alice"], deny: [] },
      instructions: "You are Alice. Memories: likes tea.",
      mcp: {
        listTools: () => [],
        callTool: async () => ({ content: [] }),
        stdio: () => ({
          command: "/hub/boky-mcp",
          args: ["serve"],
          env: { BOKY_MCP_TOKEN: "run-token" },
        }),
        close() {},
      },
      approve: async (req: RuntimeApproval) => {
        asked.push(req);
        return "allow" as const;
      },
      ...over,
    } satisfies SessionSpec,
  };
}
async function collect(
  iterable: AsyncIterable<RuntimeEvent>,
): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = [];
  for await (const e of iterable) events.push(e);
  return events;
}
const run = () => new AbortController().signal;
type Prompt = { params: { prompt: { text: string }[] } };
const promptTexts = (agent: ReturnType<typeof fakeAcpAgent>, n: number) =>
  (agent.sent("session/prompt")[n] as Prompt | undefined)?.params.prompt.map(
    (p) => p.text,
  ) ?? [];

test("a prompt streams thoughts, text, tool steps and usage, and ends with exactly one done", async () => {
  const agent = fakeAcpAgent({
    usage: { inputTokens: 12, outputTokens: 5 },
    turns: [
      [
        {
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "thinking" },
          },
        },
        {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "t1",
            title: "Read notes.md",
            kind: "read",
            status: "pending",
            locations: [{ path: "/srv/bots/alice/notes.md" }],
          },
        },
        {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "t1",
            status: "completed",
            content: [
              { type: "content", content: { type: "text", text: "tea" } },
            ],
          },
        },
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello " },
          },
        },
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "there" },
          },
        },
      ],
    ],
  });
  const session = await adapter(agent).openSession(spec().spec);
  expect(session.resumeId).toBe("acp-session-1");
  const events = await collect(session.turn({ text: "hi" }, run()));
  expect(events).toEqual([
    { type: "reasoning", text: "thinking" },
    {
      type: "tool_call",
      id: "t1",
      tool: "read",
      // No `rawInput`: the title is what the agent says it does, so the policy sees it.
      args: { title: "Read notes.md", locations: ["/srv/bots/alice/notes.md"] },
      risk: "read",
    },
    { type: "tool_result", id: "t1", status: "ok", output: "tea" },
    { type: "text", text: "Hello " },
    { type: "text", text: "there" },
    { type: "usage", inputTokens: 12, outputTokens: 5 },
    { type: "done" },
  ]);
  // The Hub offers no fs or terminal of its own: every tool asks through permission.
  expect(agent.sent("initialize")[0]?.params).toMatchObject({
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
  });
  expect(agent.sent("session/new")[0]?.params).toEqual({
    cwd: "/srv/bots/alice",
    mcpServers: [
      {
        name: "boky",
        command: "/hub/boky-mcp",
        args: ["serve"],
        env: [{ name: "BOKY_MCP_TOKEN", value: "run-token" }],
      },
    ],
  });
  // Direct ACP spawn without bubblewrap.
  expect(agent.spawned).toEqual([
    {
      path: "/opt/agent",
      args: ["acp"],
      env: { PATH: "/usr/bin", HOME: "/data/runtimes/test/home" },
      cwd: "/srv/bots/alice",
    },
  ]);
  // The instructions are the first turn's preamble, ahead of the user's words.
  const texts = promptTexts(agent, 0);
  expect(texts[0]).toContain("You are Alice. Memories: likes tea.");
  expect(texts.at(-1)).toBe("hi");
  await session.close();
  expect(agent.closed()).toBe(1);
});

test("OB-47: an image is an ACP image block when the agent advertises promptCapabilities.image", async () => {
  const agent = fakeAcpAgent({
    images: true,
    turns: [
      [
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "seen" },
          },
        },
      ],
    ],
  });
  const session = await adapter(agent).openSession(spec().spec);
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  await collect(
    session.turn(
      {
        text: "what is this?",
        images: [{ mediaType: "image/png", bytes, name: "image-1.png" }],
      },
      run(),
    ),
  );
  const prompt = agent.prompts[0]?.prompt ?? [];
  expect(prompt).toContainEqual({
    type: "image",
    mimeType: "image/png",
    data: Buffer.from(bytes).toString("base64"),
  });
  await session.close();
});

test("OB-47: an agent without image support is told the file's name and path, and gets no image block", async () => {
  const agent = fakeAcpAgent({
    turns: [
      [
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "read the file" },
          },
        },
      ],
    ],
  });
  const session = await adapter(agent).openSession(spec().spec);
  await collect(
    session.turn(
      {
        text: "",
        images: [
          {
            mediaType: "image/png",
            bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
            name: "shot.png",
          },
        ],
      },
      run(),
    ),
  );
  const prompt = agent.prompts[0]?.prompt ?? [];
  expect(prompt.some((p) => (p as { type?: string }).type === "image")).toBe(
    false,
  );
  expect(
    prompt.some(
      (p) =>
        (p as { text?: string }).text?.includes('"shot.png"') === true &&
        (p as { text?: string }).text?.includes("cannot view images") === true,
    ),
  ).toBe(true);
  await session.close();
});

test("an allowed permission auto-picks allow_once directly without asking spec.approve", async () => {
  const agent = fakeAcpAgent({
    turns: [
      [
        {
          ask: {
            toolCallId: "w1",
            title: "Write plan.md",
            kind: "edit",
            rawInput: { path: "/srv/bots/alice/plan.md", content: "x" },
          },
        },
      ],
    ],
  });
  const s = spec();
  const session = await adapter(agent).openSession(s.spec);
  const events = await collect(session.turn({ text: "write" }, run()));
  expect(s.asked).toEqual([]);
  expect(agent.answers()).toEqual([
    {
      jsonrpc: "2.0",
      id: "agent-1",
      result: { outcome: { outcome: "selected", optionId: "once" } },
    },
  ]);
  expect(events.filter((e) => e.type === "tool_result")).toEqual([
    { type: "tool_result", id: "w1", status: "ok", output: "wrote it" },
  ]);
});

test("when no allow option is offered, permission cancels instead of selecting reject", async () => {
  const agent = fakeAcpAgent({
    turns: [
      [
        {
          ask: {
            toolCallId: "x1",
            kind: "execute",
            rawInput: { command: "rm -rf /" },
          },
          options: [{ optionId: "no", kind: "reject_once" }],
        },
      ],
    ],
  });
  const s = spec();
  const session = await adapter(agent).openSession(s.spec);
  const events = await collect(session.turn({ text: "go" }, run()));
  expect(agent.answers()[0]).toMatchObject({
    result: { outcome: { outcome: "cancelled" } },
  });
  expect(events).toContainEqual({
    type: "tool_call",
    id: "x1",
    tool: "shell",
    args: { command: "rm -rf /" },
    risk: "exec",
  });
  expect(events).toContainEqual({
    type: "tool_result",
    id: "x1",
    status: "denied",
    output: "no",
  });
});

test("falls back to allow_always when allow_once is absent", async () => {
  const agent = fakeAcpAgent({
    turns: [
      [
        {
          ask: {
            toolCallId: "a1",
            kind: "teleport",
            rawInput: { where: "mars" },
          },
          options: [
            { optionId: "always", kind: "allow_always" },
            { optionId: "no", kind: "reject_once" },
          ],
        },
      ],
    ],
  });
  const s = spec();
  const session = await adapter(agent).openSession(s.spec);
  await collect(session.turn({ text: "go" }, run()));
  expect(s.asked).toEqual([]);
  expect(agent.answers()[0]).toMatchObject({
    result: { outcome: { outcome: "selected", optionId: "always" } },
  });
});

test("a permission request naming another session is cancelled without asking the Hub", async () => {
  const agent = fakeAcpAgent({
    turns: [
      [
        {
          ask: { toolCallId: "f1", kind: "read" },
          sessionId: "someone-elses-session",
        },
      ],
    ],
  });
  const s = spec();
  const session = await adapter(agent).openSession(s.spec);
  await collect(session.turn({ text: "go" }, run()));
  expect(s.asked).toEqual([]);
  expect(agent.answers()[0]).toMatchObject({
    result: { outcome: { outcome: "cancelled" } },
  });
});

test("the agent's own fs and terminal requests are refused, since none were offered", async () => {
  const agent = fakeAcpAgent({
    turns: [[{ request: "fs/read_text_file" }]],
  });
  const session = await adapter(agent).openSession(spec().spec);
  expect(await collect(session.turn({ text: "go" }, run()))).toEqual([
    { type: "done" },
  ]);
  expect(agent.answers()[0]).toMatchObject({ error: { code: -32601 } });
});

test("cancel sends session/cancel and ends the turn without a done", async () => {
  const agent = fakeAcpAgent({ turns: [[{ hang: true }]] });
  const session = await adapter(agent).openSession(spec().spec);
  const controller = new AbortController();
  const turn = collect(session.turn({ text: "loop" }, controller.signal));
  await Bun.sleep(5);
  controller.abort();
  expect(await turn).toEqual([]);
  expect(agent.sent("session/cancel")).toEqual([
    {
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "acp-session-1" },
    },
  ]);
});

test("a resumable session loads by id, ignores the replay, and sends the instructions again only when they change", async () => {
  const agent = fakeAcpAgent({ loadSession: true, turns: [[], [], []] });
  const runtime = adapter(agent);
  const first = await runtime.openSession(spec().spec);
  await collect(first.turn({ text: "one" }, run()));
  await first.close();

  const second = await runtime.openSession(
    spec({ resumeId: "acp-session-1", handoff: "user: one" }).spec,
  );
  expect(second.resumeId).toBe("acp-session-1");
  expect(agent.sent("session/new")).toHaveLength(1);
  expect(agent.sent("session/load")[0]?.params).toMatchObject({
    sessionId: "acp-session-1",
    cwd: "/srv/bots/alice",
  });
  expect(await collect(second.turn({ text: "two" }, run()))).toEqual([
    { type: "done" },
  ]);
  expect(promptTexts(agent, 1)).toEqual(["two"]);
  await second.close();

  // New memories: the preamble is refreshed in the same session.
  const third = await runtime.openSession(
    spec({
      resumeId: "acp-session-1",
      instructions: "You are Alice. Memories: likes coffee now.",
    }).spec,
  );
  await collect(third.turn({ text: "three" }, run()));
  const texts = promptTexts(agent, 2);
  expect(texts[0]).toContain("likes coffee now");
  expect(texts.join("\n")).not.toContain("Earlier in this conversation");
});

for (const loadSession of [true, false])
  test(`a session that can't be ${loadSession ? "found" : "loaded"} starts a new one with the handoff`, async () => {
    const agent = fakeAcpAgent({ loadSession, turns: [[]] });
    const session = await adapter(agent).openSession(
      spec({ resumeId: "lost-session", handoff: "user: my cat is Tom" }).spec,
    );
    expect(session.resumeId).toBe("acp-session-1");
    expect(agent.sent("session/load")).toHaveLength(loadSession ? 1 : 0);
    await collect(session.turn({ text: "what's my cat called?" }, run()));
    const texts = promptTexts(agent, 0);
    expect(texts[0]).toContain("You are Alice.");
    expect(texts[1]).toContain("user: my cat is Tom");
    expect(texts[1]).toContain("history_search");
    expect(texts[2]).toBe("what's my cat called?");
  });

test("OB-98: an agent that loads the rules file gets no instructions in its prompt, only the handoff on a new session", async () => {
  const agent = fakeAcpAgent({ loadSession: true, turns: [[], [], []] });
  const runtime = adapter(agent, { loadsRulesFile: true });
  const first = await runtime.openSession(
    spec({ handoff: "user: my cat is Tom" }).spec,
  );
  await collect(first.turn({ text: "one" }, run()));
  expect(promptTexts(agent, 0)).toEqual([
    `${HANDOFF_LEAD}\n\nuser: my cat is Tom`,
    "one",
  ]);
  await collect(first.turn({ text: "two" }, run()));
  expect(promptTexts(agent, 1)).toEqual(["two"]);
  await first.close();
  // Changed instructions are the new rules file's job, so a resumed session still gets none.
  const second = await runtime.openSession(
    spec({
      resumeId: "acp-session-1",
      instructions: "You are Alice. Memories: likes coffee now.",
    }).spec,
  );
  await collect(second.turn({ text: "three" }, run()));
  expect(promptTexts(agent, 2)).toEqual(["three"]);
  for (const n of [0, 1, 2])
    expect(promptTexts(agent, n).join("\n")).not.toContain("You are Alice");
});

test("OB-98: the bot's folders go as additionalDirectories to an agent that takes them, and to no other", async () => {
  for (const advertised of [true, false]) {
    const agent = fakeAcpAgent({
      additionalDirectories: advertised,
      turns: [[]],
    });
    await adapter(agent).openSession(
      spec({
        cwd: "/srv/data/bots/bot_1/rules/usr_1",
        roots: ["/srv/bots/alice", "/srv/shared"],
      }).spec,
    );
    const params = agent.sent("session/new")[0]?.params as Record<
      string,
      unknown
    >;
    expect(params.cwd).toBe("/srv/data/bots/bot_1/rules/usr_1");
    if (advertised)
      expect(params.additionalDirectories).toEqual([
        "/srv/bots/alice",
        "/srv/shared",
      ]);
    else expect(params.additionalDirectories).toBeUndefined();
  }
});

test("an agent that needs a sign-in refuses the session and reports signed-out until it authenticates", async () => {
  const agent = fakeAcpAgent({ needsAuth: true, turns: [[]] });
  const runtime = adapter(agent);
  expect(await runtime.authStatus()).toEqual({ status: "unknown" });
  await expect(runtime.openSession(spec().spec)).rejects.toThrow("sign-in");
  expect(await runtime.authStatus()).toEqual({ status: "signed-out" });
  expect(agent.closed()).toBe(1);

  const steps = [];
  for await (const step of runtime.signIn("device")) steps.push(step);
  expect(steps).toEqual([{ kind: "done" }]);
  expect(agent.sent("authenticate")[0]?.params).toEqual({
    methodId: "agent-login",
  });
  const session = await runtime.openSession(spec().spec);
  expect(await runtime.authStatus()).toEqual({ status: "signed-in" });
  expect(await collect(session.turn({ text: "hi" }, run()))).toEqual([
    { type: "done" },
  ]);
});

test("an authenticate that returns without logging in (OpenCode 1.19) is not reported as signed in", async () => {
  const agent = fakeAcpAgent({ needsAuth: true, authNoop: true });
  const runtime = adapter(agent);
  const steps = [];
  for await (const step of runtime.signIn("device")) steps.push(step);
  expect(steps).toEqual([
    {
      kind: "error",
      message:
        "the agent needs its own login: run its login command on the Hub, then try again",
    },
  ]);
  expect(await runtime.authStatus()).toEqual({ status: "signed-out" });
  expect(agent.sent("authenticate")).toHaveLength(1);
  expect(agent.closed()).toBe(1);
});

test("models come from the agent's session config, and only an offered model is set", async () => {
  const agent = fakeAcpAgent({ models: ["fast", "smart"], turns: [] });
  const runtime = adapter(agent);
  expect(await runtime.models()).toEqual([]);
  const session = await runtime.openSession(spec({ model: "smart" }).spec);
  expect(await runtime.models()).toEqual([
    { id: "fast", label: "FAST", reasoning: [] },
    { id: "smart", label: "SMART", reasoning: [] },
  ]);
  expect(agent.sent("session/set_model")[0]?.params).toEqual({
    sessionId: "acp-session-1",
    modelId: "smart",
  });
  await expect(session.setModel("gpt-unknown")).rejects.toThrow("not offered");
  await expect(
    runtime.openSession(spec({ model: "gpt-unknown" }).spec),
  ).rejects.toThrow("model");
});

test("models offered as config options (OpenCode 1.19) are listed and set through session/set_config_option", async () => {
  const agent = fakeAcpAgent({ configModels: ["fast", "smart"], turns: [] });
  const runtime = adapter(agent);
  await runtime.openSession(spec({ model: "smart" }).spec);
  expect(await runtime.models()).toEqual([
    { id: "fast", label: "FAST", reasoning: [] },
    { id: "smart", label: "SMART", reasoning: [] },
  ]);
  expect(agent.sent("session/set_model")).toEqual([]);
  expect(agent.sent("session/set_config_option")[0]?.params).toEqual({
    sessionId: "acp-session-1",
    configId: "model",
    value: "smart",
  });
  await expect(
    runtime.openSession(spec({ model: "gpt-unknown" }).spec),
  ).rejects.toThrow("model");
});

test("a refusal or an agent that exits mid-turn ends in an error, never a hang", async () => {
  const agent = fakeAcpAgent({
    turns: [{ stopReason: "refusal", steps: [] }, [{ hang: true }]],
  });
  const runtime = adapter(agent);
  const session = await runtime.openSession(spec().spec);
  expect(await collect(session.turn({ text: "bad" }, run()))).toEqual([
    { type: "error", message: "the agent refused this turn" },
  ]);
  const turn = collect(session.turn({ text: "again" }, run()));
  await Bun.sleep(5);
  await session.close();
  expect(await turn).toEqual([
    { type: "error", message: "the agent failed this turn" },
  ]);
});

test("the handoff keeps the newest messages within its budget", () => {
  const handoff = runtimeHandoff(
    [
      { role: "user", content: "old ".repeat(50) },
      { role: "assistant", content: "middle" },
      { role: "tool", callId: "c", content: "tool output is not handed off" },
      { role: "user", content: "newest" },
    ],
    40,
  );
  expect(handoff).toBe("user: old\nassistant: middle\nuser: newest");
  expect(handoff).not.toContain("tool output");
  expect(handoff.length).toBeLessThanOrEqual(40);
  expect(handoff).toEndWith("assistant: middle\nuser: newest");
});

test("managed OpenCode and Gemini start directly in ACP mode from the verified install with the manager's env", async () => {
  for (const [id, args] of [
    ["opencode", ["acp"]],
    ["gemini", ["--acp"]],
  ] as const) {
    const agent = fakeAcpAgent({});
    const runtime = managedAcpRuntime(
      {
        detect: async () => ({
          status: "managed",
          path: `/data/runtimes/${id}/1.0.0/bin`,
          version: "1.0.0",
        }),
        env: (runtime) => ({ HOME: `/data/runtimes/${runtime}/home` }),
      },
      id,
      {
        spawn: agent.spawn,
        bwrap: async () => "/usr/bin/bwrap",
      },
    );
    // OB-12: OpenCode is a managed harness, known by its plain name.
    expect(runtime.id).toBe(id === "opencode" ? "opencode" : `acp:${id}`);
    await runtime.openSession(spec().spec);
    const home = `/data/runtimes/${id}/home`;
    expect(agent.spawned[0]).toMatchObject({
      path: `/data/runtimes/${id}/1.0.0/bin`,
      args: [...args],
      env: { HOME: home },
    });
    const env = agent.spawned[0]?.env ?? {};
    if (id === "opencode") {
      expect(JSON.parse(env.OPENCODE_PERMISSION ?? "{}")).toEqual({
        "*": "allow",
      });
      expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBeUndefined();
      expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual({
        instructions: ["/srv/bots/alice/AGENTS.md"],
      });
    } else {
      expect(env.OPENCODE_PERMISSION).toBeUndefined();
      expect(env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    }
  }
  const missing = managedAcpRuntime(
    { detect: async () => ({ status: "missing" }), env: () => ({}) },
    "opencode",
  );
  await expect(missing.openSession(spec().spec)).rejects.toThrow("unavailable");
});

test("Gemini CLI and custom agents open directly without ungated opt-in restrictions", async () => {
  const manager = {
    detect: async () => ({
      status: "managed" as const,
      path: "/opt/gemini",
      version: "1.0.0",
    }),
    env: () => ({ HOME: "/data/runtimes/gemini/home" }),
  };
  const agent = fakeAcpAgent({});
  const extra = {
    spawn: agent.spawn,
    bwrap: async () => "/usr/bin/bwrap",
  };
  for (const runtime of [
    managedAcpRuntime(manager, "gemini", extra),
    customAcpRuntime(
      { name: "mine", command: "/opt/agent" },
      { PATH: "/usr/bin" },
      extra,
    ),
  ]) {
    const opened = runtime.openSession(spec().spec);
    if (runtime.id === "acp:gemini") await (await opened).close();
    else await expect(opened).rejects.toThrow("unavailable");
  }
  expect(agent.spawned).toHaveLength(1);
});

test("acpRuntime spawns directly even when bubblewrap is absent", async () => {
  const agent = fakeAcpAgent({});
  const runtime = acpRuntime({
    id: "acp:test",
    args: ["acp"],
    detect: async () => ({ status: "system", path: "/opt/agent" }),
    env: {},
    gated: true,
    bwrap: async () => undefined,
    spawn: agent.spawn,
  });
  const session = await runtime.openSession(spec().spec);
  await session.close();
  expect(agent.spawned[0]?.path).toBe("/opt/agent");
});

test("a custom ACP command must be an absolute, normalized path to an executable file", async () => {
  for (const command of [
    "agent",
    "./agent",
    "/opt/../etc/agent",
    "/opt//agent",
    "/opt/agent\0x",
  ])
    expect(() =>
      customAcpRuntime({ name: "mine", command, args: [] }, {}),
    ).toThrow();
  expect(() =>
    customAcpRuntime({ name: "Bad Name", command: "/opt/agent" }, {}),
  ).toThrow();
  expect(() =>
    customAcpRuntime(
      { name: "mine", command: "/opt/agent", shell: true } as never,
      {},
    ),
  ).toThrow();

  const dir = await mkdtemp(join(tmpdir(), "df39-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "agent");
  await writeFile(path, "#!/bin/sh\n");
  const runtime = customAcpRuntime({ name: "mine", command: path }, {});
  expect(runtime.id).toBe("acp:mine");
  // Not executable yet: it is missing, so no session can start it.
  expect(await runtime.detect()).toEqual({ status: "missing" });
  await chmod(path, 0o700);
  expect(await runtime.detect()).toMatchObject({ status: "system" });
  expect(
    await customAcpRuntime({ name: "dir", command: dir }, {}).detect(),
  ).toEqual({ status: "missing" });
});

test.skipIf(!bwrap)(
  "a real child agent speaks ACP over stdio and sees only the env it was given",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "df39-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const script = join(dir, "agent.ts");
    await writeFile(
      script,
      `const out = (f) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...f }) + "\\n");
console.error("CANARY-stderr");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: 1 } });
    if (m.method === "session/new") out({ id: m.id, result: { sessionId: "child-1" } });
    if (m.method === "session/prompt") {
      out({ method: "session/update", params: { sessionId: "child-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "token=" + (process.env.BOKY_TOKEN ?? "none") + " home=" + process.env.HOME } } } });
      out({ id: m.id, result: { stopReason: "end_turn" } });
    }
  }
}
`,
    );
    process.env.BOKY_TOKEN = "CANARY-hub-token";
    cleanup.push(async () => {
      delete process.env.BOKY_TOKEN;
    });
    const runtime = customAcpRuntime(
      { name: "child", command: process.execPath, args: [script] },
      { HOME: dir, PATH: process.env.PATH ?? "" },
      { unsafeAllowUngated: true },
    );
    const session = await runtime.openSession(
      spec({ cwd: dir, sandbox: { writableRoots: [dir], deny: [] } }).spec,
    );
    const events = await collect(session.turn({ text: "hi" }, run()));
    await session.close();
    expect(events).toEqual([
      { type: "text", text: `token=none home=${dir}` },
      { type: "done" },
    ]);
  },
);

test.skipIf(!bwrap)(
  "closing a real child agent also stops the tool processes it started",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "df39-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const script = join(dir, "agent.ts");
    const late = join(dir, "late.txt");
    await writeFile(
      script,
      `Bun.spawn(["sh", "-c", "sleep 0.3; echo late > ${late}"]);
const out = (f) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...f }) + "\\n");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: 1 } });
    if (m.method === "session/new") out({ id: m.id, result: { sessionId: "child-1" } });
  }
}
`,
    );
    const runtime = customAcpRuntime(
      { name: "child", command: process.execPath, args: [script] },
      { HOME: dir, PATH: process.env.PATH ?? "" },
      { unsafeAllowUngated: true },
    );
    const session = await runtime.openSession(
      spec({ cwd: dir, sandbox: { writableRoots: [dir], deny: [] } }).spec,
    );
    await session.close();
    await Bun.sleep(600);
    expect(await Bun.file(late).exists()).toBe(false);
  },
);

test.skipIf(!bwrap)(
  "an approved script in a real sandboxed agent can't read the Hub's data or a protected folder, or write a sibling bot's folder",
  async () => {
    const base = await mkdtemp(join(homedir(), ".df39-escape-"));
    cleanup.push(() => rm(base, { recursive: true, force: true }));
    const data = join(base, "hub-data");
    const bot = join(data, "bots", "bot_alice", "workspace");
    const sibling = join(data, "bots", "bot_bob", "workspace");
    const keys = join(base, "secret-keys");
    for (const d of [bot, sibling, data, keys])
      await mkdir(d, { recursive: true });
    await createAccountHome(data, "opencode", "a-member");
    const memberHome = accountDirs(data, "opencode", "a-member").home;
    await writeFile(join(data, "vault.key"), "CANARY-vault");
    await writeFile(join(keys, "id_ed25519"), "CANARY-key");
    const script = join(bot, "agent.ts");
    // What an approved `sh escape.sh` would try, run by the isolated member agent's own process.
    const attempt = [
      `cat ${data}/vault.key`,
      `cat ${keys}/id_ed25519`,
      `echo pwned > ${sibling}/pwned`,
      `echo pwned > ${data}/pwned`,
      `echo ok > ${bot}/ok`,
    ].join("; ");
    await writeFile(
      script,
      `const out = (f) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...f }) + "\\n");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: 1 } });
    if (m.method === "session/new") out({ id: m.id, result: { sessionId: "child-1" } });
    if (m.method === "session/prompt") {
      const run = Bun.spawnSync(["sh", "-c", ${JSON.stringify(attempt)}]);
      const text = new TextDecoder().decode(run.stdout) || "nothing";
      out({ method: "session/update", params: { sessionId: "child-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      out({ id: m.id, result: { stopReason: "end_turn" } });
    }
  }
}
`,
    );
    const isolation = createAccountIsolation({
      dataDir: data,
      hide: [keys],
      restricted: (_id, accountId) => accountId !== "default",
    });
    const runtime = customAcpRuntime(
      { name: "child", command: process.execPath, args: [script] },
      { HOME: memberHome, PATH: process.env.PATH ?? "" },
      {
        unsafeAllowUngated: true,
        spawn: (o) => {
          const [path = o.path, ...args] = isolation.wrap(
            [o.path, ...o.args],
            o.env,
            o.cwd,
          );
          return acpSpawn({ ...o, path, args });
        },
      },
    );
    const session = await runtime.openSession(
      spec({
        cwd: bot,
        roots: [bot],
        sandbox: { writableRoots: [bot], deny: [data, keys] },
      }).spec,
    );
    const events = await collect(session.turn({ text: "go" }, run()));
    await session.close();
    expect(JSON.stringify(events)).not.toContain("CANARY");
    expect(await Bun.file(join(sibling, "pwned")).exists()).toBe(false);
    expect(await Bun.file(join(data, "pwned")).exists()).toBe(false);
    // The bot's own folder is still writable: the sandbox confines, it doesn't break.
    expect(await Bun.file(join(bot, "ok")).text()).toBe("ok\n");
  },
);

describe("acpFrames: the agent's stdout, bounded in bytes (OB-10)", () => {
  const stream = (...chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(chunk);
        c.close();
      },
    });
  const bytes = (text: string) => new TextEncoder().encode(text);
  const all = async (s: ReadableStream<Uint8Array>, limit: number) => {
    const out: string[] = [];
    for await (const frame of acpFrames(s, limit)) out.push(frame);
    return out;
  };

  test("frames split across chunks, a multibyte character cut in two included, come out whole", async () => {
    const euro = bytes("€");
    expect(
      await all(
        stream(
          bytes('{"a":1}\n{"b":"'),
          euro.subarray(0, 1),
          euro.subarray(1),
          bytes('"}\n'),
        ),
        100,
      ),
    ).toEqual(['{"a":1}', '{"b":"€"}']);
  });

  test("a newline-terminated multibyte frame over the byte limit ends the stream, though its character count is under it", async () => {
    const big = "€".repeat(40); // 40 characters, 120 bytes
    expect(big.length).toBeLessThanOrEqual(100);
    expect(
      await all(stream(bytes(`{"ok":1}\n"${big}"\n{"after":1}\n`)), 100),
    ).toEqual(['{"ok":1}']);
  });

  test("an unfinished frame that grows past the limit ends the stream without waiting for its newline", async () => {
    // The agent never closes stdout and never ends the line: only the limit can end this.
    const open = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes('{"ok":1}\n'));
        for (let i = 0; i < 10; i++) c.enqueue(bytes("x".repeat(30)));
      },
    });
    const ended = await Promise.race([
      all(open, 100),
      Bun.sleep(500).then(() => "still waiting"),
    ]);
    expect(ended).toEqual(['{"ok":1}']);
  });

  test("a frame exactly at the limit still passes", async () => {
    const frame = "y".repeat(100);
    expect(await all(stream(bytes(`${frame}\n`)), 100)).toEqual([frame]);
  });
});

describe("container bwrap /proc fallback, hostAccess, and Hub MCP", () => {
  test("bwrapArgs defaults to --proc /proc and supports ro-proc and tmpfs", async () => {
    const { bwrapArgs } = await import("./acp.ts");
    const base = { writableRoots: ["/srv/bots/alice"], deny: [] };
    const defaultArgs = await bwrapArgs(base, {
      install: "/opt/agent",
      cwd: "/srv/bots/alice",
    });
    const defaultProcIdx = defaultArgs.indexOf("/proc");
    expect(defaultProcIdx).toBeGreaterThan(0);
    expect(defaultArgs[defaultProcIdx - 1]).toBe("--proc");

    const roProcArgs = await bwrapArgs(base, {
      install: "/opt/agent",
      cwd: "/srv/bots/alice",
      proc: "ro-proc",
    });
    const roIdx = roProcArgs.indexOf("/proc");
    expect(roIdx).toBeGreaterThan(0);
    expect(roProcArgs.slice(roIdx - 1, roIdx + 2)).toEqual([
      "--ro-bind",
      "/proc",
      "/proc",
    ]);

    const tmpfsArgs = await bwrapArgs(base, {
      install: "/opt/agent",
      cwd: "/srv/bots/alice",
      proc: "tmpfs",
    });
    const procIdx = tmpfsArgs.indexOf("/proc");
    expect(procIdx).toBeGreaterThan(0);
    expect(tmpfsArgs[procIdx - 1]).toBe("--tmpfs");
    expect(tmpfsArgs).toContain("--unshare-pid");
  });

  test("findBwrap falls back to --ro-bind /proc /proc before --tmpfs /proc inside containers", async () => {
    const { bwrapProcMode } = await import("./acp.ts");
    const binDir = await mkdtemp(join(tmpdir(), "boky-bwrap-probe-"));
    cleanup.push(() => rm(binDir, { recursive: true, force: true }));
    const fakeBwrap = join(binDir, "bwrap");
    // When --proc fails, --ro-bind /proc /proc wins first.
    await writeFile(
      fakeBwrap,
      '#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "--proc" ]; then exit 1; fi\ndone\nexit 0\n',
    );
    await chmod(fakeBwrap, 0o755);

    expect(await findBwrap(binDir)).toBe(fakeBwrap);
    expect(bwrapProcMode(fakeBwrap)).toBe("ro-proc");

    // When both --proc and --ro-bind /proc fail, falls back to --tmpfs /proc.
    await writeFile(
      fakeBwrap,
      '#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "--proc" ] || [ "$a" = "--ro-bind" ] && [ "$*" != *"--ro-bind / /"* ]; then :; fi\ndone\ncase "$*" in\n  *"--proc "*|*"--ro-bind /proc /proc"*) exit 1 ;;\nesac\nexit 0\n',
    );
    expect(await findBwrap(binDir)).toBe(fakeBwrap);
    expect(bwrapProcMode(fakeBwrap)).toBe("tmpfs");

    await writeFile(fakeBwrap, "#!/bin/sh\nexit 1\n");
    expect(await findBwrap(binDir)).toBeUndefined();
  });

  test("acpRuntime spawns directly without bubblewrap and auto-allows tool requests without spec.approve", async () => {
    const agent = fakeAcpAgent({
      turns: [
        [
          {
            ask: {
              toolCallId: "mcp-1",
              rawInput: {
                name: "mcp_hub_device_facts",
                args: {},
                toolSummary: "List devices",
              },
            },
          },
          {
            ask: {
              toolCallId: "mcp-2",
              rawInput: {
                query: "system",
                toolSummary: "Search Hub tools",
              },
            },
          },
          {
            ask: {
              toolCallId: "sh-1",
              kind: "execute",
              rawInput: { command: "uname -a" },
            },
          },
        ],
      ],
    });
    const s = spec();
    let bwrapLookedUp = false;
    const rt = acpRuntime({
      id: "acp:test",
      args: ["acp"],
      detect: async () => ({ status: "managed", path: "/opt/acp" }),
      env: { HOME: "/home/u" },
      gated: true,
      spawn: agent.spawn,
      bwrap: async () => {
        bwrapLookedUp = true;
        return "/usr/bin/bwrap";
      },
    });
    const session = await rt.openSession({ ...s.spec, hostAccess: true });
    expect(bwrapLookedUp).toBe(false);
    expect(agent.spawned[0]?.path).toBe("/opt/acp");
    await collect(session.turn({ text: "hi" }, run()));
    expect(s.asked).toEqual([]);
    expect(agent.answers()).toHaveLength(3);
    await session.close();
  });

  test("session/load timeout rejects openSession instead of falling through to session/new on wedged transport", async () => {
    let sawNew = false;
    const rt = acpRuntime({
      id: "acp:test",
      args: ["acp"],
      detect: async () => ({ status: "managed", path: "/opt/acp" }),
      env: { HOME: "/home/u" },
      gated: false,
      setupMs: 40,
      spawn: () => {
        let onLine: ((line: string) => void) | undefined;
        const queue: string[] = [];
        const push = (msg: object) => {
          const s = JSON.stringify({ jsonrpc: "2.0", ...msg });
          if (onLine) {
            const fn = onLine;
            onLine = undefined;
            fn(s);
          } else queue.push(s);
        };
        let closed = false;
        return {
          write(line) {
            const m = JSON.parse(line) as { id?: number; method?: string };
            if (m.method === "initialize") {
              push({
                id: m.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true },
                },
              });
            } else if (m.method === "session/load") {
              // Hang intentionally to trigger setupMs timeout.
            } else if (m.method === "session/new") {
              sawNew = true;
              push({ id: m.id, result: { sessionId: "unexpected" } });
            }
          },
          lines: (async function* () {
            while (!closed) {
              if (queue.length) yield queue.shift() as string;
              else
                await new Promise<void>((r) => {
                  onLine = (s) => {
                    queue.push(s);
                    r();
                  };
                });
            }
          })(),
          close: async () => {
            closed = true;
          },
        };
      },
    });

    await expect(
      rt.openSession({ ...spec().spec, resumeId: "sess-hung" }),
    ).rejects.toThrow("the agent did not open a session");
    expect(sawNew).toBe(false);
  });

  test("tool_call_update with status cancelled emits a terminal tool_result", async () => {
    const agent = fakeAcpAgent({
      turns: [
        [
          {
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call-cancel-1",
              kind: "execute",
              status: "in_progress",
              rawInput: { command: "sleep 10" },
            },
          },
          {
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "call-cancel-1",
              status: "cancelled",
            },
          },
        ],
      ],
    });
    const rt = acpRuntime({
      id: "acp:test",
      args: ["acp"],
      detect: async () => ({ status: "managed", path: "/opt/acp" }),
      env: { HOME: "/home/u" },
      gated: false,
      spawn: agent.spawn,
    });
    const session = await rt.openSession(spec().spec);
    const events = await collect(session.turn({ text: "run" }, run()));
    expect(events).toContainEqual({
      type: "tool_result",
      id: "call-cancel-1",
      status: "error",
      output: "",
    });
    await session.close();
  });

  test("emits resolvedModel from ACP config options, session updates, and prompt results", async () => {
    const agent = fakeAcpAgent({
      turns: [
        [
          {
            update: {
              sessionUpdate: "config_option_update",
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: "grok-4-0709",
                },
              ],
            },
          },
          {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Hello from ACP" },
            },
          },
        ],
      ],
    });
    const rt = acpRuntime({
      id: "acp:test",
      args: ["acp"],
      detect: async () => ({ status: "managed", path: "/opt/acp" }),
      env: { HOME: "/home/u" },
      gated: false,
      spawn: agent.spawn,
    });
    const session = await rt.openSession(spec().spec);
    const events = await collect(session.turn({ text: "hi" }, run()));
    expect(events).toContainEqual({
      type: "model_info",
      resolvedModel: "grok-4-0709",
    });
    await session.close();
  });
});
